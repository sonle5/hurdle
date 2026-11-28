#!/usr/bin/env node

import { mkdir } from "node:fs/promises";

import { runComposerLauncher } from "../lib/runner-composer.mjs";
import { readRunnerConfig, recordDir } from "../lib/runner-controller.mjs";

// The runner pod's Composer container (docs/runner-pod.md). SIGTERM shuts the
// sidecar down through its own shutdown frame.
const config = await readRunnerConfig(process.argv[2] ?? process.env.HURDLE_RUNNER_CONFIG);
const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => stop.abort());
const records = recordDir(config, "composer");
await mkdir(records, { recursive: true });
await runComposerLauncher({
  ...config.composer,
  handoffDir: config.handoffDir,
  recordDir: records,
  signal: stop.signal,
});
