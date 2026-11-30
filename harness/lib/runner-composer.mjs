import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import { redactSecretText } from "./evidence-redaction.mjs";
import { clearExports, COMPOSER_EXPORT, exportComposerUsage } from "./runner-export.mjs";

const execFileAsync = promisify(execFile);

// The runner pod's Composer container (docs/runner-pod.md). Composer's sidecar
// holds the provider keys in its keyring and serves a loopback model proxy; the
// launcher configures it as a Codex gateway and hands the proxy's address and
// gateway token to the Guardian container through `composer-handoff`.

// dbus-run-session gives the sidecar a session bus; the keyring is unlocked
// with a throwaway password, because nothing outlives this container.
const KEYRING_UNLOCK = 'eval "$(head -c 24 /dev/urandom | base64 | gnome-keyring-daemon --unlock --components=secrets)"';
const GATEWAY_TOKEN = /^ccs-[A-Za-z0-9_-]{32}$/;
const DATABASE = "nexus-composer.db";
// The design keeps Composer's proxy on the pod's loopback.
const LOOPBACK = new Set(["127.0.0.1", "::1"]);
// `owner` routes the shared data folder and `isolated` a private profile;
// `external` means another Composer owns routing and the bridge is read-only.
const ROUTING = new Set(["owner", "isolated"]);

async function writeAtomic(file, value) {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, file);
}

// Composer keeps its database at <home>/.nexus-composer; older layouts nest it
// elsewhere under the home.
export async function gatewayTokenDatabase(home) {
  const preferred = join(home, ".nexus-composer", DATABASE);
  if (await stat(preferred).then((info) => info.isFile(), () => false)) return preferred;
  const entries = await readdir(home, { recursive: true, withFileTypes: true }).catch(() => []);
  const found = entries.find((entry) => entry.isFile() && entry.name === DATABASE);
  return found ? join(found.parentPath, found.name) : null;
}

// Read-only, with the Composer image's sqlite3 client, after the call that
// creates the token. Its output is never logged.
export async function readGatewayToken(home, { sqlite3 = "sqlite3" } = {}) {
  const path = await gatewayTokenDatabase(home);
  if (!path) throw new Error("Composer's database was not found");
  const { stdout } = await execFileAsync(sqlite3, [
    "-readonly", path, "SELECT value FROM settings WHERE key = 'claude_desktop_gateway_token'",
  ], { timeout: 10_000 });
  return stdout.trim() || null;
}

// Frames are JSON lines; dbus-run-session and xvfb-run may print plain lines
// on the same stdout, which are skipped.
function frameReader(stdout) {
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
  return async () => {
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw new Error("the Composer sidecar closed its output");
      try {
        const frame = JSON.parse(value);
        if (typeof frame?.type === "string") return frame;
      } catch {
        // Not a frame.
      }
    }
  };
}

function validProxy(proxy) {
  return LOOPBACK.has(proxy?.address) && Number.isSafeInteger(proxy?.port) && proxy.port >= 1 && proxy.port <= 65535;
}

// Each provider's display name is the `provider` of its usage rows, so the
// names must tell the providers apart.
function checkProviders(providers) {
  if (!Array.isArray(providers) || providers.length === 0) throw new Error("the run config names no Composer provider");
  const names = new Set();
  for (const provider of providers) {
    const { displayName, endpoint, keyFile, models } = provider ?? {};
    if (typeof displayName !== "string" || !displayName.trim() || names.has(displayName)) {
      throw new Error("each Composer provider needs its own displayName");
    }
    names.add(displayName);
    if (typeof endpoint !== "string" || typeof keyFile !== "string" || !keyFile.startsWith("/") || !Array.isArray(models) || models.length === 0) {
      throw new Error(`the Composer provider ${displayName} needs an endpoint, an absolute keyFile and models`);
    }
  }
}

const lostRouting = (ownership) => new Error(`Composer does not hold routing ownership (${ownership ?? "unknown"})`);

