import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { checkAgentReadiness } from "../lib/agent-readiness.mjs";
import { readRunnerConfig, runRunnerController, RUNNER_TOKEN_ENV, stopOnControllerExit } from "../lib/runner-controller.mjs";
import { canonicalRunRecordV3Fixture } from "./helpers/canonical-run-record-v3.mjs";

const execFileAsync = promisify(execFile);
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
    composer: { binary: "/opt/nexus-composer/nexus-composer", home: join(root, "composer-home"), providers: [{ displayName: "Hurdle runner", endpoint: "https://models.example.com/v1", keyFile: "/secrets/provider/key", models: [{ exposedModel: "gpt-5", upstreamModel: "gpt-5" }] }] },
    ...overrides,
  };
  await mkdir(join(root, "kube"));
  await writeFile(config.cluster.tokenFile, "eyJpod-sa-token-default-0123456789\n");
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
  // A pod runs one agent kind: its transcript.jsonl is read as that agent's.
  for (const argv of [["run", "evals/loop.suite.mjs"], ["run", "evals/loop.suite.mjs", "--agent"], ["run", "evals/loop.suite.mjs", "--agent", "codex", "--agent", "claude-code"]]) {
    await writeFile(configPath, JSON.stringify({ ...config, hurdle: { ...config.hurdle, argv } }));
    await assert.rejects(readRunnerConfig(configPath), /one --agent/, argv.join(" "));
  }
});

test("each runner entrypoint reports a missing or unreadable run config in one line and exits 1", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hurdle-runner-entrypoints-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const missing = join(root, "missing.json");
  const notJson = join(root, "not-json.json");
  await writeFile(notJson, "{ not json");
  const bin = new URL("../bin/", import.meta.url);
  // The controller entrypoint shares readRunnerConfigOrExit but loads pg.
  for (const name of ["runner-guardian.mjs", "runner-composer.mjs"]) {
    for (const [args, message] of [
      [[], /no runner config/],
      [[missing], /cannot read the runner config .*missing\.json: ENOENT/],
      [[notJson], /the runner config .*not-json\.json is not JSON/],
    ]) {
      const env = { PATH: process.env.PATH };
      const error = await execFileAsync(process.execPath, [new URL(name, bin).pathname, ...args], { env }).then(() => null, (failure) => failure);
      assert.equal(error?.code, 1, name);
      assert.match(error.stderr, message, name);
      assert.equal(error.stderr.trim().split("\n").length, 1, `${name}: ${error.stderr}`);
    }
  }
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
  // Exports carry no pod name, so an earlier Job's would pass for this run's.
  const exported = join(config.runVolume, "hurdle");
  await mkdir(exported);
  const earlier = ["engine-calls.jsonl", "model-usage.jsonl", "transcript.jsonl"];
  await Promise.all(earlier.map((name) => writeFile(join(exported, name), "{\"earlier\":true}\n")));
  const seen = [];
  await runRunnerController(config, {
    env: {},
    createFrameworkCli: () => ({ async main() {
      seen.push(existsSync(join(records, "exit.json")), existsSync(join(records, "platform-stop.json")));
      seen.push(...earlier.map((name) => existsSync(join(exported, name))));
      return 0;
    } }),
  });
  assert.deepEqual(seen, [false, false, false, false, false], "the sidecars would stop on the earlier exit record");
});

const RUN_EARLIER_JOB = "run_00000000-0000-4000-8000-000000000000";
const RUN_FIRST = "run_11111111-1111-4111-8111-111111111111";
const RUN_SECOND = "run_22222222-2222-4222-8222-222222222222";

// One complete Run in the Local Result Store, with its transcript and engine
// calls as stored evidence, as run-engine.mjs writes them.
async function seedRun(root, { id, createdAt, transcript, engineCalls }) {
  const fixture = canonicalRunRecordV3Fixture();
  const runRoot = join(root, "runs", id);
  await mkdir(join(runRoot, "revisions"), { recursive: true });
  await mkdir(join(runRoot, "blobs"));
  const complete = fixture.history.at(-1);
  const blob = async (text, base) => {
    const bytes = Buffer.from(text);
    const key = createHash("sha256").update(bytes).digest("hex");
    await writeFile(join(runRoot, "blobs", key), bytes);
    return { ...base, runId: id, key, sizeBytes: bytes.length, sha256: `sha256:${key}` };
  };
  const transcriptReference = complete.evidence.transcript;
  // A transcript that failed to decode is stored as null.
  complete.evidence.transcript = transcript === null ? null : await blob(transcript, transcriptReference);
  complete.evidence.lifecycle = {
    "engine-calls": await blob(engineCalls, { ...transcriptReference, provenance: "controller_engine_bridge", producer: "controller" }),
  };
  for (const [revision, record] of fixture.history.entries()) {
    Object.assign(record, { id, createdAt });
    record.invocation.rootRunId = id;
    await writeFile(join(runRoot, "revisions", `${String(revision).padStart(6, "0")}.json`), JSON.stringify(record));
  }
}

