import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import net from "node:net";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  asset,
  capturePolicy,
  drainSealedGuardian,
  guardianSubstitutions,
  MAX_CAPTURE_BYTES,
  MAX_CAPTURE_ROWS,
  sealedJournalCollection,
} from "./guardian.mjs";
import {
  controlState,
  DEFAULT_LIFETIME_MS,
  freeLoopbackPort,
  LIFETIME_GRACE_MS,
  readCaCertificate,
  stopLocalProcess,
  waitForLocalPort,
  workloadEnvironment,
} from "./together-guardian.mjs";

// The runner pod's Guardian (docs/runner-pod.md). The controller and the
// Guardian are separate containers: the controller writes each run's policy
// into `guardian-link`, an emptyDir only the two share, and reaches the proxy
// on the pod's loopback with the per-run control token in that policy. The
// Guardian container adds Composer's gateway token, which the controller never
// holds, and writes its records to its own run-volume subdirectory.

const PRODUCER = "runner-pod-guardian";
const POLICY_FILE = /^([0-9a-f]{32})\.policy\.json$/;
const READY_FILE = "ready.json";
// Model hosts Composer's loopback proxy serves, and the route for each.
const COMPOSER_ROUTES = Object.freeze({ "api.openai.com": "/codex" });

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Written to a sibling then renamed, so the other container never reads a
// partial file.
async function writeAtomic(file, value) {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, file);
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function createRunnerGuardianController({ linkDir, guardianDir, readyTimeoutMs = 60_000, pollMs = 100 } = {}) {
  if (typeof linkDir !== "string" || typeof guardianDir !== "string") {
    throw new TypeError("the runner Guardian needs linkDir and guardianDir");
  }
  return Object.freeze({
    async prepare({
      capture, credentialBindings, credentialValues, surrogates, profile, signal,
      agentCredentials = [], maxLifetimeMs = DEFAULT_LIFETIME_MS,
    }) {
      if (profile !== "external-guardian-http-metadata-v1") {
        throw new TypeError("unsupported external Guardian capture profile");
      }
      const { hosts, selectedResponseHeaders, exchangeFacts, blockedRequests } = capturePolicy(capture);
      // Validates every swap; the Agent's values here are placeholders, which
      // the Guardian replaces with Composer's gateway token.
      const { substitutions } = guardianSubstitutions({
        credentialBindings, credentialValues, surrogates, agentCredentials, captureHosts: hosts,
      });
      const session = {
        id: randomBytes(16).toString("hex"),
        controlToken: randomBytes(32).toString("base64url"),
        hosts,
        policyFingerprint: exchangeFacts?.policyFingerprint ?? null,
        port: null,
        caCertificate: null,
        workload: null,
        workloadEnvironment: {},
      };
      session.policyPath = join(linkDir, `${session.id}.policy.json`);
      session.recordDir = join(guardianDir, session.id);
      await writeAtomic(session.policyPath, {
        controlToken: session.controlToken,
        hosts,
        selectedResponseHeaders,
        exchangeFacts,
        blockedRequests,
        substitutions: substitutions.slice(0, substitutions.length - agentCredentials.length),
        agentCredentials: agentCredentials.map(({ surrogate, hosts: agentHosts, headerNames }) => ({
          surrogate, hosts: [...agentHosts], headerNames: [...headerNames],
        })),
        maxLifetimeMs,
      });
      try {
        const deadline = Date.now() + readyTimeoutMs;
        let ready = null;
        while (!ready) {
          if (signal?.aborted) throw Object.assign(new Error("cancelled"), { name: "AbortError" });
          ready = await readJson(join(session.recordDir, READY_FILE));
          if (!ready) {
            if (Date.now() >= deadline) throw new Error("the runner Guardian did not start");
            await delay(pollMs);
          }
        }
        if (typeof ready.error === "string") throw new Error(`Guardian did not start: ${ready.error}`);
        if (!Number.isSafeInteger(ready.port) || ready.port < 1 || ready.port > 65535
          || typeof ready.caCertificate !== "string" || !ready.caCertificate.includes("BEGIN CERTIFICATE")
          || ready.caCertificate.includes("PRIVATE KEY")) {
          throw new Error("the runner Guardian reported an invalid start");
        }
        session.port = ready.port;
        session.caCertificate = ready.caCertificate;
        return session;
      } catch (error) {
        await rm(session.policyPath, { force: true }).catch(() => {});
        throw error;
      }
    },
    async attach({ workload, session, signal }) {
      if (typeof workload.attachEgress !== "function") {
        throw new TypeError("the runner Guardian needs a socket workload");
      }
      session.workload = workload;
      await workload.attachEgress({
        hosts: session.hosts,
        openUpstream: () => net.connect({ host: "127.0.0.1", port: session.port }),
        signal,
      });
      session.workloadEnvironment = workloadEnvironment(session.hosts);
    },
    async seal({ session }) {
      session.workload?.assertEgressHealthy?.();
      const state = await drainSealedGuardian(
        (action) => controlState(session.port, session.controlToken, action),
        { policyFingerprint: session.policyFingerprint },
      );
      // Sealed: the proxy appends no more rows, so the size is final.
      const journalPath = join(session.recordDir, "requests.jsonl");
      const info = await stat(journalPath);
      if (info.size !== state.journalBytes || info.size > MAX_CAPTURE_BYTES) {
        throw new Error("Guardian journal exceeded its sealed byte bound");
      }
      return sealedJournalCollection(state, await readFile(journalPath), PRODUCER);
    },
    // Removing the policy tells the Guardian container to stop this run's proxy.
    async close(session) {
      if (session) await rm(session.policyPath, { force: true });
    },
  });
}

