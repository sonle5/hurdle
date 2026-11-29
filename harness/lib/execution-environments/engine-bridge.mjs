import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:os";
import { posix } from "node:path";

// The controller side of the sandbox's `nexus-compiler` shim. The Agent runs
// the shim; its argv and stdin cross the socket on an engine stream and are
// run here, on the controller host, as an operator-configured command prefix
// (such as `kubectl exec ... -- python3 -m nexus_compiler`) plus the argv this
// bridge validated. Credentials the prefix needs stay in this process's
// environment; the sandbox sees only the call's stdout, stderr and exit code.
//
// The operator picks the profile and the pinned values; nothing the Agent
// sends can choose them. A pinned flag the Agent repeats or gives another
// value is refused, not replaced. Every call, refusals included, is one line
// of `engine-calls.jsonl`.
//
// Stopping the local command does not stop the remote one: `kubectl exec`
// may leave nexus_compiler running, and the allowlist has no verb that could
// cancel or confirm it. So a submit or lock the bridge stops while it still
// runs holds the engine: every later submit or lock on a bridge sharing the
// hold is refused as `remote-unconfirmed`, while status and records still
// run so the Agent and the operator can see what the engine is doing.

export const DEFAULT_STDIN_MAX_BYTES = 1024 * 1024;
export const DEFAULT_OUTPUT_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_STATUS_MIN_INTERVAL_MS = 5_000;
// The call log stays in the controller's memory until the run ends.
export const DEFAULT_LOG_MAX_BYTES = 16 * 1024 * 1024;
const LOG_MARKER_RESERVE_BYTES = 1024;
// What a line can add beyond the entry it is checked as: the `v`, `seq` and
// `profile` fields, and a running call's exit code, refusal and byte counts.
const LOG_LINE_SLACK_BYTES = 256;
// A GPU session's `--hours` books the node for that long. nexus_compiler
// reads 0 as no bound at all, and a fraction of an hour only shaves the budget
// without booking a session an engine could use, so an hour is the least.
const MIN_GPU_HOURS = 1;
const KILL_GRACE_MS = 5_000;
const MAX_REQUEST_LINE_BYTES = 64 * 1024;

// Response frames to the shim: a type byte, a 4-byte big-endian length, then
// the body. The exit frame is last and carries {exit_code, refused}.
export const FRAME = Object.freeze({ stdout: 1, stderr: 2, exit: 3 });

const value = (check) => ({ takes: true, check });
const flag = { takes: false };
const positiveInteger = value((text) => /^[1-9][0-9]*$/.test(text));
// Any decimal number; the call refuses one below MIN_GPU_HOURS as `budget`.
const decimal = value((text) => /^-?[0-9]+(\.[0-9]+)?$/.test(text));

// Per verb: its argv head, then its flags in the order the run argv lists
// them. `pin` names the operator value a pinned flag always carries.
const VERBS = Object.freeze({
  submit: {
    head: ["engine", "submit"],
    flags: {
      "--engine-id": { pin: "engineId" },
      "--tier": value((text) => text === "fast" || text === "slow"),
      "--forward": value((text) => text === "-"),
      "--root": { pin: "root" },
    },
  },
  status: { head: ["engine", "status"], flags: { "--root": { pin: "root" } } },
  records: { head: ["engine", "records"], flags: { "--root": { pin: "root" }, "--hold": flag } },
  lock: {
    head: ["lock"],
    flags: {
      "--task": { pin: "task" },
      "--start-root": { pin: "startRoot" },
      "--model-dir": { pin: "modelDir" },
      "--runtime": { pin: "runtime" },
      // The CPU pass reads the model file on stdin; the recipe is the one
      // placed under the start root (no --inferencex: the controller has no git).
      "--model-file": value((text) => text === "-"),
      "--n-max": positiveInteger,
      "--traces": { pin: "traces" },
      "--agentx": { pin: "agentx" },
      "--reproduce": flag,
      "--repeats": positiveInteger,
      "--measure": flag,
      "--hours": decimal,
      "--depths": value((text) => /^[0-9]+(,[0-9]+)*$/.test(text)),
    },
  },
  check: {
    head: ["check"],
    flags: {
      "--lock": { pin: "lock" },
      "--model-dir": { pin: "modelDir" },
      "--runtime": { pin: "runtime" },
    },
  },
});

