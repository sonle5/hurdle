import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { gatewayTokenDatabase, readGatewayToken, runComposerLauncher } from "../lib/runner-composer.mjs";

const TOKEN = `ccs-${"a".repeat(32)}`;

// A stand-in for `nexus-composer --sidecar`: the stdio frames of the real
// sidecar, recording each stdin line in FAKE_SIDECAR_LOG.
const SIDECAR = `
const fs = require("node:fs"), readline = require("node:readline");
const log = (line) => fs.appendFileSync(process.env.FAKE_SIDECAR_LOG, line + "\\n");
log(JSON.stringify({ argv: process.argv.slice(2), telemetry: process.env.NEXUS_COMPOSER_TELEMETRY_CONSENT ?? null, composerHome: process.env.NEXUS_COMPOSER_HOME }));
process.stdout.write(JSON.stringify({ type: "starting" }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  log(line);
  const frame = JSON.parse(line);
  if (frame.type === "auth") {
    process.stdout.write(JSON.stringify({ type: "log", message: "warming" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "ready", url: "http://127.0.0.1:47000", version: "3.16.7", schemaVersion: 32, bridgeProtocol: 1 }) + "\\n");
  }
  if (frame.type === "shutdown") {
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
      const ok = {
        set_one_nexus_without_chatgpt_sign_in: { oneNexusWithoutChatgptSignIn: true },
        create_codex_gateway_provider: { activeProviderId: null, availableGatewayProviderIds: ["old", "provider-1"] },
        select_codex_gateway_provider: {},
        start_proxy_server: { port: 15721 },
      }[command];
      return new Response(JSON.stringify(ok ? { ok } : { error: "unknown" }), { status: ok ? 200 : 404 });
    },
    async readGatewayToken(home) {
      assert.equal(home, dirs.home);
      return TOKEN;
    },
  };
}

const launcherInput = (dirs, fake, signal) => ({
  binary: "/opt/nexus-composer/nexus-composer",
  home: dirs.home,
  keyFile: dirs.keyFile,
  endpoint: "https://models.example.com/v1",
  models: [{ exposedModel: "gpt-5", upstreamModel: "upstream-gpt-5" }],
  handoffDir: dirs.handoffDir,
  recordDir: dirs.recordDir,
  env: { PATH: process.env.PATH, FAKE_SIDECAR_LOG: dirs.sidecarLog, NEXUS_COMPOSER_TELEMETRY_CONSENT: "granted" },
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
  assert.equal(env.HOME, dirs.home);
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
  assert.deepEqual(fake.invoked[2].body, { providerId: "provider-1" });

  // 7-8: the token is handed off owner-only; the ready record holds no secret.
  const handoffPath = join(dirs.handoffDir, "handoff.json");
  assert.equal((await stat(handoffPath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(handoffPath, "utf8")), { token: TOKEN, proxy: { address: "127.0.0.1", port: 15721 } });
  const readyText = await readFile(join(dirs.recordDir, "ready.json"), "utf8");
  assert.deepEqual(JSON.parse(readyText), { version: "3.16.7", schemaVersion: 32, bridgeProtocol: 1 });
  assert.doesNotMatch(readyText, /ccs-|sk-provider-key|secret/);

  // Stopping the container shuts the sidecar down through its own frame.
  stop.abort();
  await launcher;
  const after = (await readFile(dirs.sidecarLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(after.at(-1), { type: "shutdown" });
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

test("the gateway token must be a Composer gateway token", async (t) => {
  const dirs = await pod(t);
  const fake = fakes(dirs);
  fake.readGatewayToken = async () => "not-a-gateway-token";
  await assert.rejects(runComposerLauncher(launcherInput(dirs, fake)), /gateway token/);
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
