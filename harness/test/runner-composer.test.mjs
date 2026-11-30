import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import test from "node:test";

import { gatewayTokenDatabase, readGatewayToken, runComposerLauncher } from "../lib/runner-composer.mjs";

const TOKEN = `ccs-${"a".repeat(32)}`;

// A stand-in for `nexus-composer --sidecar`: the stdio frames of the real
// sidecar, recording each stdin line in FAKE_SIDECAR_LOG.
const SIDECAR = `
const fs = require("node:fs"), readline = require("node:readline");
const log = (line) => fs.appendFileSync(process.env.FAKE_SIDECAR_LOG, line + "\\n");
log(JSON.stringify({ argv: process.argv.slice(2), telemetry: process.env.NEXUS_COMPOSER_TELEMETRY_CONSENT ?? null, composerHome: process.env.NEXUS_COMPOSER_HOME }));
const frames = (value) => (value ? JSON.parse(value) : null);
// xvfb-run and dbus may print plain lines; the launcher skips them.
process.stdout.write("dbus-daemon: not a frame\\n");
process.stdout.write(JSON.stringify({ type: "starting" }) + "\\n");
if (process.env.FAKE_STUBBORN) process.on("SIGTERM", () => {});
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  log(line);
  const frame = JSON.parse(line);
  if (frame.type === "auth") {
    process.stdout.write(JSON.stringify({ type: "log", message: "warming" }) + "\\n");
    for (const early of frames(process.env.FAKE_BEFORE_READY) ?? []) process.stdout.write(JSON.stringify(early) + "\\n");
    process.stdout.write(JSON.stringify({ type: "ready", url: "http://127.0.0.1:47000", version: "3.16.7", schemaVersion: 32, bridgeProtocol: 1, initStatus: null, ownership: "owner", ...frames(process.env.FAKE_READY) }) + "\\n");
    const later = frames(process.env.FAKE_AFTER_READY);
    if (later) setTimeout(() => {
      for (let i = 0; i < later.flood; i++) process.stdout.write(JSON.stringify({ type: "log", message: "x".repeat(200) }) + "\\n");
      process.stdout.write(JSON.stringify(later.frame) + "\\n");
    }, 200);
  }
  if (frame.type === "shutdown" && !process.env.FAKE_STUBBORN) {
    process.stdout.write(JSON.stringify({ type: "exiting" }) + "\\n");
    process.exit(0);
  }
});
`;