export const PROFILES = Object.freeze({
  loop: Object.freeze({ verbs: ["submit", "status", "records"], pins: ["root", "engineId"] }),
  setup: Object.freeze({
    verbs: ["lock", "check", "status", "records"],
    pins: ["root", "task", "startRoot", "modelDir", "runtime", "traces", "agentx"],
  }),
});

// Pins the bridge derives from the operator's: `check` reads the run's own lock.
const DERIVED_PINS = Object.freeze({
  setup: (pins) => ({ lock: posix.join(pins.startRoot, "lock.json") }),
});

function nonEmptyString(text) {
  return typeof text === "string" && text.length > 0 && !text.includes("\0");
}

export function normalizeEngineBridgeConfig({
  profile,
  command,
  env = process.env,
  pins = {},
  budgetHours = null,
  stdinMaxBytes = DEFAULT_STDIN_MAX_BYTES,
  outputMaxBytes = DEFAULT_OUTPUT_MAX_BYTES,
  statusMinIntervalMs = DEFAULT_STATUS_MIN_INTERVAL_MS,
  logMaxBytes = DEFAULT_LOG_MAX_BYTES,
  ...rest
} = {}) {
  if (Object.keys(rest).length) throw new TypeError(`Unknown engine bridge setting: ${Object.keys(rest)[0]}`);
  if (!Object.hasOwn(PROFILES, profile)) throw new TypeError("Engine bridge profile must be loop or setup");
  if (!Array.isArray(command) || command.length === 0 || !command.every(nonEmptyString))
    throw new TypeError("Engine bridge command must be a non-empty argv prefix");
  for (const name of PROFILES[profile].pins)
    if (!nonEmptyString(pins[name])) throw new TypeError(`Engine bridge ${profile} profile requires pin ${name}`);
  if (budgetHours !== null && !(Number.isFinite(budgetHours) && budgetHours >= 0))
    throw new TypeError("Engine bridge budgetHours must be a non-negative number");
  for (const [name, bound] of Object.entries({ stdinMaxBytes, outputMaxBytes, statusMinIntervalMs, logMaxBytes }))
    if (!Number.isSafeInteger(bound) || bound < 0) throw new TypeError(`Engine bridge ${name} must be a non-negative integer`);
  return Object.freeze({
    profile, command: Object.freeze([...command]), env,
    pins: Object.freeze({ ...pins, ...DERIVED_PINS[profile]?.(pins) }),
    budgetHours, stdinMaxBytes, outputMaxBytes, statusMinIntervalMs, logMaxBytes,
  });
}

function refusal(code, verb = null) {
  return { refused: code, verb };
}

// Names the call's verb from its head, or refuses it for this profile.
function verbOf(profile, argv) {
  const verb = argv[0] === "engine" ? argv[1] : argv[0];
  if (!Object.hasOwn(VERBS, verb) || !PROFILES[profile].verbs.includes(verb)) return null;
  return VERBS[verb].head.every((word, index) => argv[index] === word) ? verb : null;
}