// The runner Guardian's controller side, without a guardian container: each
// prepare returns the next session, as createRunnerGuardianController does.
function fakeGuardian(ids) {
  const sessions = ids.map((id) => ({ id, controlToken: `control-${id.slice(0, 6)}-${"k".repeat(24)}` }));
  let next = 0;
  return {
    sessions,
    create: () => ({ async prepare() { return sessions[next++]; }, async attach() {}, async seal() {}, async close() {} }),
  };
}

// A complete transcript as each Agent Adapter stores it: the session frame,
// the frames between, the closing frame.
const claudeTranscript = (...frames) => ["{\"type\":\"system\",\"subtype\":\"init\"}", ...frames, "{\"type\":\"result\"}"].map((line) => `${line}\n`).join("");
const codexTranscript = (...frames) => ["{\"type\":\"thread.started\"}", ...frames, "{\"type\":\"turn.completed\"}"].map((line) => `${line}\n`).join("");

const usageLine = (fields) => `${JSON.stringify({ kind: "model-usage", v: 1, host: "api.openai.com", status: 200, ...fields })}\n`;
// The row that opens each Guardian session's segment of model-usage.jsonl.
const sessionStart = (n) => `{"event":"session_start","session":${n}}\n`;

test("the controller exports the run's engine calls, Guardian usage and transcript to <runVolume>/hurdle", async (t) => {
  const { config } = await runnerPod(t);
  const serviceAccountToken = "eyJrunner-sa-token-0123456789abcdef";
  await writeFile(config.cluster.tokenFile, `${serviceAccountToken}\n`);
  const results = join(config.runVolume, "controller", "results");
  const guardianDir = join(config.runVolume, "guardian");
  // An earlier Job's run and Guardian session on a reused run volume are not this run's.
  await seedRun(results, { id: RUN_EARLIER_JOB, createdAt: "2020-01-01T00:00:00.000Z", transcript: "{\"earlier\":1}\n", engineCalls: "{\"earlier\":1}\n" });
  await mkdir(join(guardianDir, "f".repeat(32)));
  await writeFile(join(guardianDir, "f".repeat(32), "model-usage.jsonl"), usageLine({ earlier: true }));

  // Prepared second-id-first, so the session order is not the directory order.
  const guardian = fakeGuardian(["b".repeat(32), "a".repeat(32), "c".repeat(32)]);
  const [first, second] = guardian.sessions;
  const first1 = usageLine({ at: "2026-11-29T10:00:01Z", run_tokens_total: 100, request_id: "req-1" });
  const first2 = usageLine({ at: "2026-11-29T10:00:02Z", run_tokens_total: 250, request_id: "req-2" });
  // The source records carry the controller's secrets: the pod's ServiceAccount
  // token and a Guardian session's control token.
  const leaking = usageLine({ at: "2026-11-29T10:00:03Z", run_tokens_total: 300, request_id: first.controlToken, note: serviceAccountToken });
  // The fixture's Agent is Claude Code: each transcript opens with its init frame and closes with its result.
  const transcript1 = claudeTranscript("{\"type\":\"assistant\",\"n\":1}");
  const transcript2 = claudeTranscript(`{"type":"assistant","n":2,"text":"${second.controlToken}"}`);
  const calls1 = "{\"v\":1,\"seq\":0,\"verb\":\"submit\"}\n";
  const calls2 = "{\"v\":1,\"seq\":0,\"verb\":\"status\"}\n";

  const environments = [];
  const exitCode = await runRunnerController(config, {
    env: {},
    createRunnerGuardian: guardian.create,
    createKubernetesExecutionEnvironment: (options) => { environments.push(options); return {}; },
    createFrameworkCli: (overrides) => ({ async main() {
      overrides.createKubernetesExecutionEnvironment({ settings: config.sandbox });
      const [{ guardian: runGuardian }] = environments;
      const sessions = [await runGuardian.prepare({}), await runGuardian.prepare({}), await runGuardian.prepare({})];
      assert.deepEqual(sessions.map(({ id }) => id), guardian.sessions.map(({ id }) => id));
      for (const [session, text] of [[first, first1 + first2], [second, leaking]]) {
        await mkdir(join(guardianDir, session.id));
        await writeFile(join(guardianDir, session.id, "model-usage.jsonl"), text);
      }
      // The third session made no model call, so it has no usage log.
      await mkdir(join(guardianDir, guardian.sessions[2].id));
      await seedRun(results, { id: RUN_SECOND, createdAt: new Date(Date.now() + 1000).toISOString(), transcript: transcript2, engineCalls: calls2 });
      await seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: transcript1, engineCalls: calls1 });
      return 0;
    } }),
  });
  assert.equal(exitCode, 0);

  const exported = join(config.runVolume, "hurdle");
  assert.equal((await stat(exported)).mode & 0o777, 0o700);
  const read = async (name) => {
    assert.equal((await stat(join(exported, name))).mode & 0o777, 0o600, name);
    return readFile(join(exported, name), "utf8");
  };
  // This Job's runs in creation order; the lines unchanged.
  assert.equal(await read("engine-calls.jsonl"), calls1 + calls2);
  // Every Guardian session's usage log, in the order the controller started
  // the sessions, each after its session_start row.
  const usage = await read("model-usage.jsonl");
  assert.equal(usage.split("\n").length, 6);
  assert.ok(usage.startsWith(`${sessionStart(1)}${first1}${first2}${sessionStart(2)}`), usage);
  const transcript = await read("transcript.jsonl");
  assert.ok(transcript.startsWith(transcript1), transcript);
  assert.doesNotMatch(usage + transcript, /earlier/);

  // No secret the controller holds reaches an export; the rest of the line is unchanged.
  for (const text of [usage, transcript]) {
    for (const secret of [serviceAccountToken, first.controlToken, second.controlToken]) {
      assert.equal(text.includes(secret), false, `a secret leaked: ${text}`);
      assert.equal(text.includes(secret.slice(0, 8)), false, `a secret's prefix leaked: ${text}`);
    }
  }
  assert.deepEqual(JSON.parse(usage.split("\n")[4]), { ...JSON.parse(leaking), request_id: "<REDACTED>", note: "<REDACTED>" });
  assert.deepEqual(JSON.parse(transcript.split("\n")[4]), { type: "assistant", n: 2, text: "<REDACTED>" });
  assert.deepEqual(JSON.parse(await readFile(join(config.runVolume, "controller", "exit.json"), "utf8")), { pod: hostname(), exitCode: 0 });
});

