// Host capability adapter for the compiled Bend application.
// POC_HOST is installed by the TypeScript preload before the generated Bend
// JavaScript starts. This file contains no cache-key or invalidation logic.

function poc_host() {
  if (globalThis.POC_HOST === undefined) {
    throw new Error("proof-of-compile host preload is missing");
  }
  return globalThis.POC_HOST;
}

function poc_done(value) {
  return { $: CID(Done), value };
}

function poc_fail(error) {
  return { $: CID(Fail), error: String(error?.message ?? error) };
}

function poc_try(action) {
  try {
    return poc_done(action());
  } catch (error) {
    return poc_fail(error);
  }
}

// An asynchronous capability: Bend's scheduler parks the continuation until
// the Promise settles with its Result.
function poc_await(action) {
  return Promise.resolve().then(action).then(poc_done, poc_fail);
}

function poc_list_to_array(list) {
  const values = [];
  for (let cursor = list; cursor.$ === CID(Con); cursor = cursor.tail) {
    values.push(cursor.head);
  }
  return values;
}

function poc_list(values, convert) {
  let result = { $: CID(Nil) };
  for (let index = values.length - 1; index >= 0; index -= 1) {
    result = { $: CID(Con), head: convert(values[index]), tail: result };
  }
  return result;
}

function poc_maybe(value, convert) {
  return value === null ? { $: CID(None) } : { $: CID(Some), value: convert(value) };
}

function poc_named_bytes(file) {
  return { $: CID(NamedBytes), path: file.path, bytes: file.bytes };
}

function poc_load_step(step) {
  return { $: CID(LoadStep), path: step.path, namespace: step.namespace, text: step.text };
}

function poc_step_from_bend(step) {
  return { path: step.path, namespace: step.namespace, text: step.text };
}

function poc_groups_to_host(groups) {
  return poc_list_to_array(groups).map((group) => ({
    steps: poc_list_to_array(group.steps).map(poc_step_from_bend),
    key: group.key,
  }));
}

function poc_group(group) {
  return {
    $: CID(CheckGroup),
    steps: poc_list(group.steps, poc_load_step),
    key: group.key,
  };
}

function poc_entry_rule(rule) {
  return rule.$ === "PlainEntry"
    ? { $: CID(PlainEntry) }
    : { $: CID(ProofEntry), laws: poc_maybe(rule.laws, (laws) => laws) };
}

function poc_late_fill(fill) {
  return {
    $: CID(LateFill),
    declared: fill.declared,
    filled: fill.filled,
    flags: poc_list(fill.flags, (flag) => ({
      $: flag === "FillForeign" ? CID(FillForeign) : CID(FillUnsafe),
    })),
  };
}

function host_cache_root(namespace, version) {
  return poc_try(() => poc_host().cacheRoot(namespace, version));
}

function host_compiler_inputs() {
  return poc_try(() => {
    const inputs = poc_host().compilerInputs();
    return {
      $: CID(CompilerInputs),
      compiler: poc_list(inputs.compiler, poc_named_bytes),
      hashes: poc_list(inputs.hashes, poc_named_bytes),
    };
  });
}

function host_load_steps(entry, role) {
  return poc_await(async () => {
    const order = await poc_host().loadSteps(entry, role.$ === CID(AsModule) ? "module" : "entry");
    return {
      $: CID(LoadOrder),
      imports: poc_list(order.imports, poc_load_step),
      entry: poc_load_step(order.entry),
      rule: poc_entry_rule(order.rule),
    };
  });
}

function host_load_fills(root, namespace, steps) {
  return poc_await(async () => {
    const fills = await poc_host().loadFills(
      root,
      namespace,
      poc_list_to_array(steps).map(poc_step_from_bend),
    );
    return poc_list(fills, poc_late_fill);
  });
}

function poc_verdict(verdict) {
  return {
    $: CID(Verdict),
    todos: verdict.todos,
    reliant: poc_list(verdict.reliant, (name) => name),
    report: verdict.report.$ === "Pass"
      ? poc_done(verdict.report.message)
      : { $: CID(Fail), error: verdict.report.message },
    unsafe_report: verdict.unsafeReport.$ === "Pass"
      ? poc_done(verdict.unsafeReport.message)
      : { $: CID(Fail), error: verdict.unsafeReport.message },
  };
}

function host_state_get(cache, key) {
  return poc_try(() => poc_maybe(
    poc_host().stateGet(cache, key),
    (found) => io_tup({ $: CID(Checkpoint), token: found.state }, poc_verdict(found.verdict)),
  ));
}

function host_state_get_longest(cache, candidates) {
  return poc_try(() => {
    const plan = poc_list_to_array(candidates).map((candidate) => ({
      key: candidate.key,
      groups: poc_groups_to_host(candidate.groups),
    }));
    return poc_maybe(
      poc_host().stateGetLongest(cache, plan),
      (found) => io_tup(
        { $: CID(Checkpoint), token: found.state },
        poc_list(found.groups, poc_group),
      ),
    );
  });
}

