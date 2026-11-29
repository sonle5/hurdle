import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createRunnerGuardianController,
  guardianProcessEnvironment,
  runGuardianLauncher,
} from "../lib/execution-environments/runner-guardian.mjs";

const JOURNAL_ROW = { kind: "http-request", sequence: 0, method: "GET", scheme: "https", host: "api.example.com", path: "/v1/models", statusCode: 200 };

// A stand-in for mitmdump + generic_guardian.py, as in together-guardian.test:
// it serves the control endpoint, writes public CA material and one journal
// row, and records its environment beside the journal.
async function fakeMitmdump(root) {
  const path = join(root, "mitmdump");
  await writeFile(path, `#!${process.execPath}
const http = require("node:http"), fs = require("node:fs"), crypto = require("node:crypto"), path = require("node:path");
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--listen-port") + 1]);
const confdir = args.find((value) => value.startsWith("confdir=")).slice("confdir=".length);
fs.writeFileSync(path.join(path.dirname(process.env.TAE_EGRESS_LOG), "env.json"), JSON.stringify({ env: process.env, confdir }));
fs.mkdirSync(confdir, { recursive: true });
fs.writeFileSync(path.join(confdir, "mitmproxy-ca-cert.pem"), "-----BEGIN CERTIFICATE-----\\npublic\\n-----END CERTIFICATE-----\\n");
const line = ${JSON.stringify(JSON.stringify(JOURNAL_ROW) + "\n")};
fs.writeFileSync(process.env.TAE_EGRESS_LOG, line, { flag: "wx" });
let sealed = false;
http.createServer((request, response) => {
  if (request.headers["x-tae-egress-control"] !== process.env.TAE_EGRESS_CONTROL_TOKEN) { response.writeHead(403); return response.end(); }
  if (request.url.endsWith("/seal")) sealed = true;
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ sealed, activeFlows: 0, rowCount: 1, journalBytes: Buffer.byteLength(line),
    maxRows: 10000, maxJournalBytes: 15 * 1024 * 1024, maxPathBytes: 4096, truncated: false,
    journalDigest: "sha256:" + crypto.createHash("sha256").update(line).digest("hex"), policyFingerprint: null }));
}).listen(port, "127.0.0.1");
`);
  await chmod(path, 0o755);
  return path;
}

