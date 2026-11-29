import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { checkAgentReadiness as checkReadiness } from "./agent-readiness.mjs";
import { createKubernetesExecutionEnvironment as createKubernetes } from "./execution-environments/kubernetes.mjs";
import { createRunnerGuardianController } from "./execution-environments/runner-guardian.mjs";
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
  const config = JSON.parse(await readFile(path, "utf8"));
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
  return config;
}

export const recordDir = (config, container) => join(config.runVolume, container);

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
  checkAgentReadiness = checkReadiness,
  composerReadyTimeoutMs = 10 * 60_000,
  pollMs = 500,
  pod = hostname(),
} = {}) {
  const records = recordDir(config, "controller");
  await mkdir(records, { recursive: true });
  // A restarted container shares the pod name, so its earlier records would
  // pass the pod check: this start clears them first.
  await Promise.all(["exit.json", "platform-stop.json"].map((name) => rm(join(records, name), { force: true })));
  let exitCode = 1;
  try {
    exitCode = await runHurdle(config, records, {
      env, io, createFrameworkCli, createKubernetesExecutionEnvironment, checkAgentReadiness, composerReadyTimeoutMs, pollMs, pod,
    });
    return exitCode;
  } finally {
    await writeJson(join(records, "exit.json"), { pod, exitCode });
  }
}

async function runHurdle(config, records, {
  env, io, createFrameworkCli, createKubernetesExecutionEnvironment, checkAgentReadiness, composerReadyTimeoutMs, pollMs, pod,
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
  const guardian = composerGuardedGuardian(
    createRunnerGuardianController({ linkDir: config.linkDir, guardianDir: recordDir(config, "guardian") }),
    config,
    pod,
  );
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
