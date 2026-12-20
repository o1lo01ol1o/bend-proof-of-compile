import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { decodeDirBundle, encodeDirBundle } from "../src/dir-bundle.ts";

const cli = path.join(import.meta.dir, "..", "src", "cli.ts");
const bend = process.env.BEND;

function run(cmd: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawnSync({
    cmd,
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env, BEND_NO_TELEMETRY: "1" },
  });
  return {
    code: child.exitCode ?? -1,
    stdout: child.stdout.toString(),
    stderr: child.stderr.toString(),
  };
}

describe("dir-bundle codec laws", () => {
  test("round-trips sorted UTF-8 and binary entries deterministically", () => {
    const input = new Map<string, string | Uint8Array>([
      ["m_B.c", "/* b */\n"],
      ["bend_rt.h", "#ifndef BEND_RT_H\n#endif\n"],
      ["bend_ids.json", "{\"schema\":1,\"cids\":{},\"fids\":{}}\n"],
      ["m_A.c", new Uint8Array([0, 1, 2, 255])],
    ]);
    const encoded = encodeDirBundle(input);
    const decoded = decodeDirBundle(encoded);
    expect([...decoded.keys()]).toEqual(["bend_ids.json", "bend_rt.h", "m_A.c", "m_B.c"]);
    expect(decoded.get("bend_rt.h")?.toString("utf8")).toBe("#ifndef BEND_RT_H\n#endif\n");
    expect([...decoded.get("m_A.c")!]).toEqual([0, 1, 2, 255]);
    expect(encodeDirBundle(decoded).equals(encoded)).toBe(true);
  });

  test("rejects malformed, unsorted, unsafe, and trailing-byte bundles", () => {
    expect(() => decodeDirBundle(Buffer.from("short"))).toThrow("truncated header");
    expect(() => decodeDirBundle(Buffer.from("BADMAGIC\0\0\0\0"))).toThrow("bad magic");
    expect(() => encodeDirBundle(new Map([["../escape.c", "x"]]))).toThrow("unsafe");
    expect(() => encodeDirBundle(new Map([["sub/file.c", "x"]]))).toThrow("unsafe");

    const valid = encodeDirBundle(new Map([["a.c", "1"], ["b.c", "2"]]));
    expect(() => decodeDirBundle(Buffer.concat([valid, Buffer.from([0])]))).toThrow("trailing bytes");

    // Craft duplicate/unsorted entry manually: ["b.c", "a.c"]
    const magic = Buffer.from("POCDIR01", "ascii");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(2, 0);
    const entry = (name: string, body: string) => {
      const n = Buffer.from(name, "utf8");
      const b = Buffer.from(body, "utf8");
      const nl = Buffer.alloc(4);
      nl.writeUInt32BE(n.byteLength, 0);
      const bl = Buffer.alloc(4);
      bl.writeUInt32BE(b.byteLength, 0);
      return Buffer.concat([nl, n, bl, b]);
    };
    const unsorted = Buffer.concat([magic, header, entry("b.c", "1"), entry("a.c", "2")]);
    expect(() => decodeDirBundle(unsorted)).toThrow("strictly ascending");
  });
});