test("the controller exports the records before its exit record stops the sidecars", async (t) => {
  const { config } = await runnerPod(t);
  const results = join(config.runVolume, "controller", "results");
  const exit = join(config.runVolume, "controller", "exit.json");
  const exported = join(config.runVolume, "hurdle", "engine-calls.jsonl");
  await assert.rejects(runRunnerController(config, {
    env: {},
    createFrameworkCli: () => ({ async main() {
      await seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: "{}\n", engineCalls: "{\"v\":1}\n" });
      throw new Error("Hurdle failed after its run");
    } }),
  }), /Hurdle failed after its run/);
  // The Composer container finishes the export when it sees the exit record.
  assert.ok((await stat(exported)).mtimeMs <= (await stat(exit)).mtimeMs);
  assert.equal(await readFile(exported, "utf8"), "{\"v\":1}\n");
});

test("a platform stop exports nothing: no run started", async (t) => {
  const { config } = await runnerPod(t, { row: { chip: "mi350x" } });
  const cli = fakeCli();
  assert.equal(await runRunnerController(config, { env: {}, createFrameworkCli: cli.createFrameworkCli }), 1);
  assert.equal(existsSync(join(config.runVolume, "hurdle")), false);
});

// Hurdle's run, as a fake CLI: `work` stores the run's records.
const hurdleRun = (work) => () => ({ async main() { await work(); return 0; } });
const exitRecord = async (config) => JSON.parse(await readFile(join(config.runVolume, "controller", "exit.json"), "utf8"));

