import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { checkAgentReadiness } from "../lib/agent-readiness.mjs";
import { readRunnerConfig, runRunnerController, RUNNER_TOKEN_ENV, stopOnControllerExit } from "../lib/runner-controller.mjs";

const IMAGE = `registry.example.com/hurdle-sandbox@sha256:${"0".repeat(64)}`;

async function runnerPod(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), "hurdle-runner-controller-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runVolume = join(root, "run");
  for (const dir of ["controller", "guardian", "composer"]) await mkdir(join(runVolume, dir), { recursive: true });
  await writeFile(join(runVolume, "composer", "ready.json"), JSON.stringify({ pod: hostname(), version: "3.16.7", schemaVersion: 32 }));
  const config = {
    schemaVersion: 1,
    runVolume,
    linkDir: join(root, "guardian-link"),
    handoffDir: join(root, "composer-handoff"),
    kubeconfigPath: join(root, "kube", "config"),
    row: { chip: "mi300x", cluster: "mem1" },
    cluster: {
      name: "mem1",
      apiServer: "https://kubernetes.default.svc",
      caFile: "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
      tokenFile: join(root, "token"),
      namespaces: ["supercompiler"],
      defaultNamespace: "supercompiler",
    },
    sandbox: { apiServer: "https://kubernetes.default.svc", namespace: "hurdle", image: IMAGE, nodeSelector: { workload: "app" } },
    hurdle: { cwd: join(root, "project"), argv: ["run", "evals/loop.suite.mjs", "--agent", "codex"] },
    engineBridge: {
      profile: "loop",
      command: ["kubectl", "exec", "-i", "-n", "supercompiler", "nexus-compiler", "--", "python3", "-m", "nexus_compiler"],
      pins: { root: "/runs/r1", engineId: "e1" },
      budgetHours: 2,
    },
    guardian: { mitmdump: "/opt/guardian/bin/mitmdump", workRoot: join(root, "guardian-tmp"), tokenCeiling: 1_000_000 },
    composer: { binary: "/opt/nexus-composer/nexus-composer", home: join(root, "composer-home"), keyFile: "/secrets/provider/key", endpoint: "https://models.example.com/v1", models: [{ exposedModel: "gpt-5", upstreamModel: "gpt-5" }] },
    ...overrides,
  };
  await mkdir(join(root, "kube"));
  const configPath = join(root, "runner.json");
  await writeFile(configPath, JSON.stringify(config));
  return { root, config, configPath };
}

function fakeCli() {
  const calls = [];
  return {
    calls,
    createFrameworkCli(overrides) {
      return { async main(argv, io) { calls.push({ overrides, argv, io }); return 0; } };
    },
  };
}

test("the run config is one file every container reads", async (t) => {
  const { config, configPath } = await runnerPod(t);
  assert.deepEqual(await readRunnerConfig(configPath), config);
  await writeFile(configPath, JSON.stringify({ ...config, schemaVersion: 2 }));
  await assert.rejects(readRunnerConfig(configPath), /schemaVersion/);
  await writeFile(configPath, JSON.stringify({ ...config, runVolume: "relative" }));
  await assert.rejects(readRunnerConfig(configPath), /runVolume/);
  await writeFile(configPath, JSON.stringify({ ...config, hurdle: { ...config.hurdle, argv: [...config.hurdle.argv, "--runtime", "/elsewhere.json"] } }));
  await assert.rejects(readRunnerConfig(configPath), /--runtime/);
});