describe("poc build --target c-dir and --ids", () => {
  test("builds, caches, preserves unchanged mtimes, folds --ids into CAS key, and compiles to matching binary", () => {
    if (!bend || !process.env.POC_APP_JS || !process.env.POC_BEND2_SOURCE || !process.env.POC_HASHES_SOURCE) {
      throw new Error("BEND, POC_APP_JS, POC_BEND2_SOURCE and POC_HASHES_SOURCE are required");
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "poc-c-dir-"));
    try {
      const proj = path.join(root, "project");
      const cache = path.join(root, "cache");
      const config = path.join(root, "config");
      fs.mkdirSync(proj);
      fs.mkdirSync(cache, { mode: 0o700 });

      const env = { TMPDIR: cache, XDG_CONFIG_HOME: config };
      const poc = (args: string[]) => run([process.execPath, cli, ...args], proj, env);

      fs.writeFileSync(
        path.join(proj, "A.bend"),
        `import Base
def spin_sum(n: Nat, acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+p:
      +q = p
      spin_sum(q, U32.add(acc, U32.from_nat(1n+q)))
`,
      );
      fs.writeFileSync(
        path.join(proj, "B.bend"),
        `import Base
import ./A.bend as A

type TagB is Data:
  OldB{v: U32}
  KeepB{v: U32}

def calc_b(n: Nat) -> U32:
  U32.add(A.spin_sum(n, 0), 10)
`,
      );
      fs.writeFileSync(
        path.join(proj, "Main.bend"),
        `import Base
import ./B.bend as B

def main() -> IO(Unit):
  IO.print(String.append("ans=", U32.show(B.calc_b(10n))))
`,
      );

      // 1. Reject --ids with non-c-dir targets and --output pointing to a regular file
      const bogusFile = path.join(root, "regular.txt");
      fs.writeFileSync(bogusFile, "hello");
      const badIds = poc(["build", "Main.bend", "--target", "c", "--output", path.join(root, "x.c"), "--ids", bogusFile]);
      expect(badIds.code).not.toBe(0);
      expect(badIds.stderr).toContain("--ids is only valid with --target c-dir");

      const badOut = poc(["build", "Main.bend", "--target", "c-dir", "--output", bogusFile]);
      expect(badOut.code).not.toBe(0);
      expect(badOut.stderr).toContain("is a file, not a directory");

      // 2. Cold build --target c-dir -> matches `bend --c-dir` byte for byte!
      const outDir = path.join(root, "out-dir");
      const bendDir = path.join(root, "bend-dir");
      const cold = poc(["build", "Main.bend", "--target", "c-dir", "--output", outDir]);
      expect(cold.code, cold.stderr).toBe(0);
      expect(cold.stdout).toContain("built and cached artifact");

      const coldBend = run([bend, "Main.bend", "--c-dir", "-o", bendDir], proj, env);
      expect(coldBend.code, coldBend.stderr).toBe(0);
      expect(fs.readdirSync(outDir).sort()).toEqual(fs.readdirSync(bendDir).sort());
      expect(fs.existsSync(path.join(outDir, "bend_entry.c"))).toBe(true);
      expect(fs.existsSync(path.join(outDir, "bend_stat.c"))).toBe(true);
      expect(fs.existsSync(path.join(outDir, "bend_stat.bin"))).toBe(true);
      for (const file of fs.readdirSync(bendDir)) {
        expect(
          fs.readFileSync(path.join(outDir, file)).equals(fs.readFileSync(path.join(bendDir, file))),
          `byte mismatch for ${file}`,
        ).toBe(true);
      }

      // 3. Warm restore hits CAS and preserves mtime of byte-identical files
      const past = new Date(Date.now() - 10_000);
      fs.utimesSync(path.join(outDir, "m_A.c"), past, past);
      const mtimeABefore = fs.statSync(path.join(outDir, "m_A.c")).mtimeMs;
      const warm = poc(["build", "Main.bend", "--target", "c-dir", "--output", outDir]);
      expect(warm.code, warm.stderr).toBe(0);
      expect(warm.stdout).toContain("restored artifact from cache");
      expect(fs.statSync(path.join(outDir, "m_A.c")).mtimeMs).toBe(mtimeABefore);

      // 4. Edit B.bend (churn constructors + defs), rebuild with --ids <outDir>/bend_ids.json
      const v1IdsCopy = path.join(root, "v1_ids.json");
      fs.copyFileSync(path.join(outDir, "bend_ids.json"), v1IdsCopy);
      const textABefore = fs.readFileSync(path.join(outDir, "m_A.c"), "utf8");

      fs.writeFileSync(
        path.join(proj, "B.bend"),
        `import Base
import ./A.bend as A

type TagB is Data:
  KeepB{v: U32}
  NewB{v: U32, w: U32}

def bonus(x: U32) -> U32:
  U32.mul(x, 2)

def calc_b(n: Nat) -> U32:
  U32.add(bonus(A.spin_sum(n, 0)), 10)
`,
      );
      const v2 = poc([
        "build",
        "Main.bend",
        "--target",
        "c-dir",
        "--output",
        outDir,
        "--ids",
        path.join(outDir, "bend_ids.json"),
      ]);
      expect(v2.code, v2.stderr).toBe(0);
      expect(v2.stdout).toContain("built and cached artifact");
      // Unchanged module A kept exact bytes AND untouched mtime!
      expect(fs.readFileSync(path.join(outDir, "m_A.c"), "utf8")).toBe(textABefore);
      expect(fs.statSync(path.join(outDir, "m_A.c")).mtimeMs).toBe(mtimeABefore);

      // 5. Re-running with equivalent --ids (different whitespace + key order) hits CAS;
      //    omitting --ids misses CAS (distinct key!); malformed --ids fails at boundary!
      const rawV1 = JSON.parse(fs.readFileSync(v1IdsCopy, "utf8")) as {
        schema: number;
        cids: Record<string, number>;
        fids: Record<string, number>;
      };
      const reverseObj = (o: Record<string, number>) =>
        Object.fromEntries(Object.entries(o).reverse());
      const reformattedIds = path.join(root, "v1_reformatted.json");
      fs.writeFileSync(
        reformattedIds,
        JSON.stringify({ fids: reverseObj(rawV1.fids), schema: 1, cids: reverseObj(rawV1.cids) }),
      );
      const v2Hit = poc(["build", "Main.bend", "--target", "c-dir", "--output", outDir, "--ids", reformattedIds]);
      expect(v2Hit.code, v2Hit.stderr).toBe(0);
      expect(v2Hit.stdout).toContain("restored artifact from cache");

      const badIdsFile = path.join(root, "corrupt_ids.json");
      fs.writeFileSync(badIdsFile, JSON.stringify({ schema: 1, cids: { CID_A: 1, CID_B: 1 }, fids: {} }));
      const corruptRun = poc(["build", "Main.bend", "--target", "c-dir", "--output", outDir, "--ids", badIdsFile]);
      expect(corruptRun.code).not.toBe(0);
      expect(corruptRun.stderr).toContain("duplicate slot");

      const v2NoIds = poc(["build", "Main.bend", "--target", "c-dir", "--output", path.join(root, "out-noids")]);
      expect(v2NoIds.code, v2NoIds.stderr).toBe(0);
      expect(v2NoIds.stdout).toContain("built and cached artifact");

      // 6. Compile all emitted .c files with clang, link, and execute -> 120
      const cFiles = fs.readdirSync(outDir).filter((f) => f.endsWith(".c")).sort();
      const objs = cFiles.map((src) => {
        const obj = path.join(outDir, src + ".o");
        const cr = run(["clang", "-std=c11", "-O1", "-c", path.join(outDir, src), "-o", obj], proj, env);
        expect(cr.code, `${src}: ${cr.stderr}`).toBe(0);
        return obj;
      });
      const bin = path.join(root, "app");
      const lr = run(["clang", ...objs, "-lpthread", "-lm", "-o", bin], proj, env);
      expect(lr.code, lr.stderr).toBe(0);
      const exec = run([bin], proj, env);
      expect(exec.code).toBe(0);
      expect(exec.stdout.trim()).toBe("ans=120");

      // 7. Cache verify reports 0 quarantined, 0 untrusted
      const verified = poc(["cache", "verify"]);
      expect(verified.code, verified.stderr).toBe(0);
      expect(verified.stdout).toContain('"quarantined":0');
      expect(verified.stdout).toContain('"untrusted":0');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
