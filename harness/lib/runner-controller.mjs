import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { checkAgentReadiness as checkReadiness } from "./agent-readiness.mjs";
import { createKubernetesExecutionEnvironment as createKubernetes } from "./execution-environments/kubernetes.mjs";
import { createRunnerGuardianController } from "./execution-environments/runner-guardian.mjs";
import { clearExports, CONTROLLER_EXPORTS, exportRunRecords } from "./runner-export.mjs";
import { assertRunnerCluster, writeRunnerKubeconfig } from "./runner-pod.mjs";

// The runner pod's controller container (docs/runner-pod.md). It runs Hurdle
// with the pod's projected ServiceAccount token, the runner Guardian and the
// engine bridge. It never holds a provider key or Composer's gateway token:
// both credentials it hands Hurdle are stand-ins.

export const RUNNER_TOKEN_ENV = "HURDLE_RUNNER_KUBERNETES_TOKEN";
// Hurdle requires a nonblank token variable; the environment reads the token
// file instead, so this value is never sent.
const TOKEN_STAND_IN = "runner-pod-token-file";
// The Agent's credential; the Guardian replaces it with the gateway token.
const AGENT_KEY_STAND_IN = "runner-pod-composer-gateway";
const ABSOLUTE_PATHS = ["runVolume", "linkDir", "handoffDir", "kubeconfigPath"];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One file every container reads; each writes its records to its own
// subdirectory of runVolume.
export async function readRunnerConfig(path) {
  if (!path) throw new TypeError("no runner config: pass its path or set HURDLE_RUNNER_CONFIG");
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(`cannot read the runner config ${path}: ${error.code ?? error.message}`);
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw new TypeError(`the runner config ${path} is not JSON`);
  }
  if (config?.schemaVersion !== 1) throw new TypeError("runner config schemaVersion must be 1");
  for (const name of ABSOLUTE_PATHS) {
    if (typeof config[name] !== "string" || !isAbsolute(config[name])) {
      throw new TypeError(`runner config ${name} must be an absolute path`);
    }
  }
  // The controller adds the generated Runtime Profile itself.
  const argv = Array.isArray(config.hurdle?.argv) ? config.hurdle.argv : [];
  if (argv.some((arg) => arg === "--runtime" || String(arg).startsWith("--runtime="))) {
    throw new TypeError("runner config hurdle.argv must not name --runtime");
  }
  // One agent kind per pod: the evaluator reads transcript.jsonl as that
  // agent's, and a Suite with several runners runs each without --agent.
  const agents = argv.flatMap((arg, index) => (arg === "--agent" ? [argv[index + 1]] : []));
  if (agents.length !== 1 || typeof agents[0] !== "string" || agents[0].startsWith("-")) {
    throw new TypeError("runner config hurdle.argv must name one --agent");
  }
  return config;
}

// For the container entrypoints: a bad config is one stderr line and exit 1,
// not a stack trace.
export async function readRunnerConfigOrExit(path) {
  try {
    return await readRunnerConfig(path);
  } catch (error) {
    process.stderr.write(`hurdle-runner [runner.config] ${error.message}\n`);
    process.exit(1);
  }
}

export const recordDir = (config, container) => join(config.runVolume, container);
// The run's records for the evaluator (docs/runner-pod.md, "Run records").
export const exportDir = (config) => recordDir(config, "hurdle");

