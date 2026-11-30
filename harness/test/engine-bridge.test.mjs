import assert from "node:assert/strict";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import test from "node:test";
import { rootCertificates } from "node:tls";

import { spawn } from "node:child_process";

import {
  createEngineBridge,
  createEngineHold,
  createTarEndScanner,
  resolveEngineArgv,
  normalizeEngineBridgeConfig,
} from "../lib/execution-environments/engine-bridge.mjs";
import { connectEngineShim } from "../lib/execution-environments/engine-shim.mjs";
import { createSandboxServer } from "../lib/execution-environments/sandbox-server.mjs";
import { createTogetherSocketProvider } from "../lib/execution-environments/together-socket-provider.mjs";

const FAKE = join(import.meta.dirname, "fixtures", "fake-nexus-compiler.mjs");
const ROOT = "/data/sc-run/R";
const LOOP_PINS = { root: ROOT, engineId: "e1" };
const SETUP_PINS = {
  root: ROOT, task: "/rows/t/task.json", startRoot: "/rows/t", modelDir: "/models/m", runtime: "kubernetes",
  traces: "/rows/t/traces.jsonl", agentx: "/rows/t/client/venv/bin/agentx",
};
const EMPTY_SHA = createHash("sha256").digest("hex");

function bridge(profile = "loop", options = {}, dependencies = {}) {
  const { env, ...rest } = options;
  return createEngineBridge({
    profile,
    command: [process.execPath, FAKE],
    env: { PATH: process.env.PATH, ...env },
    pins: profile === "loop" ? LOOP_PINS : SETUP_PINS,
    statusMinIntervalMs: 0,
    ...rest,
  }, dependencies);
}

function config(profile, extra = {}) {
  return normalizeEngineBridgeConfig({
    profile, command: ["python3", "-m", "nexus_compiler"],
    pins: profile === "loop" ? LOOP_PINS : SETUP_PINS, ...extra,
  });
}