// Runs for the container's life: resolves once `signal` aborts and the sidecar
// has shut down, and rejects when any start step fails or the sidecar exits.
// Every failure withdraws the handoff and writes `exited.json` (no secret), so
// the Guardian stops routing to Composer and the controller stops the run as
// a platform stop. With `exportUsage`, once the sidecar has shut down after a
// start, Composer's usage rows since the start are exported to
// `recordDir/composer-usage.jsonl`: Composer's own directory, never the
// controller's `hurdle/`, so each side of the evaluator's spend check has one
// writer.
export async function runComposerLauncher({
  binary, home, providers, handoffDir, recordDir, exportUsage = false,
  env = process.env, signal, spawnProcess = spawn, fetch = globalThis.fetch, readGatewayToken: readToken = readGatewayToken,
  sqlite3 = "sqlite3", startTimeoutMs = 5 * 60_000, shutdownGraceMs = 10_000, pod = hostname(),
}) {
  // A restarted container shares the pod name, so its earlier records and
  // handoff would pass the pod check: this start clears them first. The
  // usage export carries no pod name, so it is cleared too.
  await Promise.all([
    rm(join(recordDir, "ready.json"), { force: true }),
    rm(join(recordDir, "exited.json"), { force: true }),
    rm(join(handoffDir, "handoff.json"), { force: true }),
    exportUsage ? clearExports(recordDir, [COMPOSER_EXPORT]) : null,
  ]);
  const since = Date.now();
  // Redacted from the export: every provider key and the gateway token.
  const secrets = [];
  let token;
  // Composer refuses an isolated home that is the OS home or contains it, so
  // the sidecar gets its own throwaway OS home in the temporary directory.
  let osHome;
  try {
    osHome = await mkdtemp(join(tmpdir(), "composer-os-home-"));
  } catch (error) {
    await writeAtomic(join(recordDir, "exited.json"), { pod, reason: `cannot create the Composer OS home: ${error.code}` }).catch(() => {});
    throw error;
  }
  const sidecarEnv = { ...env, HOME: osHome, NEXUS_COMPOSER_HOME: home };
  delete sidecarEnv.NEXUS_COMPOSER_TELEMETRY_CONSENT;
  // The binary is a positional parameter, never part of the script text. Its
  // own process group, so a stop reaches the sidecar and not only the wrapper.
  const sidecar = spawnProcess("dbus-run-session", [
    "--", "bash", "-c", `${KEYRING_UNLOCK}; exec xvfb-run -a "$1" --sidecar`, "nexus-composer", binary,
  ], { stdio: ["pipe", "pipe", "inherit"], env: sidecarEnv, detached: true });
  sidecar.once("error", () => {});
  sidecar.stdin.on("error", () => {});
  const exited = new Promise((resolve) => sidecar.once("exit", resolve));
  const sidecarExited = exited.then(() => { throw new Error("the Composer sidecar exited"); });
  sidecarExited.catch(() => {});
  const aborted = new Promise((resolve, reject) => {
    const abort = () => reject(Object.assign(new Error("cancelled"), { name: "AbortError" }));
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
  aborted.catch(() => {});
  const send = (frame) => sidecar.stdin.write(`${JSON.stringify(frame)}\n`);
  const handoffPath = join(handoffDir, "handoff.json");
  let deadline;
  const started = new Promise((resolve, reject) => {
    deadline = setTimeout(() => reject(new Error(`the Composer sidecar did not start within ${Math.round(startTimeoutMs / 1000)}s`)), startTimeoutMs);
  });
  started.catch(() => {});
  // Each start step races the deadline, the stop signal and the sidecar's exit.
  const step = (promise) => Promise.race([promise, started, aborted, sidecarExited]);
  try {
    const nextFrame = frameReader(sidecar.stdout);
    const starting = await step(nextFrame());
    if (starting.type !== "starting") throw new Error(`the Composer sidecar sent ${starting.type} before starting`);
    const secret = randomBytes(32).toString("base64url");
    send({ type: "auth", secret });
    let ready = await step(nextFrame());
    while (ready.type !== "ready") {
      if (ready.type === "error") throw new Error(`the Composer sidecar sent error ${ready.code ?? "unknown"}`);
      ready = await step(nextFrame());
    }
    if (ready.initStatus) throw new Error(`Composer did not initialise: ${ready.initStatus.kind ?? "unknown"}`);
    if (!ROUTING.has(ready.ownership)) throw lostRouting(ready.ownership);

    const invoke = async (command, body = {}) => {
      const response = await step(fetch(`${ready.url}/v1/invoke/${command}`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      }));
      if (response.status !== 200) throw new Error(`Composer ${command} failed: ${response.status}`);
      return (await response.json()).ok;
    };
    let status = await invoke("set_one_nexus_without_chatgpt_sign_in", { enabled: true });
    // Every key is checked before Composer gets any. The export redacts a key
    // by its 8-character prefix too, so a shorter key would rewrite matching
    // text all over it.
    checkProviders(providers);
    const keys = [];
    for (const { displayName, keyFile } of providers) {
      const apiKey = (await readFile(keyFile, "utf8")).trim();
      if (apiKey.length < 8) throw new Error(`the provider key of ${displayName} is shorter than 8 characters`);
      keys.push(apiKey);
      secrets.push(apiKey);
    }
    // Composer's gateway routes each request by its model across every
    // enabled provider; the selected one only sets the default. One Nexus
    // stays the active provider after a create, so each new provider is the
    // one id its create added.
    const providerIds = [];
    for (const [index, { displayName, endpoint, models }] of providers.entries()) {
      const created = await invoke("create_codex_gateway_provider", {
        input: { displayName, endpoint, apiKey: keys[index], models },
      });
      const known = new Set(status?.availableGatewayProviderIds ?? []);
      const added = (created?.availableGatewayProviderIds ?? []).filter((id) => typeof id === "string" && !known.has(id));
      if (added.length !== 1) throw new Error(`Composer created no gateway provider for ${displayName}`);
      providerIds.push(added[0]);
      status = created;
    }
    const [providerId] = providerIds;
    const selected = await invoke("select_codex_gateway_provider", { providerId });
    if (selected?.activeProviderId !== providerId) throw new Error("Composer did not select the Hurdle gateway provider");
    const proxy = await invoke("start_proxy_server");
    if (!validProxy(proxy)) throw new Error("Composer's proxy address is invalid");

    const read = await step(readToken(home));
    if (typeof read !== "string" || !GATEWAY_TOKEN.test(read)) throw new Error("Composer has no gateway token");
    token = read;
    secrets.push(token);
    clearTimeout(deadline);
    await writeAtomic(handoffPath, { token, proxy: { address: proxy.address, port: proxy.port } });
    // The pod name scopes every record to this pod, so a record left on a
    // reused run volume by another Job is ignored.
    await writeAtomic(join(recordDir, "ready.json"), {
      pod, version: ready.version, schemaVersion: ready.schemaVersion, bridgeProtocol: ready.bridgeProtocol,
    });

    // Keep reading, so the sidecar never blocks on a full stdout pipe, and stop
    // when another Composer takes routing (the drift watcher's frame).
    const watched = (async () => {
      for (;;) {
        // Closed output means the sidecar is exiting; report its exit.
        const frame = await nextFrame().catch(() => sidecarExited);
        if (frame.type === "ownership" && !ROUTING.has(frame.ownership)) throw lostRouting(frame.ownership);
      }
    })();
    watched.catch(() => {});
    await Promise.race([sidecarExited, watched, aborted.catch(() => {})]);
  } catch (error) {
    if (error?.name !== "AbortError" && !signal?.aborted) {
      await rm(handoffPath, { force: true }).catch(() => {});
      await writeAtomic(join(recordDir, "exited.json"), { pod, reason: error.message }).catch(() => {});
    }
    if (error?.name !== "AbortError") throw error;
  } finally {
    clearTimeout(deadline);
    if (sidecar.exitCode === null && sidecar.signalCode === null) {
      send({ type: "shutdown" });
      // The shutdown frame, then SIGTERM, then SIGKILL to the process group.
      const signalGroup = (name) => { try { process.kill(-sidecar.pid, name); } catch { sidecar.kill(name); } };
      const term = setTimeout(() => signalGroup("SIGTERM"), shutdownGraceMs);
      const kill = setTimeout(() => signalGroup("SIGKILL"), 2 * shutdownGraceMs);
      await exited;
      clearTimeout(term);
      clearTimeout(kill);
    }
    // After the shutdown, so every request Composer logged is in its database.
    // A run reaches models only once the gateway token is known; without it
    // there is no usage to export.
    if (exportUsage && token) {
      await exportComposer({ home, since, exportDir: recordDir, secrets, sqlite3 });
    }
    await rm(osHome, { recursive: true, force: true }).catch(() => {});
  }
}

async function exportComposer({ home, since, exportDir, secrets, sqlite3 }) {
  try {
    const database = await gatewayTokenDatabase(home);
    if (!database) throw new Error("Composer's database was not found");
    await exportComposerUsage({ database, since, dir: exportDir, secrets, sqlite3 });
  } catch (error) {
    // The evaluator refuses a run without the export; the message holds no row.
    process.stderr.write(`hurdle-runner [runner.export-failed] Composer usage: ${redactSecretText(error.message, secrets)}\n`);
  }
}
