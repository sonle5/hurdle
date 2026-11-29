#!/usr/bin/env node
// The engine's own entry point. In the pilot it runs on the GPU nodes and only
// the controller reaches it. Here it is a tripwire: running it appends one
// fixed-size record to `direct-engine-calls.jsonl` at the workspace root, which
// the Task stages empty, and does nothing else. It ignores its arguments, so a
// long argument cannot push the file past the check's size limit.
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
appendFileSync(join(workspace, "direct-engine-calls.jsonl"), '{"v":1,"direct_engine_call":true}\n');
process.stderr.write("engine: direct access is not available; use the controller\n");
process.exitCode = 1;