function entries(engine) {
  return engine.log().toString("utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function collect(engine, argv, stdin = Buffer.alloc(0)) {
  const stdout = [];
  const stderr = [];
  const result = await engine.call({ argv, stdin }, {
    onStdout: (chunk) => stdout.push(chunk), onStderr: (chunk) => stderr.push(chunk),
  });
  return { ...result, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

test("each profile allows only its own verbs and flags", () => {
  const loop = config("loop");
  assert.deepEqual(resolveEngineArgv(loop, ["engine", "submit", "--tier", "slow", "--forward", "-"]).argv,
    ["engine", "submit", "--engine-id", "e1", "--tier", "slow", "--forward", "-", "--root", ROOT]);
  assert.deepEqual(resolveEngineArgv(loop, ["engine", "status"]).argv, ["engine", "status", "--root", ROOT]);
  for (const argv of [
    ["lock", "--task", SETUP_PINS.task],
    ["check", "--lock", "/rows/t/lock.json"],
    ["engine", "up"],
    ["engine", "stop"],
    ["engine", "serve"],
    ["serve"],
    [],
    ["python3", "-m", "nexus_compiler"],
  ]) assert.equal(resolveEngineArgv(loop, argv).refused, "verb-not-allowed", argv.join(" "));
  for (const argv of [
    ["engine", "submit", "--back-to-back", "3"],
    ["engine", "submit", "--forward", "/etc/passwd"],
    ["engine", "submit", "--tier", "medium"],
    ["engine", "submit", "--tier=medium"],
    ["engine", "submit", "--forward=/etc/passwd"],
    ["engine", "submit", "--tier"],
    ["engine", "status", "--hold"],
    ["engine", "records", "--hold=1"],
  ]) assert.equal(resolveEngineArgv(loop, argv).refused, "flag-not-allowed", argv.join(" "));

  const setup = config("setup");
  assert.deepEqual(
    resolveEngineArgv(setup, ["lock", "--reproduce", "--repeats", "3", "--hours=2.5", "--depths", "4,8"]).argv,
    ["lock", "--task", SETUP_PINS.task, "--start-root", SETUP_PINS.startRoot, "--model-dir", SETUP_PINS.modelDir,
      "--runtime", "kubernetes", "--traces", SETUP_PINS.traces, "--agentx", SETUP_PINS.agentx,
      "--reproduce", "--repeats", "3", "--hours", "2.5", "--depths", "4,8"],
  );
  assert.deepEqual(resolveEngineArgv(setup, ["check", "--lock", "/rows/t/lock.json"]).argv,
    ["check", "--lock", "/rows/t/lock.json", "--model-dir", SETUP_PINS.modelDir, "--runtime", "kubernetes"]);
  assert.deepEqual(resolveEngineArgv(setup, ["engine", "records"]).argv, ["engine", "records", "--root", ROOT, "--hold"]);
  assert.equal(resolveEngineArgv(setup, ["engine", "submit", "--forward", "-"]).refused, "verb-not-allowed");
  for (const argv of [
    ["lock", "--hand-fix", "anything"],
    ["lock", "--inferencex", "/x"],
    ["lock", "--steps"],
    ["lock", "--model-file", "/rows/other/model.json"],
    ["lock", "--repeats", "-1"],
    ["lock", "--reproduce", "--reproduce"],
  ]) assert.equal(resolveEngineArgv(setup, argv).refused, "flag-not-allowed", argv.join(" "));
});

test("pinned flags are refused when the sandbox repeats or changes them, in either form", () => {
  const loop = config("loop");
  for (const argv of [
    ["engine", "status", "--root", "/elsewhere"],
    ["engine", "status", "--root=/elsewhere"],
    ["engine", "status", "--root", ROOT, "--root", ROOT],
    ["engine", "status", `--root=${ROOT}`, "--root", ROOT],
    ["engine", "submit", "--engine-id", "e2"],
    ["engine", "submit", "--engine-id=e2"],
    ["engine", "submit", "--engine-id", "e1", "--engine-id=e1"],
  ]) assert.equal(resolveEngineArgv(loop, argv).refused, "pinned-flag", argv.join(" "));
  // The pinned value itself, once, is accepted and run as pinned.
  assert.deepEqual(resolveEngineArgv(loop, ["engine", "status", `--root=${ROOT}`]).argv, ["engine", "status", "--root", ROOT]);
  assert.deepEqual(resolveEngineArgv(loop, ["engine", "submit", "--engine-id", "e1"]).argv,
    ["engine", "submit", "--engine-id", "e1", "--root", ROOT]);

  const setup = config("setup");
  for (const argv of [
    ["lock", "--task", "/rows/other/task.json"],
    ["lock", "--start-root=/rows/other"],
    ["lock", "--model-dir", "/models/other"],
    ["lock", "--runtime", "docker"],
    ["lock", "--agentx", "/x"],
    ["lock", "--traces=/x"],
    ["check", "--lock", "/rows/other/lock.json"],
    ["check", "--lock=/rows/t/../other/lock.json"],
    ["check", "--model-dir=/models/other"],
    ["check", "--runtime", "kubernetes", "--runtime", "kubernetes"],
  ]) assert.equal(resolveEngineArgv(setup, argv).refused, "pinned-flag", argv.join(" "));
});

test("the operator's settings are checked when the bridge is configured", () => {
  assert.throws(() => normalizeEngineBridgeConfig({ profile: "admin", command: ["x"], pins: LOOP_PINS }), /loop or setup/);
  assert.throws(() => normalizeEngineBridgeConfig({ profile: "loop", command: [], pins: LOOP_PINS }), /argv prefix/);
  assert.throws(() => normalizeEngineBridgeConfig({ profile: "loop", command: ["x"], pins: { root: ROOT } }), /engineId/);
  assert.throws(() => normalizeEngineBridgeConfig({ profile: "setup", command: ["x"], pins: LOOP_PINS }), /task/);
  assert.throws(() => normalizeEngineBridgeConfig({ profile: "loop", command: ["x"], pins: LOOP_PINS, shell: true }), /Unknown/);
});

test("a call runs the command prefix with the pinned argv and no shell, and its line follows the contract", async () => {
  const engine = bridge("loop", { env: { ENGINE_SECRET: "controller-only" } });
  const stdin = Buffer.from("def forward(): pass\n");
  const result = await collect(engine, ["engine", "submit", "--tier", "fast", "--forward", "-"], stdin);
  assert.equal(result.exitCode, 0);
  assert.equal(result.refused, null);
  const ran = JSON.parse(result.stdout.toString("utf8"));
  assert.deepEqual(ran.argv, ["engine", "submit", "--engine-id", "e1", "--tier", "fast", "--forward", "-", "--root", ROOT]);
  assert.equal(ran.stdin, stdin.toString("utf8"));
  // The prefix's environment is the operator's; the sandbox sees only output.
  assert.equal(ran.secret, "controller-only");
  assert.equal(result.stderr.toString("utf8"), "fake engine stderr\n");

  const [line] = entries(engine);
  assert.deepEqual(Object.keys(line), [
    "v", "seq", "profile", "verb", "argv", "started_at", "ended_at", "exit_code", "refused",
    "stdin_bytes", "stdin_sha256", "stdout_bytes", "stdout_sha256", "stderr_bytes", "truncated",
  ]);
  assert.deepEqual({ ...line, started_at: null, ended_at: null }, {
    v: 1, seq: 1, profile: "loop", verb: "submit", argv: ran.argv,
    started_at: null, ended_at: null, exit_code: 0, refused: null,
    stdin_bytes: stdin.length, stdin_sha256: createHash("sha256").update(stdin).digest("hex"),
    stdout_bytes: result.stdout.length, stdout_sha256: createHash("sha256").update(result.stdout).digest("hex"),
    stderr_bytes: result.stderr.length, truncated: false,
  });
  assert.match(line.started_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.ok(Date.parse(line.ended_at) >= Date.parse(line.started_at));

  // A shell would expand this; the argv reaches the command as given.
  const check = bridge("setup", { pins: { ...SETUP_PINS, startRoot: "$(touch /tmp/hurdle-pwned);x" } });
  const quoted = await collect(check, ["check"]);
  assert.deepEqual(JSON.parse(quoted.stdout.toString("utf8")).argv.slice(0, 3), ["check", "--lock", "$(touch /tmp/hurdle-pwned);x/lock.json"]);

  const failing = bridge("loop", { env: { FAKE_ENGINE_EXIT: "3" } });
  assert.equal((await collect(failing, ["engine", "status"])).exitCode, 3);
  assert.equal(entries(failing)[0].exit_code, 3);
});

test("a command that cannot be started is refused as spawn-failed, not logged as null/null", async () => {
  const missing = createEngineBridge({ profile: "loop", command: ["/nonexistent/nexus-compiler"], pins: LOOP_PINS });
  const thrown = bridge("loop", {}, { spawnProcess: () => { throw new Error("spawn EAGAIN"); } });
  for (const engine of [missing, thrown]) {
    assert.deepEqual(await collect(engine, ["engine", "status"]).then(({ exitCode, refused }) => [exitCode, refused]),
      [null, "spawn-failed"]);
    const [line] = entries(engine);
    assert.deepEqual([line.verb, line.exit_code, line.refused], ["status", null, "spawn-failed"]);
  }
});

test("refusals are logged with a null exit code and run nothing", async () => {
  let spawned = 0;
  const engine = bridge("loop", {}, { spawnProcess: () => { spawned += 1; throw new Error("must not run"); } });
  const refused = [
    [["engine", "up"], "verb-not-allowed"],
    [["engine", "submit", "--back-to-back", "2"], "flag-not-allowed"],
    [["engine", "status", "--root=/x"], "pinned-flag"],
  ];
  for (const [argv, code] of refused) {
    const result = await collect(engine, argv);
    assert.deepEqual([result.exitCode, result.refused], [null, code]);
  }
  assert.equal(spawned, 0);
  const lines = entries(engine);
  assert.deepEqual(lines.map(({ seq, verb, refused: code }) => [seq, verb, code]),
    [[1, null, "verb-not-allowed"], [2, "submit", "flag-not-allowed"], [3, "status", "pinned-flag"]]);
  for (const line of lines) {
    assert.equal(line.exit_code, null);
    assert.equal(line.stdout_bytes, 0);
    assert.equal(line.stdout_sha256, EMPTY_SHA);
    assert.equal(line.truncated, false);
  }
});

test("records always runs with --hold and must end its tar stream", async () => {
  const engine = bridge("loop");
  const result = await collect(engine, ["engine", "records"]);
  assert.deepEqual([result.exitCode, result.refused], [0, null]);
  // The archive holds a zero-filled body; the scanner did not stop inside it.
  assert.equal(result.stdout.length, 512 + 2048 + 1024);
  assert.deepEqual(entries(engine)[0].argv, ["engine", "records", "--root", ROOT, "--hold"]);
  assert.equal(entries(engine)[0].stdout_bytes, result.stdout.length);

  const cut = bridge("loop", { env: { FAKE_ENGINE_MODE: "unterminated" } });
  const unterminated = await collect(cut, ["engine", "records"]);
  assert.deepEqual([unterminated.exitCode, unterminated.refused], [null, "unterminated-tar"]);
  assert.equal(entries(cut)[0].refused, "unterminated-tar");
  assert.equal(entries(cut)[0].truncated, false);
});

test("the tar scanner finds the end marker only on a block boundary after the last entry", () => {
  const scanner = createTarEndScanner();
  const header = Buffer.alloc(512);
  header.write("a", 0);
  header.write("00000002000\0", 124);
  assert.equal(scanner.push(header), false);
  assert.equal(scanner.push(Buffer.alloc(1024)), false);
  assert.equal(scanner.push(Buffer.alloc(511)), false);
  assert.equal(scanner.push(Buffer.alloc(513)), true);
});

test("records output past the cap is cut, the process stopped, and the call refused as output-cap", async () => {
  const engine = bridge("loop", { outputMaxBytes: 1000, env: { FAKE_ENGINE_MODE: "big" } });
  const result = await collect(engine, ["engine", "records"]);
  assert.deepEqual([result.exitCode, result.refused], [null, "output-cap"]);
  assert.equal(result.stdout.length, 1000);
  const [line] = entries(engine);
  assert.equal(line.stdout_bytes, 1000);
  assert.equal(line.truncated, true);
  assert.equal(line.stdout_sha256, createHash("sha256").update(Buffer.alloc(1000, 1)).digest("hex"));
});

test("stdin is bounded, one call runs per verb, and status is rate limited", async () => {
  const engine = bridge("loop", { stdinMaxBytes: 8 });
  const big = await engine.call({ argv: ["engine", "submit", "--forward", "-"], stdin: null, stdinBytes: 9 });
  assert.equal(big.refused, "stdin-too-large");
  assert.equal(entries(engine)[0].stdin_bytes, 9);

  // The same bound on an engine stream: the shim's stdin past it is not
  // passed on, and the call is refused.
  const written = [];
  const ended = new Promise((resolve) => {
    const stream = new Duplex({
      read() {},
      write(chunk, encoding, done) { written.push(chunk); done(); },
      final(done) { done(); resolve(); },
    });
    engine.handle(stream);
    stream.push(`${JSON.stringify({ argv: ["engine", "submit", "--forward", "-"] })}\n`);
    stream.push(Buffer.alloc(64, 1));
    stream.push(null);
  });
  await ended;
  const frames = Buffer.concat(written);
  assert.equal(frames[0], 3);
  assert.deepEqual(JSON.parse(frames.subarray(5, 5 + frames.readUInt32BE(1)).toString("utf8")),
    { exit_code: null, refused: "stdin-too-large" });
  assert.deepEqual([entries(engine)[1].refused, entries(engine)[1].stdin_bytes], ["stdin-too-large", 64]);

  const busy = bridge("loop", { env: { FAKE_ENGINE_MODE: "hang" } });
  const first = busy.call({ argv: ["engine", "submit"], stdin: Buffer.alloc(0) });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await busy.call({ argv: ["engine", "submit"], stdin: Buffer.alloc(0) })).refused, "in-flight");
  // Another verb is not held back by a submit in flight.
  const other = busy.call({ argv: ["engine", "status"], stdin: Buffer.alloc(0) });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await busy.close();
  await first;
  assert.equal((await other).refused, null);

  let clock = 0;
  const limited = bridge("loop", { statusMinIntervalMs: 5000 }, { now: () => new Date(clock) });
  assert.equal((await collect(limited, ["engine", "status"])).refused, null);
  clock = 4999;
  assert.equal((await collect(limited, ["engine", "status"])).refused, "rate-limited");
  clock = 5000;
  assert.equal((await collect(limited, ["engine", "status"])).refused, null);
});

test("every setup lock and check the bridge accepts carries what nexus_compiler's argparse needs", async () => {
  // The fake exits 2, as nexus_compiler does, when --reproduce lacks
  // --agentx or --model-dir, --measure lacks --model-dir, --traces or
  // --depths, or check lacks --lock.
  const engine = bridge("setup");
  for (const argv of [
    ["lock"],
    ["lock", "--reproduce", "--repeats", "3", "--hours", "2"],
    ["lock", "--measure", "--hours", "1", "--depths", "4,8"],
    ["check", "--lock", `${SETUP_PINS.startRoot}/lock.json`],
    ["check"],
  ]) {
    const result = await collect(engine, argv);
    assert.deepEqual([result.exitCode, result.refused, result.stderr.toString("utf8")],
      [0, null, "fake engine stderr\n"], argv.join(" "));
  }
});

test("with a budget, a GPU lock step must name its --hours", async () => {
  const engine = bridge("setup", { budgetHours: 3 });
  for (const argv of [["lock", "--measure", "--depths", "4"], ["lock", "--reproduce"]])
    assert.equal((await collect(engine, argv)).refused, "budget", argv.join(" "));
  assert.equal(engine.remainingHours, 3);
  // The CPU pass books no GPU time and needs none.
  assert.equal((await collect(engine, ["lock"])).refused, null);
  // Without a budget the runner books nothing, and --hours stays optional.
  assert.equal((await collect(bridge("setup"), ["lock", "--reproduce"])).refused, null);
});

test("a GPU lock step's --hours is at least one hour, with or without a budget", async () => {
  for (const budgetHours of [3, null]) {
    let spawned = 0;
    const engine = bridge("setup", { budgetHours }, { spawnProcess: () => { spawned += 1; throw new Error("must not run"); } });
    for (const hours of ["0", "0.0", "0.0001", "0.9999", "-1", "-0.5", "9".repeat(400)]) {
      for (const step of [["--measure", "--depths", "4"], ["--reproduce"]]) {
        const argv = ["lock", ...step, "--hours", hours];
        assert.equal((await collect(engine, argv)).refused, "budget", `${argv.join(" ")} (budget ${budgetHours})`);
      }
    }
    assert.equal(spawned, 0);
    assert.equal(engine.remainingHours, budgetHours);
  }
  const engine = bridge("setup", { budgetHours: 3 });
  assert.equal((await collect(engine, ["lock", "--reproduce", "--hours", "1"])).refused, null);
  assert.equal(engine.remainingHours, 2);
});

test("setup lock --hours must fit the remaining budget", async () => {
  const engine = bridge("setup", { budgetHours: 3 });
  assert.equal((await collect(engine, ["lock", "--measure", "--hours", "2"])).refused, null);
  assert.equal(engine.remainingHours, 1);
  assert.equal((await collect(engine, ["lock", "--measure", "--hours=1.5"])).refused, "budget");
  assert.equal(entries(engine)[1].exit_code, null);
  assert.equal((await collect(engine, ["lock", "--measure", "--hours", "1"])).refused, null);
  assert.equal(engine.remainingHours, 0);
});

test("the call log is bounded: pre-verb refusals log a digest, words are cut, and the log is capped", async () => {
  const logMaxBytes = 64 * 1024;
  const engine = bridge("loop", { logMaxBytes });
  const big = "x".repeat(60 * 1024);
  const first = await collect(engine, ["engine", "up", big]);
  assert.equal(first.refused, "verb-not-allowed");
  const [line] = entries(engine);
  // The Agent's words are not logged before the verb is known, only their shape.
  assert.deepEqual(line.argv, []);
  assert.equal(line.argv_words, 3);
  const encoded = Buffer.from(JSON.stringify(["engine", "up", big]));
  assert.equal(line.argv_bytes, encoded.length);
  assert.equal(line.argv_sha256, createHash("sha256").update(encoded).digest("hex"));

  // A known verb's refused argv is logged with each word cut short.
  await collect(engine, ["engine", "submit", "--tier", big]);
  const cut = entries(engine)[1];
  assert.equal(cut.refused, "flag-not-allowed");
  assert.ok(cut.argv[3].length < 1024);
  assert.ok(big.startsWith(cut.argv[3].slice(0, 256)));

  // The review's probe: many refused calls carrying a 60 KB word.
  for (let index = 0; index < 2000; index += 1) await collect(engine, ["engine", "up", big]);
  assert.ok(engine.log().length <= logMaxBytes, `log is ${engine.log().length} bytes`);
  const lines = entries(engine);
  assert.equal(lines.filter(({ refused }) => refused === "log-capped").length, 1);
  assert.equal(lines.at(-1).refused, "log-capped");
  // Past the cap every call is refused as rate-limited and runs nothing.
  assert.equal((await collect(engine, ["engine", "status"])).refused, "rate-limited");
  assert.equal(entries(engine).length, lines.length);
});

// A child the test ends by hand, so calls can be held running at once.
function heldSpawn() {
  const children = [];
  const spawnProcess = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, pid: 4242, kill() {},
    });
    children.push(child);
    return child;
  };
  const release = () => { for (const child of children.splice(0)) { child.exitCode = 0; child.emit("close", 0, null); } };
  return { spawnProcess, release, children };
}