test("no transcript.jsonl is written when no Run stored a transcript", async (t) => {
  const { config } = await runnerPod(t);
  const results = join(config.runVolume, "controller", "results");
  // The Agent's output did not decode, so the Run stored its engine calls but no transcript.
  assert.equal(await runRunnerController(config, {
    env: {},
    createFrameworkCli: hurdleRun(() => seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: null, engineCalls: "{\"v\":1}\n" })),
  }), 0);
  const exported = join(config.runVolume, "hurdle");
  // The evaluator reads transcript.jsonl only when it exists, and refuses an empty one.
  assert.equal(existsSync(join(exported, "transcript.jsonl")), false);
  assert.equal(await readFile(join(exported, "engine-calls.jsonl"), "utf8"), "{\"v\":1}\n");
  assert.equal(await readFile(join(exported, "model-usage.jsonl"), "utf8"), "");
});

test("each Run's transcript is one whole segment of transcript.jsonl, from its session frame to its closing frame", async (t) => {
  const { config } = await runnerPod(t);
  const results = join(config.runVolume, "controller", "results");
  // Codex numbers its items from item_0 in every thread, so two Runs share call ids.
  const call = "{\"type\":\"item.completed\",\"item\":{\"id\":\"item_0\",\"type\":\"command_execution\",\"command\":\"ls\"}}";
  // A stored transcript without a final newline still ends before the next Run's session frame.
  const first = codexTranscript(call).trimEnd();
  const second = codexTranscript(call);
  assert.equal(await runRunnerController(config, {
    env: {},
    createFrameworkCli: hurdleRun(async () => {
      await seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: first, engineCalls: "" });
      await seedRun(results, { id: RUN_SECOND, createdAt: new Date(Date.now() + 1000).toISOString(), transcript: second, engineCalls: "" });
    }),
  }), 0);
  const lines = (await readFile(join(config.runVolume, "hurdle", "transcript.jsonl"), "utf8")).split("\n");
  assert.equal(lines.pop(), "", "the file ends with a newline");
  const frames = lines.map((line) => JSON.parse(line).type);
  assert.deepEqual(frames, ["thread.started", "item.completed", "turn.completed", "thread.started", "item.completed", "turn.completed"]);
});

// Two Guardian sessions whose usage logs the test writes during the run.
async function runWithUsageLogs(t, logs) {
  const { config } = await runnerPod(t);
  const guardian = fakeGuardian(logs.map((_, index) => String(index + 1).repeat(32)));
  const environments = [];
  assert.equal(await runRunnerController(config, {
    env: {},
    createRunnerGuardian: guardian.create,
    createKubernetesExecutionEnvironment: (options) => { environments.push(options); return {}; },
    createFrameworkCli: (overrides) => ({ async main() {
      overrides.createKubernetesExecutionEnvironment({ settings: config.sandbox });
      for (const log of logs) {
        const { id } = await environments[0].guardian.prepare({});
        await mkdir(join(config.runVolume, "guardian", id));
        await writeFile(join(config.runVolume, "guardian", id, "model-usage.jsonl"), log);
      }
      return 0;
    } }),
  }), 0);
  return readFile(join(config.runVolume, "hurdle", "model-usage.jsonl"), "utf8");
}

test("each Guardian session's segment of model-usage.jsonl opens with its session_start row", async (t) => {
  // Session 2's first total is above session 1's final one, so a drop in
  // run_tokens_total would not mark the boundary; the row does.
  const one = usageLine({ run_tokens_total: 100, request_id: "req-1" });
  const two = usageLine({ run_tokens_total: 400, request_id: "req-2" }) + usageLine({ run_tokens_total: 500, request_id: "req-3" });
  assert.equal(await runWithUsageLogs(t, [one, two]), sessionStart(1) + one + sessionStart(2) + two);
});

test("a usage log without a final newline still ends before the next session's row", async (t) => {
  const one = usageLine({ run_tokens_total: 100, request_id: "req-1" });
  const two = usageLine({ run_tokens_total: 50, request_id: "req-2" });
  const usage = await runWithUsageLogs(t, [one.trimEnd(), two.trimEnd()]);
  assert.equal(usage, sessionStart(1) + one + sessionStart(2) + two);
});