// Validates the Agent's argv and returns the argv to run, or a refusal.
export function resolveEngineArgv(config, argv) {
  if (!Array.isArray(argv) || !argv.every((word) => typeof word === "string" && !word.includes("\0")))
    return refusal("verb-not-allowed");
  const verb = verbOf(config.profile, argv);
  if (!verb) return refusal("verb-not-allowed");
  const { head, flags } = VERBS[verb];
  const given = new Map();
  const words = argv.slice(head.length);
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const equals = word.indexOf("=");
    const name = word.startsWith("--") && equals > 0 ? word.slice(0, equals) : word;
    const spec = Object.hasOwn(flags, name) ? flags[name] : null;
    if (!spec) return refusal("flag-not-allowed", verb);
    const takes = spec.pin !== undefined || spec.takes;
    let text = null;
    if (equals > 0 && name !== word) {
      if (!takes) return refusal("flag-not-allowed", verb);
      text = word.slice(equals + 1);
    } else if (takes) {
      if (index + 1 >= words.length) return refusal("flag-not-allowed", verb);
      text = words[++index];
    }
    if (given.has(name)) return refusal(spec.pin !== undefined ? "pinned-flag" : "flag-not-allowed", verb);
    if (spec.pin !== undefined) {
      if (text !== config.pins[spec.pin]) return refusal("pinned-flag", verb);
    } else if (takes && !spec.check(text)) {
      return refusal("flag-not-allowed", verb);
    }
    given.set(name, text);
  }
  const run = [...head];
  for (const [name, spec] of Object.entries(flags)) {
    if (spec.pin !== undefined) run.push(name, config.pins[spec.pin]);
    else if (name === "--hold") run.push(name);
    else if (given.has(name)) run.push(...(spec.takes ? [name, given.get(name)] : [name]));
  }
  return {
    verb, argv: run,
    hours: given.has("--hours") ? Number(given.get("--hours")) : null,
    gpu: given.has("--measure") || given.has("--reproduce"),
  };
}

// Follows a tar stream block by block and reports when its end-of-archive
// marker, two zero header blocks, has passed. Entry bodies are skipped by
// their header's size, so a body of zeros is not mistaken for the marker.
export function createTarEndScanner() {
  let pending = Buffer.alloc(0);
  let skip = 0;
  let zeros = 0;
  let ended = false;
  return {
    get ended() { return ended; },
    push(chunk) {
      if (ended) return true;
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let offset = 0;
      while (!ended && pending.length - offset >= 512) {
        const block = pending.subarray(offset, offset + 512);
        offset += 512;
        if (skip > 0) { skip -= 1; continue; }
        if (block.every((byte) => byte === 0)) {
          zeros += 1;
          if (zeros === 2) ended = true;
          continue;
        }
        zeros = 0;
        const field = block.subarray(124, 136);
        // GNU base-256 sizes set the top bit; anything that large is past the cap.
        const size = field[0] & 0x80
          ? Number.MAX_SAFE_INTEGER
          : Number.parseInt(field.toString("latin1").replace(/[\0 ]+$/, "").trim() || "0", 8);
        skip = Number.isFinite(size) ? Math.ceil(size / 512) : Number.MAX_SAFE_INTEGER;
      }
      pending = pending.subarray(offset);
      return ended;
    },
  };
}

function hex(hash) {
  return hash.digest("hex");
}

// A logged argv word is cut to this many characters, so no word the Agent
// chose can make a line large.
const LOGGED_WORD_MAX_CHARS = 512;

function loggedWords(argv) {
  if (!Array.isArray(argv) || !argv.every((word) => typeof word === "string")) return [];
  return argv.map((word) => word.length > LOGGED_WORD_MAX_CHARS ? `${word.slice(0, LOGGED_WORD_MAX_CHARS)}…` : word);
}

// What a refusal before the verb is known logs of the Agent's argv: its word
// count, the size of its JSON form and that form's sha256.
function argvDigest(argv) {
  const encoded = Buffer.from(JSON.stringify(Array.isArray(argv) ? argv : null));
  return {
    argv_words: Array.isArray(argv) ? argv.length : 0,
    argv_bytes: encoded.length,
    argv_sha256: hex(createHash("sha256").update(encoded)),
  };
}

function frame(type, body) {
  const head = Buffer.allocUnsafe(5);
  head[0] = type;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

function hold(output, pending) {
  if (typeof pending?.then !== "function") return;
  output.pause();
  pending.then(() => output.resume());
}

function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return false;
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
  timer.unref?.();
  child.once("exit", () => clearTimeout(timer));
  return true;
}

// The hours one cell's bridges share, so a retried attempt cannot book the
// budget again.
export function createEngineBudget(settings) {
  return { remainingHours: normalizeEngineBridgeConfig(settings).budgetHours };
}

