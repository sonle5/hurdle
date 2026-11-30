#!/usr/bin/env node

import { runGuardianLauncher } from "../lib/execution-environments/runner-guardian.mjs";
import { readRunnerConfigOrExit, recordDir, stopOnControllerExit } from "../lib/runner-controller.mjs";

// The runner pod's guardian container (docs/runner-pod.md): one mitmdump per
// run policy the controller writes into guardian-link. SIGTERM stops them all.
// The controller's exit record stops it too, so the Job completes.
const config = await readRunnerConfigOrExit(process.argv[2] ?? process.env.HURDLE_RUNNER_CONFIG);
const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => stop.abort());
const watching = stopOnControllerExit(config, stop);
try {
  await runGuardianLauncher({
    linkDir: config.linkDir,
    guardianDir: recordDir(config, "guardian"),
    handoffDir: config.handoffDir,
    workRoot: config.guardian.workRoot,
    mitmdump: config.guardian.mitmdump,
    tokenCeiling: config.guardian.tokenCeiling ?? null,
    signal: stop.signal,
  });
} finally {
  stop.abort();
  await watching;
}