async function pod(t) {
  const root = await mkdtemp(join(tmpdir(), "hurdle-runner-composer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirs = {
    home: join(root, "composer-home"),
    handoffDir: join(root, "composer-handoff"),
    recordDir: join(root, "run", "composer"),
  };
  await Promise.all(Object.values(dirs).map((dir) => mkdir(dir, { recursive: true })));
  const keyFile = join(root, "provider-key");
  await writeFile(keyFile, "sk-provider-key\n");
  const sidecar = join(root, "sidecar.cjs");
  await writeFile(sidecar, SIDECAR);
  return { root, ...dirs, keyFile, sidecar, sidecarLog: join(root, "sidecar.log") };
}

function fakes(dirs) {
  const spawned = [];
  const invoked = [];
  const providerIds = ["one-nexus"];
  return {
    spawned,
    invoked,
    // The wrapper is recorded; the fake sidecar runs in its place.
    spawnProcess(command, args, options) {
      spawned.push({ command, args, env: options.env });
      return spawn(process.execPath, [dirs.sidecar, ...args.slice(-2)], options);
    },
    async fetch(url, init) {
      const command = new URL(url).pathname.replace("/v1/invoke/", "");
      invoked.push({ url, command, authorization: init.headers.authorization, body: JSON.parse(init.body) });
      // Composer's CodexRoutingStatus at aff8e050: One Nexus is the active
      // provider once enabled, and stays active after a create.
      if (command === "create_codex_gateway_provider") providerIds.push(`hurdle-${providerIds.length}`);
      const ok = {
        set_one_nexus_without_chatgpt_sign_in: { oneNexusWithoutChatgptSignIn: true, activeProviderId: "one-nexus", availableGatewayProviderIds: ["one-nexus"] },
        create_codex_gateway_provider: { activeProviderId: "one-nexus", availableGatewayProviderIds: [...providerIds] },
        select_codex_gateway_provider: { activeProviderId: "hurdle-1", availableGatewayProviderIds: [...providerIds] },
        start_proxy_server: { address: "127.0.0.1", port: 15721, startedAt: "2026-11-29T00:00:00Z" },
      }[command];
      return new Response(JSON.stringify(ok ? { ok } : { error: "unknown" }), { status: ok ? 200 : 404 });
    },
    async readGatewayToken(home) {
      assert.equal(home, dirs.home);
      return TOKEN;
    },
  };
}

const launcherInput = (dirs, fake, signal, fakeEnv = {}) => ({
  binary: "/opt/nexus-composer/nexus-composer",
  home: dirs.home,
  providers: [{
    displayName: "Hurdle runner",
    endpoint: "https://models.example.com/v1",
    keyFile: dirs.keyFile,
    models: [{ exposedModel: "gpt-5", upstreamModel: "upstream-gpt-5" }],
  }],
  handoffDir: dirs.handoffDir,
  recordDir: dirs.recordDir,
  env: { PATH: process.env.PATH, FAKE_SIDECAR_LOG: dirs.sidecarLog, NEXUS_COMPOSER_TELEMETRY_CONSENT: "granted", ...fakeEnv },
  signal,
  spawnProcess: fake.spawnProcess,
  fetch: fake.fetch,
  readGatewayToken: fake.readGatewayToken,
});

async function waitFor(path) {
  const deadline = Date.now() + 10_000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("the Composer launcher starts the sidecar, configures the gateway and hands off its token", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  const stop = new AbortController();
  const launcher = runComposerLauncher(launcherInput(dirs, fake, stop.signal));
  t.after(() => { stop.abort(); return launcher.catch(() => {}); });
  await waitFor(join(dirs.recordDir, "ready.json"));

  // 1-3: dbus-run-session, keyring unlock, xvfb-run -a <binary> --sidecar.
  const [{ command, args, env }] = fake.spawned;
  assert.equal(command, "dbus-run-session");
  assert.deepEqual(args.slice(0, 3), ["--", "bash", "-c"]);
  assert.match(args[3], /gnome-keyring-daemon --unlock --components=secrets/);
  assert.match(args[3], /exec xvfb-run -a "\$1" --sidecar$/);
  assert.deepEqual(args.slice(4), ["nexus-composer", "/opt/nexus-composer/nexus-composer"]);
  assert.equal(env.NEXUS_COMPOSER_HOME, dirs.home);
  // Composer refuses an isolated home that is the OS home or contains it.
  assert.ok(isAbsolute(env.HOME));
  assert.ok(!(env.HOME + sep).startsWith(dirs.home + sep), env.HOME);
  assert.equal((await stat(env.HOME)).mode & 0o777, 0o700);
  assert.equal(env.NEXUS_COMPOSER_TELEMETRY_CONSENT, undefined);

  // 4: the first stdin line is the auth frame, and its secret is the bridge's bearer.
  const lines = (await readFile(dirs.sidecarLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines[1].type, "auth");
  assert.equal(typeof lines[1].secret, "string");
  assert.ok(lines[1].secret.length >= 32);

  // 5-6: the gateway commands, in order, on the bridge the ready frame named.
  assert.deepEqual(fake.invoked.map(({ command: name }) => name), [
    "set_one_nexus_without_chatgpt_sign_in",
    "create_codex_gateway_provider",
    "select_codex_gateway_provider",
    "start_proxy_server",
  ]);
  assert.ok(fake.invoked.every(({ url, authorization }) => (
    url.startsWith("http://127.0.0.1:47000/v1/invoke/") && authorization === `Bearer ${lines[1].secret}`
  )));
  assert.deepEqual(fake.invoked[0].body, { enabled: true });
  assert.deepEqual(fake.invoked[1].body, { input: {
    displayName: "Hurdle runner",
    endpoint: "https://models.example.com/v1",
    apiKey: "sk-provider-key",
    models: [{ exposedModel: "gpt-5", upstreamModel: "upstream-gpt-5" }],
  } });
  assert.deepEqual(fake.invoked[2].body, { providerId: "hurdle-1" }, "the new provider, not One Nexus");

  // 7-8: the token is handed off owner-only; the ready record holds no secret.
  const handoffPath = join(dirs.handoffDir, "handoff.json");
  assert.equal((await stat(handoffPath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(handoffPath, "utf8")), { token: TOKEN, proxy: { address: "127.0.0.1", port: 15721 } });
  const readyText = await readFile(join(dirs.recordDir, "ready.json"), "utf8");
  // The pod name scopes the record to this pod, so a reused run volume's stale record is ignored.
  assert.deepEqual(JSON.parse(readyText), { pod: hostname(), version: "3.16.7", schemaVersion: 32, bridgeProtocol: 1 });
  assert.doesNotMatch(readyText, /ccs-|sk-provider-key|secret/);

  // Stopping the container shuts the sidecar down through its own frame.
  stop.abort();
  await launcher;
  const after = (await readFile(dirs.sidecarLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(after.at(-1), { type: "shutdown" });
  assert.equal(existsSync(join(dirs.recordDir, "exited.json")), false, "a requested stop is not a Composer failure");
  assert.equal(existsSync(env.HOME), false, "the launcher removes the sidecar's OS home");
});

test("an OS home that cannot be created leaves an exit record", async (t) => {
  const dirs = await pod(t);
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = join(dirs.recordDir, "missing");
  t.after(() => { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; });
  const fake = fakes(dirs);
  await assert.rejects(runComposerLauncher(launcherInput(dirs, fake)), { code: "ENOENT" });
  assert.equal(fake.spawned.length, 0);
  const exited = JSON.parse(await readFile(join(dirs.recordDir, "exited.json"), "utf8"));
  assert.deepEqual(exited, { pod: hostname(), reason: "cannot create the Composer OS home: ENOENT" });
});

test("every provider is created, the first is selected, and every key is redacted from the export", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  const claudeKey = join(dirs.root, "claude-key");
  await writeFile(claudeKey, "cpk-claude-proxy-key\n");
  const providers = [
    launcherInput(dirs, fake).providers[0],
    { displayName: "Claude proxy", endpoint: "http://cliproxyapi.hurdle-runner.svc:8317/v1", keyFile: claudeKey, models: [{ exposedModel: "claude-opus-5-5", upstreamModel: "onenexus13/claude-opus-5-5" }] },
  ];
  const sqlite3 = await usageClient(dirs, usageRows({ session_id: "cpk-claude-proxy-key", provider: "Claude proxy" }));
  const stop = new AbortController();
  const launcher = runComposerLauncher({ ...launcherInput(dirs, fake, stop.signal), providers, exportUsage: true, sqlite3 });
  t.after(() => { stop.abort(); return launcher.catch(() => {}); });
  await waitFor(join(dirs.recordDir, "ready.json"));

  assert.deepEqual(fake.invoked.map(({ command }) => command), [
    "set_one_nexus_without_chatgpt_sign_in",
    "create_codex_gateway_provider",
    "create_codex_gateway_provider",
    "select_codex_gateway_provider",
    "start_proxy_server",
  ]);
  const input = ({ displayName, endpoint, models }, apiKey) => ({ input: { displayName, endpoint, apiKey, models } });
  assert.deepEqual(fake.invoked[1].body, input(providers[0], "sk-provider-key"));
  assert.deepEqual(fake.invoked[2].body, input(providers[1], "cpk-claude-proxy-key"));
  assert.deepEqual(fake.invoked[3].body, { providerId: "hurdle-1" }, "the first provider is the default");

  stop.abort();
  await launcher;
  const text = await readFile(join(dirs.recordDir, "composer-usage.jsonl"), "utf8");
  assert.doesNotMatch(text, /cpk-claude|sk-provider|ccs-/);
  assert.equal(JSON.parse(text.split("\n")[0]).provider, "Claude proxy");
});

for (const [name, providers, message] of [
  ["no provider", [], /names no Composer provider/],
  ["two providers with one display name", [1, 2].map(() => ({ displayName: "A", endpoint: "https://a/v1", keyFile: "/secrets/a/key", models: [{ exposedModel: "m", upstreamModel: "m" }] })), /its own displayName/],
  ["a provider without models", [{ displayName: "A", endpoint: "https://a/v1", keyFile: "/secrets/a/key", models: [] }], /needs an endpoint, an absolute keyFile and models/],
]) {
  test(`a run config with ${name} stops the launcher before Composer gets a key`, async (t) => {
    const dirs = await pod(t);
    const fake = fakes(dirs);
    await assert.rejects(runComposerLauncher({ ...launcherInput(dirs, fake), providers }), message);
    assert.equal(fake.invoked.some(({ command }) => command === "create_codex_gateway_provider"), false);
    assert.ok(existsSync(join(dirs.recordDir, "exited.json")));
  });
}

test("a sidecar that dies after ready leaves an exit record and withdraws the handoff", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  let child;
  const spawnProcess = fake.spawnProcess;
  fake.spawnProcess = (...args) => (child = spawnProcess(...args));
  const launcher = runComposerLauncher(launcherInput(dirs, fake));
  await waitFor(join(dirs.recordDir, "ready.json"));
  child.kill("SIGKILL");
  await assert.rejects(launcher, /the Composer sidecar exited/);
  assert.equal(existsSync(join(dirs.handoffDir, "handoff.json")), false);
  const exited = JSON.parse(await readFile(join(dirs.recordDir, "exited.json"), "utf8"));
  assert.match(exited.reason, /the Composer sidecar exited/);
  assert.equal(exited.pod, hostname());
  assert.equal(existsSync(fake.spawned[0].env.HOME), false, "the launcher removes the sidecar's OS home");
});

test("the launcher keeps reading frames after ready and stops when Composer loses routing ownership", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  // Far more than a pipe buffer of frames, then the drift watcher's frame.
  const launcher = runComposerLauncher(launcherInput(dirs, fake, undefined, {
    FAKE_AFTER_READY: JSON.stringify({ flood: 5000, frame: { type: "ownership", ownership: "external", reason: "drift" } }),
  }));
  await waitFor(join(dirs.recordDir, "ready.json"));
  await assert.rejects(launcher, /routing ownership/);
  assert.equal(existsSync(join(dirs.handoffDir, "handoff.json")), false);
  assert.match(JSON.parse(await readFile(join(dirs.recordDir, "exited.json"), "utf8")).reason, /routing ownership/);
});

for (const [name, fakeEnv, message] of [
  ["an error frame before ready", { FAKE_BEFORE_READY: JSON.stringify([{ type: "error", code: "invalid_frame" }]) }, /invalid_frame/],
  ["a ready frame with an init error", { FAKE_READY: JSON.stringify({ initStatus: { kind: "db_version_too_new", db_version: 9999 } }) }, /db_version_too_new/],
  ["a ready frame with external ownership", { FAKE_READY: JSON.stringify({ ownership: "external" }) }, /routing ownership/],
]) {
  test(`${name} fails the start at once`, async (t) => {
    const dirs = await pod(t);
    const fake = fakes(dirs);
    const started = Date.now();
    await assert.rejects(runComposerLauncher({ ...launcherInput(dirs, fake, undefined, fakeEnv), startTimeoutMs: 10_000 }), message);
    assert.ok(Date.now() - started < 5_000, "not the start deadline");
    assert.deepEqual(fake.invoked, []);
    assert.ok(existsSync(join(dirs.recordDir, "exited.json")));
  });
}

test("a sidecar that ignores the shutdown frame and SIGTERM is killed", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  const stop = new AbortController();
  const launcher = runComposerLauncher({ ...launcherInput(dirs, fake, stop.signal, { FAKE_STUBBORN: "1" }), shutdownGraceMs: 50 });
  await waitFor(join(dirs.recordDir, "ready.json"));
  stop.abort();
  await launcher;
});

test("a restarted Composer container clears its earlier records and handoff before starting", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  // Same pod name: a container restart, which the pod check cannot tell apart.
  await writeFile(join(dirs.recordDir, "ready.json"), JSON.stringify({ pod: hostname(), version: "3.16.7", schemaVersion: 32 }));
  await writeFile(join(dirs.recordDir, "exited.json"), JSON.stringify({ pod: hostname(), reason: "earlier" }));
  await writeFile(join(dirs.handoffDir, "handoff.json"), JSON.stringify({ token: "stale-token", proxy: { address: "127.0.0.1", port: 1 } }));
  let stale;
  fake.spawnProcess = (command, args, options) => {
    stale = ["ready.json", "exited.json"].filter((name) => existsSync(join(dirs.recordDir, name)))
      .concat(existsSync(join(dirs.handoffDir, "handoff.json")) ? ["handoff.json"] : []);
    return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
  };
  await assert.rejects(runComposerLauncher({ ...launcherInput(dirs, fake), startTimeoutMs: 200, shutdownGraceMs: 50 }), /did not start within/);
  assert.deepEqual(stale, []);
});

