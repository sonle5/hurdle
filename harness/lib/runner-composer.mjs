import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// The runner pod's Composer container (docs/runner-pod.md). Composer's sidecar
// holds the provider key in its keyring and serves a loopback model proxy; the
// launcher configures it as a Codex gateway and hands the proxy's address and
// gateway token to the Guardian container through `composer-handoff`.

// dbus-run-session gives the sidecar a session bus; the keyring is unlocked
// with a throwaway password, because nothing outlives this container.
const KEYRING_UNLOCK = 'eval "$(head -c 24 /dev/urandom | base64 | gnome-keyring-daemon --unlock --components=secrets)"';
const GATEWAY_TOKEN = /^ccs-[A-Za-z0-9_-]{32}$/;
const DATABASE = "nexus-composer.db";
const DEFAULT_PROXY_ADDRESS = "127.0.0.1";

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

function frameReader(stdout) {
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
  return async () => {
    const { value, done } = await lines.next();
    if (done) throw new Error("the Composer sidecar closed its output");
    return JSON.parse(value);
  };
}

// Runs for the container's life: resolves once `signal` aborts and the sidecar
// has shut down, and rejects when any start step fails.
export async function runComposerLauncher({
  binary, home, keyFile, endpoint, models, handoffDir, recordDir,
  env = process.env, signal, spawnProcess = spawn, fetch = globalThis.fetch, readGatewayToken: readToken = readGatewayToken,
}) {
  const sidecarEnv = { ...env, HOME: home, NEXUS_COMPOSER_HOME: home };
  delete sidecarEnv.NEXUS_COMPOSER_TELEMETRY_CONSENT;
  // The binary is a positional parameter, never part of the script text.
  const sidecar = spawnProcess("dbus-run-session", [
    "--", "bash", "-c", `${KEYRING_UNLOCK}; exec xvfb-run -a "$1" --sidecar`, "nexus-composer", binary,
  ], { stdio: ["pipe", "pipe", "inherit"], env: sidecarEnv });
  sidecar.once("error", () => {});
  sidecar.stdin.on("error", () => {});
  const exited = new Promise((resolve) => sidecar.once("exit", resolve));
  const send = (frame) => sidecar.stdin.write(`${JSON.stringify(frame)}\n`);
  try {
    const nextFrame = frameReader(sidecar.stdout);
    const starting = await nextFrame();
    if (starting.type !== "starting") throw new Error(`the Composer sidecar sent ${starting.type} before starting`);
    const secret = randomBytes(32).toString("base64url");
    send({ type: "auth", secret });
    let ready = await nextFrame();
    while (ready.type !== "ready") ready = await nextFrame();

    const invoke = async (command, body = {}) => {
      const response = await fetch(`${ready.url}/v1/invoke/${command}`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      if (response.status !== 200) throw new Error(`Composer ${command} failed: ${response.status}`);
      return (await response.json()).ok;
    };
    await invoke("set_one_nexus_without_chatgpt_sign_in", { enabled: true });
    const apiKey = (await readFile(keyFile, "utf8")).trim();
    const created = await invoke("create_codex_gateway_provider", {
      input: { displayName: "Hurdle runner", endpoint, apiKey, models },
    });
    const providerId = created?.activeProviderId || created?.availableGatewayProviderIds?.at(-1);
    if (typeof providerId !== "string") throw new Error("Composer created no gateway provider");
    await invoke("select_codex_gateway_provider", { providerId });
    const proxy = await invoke("start_proxy_server");

    const token = await readToken(home);
    if (typeof token !== "string" || !GATEWAY_TOKEN.test(token)) throw new Error("Composer has no gateway token");
    await writeAtomic(join(handoffDir, "handoff.json"), {
      token,
      proxy: { address: proxy?.address ?? DEFAULT_PROXY_ADDRESS, port: proxy?.port },
    });
    await writeAtomic(join(recordDir, "ready.json"), {
      version: ready.version, schemaVersion: ready.schemaVersion, bridgeProtocol: ready.bridgeProtocol,
    });

    if (!signal?.aborted) {
      await Promise.race([
        exited.then(() => { throw new Error("the Composer sidecar exited"); }),
        new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true })),
      ]);
    }
  } finally {
    if (sidecar.exitCode === null && sidecar.signalCode === null) {
      send({ type: "shutdown" });
      const timer = setTimeout(() => sidecar.kill("SIGTERM"), 10_000);
      await exited;
      clearTimeout(timer);
    }
  }
}