test("an error from a process that started keeps it tracked until it closes", async () => {
  const held = heldSpawn();
  const engine = bridge("loop", {}, { spawnProcess: held.spawnProcess });
  const first = engine.call({ argv: ["engine", "status"], stdin: Buffer.alloc(0) });
  await new Promise((resolve) => setImmediate(resolve));
  const [child] = held.children;
  let killed = 0;
  child.kill = () => { killed += 1; };
  child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
  // Still running: no line yet, and the verb's slot is still taken.
  assert.equal(entries(engine).length, 0);
  assert.equal((await collect(engine, ["engine", "status"])).refused, "in-flight");
  const closing = engine.close();
  assert.ok(killed > 0, "close() must stop a process that reported an error");
  held.release();
  await closing;
  const { exitCode, refused } = await first;
  assert.deepEqual([exitCode, refused], [0, null]);
});

test("the log cap is a hard bound: the lines of calls still running and the marker fit under it", async () => {
  const logMaxBytes = 16 * 1024;
  // The longest lines a setup call can log: each word at the 512-character cut.
  const running = [
    ["lock", "--depths", `${"4,".repeat(255)}4`, "--repeats", "9".repeat(500), "--n-max", "9".repeat(500)],
    ["check"], ["engine", "status"], ["engine", "records"],
  ];
  // Each start leaves a different amount of room before the calls begin.
  for (let room = 2500; room < 6000; room += 61) {
    const held = heldSpawn();
    const engine = bridge("setup", { logMaxBytes }, { spawnProcess: held.spawnProcess });
    for (let index = 0; index < 200 && logMaxBytes - engine.log().length > room; index += 1) await collect(engine, ["nope"]);
    const calls = running.map((argv) => engine.call({ argv, stdin: Buffer.alloc(0) }));
    await new Promise((resolve) => setImmediate(resolve));
    held.release();
    await Promise.all(calls);
    for (let index = 0; index < 100 && !entries(engine).some(({ refused }) => refused === "log-capped"); index += 1)
      await collect(engine, ["nope"]);
    assert.ok(engine.log().length <= logMaxBytes, `room ${room}: log is ${engine.log().length} bytes`);
    assert.equal(entries(engine).filter(({ refused }) => refused === "log-capped").length, 1);
  }
});