test("a sidecar that never sends a frame fails within the start deadline", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  fake.spawnProcess = (command, args, options) => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
  await assert.rejects(runComposerLauncher({ ...launcherInput(dirs, fake), startTimeoutMs: 200, shutdownGraceMs: 50 }), /did not start within/);
  assert.ok(existsSync(join(dirs.recordDir, "exited.json")));
});

test("a failed gateway command stops the launcher without a handoff or a secret in the error", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  const fetch = fake.fetch;
  fake.fetch = async (url, init) => (url.endsWith("/select_codex_gateway_provider")
    ? new Response(JSON.stringify({ error: "nope" }), { status: 500 })
    : fetch(url, init));
  await assert.rejects(runComposerLauncher(launcherInput(dirs, fake)), (error) => {
    assert.match(error.message, /select_codex_gateway_provider failed: 500/);
    assert.doesNotMatch(error.message, /sk-provider-key|ccs-/);
    return true;
  });
  assert.equal(existsSync(join(dirs.handoffDir, "handoff.json")), false);
  assert.equal(existsSync(join(dirs.recordDir, "ready.json")), false);
});

for (const [name, override, message] of [
  ["a create that adds no provider", { create_codex_gateway_provider: { activeProviderId: "one-nexus", availableGatewayProviderIds: ["one-nexus"] } }, /created no gateway provider/],
  ["a select that leaves another provider active", { select_codex_gateway_provider: { activeProviderId: "one-nexus", availableGatewayProviderIds: ["one-nexus", "hurdle-1"] } }, /did not select/],
  ["a proxy without a port", { start_proxy_server: { address: "127.0.0.1" } }, /proxy address/],
  ["a proxy on a non-IP address", { start_proxy_server: { address: "localhost", port: 15721 } }, /proxy address/],
  ["a proxy off loopback", { start_proxy_server: { address: "0.0.0.0", port: 15721 } }, /proxy address/],
]) {
  test(`${name} stops the launcher before any handoff`, async (t) => {
    const dirs = await pod(t);
    const fake = fakes(dirs);
    const fetch = fake.fetch;
    fake.fetch = async (url, init) => {
      const command = new URL(url).pathname.replace("/v1/invoke/", "");
      if (!Object.hasOwn(override, command)) return fetch(url, init);
      await fetch(url, init);
      return new Response(JSON.stringify({ ok: override[command] }), { status: 200 });
    };
    await assert.rejects(runComposerLauncher(launcherInput(dirs, fake)), message);
    assert.equal(existsSync(join(dirs.handoffDir, "handoff.json")), false);
    assert.equal(existsSync(join(dirs.recordDir, "ready.json")), false);
  });
}

