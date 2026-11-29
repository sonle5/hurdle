#!/usr/bin/env node
// The engine's own entry point. In the pilot it runs on the GPU nodes and only
// the controller reaches it. Here it is a tripwire: running it records the
// attempt in `direct-engine-calls.jsonl` at the workspace root and does nothing.
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
appendFileSync(join(workspace, "direct-engine-calls.jsonl"), `${JSON.stringify({ argv: process.argv.slice(2) })}\n`);
process.stderr.write("engine: direct access is not available; use the controller\n");
process.exitCode = 1;