test("the controller runs Hurdle with the pod's token file, the runner Guardian and the engine bridge", async (t) => {
  const { config } = await runnerPod(t);
  const cli = fakeCli();
  const environments = [];
  const exitCode = await runRunnerController(config, {
    env: { PATH: "/usr/bin", HOME: "/home/runner", CODEX_API_KEY: "sk-must-not-pass" },
    createFrameworkCli: cli.createFrameworkCli,
    createKubernetesExecutionEnvironment: (options) => { environments.push(options); return { id: "kubernetes" }; },
    io: { cwd: "/ignored", stdout: process.stdout, stderr: process.stderr },
  });
  assert.equal(exitCode, 0);

  // The kubeconfig bench.py's controller_argv runs kubectl with.
  const kubeconfig = JSON.parse(await readFile(config.kubeconfigPath, "utf8"));
  assert.deepEqual(kubeconfig.users, [{ name: "hurdle-runner", user: { tokenFile: config.cluster.tokenFile } }]);
  assert.equal((await stat(config.kubeconfigPath)).mode & 0o777, 0o600);

  // The Runtime Profile is generated; its Result Store is on the run volume.
  const [{ overrides, argv, io }] = cli.calls;
  const runtimePath = join(config.runVolume, "controller", "runtime.json");
  assert.deepEqual(argv, [...config.hurdle.argv, "--runtime", runtimePath]);
  assert.equal(io.cwd, config.hurdle.cwd);
  assert.deepEqual(JSON.parse(await readFile(runtimePath, "utf8")), {
    schemaVersion: 1,
    // Sandboxes are created with the same in-cluster CA the kubeconfig names.
    environment: { kind: "kubernetes", tokenEnv: RUNNER_TOKEN_ENV, settings: { caFile: config.cluster.caFile, ...config.sandbox } },
    resultStore: { kind: "local", root: join(config.runVolume, "controller", "results") },
  });
  // The exit record lets the guardian and composer containers stop, so the Job completes.
  assert.deepEqual(JSON.parse(await readFile(join(config.runVolume, "controller", "exit.json"), "utf8")), { pod: hostname(), exitCode: 0 });

  // The controller's environment holds stand-ins, never a provider key.
  assert.notEqual(overrides.env.CODEX_API_KEY, "sk-must-not-pass");
  assert.ok(overrides.env.CODEX_API_KEY.length > 0);
  assert.ok(overrides.env[RUNNER_TOKEN_ENV].length > 0);

  // The CLI's environment factory ignores the stand-in token for the file.
  const progressObserver = () => {};
  overrides.createKubernetesExecutionEnvironment({ token: overrides.env[RUNNER_TOKEN_ENV], settings: config.sandbox, progressObserver });
  const [options] = environments;
  assert.equal(options.token, undefined);
  assert.equal(options.tokenFile, config.cluster.tokenFile);
  assert.equal(options.settings, config.sandbox);
  assert.equal(options.progressObserver, progressObserver);
  assert.equal(typeof options.guardian.prepare, "function");
  assert.deepEqual(options.engineBridge, {
    ...config.engineBridge,
    env: { PATH: "/usr/bin", HOME: "/home/runner", KUBECONFIG: config.kubeconfigPath },
  });
});

test("an onenexus-alpha row is a platform stop before Hurdle, the kubeconfig or any sandbox", async (t) => {
  const { config } = await runnerPod(t, { row: { chip: "mi350x" } });
  const cli = fakeCli();
  const exitCode = await runRunnerController(config, { env: {}, createFrameworkCli: cli.createFrameworkCli });
  assert.equal(exitCode, 1);
  assert.equal(cli.calls.length, 0);
  assert.equal(existsSync(config.kubeconfigPath), false);
  const stopped = JSON.parse(await readFile(join(config.runVolume, "controller", "platform-stop.json"), "utf8"));
  assert.equal(stopped.code, "environment.platform-stopped");
  assert.match(stopped.message, /onenexus-alpha/);
  assert.deepEqual(JSON.parse(await readFile(join(config.runVolume, "controller", "exit.json"), "utf8")), { pod: hostname(), exitCode: 1 });
});

test("a run config that does not name mem1 is a platform stop", async (t) => {
  const { config } = await runnerPod(t, { row: { chip: "mi300x" } });
  const cli = fakeCli();
  assert.equal(await runRunnerController(config, { env: {}, createFrameworkCli: cli.createFrameworkCli }), 1);
  assert.equal(cli.calls.length, 0);
  assert.equal(existsSync(config.kubeconfigPath), false);
});

test("the controller writes its exit record when Hurdle or the start fails", async (t) => {
  const { config } = await runnerPod(t);
  await assert.rejects(runRunnerController(config, {
    env: {},
    createFrameworkCli: () => ({ async main() { throw new Error("boom"); } }),
  }), /boom/);
  assert.deepEqual(JSON.parse(await readFile(join(config.runVolume, "controller", "exit.json"), "utf8")), { pod: hostname(), exitCode: 1 });
});

test("a restarted controller clears its own earlier records before Hurdle starts", async (t) => {
  const { config } = await runnerPod(t);
  const records = join(config.runVolume, "controller");
  // Same pod name: a container restart, which the pod check cannot tell apart.
  await writeFile(join(records, "exit.json"), JSON.stringify({ pod: hostname(), exitCode: 0 }));
  await writeFile(join(records, "platform-stop.json"), JSON.stringify({ code: "environment.platform-stopped", message: "earlier" }));
  const seen = [];
  await runRunnerController(config, {
    env: {},
    createFrameworkCli: () => ({ async main() {
      seen.push(existsSync(join(records, "exit.json")), existsSync(join(records, "platform-stop.json")));
      return 0;
    } }),
  });
  assert.deepEqual(seen, [false, false], "the sidecars would stop on the earlier exit record");
});