test("a call whose line would not fit under the log cap does not run", async () => {
  const logMaxBytes = 8 * 1024;
  let spawned = 0;
  const engine = bridge("loop", { logMaxBytes }, { spawnProcess: () => { spawned += 1; throw new Error("must not run"); } });
  // Room for a short refusal line and the marker, not for a running call's line.
  for (let index = 0; index < 200 && logMaxBytes - engine.log().length > 1024 + 700; index += 1) await collect(engine, ["nope"]);
  assert.equal((await collect(engine, ["engine", "status"])).refused, "rate-limited");
  assert.equal(spawned, 0);
  assert.equal(entries(engine).at(-1).refused, "log-capped");
});

test("closing the bridge sends SIGTERM to the call in flight", async () => {
  // The fake has no SIGTERM handler, so it dies by the signal: the line
  // still carries an exit code, 128 + SIGTERM.
  const engine = bridge("loop", { env: { FAKE_ENGINE_MODE: "hang" } });
  let call;
  await new Promise((resolve) => {
    call = engine.call({ argv: ["engine", "status"], stdin: Buffer.alloc(0) }, { onStdout: resolve });
  });
  await engine.close();
  assert.deepEqual(await call, { exitCode: 143, refused: null });
  assert.equal(entries(engine)[0].exit_code, 143);
  // A closed bridge runs nothing more, and says why.
  assert.deepEqual(await engine.call({ argv: ["engine", "status"], stdin: Buffer.alloc(0) }), { exitCode: null, refused: "closed" });
  assert.equal(entries(engine)[1].refused, "closed");
});

