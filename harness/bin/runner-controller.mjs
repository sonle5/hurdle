#!/usr/bin/env node

import { createFrameworkCli } from "./hurdle.mjs";
import { readRunnerConfigOrExit, runRunnerController } from "../lib/runner-controller.mjs";

// The runner pod's controller container (docs/runner-pod.md). Hurdle handles
// SIGTERM itself: it cancels the run and settles its Result Store.
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
const config = await readRunnerConfigOrExit(process.argv[2] ?? process.env.HURDLE_RUNNER_CONFIG);
process.exitCode = await runRunnerController(config, { createFrameworkCli });
