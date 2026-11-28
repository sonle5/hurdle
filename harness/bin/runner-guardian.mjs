#!/usr/bin/env node

import { runGuardianLauncher } from "../lib/execution-environments/runner-guardian.mjs";
import { readRunnerConfig, recordDir } from "../lib/runner-controller.mjs";

// The runner pod's guardian container (docs/runner-pod.md): one mitmdump per
// run policy the controller writes into guardian-link. SIGTERM stops them all.
const config = await readRunnerConfig(process.argv[2] ?? process.env.HURDLE_RUNNER_CONFIG);
const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => stop.abort());
await runGuardianLauncher({
  linkDir: config.linkDir,
  guardianDir: recordDir(config, "guardian"),
  handoffDir: config.handoffDir,
  workRoot: config.guardian.workRoot,
  mitmdump: config.guardian.mitmdump,
  tokenCeiling: config.guardian.tokenCeiling ?? null,
  signal: stop.signal,
});