function validHandoff(handoff) {
  return typeof handoff?.token === "string" && handoff.token.length > 0
    && isIP(handoff.proxy?.address ?? "") !== 0
    && Number.isSafeInteger(handoff.proxy?.port) && handoff.proxy.port >= 1 && handoff.proxy.port <= 65535;
}

// The proxy's environment for one run. Only this container holds the gateway
// token: it is the value of each Agent credential swap, and Composer's
// loopback proxy is the only upstream of the Agent's model hosts.
export function guardianProcessEnvironment({ policy, handoff, workDir, recordDir, tokenCeiling = null }) {
  const agentCredentials = policy.agentCredentials ?? [];
  if (agentCredentials.length > 0 && !validHandoff(handoff)) throw new Error("Composer handoff is invalid");
  const captureHosts = new Set(policy.hosts);
  const modelHosts = [...new Set(agentCredentials.flatMap(({ hosts }) => hosts))];
  for (const host of modelHosts) {
    // A captured host keeps its capture route to the real host, so the gateway
    // token swapped in there would leave the pod.
    if (captureHosts.has(host)) throw new Error(`the runner Guardian cannot capture ${host}, an Agent model host`);
    if (!Object.hasOwn(COMPOSER_ROUTES, host)) throw new Error(`the runner Guardian has no Composer route for ${host}`);
  }
  const proxyHost = handoff && isIP(handoff.proxy?.address ?? "") === 6 ? `[${handoff.proxy.address}]` : handoff?.proxy?.address;
  const upstreams = Object.fromEntries(modelHosts.map((host) => [
    host, `http://${proxyHost}:${handoff.proxy.port}${COMPOSER_ROUTES[host]}`,
  ]));
  const substitutions = [
    ...policy.substitutions,
    ...agentCredentials.map(({ surrogate, hosts, headerNames }) => ({ surrogate, value: handoff.token, hosts, headerNames })),
  ];
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: workDir,
    TMPDIR: workDir,
    LANG: "C.UTF-8",
    TAE_EGRESS_LOG: join(recordDir, "requests.jsonl"),
    TAE_EGRESS_USAGE_LOG: join(recordDir, "model-usage.jsonl"),
    TAE_EGRESS_CONTROL_TOKEN: policy.controlToken,
    TAE_EGRESS_CAPTURE_HOSTS: JSON.stringify(policy.hosts),
    TAE_EGRESS_PASSTHROUGH_HOSTS: JSON.stringify(modelHosts),
    TAE_EGRESS_SELECTED_RESPONSE_HEADERS: JSON.stringify(policy.selectedResponseHeaders),
    TAE_EGRESS_EXCHANGE_FACTS: JSON.stringify(policy.exchangeFacts),
    TAE_EGRESS_BLOCKED_REQUESTS: JSON.stringify(policy.blockedRequests),
    TAE_EGRESS_SUBSTITUTIONS: JSON.stringify(substitutions),
    TAE_EGRESS_MAX_ROWS: String(MAX_CAPTURE_ROWS),
    TAE_EGRESS_MAX_BYTES: String(MAX_CAPTURE_BYTES),
    TAE_EGRESS_INTERCEPT_ALL: "1",
    // Not this controller's child: the lifetime is its only self-stop.
    TAE_EGRESS_MAX_LIFETIME_S: String(Math.ceil((policy.maxLifetimeMs + LIFETIME_GRACE_MS) / 1000)),
    ...(modelHosts.length > 0 ? { TAE_EGRESS_UPSTREAMS: JSON.stringify(upstreams) } : {}),
    // The Guardian refuses a ceiling without a model route.
    ...(modelHosts.length > 0 && tokenCeiling !== null ? { TAE_EGRESS_TOKEN_CEILING: String(tokenCeiling) } : {}),
  };
}