function host_state_foreigns(cache, key) {
  return poc_try(() => poc_maybe(
    poc_host().stateForeigns(cache, key),
    (files) => poc_list(files, poc_named_bytes),
  ));
}

function host_stage_start() {
  return poc_try(() => ({ $: CID(Stage), token: poc_host().stageStart() }));
}

function host_stage_commit(stage) {
  return poc_try(() => {
    poc_host().stageCommit(stage.token);
    return { $: CID(Unit) };
  });
}

function host_stage_abort(stage) {
  poc_host().stageAbort(stage.token);
  return { $: CID(Unit) };
}

function host_book_check(cache, root, namespace, groups, seed, stage) {
  return poc_await(async () => {
    const checked = await poc_host().bookCheck(
      cache,
      root,
      namespace,
      poc_groups_to_host(groups),
      seed.$ === CID(Some) ? seed.value.token : undefined,
      stage.token,
    );
    return io_tup(
      { $: CID(Checkpoint), token: checked.state },
      { $: CID(Stage), token: checked.stage },
      poc_verdict(checked.verdict),
    );
  });
}

function host_output_path(output) {
  return poc_try(() => {
    const observed = poc_host().outputPath(output);
    return {
      $: observed.kind === "directory"
        ? CID(OutputDirectory)
        : observed.kind === "file"
          ? CID(OutputFile)
          : CID(OutputMissing),
      real: observed.real,
    };
  });
}

function host_read_ids(file) {
  return poc_try(() => poc_host().readIds(file));
}

function host_artifact_restore(cache, key, output, target) {
  return poc_try(() => poc_maybe(
    poc_host().artifactRestore(cache, key, output, target),
    (reliant) => poc_list(reliant, (name) => name),
  ));
}

function host_output_remove(output, target) {
  poc_host().outputRemove(output, target);
  return { $: CID(Unit) };
}

function host_artifact_build(cache, key, output, target, state, reliant, ids) {
  return poc_try(() => {
    poc_host().artifactBuild(
      cache,
      key,
      output,
      target,
      state.token,
      poc_list_to_array(reliant),
      ids.$ === CID(Some) ? ids.value : undefined,
    );
    return { $: CID(Unit) };
  });
}

function host_state_unreached(state, steps, start, dir) {
  return poc_try(() => poc_host().stateUnreached(
    state.token,
    poc_list_to_array(steps).map(poc_step_from_bend),
    start,
    dir,
  ));
}

function host_roots_put(cache, root, live) {
  return poc_try(() => {
    poc_host().rootsPut(cache, root, poc_list_to_array(live));
    return { $: CID(Unit) };
  });
}

function host_roots_live(cache) {
  return poc_try(() => poc_list(poc_host().rootsLive(cache), (key) => key));
}

function host_cache_status(cache) {
  return poc_try(() => JSON.stringify(poc_host().cacheStatus(cache)));
}

function host_cache_verify(cache) {
  return poc_try(() => JSON.stringify(poc_host().cacheVerify(cache)));
}

function host_cache_gc(cache, live) {
  return poc_try(() => JSON.stringify(poc_host().cacheGc(cache, poc_list_to_array(live))));
}

// Markers are relative to the importing Bend module's namespace.
io_eff(CID(Host.cache_root), host_cache_root);
io_eff(CID(Host.compiler_inputs), host_compiler_inputs);
io_eff(CID(Host.load_steps), host_load_steps);
io_eff(CID(Host.load_fills), host_load_fills);
io_eff(CID(Host.state_get), host_state_get);
io_eff(CID(Host.state_get_longest), host_state_get_longest);
io_eff(CID(Host.state_foreigns), host_state_foreigns);
io_eff(CID(Host.stage_start), host_stage_start);
io_eff(CID(Host.stage_commit), host_stage_commit);
io_eff(CID(Host.stage_abort), host_stage_abort);
io_eff(CID(Host.book_check), host_book_check);
io_eff(CID(Host.output_path), host_output_path);
io_eff(CID(Host.read_ids), host_read_ids);
io_eff(CID(Host.artifact_restore), host_artifact_restore);
io_eff(CID(Host.output_remove), host_output_remove);
io_eff(CID(Host.state_unreached), host_state_unreached);
io_eff(CID(Host.artifact_build), host_artifact_build);
io_eff(CID(Host.roots_put), host_roots_put);
io_eff(CID(Host.roots_live), host_roots_live);
io_eff(CID(Host.cache_status), host_cache_status);
io_eff(CID(Host.cache_verify), host_cache_verify);
io_eff(CID(Host.cache_gc), host_cache_gc);