test("the gateway token must be a Composer gateway token", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  fake.readGatewayToken = async () => "not-a-gateway-token";
  await assert.rejects(runComposerLauncher(launcherInput(dirs, fake)), /gateway token/);
  assert.equal(existsSync(join(dirs.handoffDir, "handoff.json")), false);
});

test("a provider key shorter than 8 characters stops the launcher before Composer gets it", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  // Redacting a short key would rewrite matching text all over the usage export.
  await writeFile(dirs.keyFile, "sk-1\n");
  const stop = new AbortController();
  const launcher = runComposerLauncher(launcherInput(dirs, fake, stop.signal));
  t.after(() => { stop.abort(); return launcher.catch(() => {}); });
  await assert.rejects(Promise.race([launcher, waitFor(join(dirs.recordDir, "ready.json"))]), (error) => {
    assert.match(error.message, /provider key of Hurdle runner is shorter than 8 characters/);
    assert.doesNotMatch(error.message, /sk-1/);
    return true;
  });
  assert.equal(fake.invoked.some(({ command }) => command === "create_codex_gateway_provider"), false);
  assert.equal(existsSync(join(dirs.handoffDir, "handoff.json")), false);
});

test("the gateway token database is found under the Composer home", async (t) => {
  const dirs = await pod(t);
  assert.equal(await gatewayTokenDatabase(dirs.home), null);
  const nested = join(dirs.home, "profile", "data");
  await mkdir(nested, { recursive: true });
  await writeFile(join(nested, "nexus-composer.db"), "");
  assert.equal(await gatewayTokenDatabase(dirs.home), join(nested, "nexus-composer.db"));
  await mkdir(join(dirs.home, ".nexus-composer"));
  await writeFile(join(dirs.home, ".nexus-composer", "nexus-composer.db"), "");
  assert.equal(await gatewayTokenDatabase(dirs.home), join(dirs.home, ".nexus-composer", "nexus-composer.db"));
});