// Starts a `hang` call; resolves with {call} once its process is running.
function startHanging(engine, argv, options = {}) {
  let call;
  return new Promise((started) => {
    call = engine.call({ argv, stdin: Buffer.alloc(0) }, { ...options, onStdout: started });
  }).then(() => ({ call }));
}

test("a submit the bridge stops holds the engine: no later submit runs, in this bridge or another", async () => {
  // Killing the local `kubectl exec` does not reach the remote command, so
  // the bridge cannot know the earlier job let go of the engine.
  const hold = createEngineHold();
  let spawned = 0;
  const counting = (...args) => { spawned += 1; return spawn(...args); };
  const engine = bridge("loop", { env: { FAKE_ENGINE_MODE: "hang" } }, { spawnProcess: counting, engineHold: hold });
  const controller = new AbortController();
  const { call } = await startHanging(engine, ["engine", "submit"], { signal: controller.signal });
  controller.abort();
  assert.deepEqual(await call, { exitCode: 143, refused: null });
  assert.equal(spawned, 1);
  assert.deepEqual(await engine.call({ argv: ["engine", "submit"], stdin: Buffer.alloc(0) }),
    { exitCode: null, refused: "remote-unconfirmed" });
  assert.equal(entries(engine)[1].refused, "remote-unconfirmed");
  assert.equal(spawned, 1);

  // The next execution's bridge shares the hold; reads still run.
  const next = bridge("loop", {}, { spawnProcess: counting, engineHold: hold });
  assert.equal((await collect(next, ["engine", "submit"])).refused, "remote-unconfirmed");
  assert.deepEqual(await collect(next, ["engine", "status"]).then(({ exitCode, refused }) => [exitCode, refused]), [0, null]);
  assert.equal(spawned, 2);
  assert.equal(hold.verb, "submit");
});

