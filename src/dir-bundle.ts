import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

// Canonical directory bundle stored inside CAS artifact.bin for `--target c-dir`.
//
// Wire format (version 1):
//   Magic:   "POCDIR01" (8 bytes ASCII)
//   Count:   uint32 BE (number of files)
//   Entries: strictly ascending by UTF-8 filename:
//     NameLen: uint32 BE
//     Name:    UTF-8 filename (safe relative basename, no separators)
//     BodyLen: uint32 BE
//     Body:    raw file bytes

const MAGIC = Buffer.from("POCDIR01", "ascii");

const GENERATED_FILE_RE =
  /^(?:bend_rt\.[ch]|bend_tables\.c|bend_entry\.c|bend_stat\.(?:c|bin)|bend_dev\.c|bend_ids\.json|m_[A-Za-z0-9_]+\.c)$/;

function assertSafeFilename(name: string): void {
  if (
    name.length === 0 ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  ) {
    throw new Error(`unsafe directory bundle filename: ${JSON.stringify(name)}`);
  }
}

export function isDirBundle(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MAGIC.byteLength + 4) {
    return false;
  }
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, MAGIC.byteLength);
  return view.equals(MAGIC);
}

// Single-pass byte-length sizing + direct write into one allocated Buffer so
// large (200 MB+) split-C outputs pay zero intermediate copy overhead.
export function encodeDirBundle(
  files: ReadonlyMap<string, string | Uint8Array>,
): Buffer {
  const names = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const entries: Array<{
    readonly name: string;
    readonly nameLen: number;
    readonly raw: string | Uint8Array;
    readonly bodyLen: number;
  }> = [];
  let total = MAGIC.byteLength + 4;

  for (const name of names) {
    assertSafeFilename(name);
    const raw = files.get(name)!;
    const nameLen = Buffer.byteLength(name, "utf8");
    const bodyLen = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength;
    entries.push({ name, nameLen, raw, bodyLen });
    total += 4 + nameLen + 4 + bodyLen;
  }

  const out = Buffer.allocUnsafe(total);
  let offset = 0;
  MAGIC.copy(out, offset);
  offset += MAGIC.byteLength;
  out.writeUInt32BE(entries.length, offset);
  offset += 4;

  for (const { name, nameLen, raw, bodyLen } of entries) {
    out.writeUInt32BE(nameLen, offset);
    offset += 4;
    out.write(name, offset, nameLen, "utf8");
    offset += nameLen;
    out.writeUInt32BE(bodyLen, offset);
    offset += 4;
    if (typeof raw === "string") {
      out.write(raw, offset, bodyLen, "utf8");
    } else {
      out.set(raw, offset);
    }
    offset += bodyLen;
  }

  return out;
}

// Returns zero-copy Buffer views into `bytes` so CAS restores of large split-C
// bundles avoid duplicating every file in memory.
export function decodeDirBundle(bytes: Uint8Array): Map<string, Buffer> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.byteLength < MAGIC.byteLength + 4) {
    throw new Error("invalid directory bundle: truncated header");
  }
  if (!buf.subarray(0, MAGIC.byteLength).equals(MAGIC)) {
    throw new Error("invalid directory bundle: bad magic");
  }
  let offset = MAGIC.byteLength;
  const count = buf.readUInt32BE(offset);
  offset += 4;

  const files = new Map<string, Buffer>();
  let previousName: string | null = null;
  for (let i = 0; i < count; i += 1) {
    if (offset + 4 > buf.byteLength) {
      throw new Error(`invalid directory bundle: truncated name length at entry ${i}`);
    }
    const nameLen = buf.readUInt32BE(offset);
    offset += 4;
    if (offset + nameLen > buf.byteLength) {
      throw new Error(`invalid directory bundle: truncated name at entry ${i}`);
    }
    const name = buf.subarray(offset, offset + nameLen).toString("utf8");
    offset += nameLen;
    assertSafeFilename(name);
    if (previousName !== null && name <= previousName) {
      throw new Error(
        `invalid directory bundle: filenames must be strictly ascending (${JSON.stringify(previousName)} before ${JSON.stringify(name)})`,
      );
    }
    previousName = name;

    if (offset + 4 > buf.byteLength) {
      throw new Error(`invalid directory bundle: truncated body length for ${name}`);
    }
    const bodyLen = buf.readUInt32BE(offset);
    offset += 4;
    if (offset + bodyLen > buf.byteLength) {
      throw new Error(`invalid directory bundle: truncated body for ${name}`);
    }
    const body = buf.subarray(offset, offset + bodyLen);
    offset += bodyLen;
    files.set(name, body);
  }

  if (offset !== buf.byteLength) {
    throw new Error(
      `invalid directory bundle: ${buf.byteLength - offset} trailing bytes after ${count} entries`,
    );
  }
  return files;
}

function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

// Materializes a split-C directory without touching mtimes of byte-identical
// files, and cleans up stale Bend-generated files from previous emissions.
export function writeDirBundle(
  directory: string,
  files: ReadonlyMap<string, string | Uint8Array>,
  forbidden?: ReadonlySet<string>,
): void {
  const target = path.resolve(directory);
  if (forbidden !== undefined && forbidden.size > 0) {
    for (const name of files.keys()) {
      const full = path.join(target, name);
      const real = fs.existsSync(full) ? fs.realpathSync(full) : full;
      if (forbidden.has(real) || forbidden.has(full)) {
        throw new Error(`refusing to overwrite input file: ${full}`);
      }
    }
  }
  fs.mkdirSync(target, { recursive: true });
  for (const [name, raw] of files) {
    assertSafeFilename(name);
    const full = path.join(target, name);
    const next = typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    const st = lstatOrNull(full);
    if (st !== null && st.isFile() && st.size === next.byteLength) {
      if (fs.readFileSync(full).equals(next)) {
        continue;
      }
    }
    const temporary = `${full}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    try {
      fs.writeFileSync(temporary, next, { mode: 0o600 });
      fs.renameSync(temporary, full);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
  }
  for (const existing of fs.readdirSync(target)) {
    if (GENERATED_FILE_RE.test(existing) && !files.has(existing)) {
      const full = path.join(target, existing);
      if (forbidden !== undefined && (forbidden.has(full) || (fs.existsSync(full) && forbidden.has(fs.realpathSync(full))))) {
        continue;
      }
      fs.rmSync(full, { force: true });
    }
  }
}

// Removes only Bend-generated files from a directory on unstable restore rollback.
export function removeDirGenerated(directory: string): void {
  const target = path.resolve(directory);
  const st = lstatOrNull(target);
  if (st === null || !st.isDirectory()) {
    return;
  }
  for (const existing of fs.readdirSync(target)) {
    if (GENERATED_FILE_RE.test(existing)) {
      fs.rmSync(path.join(target, existing), { force: true });
    }
  }
}