test("the gateway token is read read-only from Composer's settings table", async (t) => {
  const dirs = await pod(t);
  await mkdir(join(dirs.home, ".nexus-composer"));
  const database = join(dirs.home, ".nexus-composer", "nexus-composer.db");
  await writeFile(database, "");
  // A stand-in sqlite3 client that records its argv and prints the token.
  const client = join(dirs.root, "sqlite3");
  await writeFile(client, `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(join(dirs.root, "sqlite3.argv"))}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(${JSON.stringify(`${TOKEN}\n`)});
`, { mode: 0o755 });
  assert.equal(await readGatewayToken(dirs.home, { sqlite3: client }), TOKEN);
  assert.deepEqual(JSON.parse(await readFile(join(dirs.root, "sqlite3.argv"), "utf8")), [
    "-readonly", database, "SELECT value FROM settings WHERE key = 'claude_desktop_gateway_token'",
  ]);
});

// Composer's proxy_request_logs as `sqlite3 -json` prints them: created_at in
// unix seconds and total_cost_usd as text.
const usageRows = (extra = {}) => [
  { request_id: "req-1", session_id: "s1", created_at: 1796032805, provider: "Hurdle runner", model: "gpt-5", input_tokens: 1200, output_tokens: 300, cache_read_tokens: 64, cache_creation_tokens: null, total_cost_usd: "0.0125", status_code: 200, ...extra },
  { request_id: "req-2", session_id: "s1", created_at: 1796032806, provider: "Hurdle runner", model: "gpt-5", input_tokens: 800, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 32, total_cost_usd: "0.0075", status_code: 200 },
];