// Every record names the pod that wrote it (the containers share the pod's
// hostname), so a record left on a reused run volume by another Job is ignored.
async function readRecord(file, pod) {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    return value?.pod === pod ? value : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function writeJson(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

// Readiness without a provider call: the Agent's key is a stand-in, so only
// Composer, which holds the real key, can check it. The Guardian is the
// guardian container's, not a host install.
function runnerReadiness(check) {
  const fetch = async (url, init) => {
    if (url === "https://api.openai.com/v1/models" && init?.headers?.authorization === `Bearer ${AGENT_KEY_STAND_IN}`) {
      return new Response(null, { status: 200 });
    }
    throw new Error("the runner controller makes no provider calls");
  };
  return async (input) => {
    const readiness = await check(input, { fetch, findHostGuardian: () => true });
    const checks = readiness.checks.map((value) => {
      // agent-readiness.mjs words this `${provider} · ${name} verified.`; the
      // "runner readiness" test pins the wording against the real check.
      if (value.code === "auth.verified" && value.message.startsWith("OpenAI · CODEX_API_KEY")) {
        return { status: "skip", code: "runner.composer-gateway", message: "Codex · the Composer container holds the provider key; its gateway checks it on the first model call." };
      }
      if (value.code === "runtime.host-guardian") {
        return { status: "pass", code: "runner.guardian", message: "Egress Guardian runs in the runner pod's guardian container." };
      }
      return value;
    });
    return { ok: checks.every((value) => value.status !== "fail"), checks };
  };
}

const platformStop = (message) => Object.assign(new Error(message), { code: "environment.platform-stopped" });

// The composer container writes `exited.json` when its sidecar dies; from then
// on no run can reach a model, so a new sandbox is a platform stop.
function composerGuardedGuardian(guardian, config, pod) {
  const exited = join(recordDir(config, "composer"), "exited.json");
  return Object.freeze({
    ...guardian,
    async prepare(input) {
      if (await readRecord(exited, pod)) {
        throw platformStop("the runner pod's Composer container exited; the platform stopped this run, not the Agent");
      }
      return guardian.prepare(input);
    },
  });
}

// The guardian and composer containers run until the controller's exit record
// appears, so the Job completes when Hurdle does.
export async function stopOnControllerExit(config, controller, { pollMs = 1000, pod = hostname() } = {}) {
  const exit = join(recordDir(config, "controller"), "exit.json");
  while (!controller.signal.aborted) {
    if (await readRecord(exit, pod)) return controller.abort();
    await delay(pollMs);
  }
}

// Fails as soon as the composer container records that its start failed.
async function waitForComposer(config, timeoutMs, pollMs, pod) {
  const ready = join(recordDir(config, "composer"), "ready.json");
  const exited = join(recordDir(config, "composer"), "exited.json");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const failed = await readRecord(exited, pod);
    if (failed) throw platformStop(`Composer did not start: ${failed.reason ?? "unknown"}`);
    const value = await readRecord(ready, pod);
    if (value) return value;
    if (Date.now() >= deadline) throw new Error("Composer did not become ready");
    await delay(pollMs);
  }
}

export async function runRunnerController(config, {
  env = process.env,
  io = { cwd: process.cwd(), stdout: process.stdout, stderr: process.stderr },
  createFrameworkCli,
  createKubernetesExecutionEnvironment = createKubernetes,
  createRunnerGuardian = createRunnerGuardianController,
  checkAgentReadiness = checkReadiness,
  composerReadyTimeoutMs = 10 * 60_000,
  pollMs = 500,
  pod = hostname(),
} = {}) {
  const records = recordDir(config, "controller");
  await mkdir(records, { recursive: true });
  // A restarted container shares the pod name, so its earlier records would
  // pass the pod check: this start clears them first. The exports carry no pod
  // name, so they are cleared too.
  await Promise.all(["exit.json", "platform-stop.json"].map((name) => rm(join(records, name), { force: true })));
  await clearExports(exportDir(config), CONTROLLER_EXPORTS);
  const since = Date.now();
  // The projected token rotates during a run, so the token at start and the
  // token at export are both redacted. An unreadable token is kept as its error.
  const startToken = await readServiceAccountToken(config).catch((error) => error);
  const run = { started: false, sessions: [] };
  let exitCode = 1;
  try {
    exitCode = await runHurdle(config, records, run, {
      env, io, createFrameworkCli, createKubernetesExecutionEnvironment, createRunnerGuardian, checkAgentReadiness, composerReadyTimeoutMs, pollMs, pod,
    });
    return exitCode;
  } finally {
    // Before the exit record, which stops the other containers. A failed
    // export is recorded in the exit record, which is still written.
    let exportError;
    if (run.started) {
      try {
        await exportControllerRecords(config, records, run, since, startToken);
      } catch (error) {
        // fs and export errors name paths and codes, never a record's content.
        exportError = error.message;
        io.stderr?.write(`hurdle-runner [runner.export-failed] ${exportError}\n`);
      }
    }
    await writeJson(join(records, "exit.json"), { pod, exitCode, ...(exportError ? { exportError } : {}) });
  }
}

async function readServiceAccountToken(config) {
  let token;
  try {
    token = (await readFile(config.cluster.tokenFile, "utf8")).trim();
  } catch (error) {
    throw new Error(`the ServiceAccount token could not be read (${error.code ?? "error"}), so the records cannot be redacted`);
  }
  if (!token) throw new Error("the ServiceAccount token is empty, so the records cannot be redacted");
  return token;
}

// Fails closed: without every secret the controller holds, nothing is exported.
async function exportControllerRecords(config, records, run, since, startToken) {
  // The secrets the controller holds: its ServiceAccount token and each
  // Guardian session's control token. The credentials it hands Hurdle are
  // stand-ins.
  if (startToken instanceof Error) throw startToken;
  const exportToken = await readServiceAccountToken(config);
  await exportRunRecords({
    resultsRoot: join(records, "results"),
    guardianDir: recordDir(config, "guardian"),
    sessionIds: run.sessions.map(({ id }) => id),
    since,
    dir: exportDir(config),
    secrets: [startToken, exportToken, ...run.sessions.map(({ controlToken }) => controlToken)],
  });
}

async function runHurdle(config, records, run, {
  env, io, createFrameworkCli, createKubernetesExecutionEnvironment, createRunnerGuardian, checkAgentReadiness, composerReadyTimeoutMs, pollMs, pod,
}) {
  try {
    assertRunnerCluster(config.row, config.cluster?.name);
  } catch (error) {
    if (error.code !== "environment.platform-stopped") throw error;
    await writeJson(join(records, "platform-stop.json"), { code: error.code, message: error.message });
    io.stderr?.write(`hurdle-runner [${error.code}] ${error.message}\n`);
    return 1;
  }
  await mkdir(dirname(config.kubeconfigPath), { recursive: true });
  await writeRunnerKubeconfig(config.kubeconfigPath, config.cluster);
  await waitForComposer(config, composerReadyTimeoutMs, pollMs, pod);

  const runtimePath = join(records, "runtime.json");
  await writeJson(runtimePath, {
    schemaVersion: 1,
    // Sandboxes are created with the in-cluster CA the kubeconfig names.
    environment: { kind: "kubernetes", tokenEnv: RUNNER_TOKEN_ENV, settings: { caFile: config.cluster.caFile, ...config.sandbox } },
    resultStore: { kind: "local", root: join(records, "results") },
  });
  const base = Object.fromEntries(["PATH", "HOME"].filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));
  const runnerGuardian = createRunnerGuardian({ linkDir: config.linkDir, guardianDir: recordDir(config, "guardian") });
  const guardian = composerGuardedGuardian(Object.freeze({
    ...runnerGuardian,
    // Each session, in start order, for the usage export.
    async prepare(input) {
      const session = await runnerGuardian.prepare(input);
      run.sessions.push({ id: session.id, controlToken: session.controlToken });
      return session;
    },
  }), config, pod);
  run.started = true;
  const cli = createFrameworkCli({
    env: { ...base, [RUNNER_TOKEN_ENV]: TOKEN_STAND_IN, CODEX_API_KEY: AGENT_KEY_STAND_IN },
    environmentSource: "runner pod",
    checkAgentReadiness: runnerReadiness(checkAgentReadiness),
    createKubernetesExecutionEnvironment: ({ settings, progressObserver }) => createKubernetesExecutionEnvironment({
      tokenFile: config.cluster.tokenFile,
      settings,
      progressObserver,
      guardian,
      engineBridge: { ...config.engineBridge, env: { ...base, KUBECONFIG: config.kubeconfigPath } },
    }),
  });
  return cli.main([...config.hurdle.argv, "--runtime", runtimePath], { ...io, cwd: config.hurdle.cwd });
}