test("an unreadable ServiceAccount token fails the export closed and records the error in the exit record", async (t) => {
  const { config } = await runnerPod(t);
  const results = join(config.runVolume, "controller", "results");
  await rm(config.cluster.tokenFile);
  assert.equal(await runRunnerController(config, {
    env: {},
    createFrameworkCli: hurdleRun(() => seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: claudeTranscript(), engineCalls: "{\"v\":1}\n" })),
  }), 0);
  // Without the token the records cannot be redacted, so none is exported.
  assert.equal(existsSync(join(config.runVolume, "hurdle")), false);
  const exit = await exitRecord(config);
  assert.equal(exit.exitCode, 0);
  assert.match(exit.exportError, /ServiceAccount token could not be read \(ENOENT\)/);
});

test("an empty ServiceAccount token fails the export closed and records the error in the exit record", async (t) => {
  const { config } = await runnerPod(t);
  const results = join(config.runVolume, "controller", "results");
  await writeFile(config.cluster.tokenFile, "\n");
  assert.equal(await runRunnerController(config, {
    env: {},
    createFrameworkCli: hurdleRun(() => seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: claudeTranscript(), engineCalls: "{\"v\":1}\n" })),
  }), 0);
  assert.equal(existsSync(join(config.runVolume, "hurdle")), false);
  assert.match((await exitRecord(config)).exportError, /ServiceAccount token is empty/);
});

test("a token unreadable at start fails the export closed even when it is readable at export", async (t) => {
  const { config } = await runnerPod(t);
  const results = join(config.runVolume, "controller", "results");
  await rm(config.cluster.tokenFile);
  assert.equal(await runRunnerController(config, {
    env: {},
    createFrameworkCli: hurdleRun(async () => {
      await seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: claudeTranscript(), engineCalls: "{\"v\":1}\n" });
      // A token the run may have held before this one is unknown, so it cannot be redacted.
      await writeFile(config.cluster.tokenFile, "eyJlater-sa-token-0123456789abcdef\n");
    }),
  }), 0);
  assert.equal(existsSync(join(config.runVolume, "hurdle")), false);
  assert.match((await exitRecord(config)).exportError, /ServiceAccount token could not be read \(ENOENT\)/);
});

test("a token unreadable at export fails the export closed even when it was read at start", async (t) => {
  const { config } = await runnerPod(t);
  const results = join(config.runVolume, "controller", "results");
  assert.equal(await runRunnerController(config, {
    env: {},
    createFrameworkCli: hurdleRun(async () => {
      await seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: claudeTranscript(), engineCalls: "{\"v\":1}\n" });
      // The current token is unknown, so the start token alone cannot stand in for it.
      await rm(config.cluster.tokenFile);
    }),
  }), 0);
  assert.equal(existsSync(join(config.runVolume, "hurdle")), false);
  assert.match((await exitRecord(config)).exportError, /ServiceAccount token could not be read \(ENOENT\)/);
});

test("a token rotated during the run is redacted with the token read at start", async (t) => {
  const { config } = await runnerPod(t);
  const results = join(config.runVolume, "controller", "results");
  const before = "eyJrunner-sa-token-before-0123456789";
  const after = "eyJ0rotated-sa-token-after-9876543210";
  await writeFile(config.cluster.tokenFile, `${before}\n`);
  assert.equal(await runRunnerController(config, {
    env: {},
    createFrameworkCli: hurdleRun(async () => {
      await seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: claudeTranscript(), engineCalls: `{"v":1,"before":"${before}","after":"${after}"}\n` });
      // The kubelet rotates the projected token.
      await writeFile(config.cluster.tokenFile, `${after}\n`);
    }),
  }), 0);
  const calls = JSON.parse(await readFile(join(config.runVolume, "hurdle", "engine-calls.jsonl"), "utf8"));
  assert.deepEqual(calls, { v: 1, before: "<REDACTED>", after: "<REDACTED>" });
});

test("a secret shorter than 8 characters fails the export closed rather than redacting text all over the file", async (t) => {
  const { config } = await runnerPod(t);
  const results = join(config.runVolume, "controller", "results");
  await writeFile(config.cluster.tokenFile, "1\n");
  assert.equal(await runRunnerController(config, {
    env: {},
    createFrameworkCli: hurdleRun(() => seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: claudeTranscript(), engineCalls: "{\"n\":1}\n" })),
  }), 0);
  assert.equal(existsSync(join(config.runVolume, "hurdle")), false);
  const { exportError } = await exitRecord(config);
  assert.match(exportError, /shorter than 8 characters/);
  assert.doesNotMatch(exportError, /"1"/);
});