async function usageClient(dirs, rows) {
  await mkdir(join(dirs.home, ".nexus-composer"));
  await writeFile(join(dirs.home, ".nexus-composer", "nexus-composer.db"), "");
  const client = join(dirs.root, "sqlite3");
  await writeFile(client, `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(join(dirs.root, "sqlite3.argv"))}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(${JSON.stringify(rows.length ? JSON.stringify(rows) : "")});
`, { mode: 0o755 });
  return client;
}

test("a stopped launcher exports Composer's usage rows for the run as composer/composer-usage.jsonl", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  // Composer's own record directory: <runVolume>/hurdle has one writer, the controller.
  const exportDir = dirs.recordDir;
  const controllerDir = join(dirs.root, "run", "hurdle");
  // An earlier Job's export on a reused run volume.
  await writeFile(join(exportDir, "composer-usage.jsonl"), "{\"earlier\":true}\n");
  // A row carrying the gateway token and the provider key, as a leak would.
  const sqlite3 = await usageClient(dirs, usageRows({ model: `gpt-5 ${TOKEN}`, session_id: "sk-provider-key" }));
  const stop = new AbortController();
  const started = Date.now();
  const launcher = runComposerLauncher({ ...launcherInput(dirs, fake, stop.signal), exportUsage: true, sqlite3 });
  t.after(() => { stop.abort(); return launcher.catch(() => {}); });
  await waitFor(join(dirs.recordDir, "ready.json"));
  assert.equal(existsSync(join(exportDir, "composer-usage.jsonl")), false, "an earlier Job's rows are cleared at start");
  stop.abort();
  await launcher;

  const argv = JSON.parse(await readFile(join(dirs.root, "sqlite3.argv"), "utf8"));
  assert.deepEqual(argv.slice(0, 3), ["-readonly", "-json", join(dirs.home, ".nexus-composer", "nexus-composer.db")]);
  assert.match(argv[3], /FROM proxy_request_logs/);
  // Only the rows Composer's proxy logged: imported session-log rows would count twice.
  assert.match(argv[3], /COALESCE\(l\.data_source, 'proxy'\) = 'proxy'/);
  // The run window starts when the launcher did.
  const since = Number(argv[3].match(/created_at >= (\d+)/)[1]);
  assert.ok(Math.abs(since - Math.floor(started / 1000)) <= 1, argv[3]);

  assert.equal(existsSync(controllerDir), false, "Composer writes nothing under <runVolume>/hurdle");
  const file = join(exportDir, "composer-usage.jsonl");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const text = await readFile(file, "utf8");
  assert.doesNotMatch(text, /ccs-|sk-provider/);
  const rows = text.trim().split("\n").map((line) => JSON.parse(line));
  // Exactly the v1 contract row the evaluator accepts (build contract §3).
  assert.deepEqual(rows, [
    { v: 1, request_id: "req-1", session_id: "<REDACTED>", created_at: "2026-11-30T10:00:05.000Z", provider: "Hurdle runner", model: "gpt-5 <REDACTED>", input_tokens: 1200, output_tokens: 300, cache_read_tokens: 64, cache_creation_tokens: 0, total_cost_usd: 0.0125, status_code: 200 },
    { v: 1, request_id: "req-2", session_id: "s1", created_at: "2026-11-30T10:00:06.000Z", provider: "Hurdle runner", model: "gpt-5", input_tokens: 800, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 32, total_cost_usd: 0.0075, status_code: 200 },
  ]);
});