async function startRun({ id, policyPath, mitmdump, handoffDir, workRoot, guardianDir, tokenCeiling, spawnProcess }) {
  const recordDir = join(guardianDir, id);
  const workDir = join(workRoot, id);
  const run = { workDir, proxy: null };
  await mkdir(recordDir, { recursive: true, mode: 0o700 });
  try {
    const policy = await readJson(policyPath);
    if (!policy) return run;
    const handoff = policy.agentCredentials?.length ? await readJson(join(handoffDir, "handoff.json")) : null;
    const env = guardianProcessEnvironment({ policy, handoff, workDir, recordDir, tokenCeiling });
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const port = await freeLoopbackPort();
    const confdir = join(workDir, "mitmproxy");
    run.proxy = spawnProcess(mitmdump, [
      "-q", "-s", asset("generic_guardian.py"),
      "--listen-host", "127.0.0.1", "--listen-port", String(port),
      "--set", "upstream_cert=false",
      "--set", `confdir=${confdir}`,
    ], { stdio: ["ignore", "ignore", "ignore"], env });
    run.proxy.once("error", () => {});
    await waitForLocalPort(port, run.proxy);
    const caCertificate = await readCaCertificate(join(confdir, "mitmproxy-ca-cert.pem"));
    await writeAtomic(join(recordDir, READY_FILE), { port, caCertificate });
  } catch (error) {
    await writeAtomic(join(recordDir, READY_FILE), { error: error.message });
    await stopRun(run);
  }
  return run;
}

async function stopRun(run) {
  await stopLocalProcess(run.proxy).catch(() => {});
  await rm(run.workDir, { recursive: true, force: true }).catch(() => {});
}

// The guardian container's entrypoint loop: one proxy for each run policy in
// `linkDir`, stopped when the controller removes it or this container stops.
export async function runGuardianLauncher({
  linkDir, guardianDir, handoffDir, workRoot, mitmdump,
  tokenCeiling = null, pollMs = 200, signal, spawnProcess = spawn,
}) {
  const runs = new Map();
  try {
    while (!signal?.aborted) {
      const present = new Set();
      for (const name of await readdir(linkDir)) {
        const id = POLICY_FILE.exec(name)?.[1];
        if (!id) continue;
        present.add(id);
        if (!runs.has(id)) {
          runs.set(id, startRun({
            id, policyPath: join(linkDir, name), mitmdump, handoffDir, workRoot, guardianDir, tokenCeiling, spawnProcess,
          }));
        }
      }
      for (const [id, run] of runs) {
        if (!present.has(id)) {
          runs.delete(id);
          await stopRun(await run);
        }
      }
      await delay(pollMs);
    }
  } finally {
    await Promise.all([...runs.values()].map(async (run) => stopRun(await run)));
  }
}