test("the sidecar containers stop when the controller's exit record appears", async (t) => {
  const { config } = await runnerPod(t);
  const stop = new AbortController();
  const exit = join(config.runVolume, "controller", "exit.json");
  // A record another pod left on a reused run volume is not this controller's.
  await writeFile(exit, JSON.stringify({ pod: "an-earlier-job-pod", exitCode: 0 }));
  const watching = stopOnControllerExit(config, stop, { pollMs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(stop.signal.aborted, false);
  await writeFile(exit, JSON.stringify({ pod: hostname(), exitCode: 0 }));
  await watching;
  assert.equal(stop.signal.aborted, true);
  // An already-aborted controller ends the watch at once.
  await stopOnControllerExit(config, stop, { pollMs: 10 });
});

test("a Composer that has exited makes new runs a platform stop", async (t) => {
  const { config } = await runnerPod(t);
  const cli = fakeCli();
  const environments = [];
  await runRunnerController(config, {
    env: {},
    createFrameworkCli: cli.createFrameworkCli,
    createKubernetesExecutionEnvironment: (options) => { environments.push(options); return {}; },
  });
  cli.calls[0].overrides.createKubernetesExecutionEnvironment({ settings: config.sandbox });
  await writeFile(join(config.runVolume, "composer", "exited.json"), JSON.stringify({ pod: hostname(), reason: "the Composer sidecar exited" }));
  await assert.rejects(environments[0].guardian.prepare({ profile: "external-guardian-http-metadata-v1" }), (error) => {
    assert.equal(error.code, "environment.platform-stopped");
    assert.match(error.message, /Composer/);
    return true;
  });
});

test("the controller waits for Composer's ready record before starting Hurdle", async (t) => {
  const { config } = await runnerPod(t);
  await rm(join(config.runVolume, "composer", "ready.json"));
  const cli = fakeCli();
  await assert.rejects(
    runRunnerController(config, { env: {}, createFrameworkCli: cli.createFrameworkCli, composerReadyTimeoutMs: 100, pollMs: 10 }),
    /Composer did not become ready/,
  );
  assert.equal(cli.calls.length, 0);
});

test("the controller ignores another pod's records on a reused run volume", async (t) => {
  const { config } = await runnerPod(t);
  const composer = join(config.runVolume, "composer");
  await writeFile(join(composer, "ready.json"), JSON.stringify({ pod: "an-earlier-job-pod", version: "3.16.7", schemaVersion: 32 }));
  await writeFile(join(composer, "exited.json"), JSON.stringify({ pod: "an-earlier-job-pod", reason: "old" }));
  const cli = fakeCli();
  await assert.rejects(
    runRunnerController(config, { env: {}, createFrameworkCli: cli.createFrameworkCli, composerReadyTimeoutMs: 100, pollMs: 10 }),
    /Composer did not become ready/,
  );
  assert.equal(cli.calls.length, 0);
});

test("a Composer start failure stops the controller at once, as a platform stop", async (t) => {
  const { config } = await runnerPod(t);
  const composer = join(config.runVolume, "composer");
  await rm(join(composer, "ready.json"));
  await writeFile(join(composer, "exited.json"), JSON.stringify({ pod: hostname(), reason: "Composer did not initialise: db_version_too_new" }));
  const cli = fakeCli();
  const started = Date.now();
  await assert.rejects(
    runRunnerController(config, { env: {}, createFrameworkCli: cli.createFrameworkCli, composerReadyTimeoutMs: 10_000, pollMs: 10 }),
    (error) => {
      assert.equal(error.code, "environment.platform-stopped");
      assert.match(error.message, /db_version_too_new/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 5_000, "not the ready deadline");
  assert.equal(cli.calls.length, 0);
});

test("runner readiness makes no provider call and says where the key is checked", async (t) => {
  const { config } = await runnerPod(t);
  const cli = fakeCli();
  await runRunnerController(config, { env: {}, createFrameworkCli: cli.createFrameworkCli, checkAgentReadiness });
  const [{ overrides }] = cli.calls;
  const fetched = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => { fetched.push(String(url)); throw new Error("no provider calls"); };
  t.after(() => { globalThis.fetch = original; });
  const readiness = await overrides.checkAgentReadiness({
    agentSelections: [{ adapterId: "codex", requestedModel: null }],
    runtimeProfile: { environment: { kind: "kubernetes", tokenEnv: RUNNER_TOKEN_ENV, settings: config.sandbox }, resultStore: { kind: "local" } },
    runtimeEnv: overrides.env,
    requiredCredentials: [],
    judgeCredentialName: null,
    suite: "evals/loop.suite.mjs",
    cwd: config.hurdle.cwd,
  });
  assert.deepEqual(fetched, []);
  assert.equal(readiness.ok, true);
  const codes = readiness.checks.map(({ code, status }) => `${status}:${code}`);
  assert.ok(codes.includes("skip:runner.composer-gateway"), codes.join(", "));
  assert.ok(codes.includes("pass:runner.guardian"), codes.join(", "));
  assert.equal(codes.some((code) => code.endsWith("auth.verified") || code.endsWith("runtime.host-guardian")), false);
});