// The verbs whose remote command takes the engine (a queued job, a GPU
// session). Stopping one here stops only the local command (such as
// `kubectl exec`); the remote command may keep running, and nothing tells
// this side when it ends.
const ENGINE_VERBS = new Set(["submit", "lock"]);

// Shared by every bridge on one engine. Once a call of an engine verb is
// stopped before it ended, `verb` names it and no engine verb runs again on
// that engine: the bridge cannot confirm the remote command stopped.
export function createEngineHold() {
  return { verb: null };
}

export function createEngineBridge(settings, {
  spawnProcess = spawn, now = () => new Date(), budget = createEngineBudget(settings), engineHold = createEngineHold(),
} = {}) {
  const config = normalizeEngineBridgeConfig(settings);
  const lines = [];
  let logBytes = 0;
  // Bytes kept for the lines of the calls still running.
  let reserved = 0;
  let capped = false;
  const inFlight = new Set();
  const children = new Map();
  let lastStatusAt = null;
  let closed = false;

  function append(entry) {
    const line = `${JSON.stringify({ v: 1, seq: lines.length + 1, profile: config.profile, ...entry })}\n`;
    logBytes += Buffer.byteLength(line);
    lines.push(line);
  }

  // The bytes a line of this entry can take, with its `v`, `seq` and
  // `profile` and, for a call that runs, its outcome.
  const cost = (entry) => Buffer.byteLength(JSON.stringify(entry)) + LOG_LINE_SLACK_BYTES;
  // Whether a line of this cost still fits under the log cap beside the lines
  // the running calls reserved, keeping room for the one `log-capped` marker.
  const fits = (bytes) => logBytes + reserved + bytes + LOG_MARKER_RESERVE_BYTES <= config.logMaxBytes;

  // One call: `stdin` is its bytes, or null when the shim sent more than the
  // bound. `onStdout`/`onStderr` receive output as it arrives; one that
  // returns a promise holds the process's output until it settles. Resolves
  // with {exitCode, refused} once the call's line is logged.
  async function call({ argv, stdin, stdinBytes = stdin?.length ?? 0, stdinSha256 }, { onStdout = () => {}, onStderr = () => {}, signal } = {}) {
    // Past the log cap nothing more runs or is logged; the marker said so.
    if (capped) return { exitCode: null, refused: "rate-limited" };
    const startedAt = now().toISOString();
    const base = {
      stdin_bytes: stdinBytes,
      stdin_sha256: stdinSha256 ?? hex(createHash("sha256").update(stdin ?? Buffer.alloc(0))),
    };
    const line = (verb, words, code) => ({
      verb, argv: words, started_at: startedAt, ended_at: now().toISOString(),
      exit_code: null, refused: code, ...base,
      stdout_bytes: 0, stdout_sha256: hex(createHash("sha256")), stderr_bytes: 0, truncated: false,
      // Before the verb is known the Agent's words are not logged, only their shape.
      ...(verb === null ? argvDigest(argv) : {}),
    });
    const logCapped = () => {
      capped = true;
      // The marker reserve keeps room for it; this check makes the cap hold
      // even if it did not.
      const marker = line(null, [], "log-capped");
      if (fits(cost(marker) - LOG_MARKER_RESERVE_BYTES)) append(marker);
      return { exitCode: null, refused: "rate-limited" };
    };
    // A refused call ran nothing; its line records the argv it would have run
    // once that is known, otherwise only the shape of the Agent's own argv.
    const refuse = (code, verb, logged = argv) => {
      const entry = line(verb, verb === null ? [] : loggedWords(logged), code);
      if (!fits(cost(entry))) return logCapped();
      append(entry);
      return { exitCode: null, refused: code };
    };
    const resolved = resolveEngineArgv(config, argv);
    if (resolved.refused) return refuse(resolved.refused, resolved.verb);
    const { verb } = resolved;
    // A call runs only when its own line, ended, fits beside the others'.
    const lineBytes = cost(line(verb, loggedWords(resolved.argv), null));
    if (!fits(lineBytes)) return logCapped();
    // The run is ending: nothing new starts.
    if (closed) return refuse("closed", verb, resolved.argv);
    if (stdin === null) return refuse("stdin-too-large", verb, resolved.argv);
    if (inFlight.has(verb)) return refuse("in-flight", verb, resolved.argv);
    if (engineHold.verb !== null && ENGINE_VERBS.has(verb)) return refuse("remote-unconfirmed", verb, resolved.argv);
    const startedMs = Date.parse(startedAt);
    if (verb === "status" && lastStatusAt !== null && startedMs - lastStatusAt < config.statusMinIntervalMs)
      return refuse("rate-limited", verb, resolved.argv);
    // Below MIN_GPU_HOURS, or not a finite number, a session is refused.
    if (resolved.hours !== null && !(Number.isFinite(resolved.hours) && resolved.hours >= MIN_GPU_HOURS))
      return refuse("budget", verb, resolved.argv);
    // With a budget, a GPU session must name its hours: one without them
    // would run unbudgeted on any runner that does not book.
    if (budget.remainingHours !== null && (resolved.hours === null ? resolved.gpu : resolved.hours > budget.remainingHours))
      return refuse("budget", verb, resolved.argv);
    if (verb === "status") lastStatusAt = startedMs;
    // Hours are spent when the call starts: the GPU session is booked whether
    // or not the call later succeeds. A command that never started booked
    // nothing, so its hours come back.
    const booked = resolved.hours !== null && budget.remainingHours !== null ? resolved.hours : 0;
    if (booked) budget.remainingHours -= booked;
    inFlight.add(verb);
    reserved += lineBytes;
    try {
      const result = await run(verb, resolved.argv, stdin, startedAt, base, { onStdout, onStderr, signal,
        release: () => { reserved -= lineBytes; } });
      if (result.refused === "spawn-failed" && booked) budget.remainingHours += booked;
      return result;
    } finally {
      inFlight.delete(verb);
    }
  }

  function run(verb, argv, stdin, startedAt, base, { onStdout, onStderr, signal, release }) {
    return new Promise((resolve) => {
      const stdoutHash = createHash("sha256");
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let refused = null;
      let settled = false;
      const tar = verb === "records" ? createTarEndScanner() : null;
      let child;
      const finish = (exitCode) => {
        if (settled) return;
        settled = true;
        children.delete(child);
        signal?.removeEventListener("abort", abort);
        if (!refused && tar && !tar.ended) refused = "unterminated-tar";
        const code = refused ? null : exitCode;
        append({
          verb, argv: loggedWords(argv), started_at: startedAt, ended_at: now().toISOString(),
          exit_code: code, refused, ...base,
          stdout_bytes: stdoutBytes, stdout_sha256: hex(stdoutHash), stderr_bytes: stderrBytes,
          truncated: refused === "output-cap",
        });
        release();
        resolve({ exitCode: code, refused });
      };
      // A command that cannot be started (missing, not executable) ran
      // nothing: like `output-cap`, it is a refusal with no exit code.
      const spawnFailed = () => { refused ??= "spawn-failed"; finish(null); };
      // Stopping a running engine verb leaves its remote command unconfirmed.
      const stop = () => { if (stopChild(child) && ENGINE_VERBS.has(verb)) engineHold.verb ??= verb; };
      const abort = () => { if (child) stop(); };
      try {
        child = spawnProcess(config.command[0], [...config.command.slice(1), ...argv], {
          shell: false, env: config.env, stdio: ["pipe", "pipe", "pipe"],
        });
      } catch {
        return spawnFailed();
      }
      children.set(child, stop);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted || closed) abort();
      child.stdin.on("error", () => {});
      // `records --hold` exits only once its stdin ends, which is when the
      // whole archive has arrived here; the other verbs get the shim's stdin.
      if (!tar) child.stdin.end(stdin);
      const overCap = () => { refused ??= "output-cap"; stop(); };
      child.stdout.on("data", (chunk) => {
        if (refused) return;
        const room = config.outputMaxBytes - stdoutBytes;
        const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
        stdoutBytes += kept.length;
        stdoutHash.update(kept);
        if (kept.length) hold(child.stdout, onStdout(kept));
        if (kept.length < chunk.length) return overCap();
        if (tar?.push(kept)) child.stdin.end();
      });
      child.stderr.on("data", (chunk) => {
        if (refused) return;
        const room = config.outputMaxBytes - stderrBytes;
        const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
        stderrBytes += kept.length;
        if (kept.length) hold(child.stderr, onStderr(kept));
        if (kept.length < chunk.length) overCap();
      });
      // Only a process that never started has no pid. A started one can still
      // report an error (a failed kill); it stays tracked until it closes.
      child.on("error", () => { if (child.pid === undefined) spawnFailed(); });
      // A process killed by a signal has no exit code; it is logged as the
      // shell's 128 + signo, so only a refused call has `exit_code: null`.
      child.once("close", (exitCode, signalName) =>
        finish(exitCode ?? (signalName ? 128 + constants.signals[signalName] : null)));
    });
  }

  // Serves one engine stream: the shim's `{"argv":[...]}` line, then its stdin
  // until FIN. The answer is stdout and stderr frames, then the exit frame,
  // then FIN. The stream closing before the call ends stops its process.
  function handle(stream) {
    stream.on("error", () => {});
    const controller = new AbortController();
    stream.once("close", () => controller.abort());
    let head = Buffer.alloc(0);
    let request = null;
    const hash = createHash("sha256");
    const parts = [];
    let bytes = 0;
    let overflow = false;
    let started = false;
    // A slow socket holds back the process's output rather than buffering it.
    const send = (type, body) => {
      if (stream.destroyed || !stream.writable || stream.write(frame(type, body))) return undefined;
      return new Promise((resume) => {
        const done = () => { stream.off("drain", done); stream.off("close", done); resume(); };
        stream.once("drain", done);
        stream.once("close", done);
      });
    };
    const start = () => {
      if (started) return;
      started = true;
      stream.removeListener("data", onData);
      stream.resume();
      const argv = Array.isArray(request?.argv) ? request.argv : null;
      call({
        argv, stdin: overflow ? null : Buffer.concat(parts), stdinBytes: bytes, stdinSha256: hex(hash),
      }, {
        onStdout: (chunk) => send(FRAME.stdout, chunk),
        onStderr: (chunk) => send(FRAME.stderr, chunk),
        signal: controller.signal,
      }).then(({ exitCode, refused }) => {
        send(FRAME.exit, Buffer.from(JSON.stringify({ exit_code: exitCode, refused })));
        if (!stream.destroyed) stream.end();
      });
    };
    const takeStdin = (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
      if (bytes > config.stdinMaxBytes) {
        overflow = true;
        return start();
      }
      parts.push(chunk);
    };
    const onData = (chunk) => {
      if (request) return takeStdin(chunk);
      head = Buffer.concat([head, chunk]);
      const index = head.indexOf(0x0a);
      if (index < 0) {
        if (head.length > MAX_REQUEST_LINE_BYTES) start();
        return;
      }
      try { request = JSON.parse(head.subarray(0, index).toString("utf8")) ?? {}; } catch { request = {}; }
      const rest = head.subarray(index + 1);
      head = Buffer.alloc(0);
      if (rest.length) takeStdin(rest);
    };
    stream.on("data", onData);
    stream.once("end", start);
  }

  return Object.freeze({
    config,
    call,
    handle,
    log: () => Buffer.from(lines.join("")),
    get remainingHours() { return budget.remainingHours; },
    // Stops every call still running and waits for their processes to exit.
    async close() {
      closed = true;
      await Promise.all([...children].map(([child, stop]) => new Promise((done) => {
        if (child.exitCode !== null || child.signalCode !== null) return done();
        child.once("close", done);
        stop();
      })));
    },
  });
}