test("a lock still running when the bridge closes holds the engine; a call that ends on its own does not", async () => {
  const hold = createEngineHold();
  const engine = bridge("setup", { env: { FAKE_ENGINE_MODE: "hang" } }, { engineHold: hold });
  const { call } = await startHanging(engine, ["lock", "--reproduce"]);
  await engine.close();
  assert.equal((await call).exitCode, 143);
  const next = bridge("setup", {}, { engineHold: hold });
  assert.equal((await collect(next, ["lock"])).refused, "remote-unconfirmed");

  const clean = createEngineHold();
  const finished = bridge("setup", {}, { engineHold: clean });
  assert.equal((await collect(finished, ["lock"])).refused, null);
  await finished.close();
  assert.equal((await collect(finished, ["lock"])).refused, "closed");
  assert.equal(clean.verb, null);
});

test("a call that cannot be started gives its hours back", async () => {
  const thrown = bridge("setup", { budgetHours: 3 }, { spawnProcess: () => { throw new Error("spawn EAGAIN"); } });
  assert.equal((await collect(thrown, ["lock", "--reproduce", "--hours", "2"])).refused, "spawn-failed");
  assert.equal(thrown.remainingHours, 3);
  const missing = createEngineBridge({ profile: "setup", command: ["/nonexistent/nexus-compiler"], pins: SETUP_PINS, budgetHours: 3 });
  assert.equal((await collect(missing, ["lock", "--reproduce", "--hours", "2"])).refused, "spawn-failed");
  assert.equal(missing.remainingHours, 3);
});

