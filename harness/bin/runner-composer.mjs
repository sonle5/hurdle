#!/usr/bin/env node

import { mkdir } from "node:fs/promises";

import { runComposerLauncher } from "../lib/runner-composer.mjs";
import { exportDir, readRunnerConfig, recordDir, stopOnControllerExit } from "../lib/runner-controller.mjs";

// The runner pod's Composer container (docs/runner-pod.md). SIGTERM shuts the
// sidecar down through its own shutdown frame.
// The controller's exit record stops it too, so the Job completes; the
// launcher then exports Composer's usage rows beside the controller's records.
const config = await readRunnerConfig(process.argv[2] ?? process.env.HURDLE_RUNNER_CONFIG);
const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => stop.abort());
const watching = stopOnControllerExit(config, stop);
const records = recordDir(config, "composer");
await mkdir(records, { recursive: true });
try {
  await runComposerLauncher({
    ...config.composer,
    handoffDir: config.handoffDir,
    recordDir: records,
    exportDir: exportDir(config),
    signal: stop.signal,
  });
} finally {
  stop.abort();
  await watching;
}