async function pod(t) {
  const root = await mkdtemp(join(tmpdir(), "hurdle-runner-guardian-"));
  // The launcher stops before its directories are removed.
  const stop = new AbortController();
  let launcher = null;
  t.after(async () => {
    stop.abort();
    await launcher;
    await rm(root, { recursive: true, force: true });
  });
  const dirs = {
    linkDir: join(root, "guardian-link"),
    guardianDir: join(root, "run", "guardian"),
    handoffDir: join(root, "composer-handoff"),
    workRoot: join(root, "guardian-tmp"),
  };
  await Promise.all(Object.values(dirs).map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(join(dirs.handoffDir, "handoff.json"), JSON.stringify({
    token: "ccs-gateway-token", proxy: { address: "127.0.0.1", port: 15721 },
  }));
  const mitmdump = await fakeMitmdump(root);
  const launch = (options = {}) => {
    launcher = runGuardianLauncher({ ...dirs, mitmdump, pollMs: 20, signal: stop.signal, ...options });
  };
  return { root, ...dirs, mitmdump, launch };
}

const capture = { mode: "network-egress-metadata-v1", protocols: ["http", "https", "wss"], routes: [{ host: "api.example.com", selectedFields: ["x-request-id"] }] };
const prepareInput = {
  capture,
  credentialBindings: [{ environmentName: "KEY", delivery: { kind: "captured-http-header", hosts: ["api.example.com"], headerNames: ["authorization"] } }],
  credentialValues: { KEY: "task-key" },
  surrogates: { KEY: "task-surrogate" },
  profile: "external-guardian-http-metadata-v1",
  // In the runner the launch plan's CODEX_API_KEY is a placeholder; Composer's
  // gateway token is the value the Guardian sends.
  agentCredentials: [{ environmentName: "CODEX_API_KEY", value: "runner-placeholder", surrogate: "agent-surrogate", hosts: ["api.openai.com"], headerNames: ["authorization"] }],
  maxLifetimeMs: 60 * 60_000,
};

test("the runner Guardian is a separate process the controller reaches over loopback and seals", async (t) => {
  const dirs = await pod(t);
  dirs.launch({ tokenCeiling: 500_000 });
  const controller = createRunnerGuardianController({ linkDir: dirs.linkDir, guardianDir: dirs.guardianDir, pollMs: 20 });

  const session = await controller.prepare(prepareInput);
  const [policyFile] = await readdir(dirs.linkDir);
  assert.equal((await stat(join(dirs.linkDir, policyFile))).mode & 0o777, 0o600, "the per-run secret is owner-only");
  const policyText = await readFile(join(dirs.linkDir, policyFile), "utf8");
  assert.doesNotMatch(policyText, /ccs-gateway-token|runner-placeholder/, "the controller never holds the gateway token");
  assert.match(session.caCertificate, /BEGIN CERTIFICATE/);

  const recordDir = join(dirs.guardianDir, session.id);
  const { env, confdir } = JSON.parse(await readFile(join(recordDir, "env.json"), "utf8"));
  assert.deepEqual(JSON.parse(env.TAE_EGRESS_SUBSTITUTIONS), [
    { surrogate: "task-surrogate", value: "task-key", hosts: ["api.example.com"], headerNames: ["authorization"] },
    { surrogate: "agent-surrogate", value: "ccs-gateway-token", hosts: ["api.openai.com"], headerNames: ["authorization"] },
  ]);
  assert.deepEqual(JSON.parse(env.TAE_EGRESS_UPSTREAMS), { "api.openai.com": "http://127.0.0.1:15721/codex" });
  assert.deepEqual(JSON.parse(env.TAE_EGRESS_PASSTHROUGH_HOSTS), ["api.openai.com"]);
  assert.equal(env.TAE_EGRESS_TOKEN_CEILING, "500000");
  assert.equal(env.TAE_EGRESS_USAGE_LOG, join(recordDir, "model-usage.jsonl"));
  assert.equal(env.TAE_EGRESS_LOG, join(recordDir, "requests.jsonl"));
  assert.equal(env.TAE_EGRESS_MAX_LIFETIME_S, String(70 * 60));
  assert.equal(env.TAE_EGRESS_EXIT_WITH_CONTROLLER, undefined, "the controller is not this process's parent");
  assert.ok(confdir.startsWith(dirs.workRoot), "the CA key stays off the run volume");

  let attached;
  const workload = {
    async attachEgress(options) { attached = options; },
    assertEgressHealthy() {},
  };
  await controller.attach({ workload, session });
  assert.deepEqual(attached.hosts, ["api.example.com"]);
  const upstream = attached.openUpstream();
  await new Promise((resolve, reject) => { upstream.once("connect", resolve); upstream.once("error", reject); });
  upstream.destroy();
  assert.equal(session.workloadEnvironment.GIT_SSL_CAINFO, "/tmp/tae-egress/ca-bundle.pem");

  const sealed = await controller.seal({ session });
  assert.equal(sealed.provenance.producer, "runner-pod-guardian");
  assert.deepEqual(sealed.requests, [JOURNAL_ROW]);

  await controller.close(session);
  assert.equal(existsSync(join(dirs.linkDir, policyFile)), false, "closing removes the per-run secret");
  // The launcher stops the proxy once its policy is gone; the records stay.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && await new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: session.port });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  })) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(Date.now() < deadline, "the proxy stops after close");
  assert.ok(existsSync(join(recordDir, "requests.jsonl")));
  assert.equal(existsSync(confdir), false, "the CA key is removed with the proxy");
});

test("a Guardian start failure reaches the controller instead of a timeout", async (t) => {
  const dirs = await pod(t);
  await rm(join(dirs.handoffDir, "handoff.json"));
  await writeFile(join(dirs.handoffDir, "handoff.json"), "{}");
  dirs.launch();
  const controller = createRunnerGuardianController({ linkDir: dirs.linkDir, guardianDir: dirs.guardianDir, pollMs: 20 });
  await assert.rejects(controller.prepare(prepareInput), /Guardian did not start: Composer handoff is invalid/);
});

test("the runner Guardian routes only model hosts Composer serves", () => {
  const base = {
    policy: { controlToken: "c", hosts: [], selectedResponseHeaders: {}, exchangeFacts: null, blockedRequests: [], substitutions: [], maxLifetimeMs: 1000,
      agentCredentials: [{ surrogate: "s", hosts: ["api.anthropic.com"], headerNames: ["authorization"] }] },
    handoff: { token: "t", proxy: { address: "127.0.0.1", port: 15721 } },
    workDir: "/w", recordDir: "/r",
  };
  assert.throws(() => guardianProcessEnvironment(base), /api\.anthropic\.com/);
  const noAgent = guardianProcessEnvironment({ ...base, policy: { ...base.policy, agentCredentials: [] }, handoff: null, tokenCeiling: 10 });
  assert.equal(noAgent.TAE_EGRESS_UPSTREAMS, undefined);
  assert.equal(noAgent.TAE_EGRESS_TOKEN_CEILING, undefined, "a ceiling needs a model route");
  assert.equal(noAgent.TAE_EGRESS_USAGE_LOG, "/r/model-usage.jsonl");
});

test("the runner Guardian refuses to capture a model host, so the gateway token never leaves for it", () => {
  const input = {
    policy: { controlToken: "c", hosts: ["api.openai.com"], selectedResponseHeaders: {}, exchangeFacts: null, blockedRequests: [], substitutions: [], maxLifetimeMs: 1000,
      agentCredentials: [{ surrogate: "s", hosts: ["api.openai.com"], headerNames: ["authorization"] }] },
    handoff: { token: "gateway-token", proxy: { address: "127.0.0.1", port: 15721 } },
    workDir: "/w", recordDir: "/r",
  };
  assert.throws(() => guardianProcessEnvironment(input), /cannot capture api\.openai\.com/);
});
