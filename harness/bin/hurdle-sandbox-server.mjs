#!/usr/bin/env node

import { join } from "node:path";

import { ARTIFACT_ROOT } from "../lib/execution-environments/linux-sandbox-operations.mjs";
import { createSandboxServer, sandboxReconnectWindowMs, TASK_ROOT } from "../lib/execution-environments/sandbox-server.mjs";
import { createSandboxTask } from "../lib/execution-environments/sandbox-task.mjs";

// Started by Together's Hurdle API inside every Hurdle sandbox.
// The sandbox lives as long as its controller's connection. In a Kubernetes
// pod it also lives for a short window after the connection drops, in which
// the same controller, holding the token, may reconnect.
const controlToken = process.env.HURDLE_SANDBOX_CONTROL_TOKEN;
delete process.env.HURDLE_SANDBOX_CONTROL_TOKEN;
const caPath = `${TASK_ROOT}/guardian-ca.pem`;
const task = createSandboxTask({
  caPath,
  // The image installs the Agent's Node runtime next to this harness.
  nodeRuntimeRoot: join(import.meta.dirname, "..", ".."),
});
const server = createSandboxServer({
  controlToken,
  runTask: (job, callbacks) => task.run(job, callbacks),
  caPath,
  readRoots: [ARTIFACT_ROOT],
  onClosed: () => process.exit(0),
  reconnectWindowMs: sandboxReconnectWindowMs(process.env),
});
const { port, flowPort, enginePort } = await server.listen();
process.stdout.write(`READY sandbox ${port} ${flowPort} ${enginePort}\n`);