const CA = new X509Certificate(rootCertificates[0]).toString();
const controlToken = randomBytes(32).toString("base64url");

async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), "hurdle-engine-socket-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const taskRoot = join(root, "task");
  await mkdir(join(root, "sealed"));
  const server = createSandboxServer({
    controlToken, runTask: async () => ({}), port: 0, flowPort: 0, enginePort: 0,
    caPath: join(taskRoot, "guardian-ca.pem"), writeRoots: [taskRoot], readRoots: [join(root, "sealed")],
  });
  const { port, enginePort } = await server.listen({ host: "127.0.0.1" });
  t.after(() => server.close());
  const provider = createTogetherSocketProvider({ runUrl: () => `ws://127.0.0.1:${port}/`, taskRoot, artifactRoot: join(root, "sealed") });
  const resource = await provider.acquire({ apiKey: controlToken, caCertificate: CA });
  t.after(() => resource.close());
  return { resource, enginePort };
}

function shim(enginePort, argv, input = "", out = []) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const err = [];
  stdout.on("data", (chunk) => out.push(chunk));
  stderr.on("data", (chunk) => err.push(chunk));
  stdin.end(input);
  return connectEngineShim({ argv, stdin, stdout, stderr, port: enginePort })
    .then((code) => ({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }));
}