test("a failed export still writes the exit record, with the error and no partial export", async (t) => {
  const { config } = await runnerPod(t);
  const results = join(config.runVolume, "controller", "results");
  const guardian = fakeGuardian(["a".repeat(32)]);
  const environments = [];
  assert.equal(await runRunnerController(config, {
    env: {},
    createRunnerGuardian: guardian.create,
    createKubernetesExecutionEnvironment: (options) => { environments.push(options); return {}; },
    createFrameworkCli: (overrides) => ({ async main() {
      overrides.createKubernetesExecutionEnvironment({ settings: config.sandbox });
      const { id } = await environments[0].guardian.prepare({});
      // A usage log the controller cannot read.
      await mkdir(join(config.runVolume, "guardian", id, "model-usage.jsonl"), { recursive: true });
      await seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: claudeTranscript(), engineCalls: "{\"v\":1}\n" });
      return 0;
    } }),
  }), 0);
  // The sidecars stop on the exit record, so it is written whatever the export did.
  const exit = await exitRecord(config);
  assert.deepEqual({ pod: exit.pod, exitCode: exit.exitCode }, { pod: hostname(), exitCode: 0 });
  assert.match(exit.exportError, /Guardian usage log is not a regular file/);
  assert.deepEqual(existsSync(join(config.runVolume, "hurdle")) ? await readdir(join(config.runVolume, "hurdle")) : [], []);
});

// The guardian container writes guardian/, so a link there could make the
// controller export a file only the controller should read.
async function runWithPlantedLink(t, plant) {
  const { config } = await runnerPod(t);
  const results = join(config.runVolume, "controller", "results");
  const target = join(config.runVolume, "controller", "not-a-usage-log");
  await writeFile(target, "{\"planted\":\"controller-only\"}\n");
  const guardian = fakeGuardian(["b".repeat(32)]);
  const environments = [];
  assert.equal(await runRunnerController(config, {
    env: {},
    createRunnerGuardian: guardian.create,
    createKubernetesExecutionEnvironment: (options) => { environments.push(options); return {}; },
    createFrameworkCli: (overrides) => ({ async main() {
      overrides.createKubernetesExecutionEnvironment({ settings: config.sandbox });
      const { id } = await environments[0].guardian.prepare({});
      await plant(join(config.runVolume, "guardian", id), target);
      await seedRun(results, { id: RUN_FIRST, createdAt: new Date().toISOString(), transcript: claudeTranscript(), engineCalls: "{\"v\":1}\n" });
      return 0;
    } }),
  }), 0);
  const exit = await exitRecord(config);
  assert.equal(exit.exitCode, 0);
  assert.deepEqual(existsSync(join(config.runVolume, "hurdle")) ? await readdir(join(config.runVolume, "hurdle")) : [], []);
  assert.doesNotMatch(JSON.stringify(exit), /controller-only/);
  return exit;
}

test("a Guardian usage log that is a symlink fails the export closed", async (t) => {
  const exit = await runWithPlantedLink(t, async (sessionDir, target) => {
    await mkdir(sessionDir, { recursive: true });
    await symlink(target, join(sessionDir, "model-usage.jsonl"));
  });
  assert.match(exit.exportError, /Guardian usage log is not a regular file/);
});

test("a Guardian session directory that is a symlink fails the export closed", async (t) => {
  const exit = await runWithPlantedLink(t, async (sessionDir, target) => {
    // A directory the Guardian does not own, holding a regular usage log.
    const elsewhere = join(target, "..", "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "model-usage.jsonl"), "{\"planted\":\"controller-only\"}\n");
    await rm(sessionDir, { recursive: true, force: true });
    await symlink(elsewhere, sessionDir);
  });
  assert.match(exit.exportError, /Guardian session directory is not a directory/);
});

test("a Guardian usage log that is a FIFO fails the export closed without blocking", async (t) => {
  const exit = await runWithPlantedLink(t, async (sessionDir) => {
    await mkdir(sessionDir, { recursive: true });
    await execFileAsync("mkfifo", [join(sessionDir, "model-usage.jsonl")]);
  });
  assert.match(exit.exportError, /Guardian usage log is not a regular file/);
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