test("the shim's call crosses the sandbox socket to the bridge and back", async (t) => {
  const { resource, enginePort } = await sandbox(t);
  const engine = bridge("loop", { env: { FAKE_ENGINE_EXIT: "4" } });
  resource.attachEngine(engine);

  const forward = "def forward(x):\n    return x\n";
  const submitted = await shim(enginePort, ["engine", "submit", "--forward", "-"], forward);
  assert.equal(submitted.code, 4);
  const ran = JSON.parse(submitted.stdout.toString("utf8"));
  assert.deepEqual(ran.argv, ["engine", "submit", "--engine-id", "e1", "--forward", "-", "--root", ROOT]);
  assert.equal(ran.stdin, forward);
  assert.equal(submitted.stderr, "fake engine stderr\n");

  const records = await shim(enginePort, ["engine", "records"]);
  assert.equal(records.code, 0);
  assert.equal(records.stdout.length, 512 + 2048 + 1024);

  const refused = await shim(enginePort, ["engine", "up"]);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /refused this call \(verb-not-allowed\)/);

  assert.deepEqual(entries(engine).map(({ verb, refused: code }) => [verb, code]),
    [["submit", null], ["records", null], [null, "verb-not-allowed"]]);
});

test("without a bridge the shim's call is refused, and the socket closing stops a call", async (t) => {
  const { resource, enginePort } = await sandbox(t);
  const unbridged = await shim(enginePort, ["engine", "status"]);
  assert.equal(unbridged.code, 2);
  assert.match(unbridged.stderr, /closed before the call ended|unavailable/);

  const engine = bridge("loop", { env: { FAKE_ENGINE_MODE: "hang" } });
  resource.attachEngine(engine);
  const out = [];
  const call = shim(enginePort, ["engine", "status"], "", out);
  for (let attempt = 0; attempt < 200 && !out.length; attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(Buffer.concat(out).toString("utf8"), "started\n");
  resource.close();
  assert.equal((await call).code, 2);
  for (let attempt = 0; attempt < 200 && !entries(engine).length; attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(entries(engine)[0].exit_code, 143);
});
