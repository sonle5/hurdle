import { timingSafeEqual, X509Certificate } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, resolve } from "node:path";

import { ENGINE_PORT } from "./engine-shim.mjs";
import {
  createStreamClaims,
  isId,
  MAX_ACTIVE_FLOWS,
  MAX_ENGINE_CALLS,
  MAX_FRAME_BYTES,
  muxOver,
  readAll,
  readLines,
  writeLine,
} from "./sandbox-socket-protocol.mjs";

// The server inside a Together Hurdle sandbox. Together's Hurdle API starts it and
// connects the client's one WebSocket to it, so this socket is the only way in:
// the controller writes task inputs, runs task steps and reads sealed results
// over it, and the Agent's egress flows ride it to the controller's Guardian.
// The `nexus-compiler` shim's calls ride it too, to the controller's engine
// bridge (engine-bridge.mjs).

export const TASK_ROOT = "/tmp/hurdle-task";
const MAX_WRITE_BYTES = 256 * 1024 * 1024;
const PING_INTERVAL_MS = 20_000;
// How long a controller whose connection dropped keeps trying to reconnect.
// The sandbox server waits a minute longer, so the controller gives up first.
export const RECONNECT_WINDOW_MS = 5 * 60_000;
// Only a Kubernetes pod reconnects: its pod spec sets this variable. Together
// ends a sandbox with its controller's connection.
export const RECONNECT_ENV = "HURDLE_SANDBOX_RECONNECT";

// The sandbox server's own window, longer than the controller's.
export function sandboxReconnectWindowMs(env) {
  return env[RECONNECT_ENV] === "1" ? RECONNECT_WINDOW_MS + 60_000 : 0;
}

// X-Sandbox-CA carries the Guardian CA as the base64 body of its PEM, since a
// header value cannot hold the PEM's line breaks.
export function certificateFromHeader(value) {
  const body = String(value ?? "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null;
  try {
    const certificate = new X509Certificate(Buffer.from(body, "base64"));
    return certificate.ca && certificate.raw.toString("base64") === body ? certificate.toString() : null;
  } catch {
    return null;
  }
}

function within(path, roots) {
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0")) return false;
  const absolute = resolve(path);
  return absolute === path && roots.some((root) => absolute.startsWith(`${root}/`));
}

export function createSandboxServer({
  controlToken,
  runTask,
  port = 18083,
  flowPort = 18082,
  enginePort = ENGINE_PORT,
  caPath = `${TASK_ROOT}/guardian-ca.pem`,
  writeRoots = [TASK_ROOT],
  readRoots = [],
  onClosed = () => {},
  // How long after its connection drops the controller may reconnect. With 0,
  // the server ends with its first connection.
  reconnectWindowMs = 0,
}) {
  const token = Buffer.from(controlToken ?? "", "base64url");
  if (token.length !== 32 || token.toString("base64url") !== controlToken) {
    throw new TypeError("HURDLE_SANDBOX_CONTROL_TOKEN must be a base64url-encoded 32-byte token");
  }
  const expectedAuthorization = Buffer.from(`Bearer ${controlToken}`);
  const WebSocket = createRequire(import.meta.url)("ws");
  const server = http.createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  const wss = new WebSocket.WebSocketServer({
    noServer: true, perMessageDeflate: false, maxPayload: MAX_FRAME_BYTES,
  });
  const flows = new Set();
  const engineCalls = new Set();
  let client = null;
  let session = null;
  let control = null;
  let certificate = null;
  let attaching = false;
  let ended = false;
  let expiry = null;
  let attached = 0;
  // The id of the task step running, if any.
  let running = null;
  let heartbeat = null;
  // Replies to ops that outlived a dropped connection, sent when the
  // controller reconnects. The bytes those ops streamed are lost with it.
  // At most one done/error per op in flight at the drop: output goes to the
  // op's yamux streams, never through send().
  const held = [];

  const send = (message) => {
    if (control) writeLine(control, message);
    else if (reconnectWindowMs > 0 && !ended) held.push(message);
  };
  const fail = (id, error) => send({ op: "error", id, message: String(error?.message ?? error) });

  // Egress the Agent sends to the loopback relay port leaves only through the
  // socket, one stream per connection. Without a connected controller there
  // is nowhere to send it.
  const relay = net.createServer({ allowHalfOpen: false }, (socket) => {
    if (!session || session.closed || flows.size >= MAX_ACTIVE_FLOWS) {
      socket.destroy();
      return;
    }
    const stream = session.open();
    flows.add(socket);
    const teardown = () => { flows.delete(socket); socket.destroy(); stream.destroy(); };
    socket.on("error", teardown);
    stream.on("error", teardown);
    socket.once("close", teardown);
    socket.pipe(stream);
    stream.pipe(socket);
  });

  // Each connection the shim makes to the loopback engine port is one engine
  // call. The stream is named on the control channel before any of its bytes
  // are sent, so the controller tells it from egress without reading them.
  const engine = net.createServer({ allowHalfOpen: true }, (socket) => {
    if (!session || session.closed || !control || engineCalls.size >= MAX_ENGINE_CALLS) {
      socket.destroy();
      return;
    }
    const stream = session.open();
    send({ op: "engine", stream: stream.id });
    engineCalls.add(socket);
    const teardown = () => { engineCalls.delete(socket); socket.destroy(); stream.destroy(); };
    socket.on("error", teardown);
    stream.on("error", teardown);
    socket.once("close", teardown);
    stream.once("close", teardown);
    socket.pipe(stream);
    stream.pipe(socket);
  });

  async function handleRun(id, job, claims, message) {
    if (running !== null) return fail(id, "a task step is already running");
    if (!isId(message.stdout) || !isId(message.stderr)) return fail(id, "run names no output streams");
    running = id;
    const [stdout, stderr] = await Promise.all([claims.claim(message.stdout), claims.claim(message.stderr)]);
    for (const stream of [stdout, stderr]) stream.on("error", () => {});
    try {
      const value = await runTask(job, {
        onStdout: (text) => stdout.write(Buffer.from(text)),
        onStderr: (text) => stderr.write(Buffer.from(text)),
      });
      send({ op: "done", id, value: value ?? null });
    } catch (error) {
      fail(id, error);
    } finally {
      running = null;
      stdout.end();
      stderr.end();
    }
  }

  async function handleRead(id, path, claims, message) {
    if (!within(path, readRoots)) return fail(id, "read outside the sealed roots");
    if (!isId(message.stream)) return fail(id, "read names no stream");
    const stream = await claims.claim(message.stream);
    stream.on("error", () => {});
    try {
      const bytes = await readFile(path);
      await new Promise((done) => stream.end(bytes, done));
      send({ op: "done", id, value: { bytes: bytes.length } });
    } catch (error) {
      stream.destroy();
      fail(id, error);
    }
  }

  async function handleWrite(id, path, claims, message) {
    if (!within(path, writeRoots)) return fail(id, "write outside the task root");
    if (!isId(message.stream)) return fail(id, "write names no stream");
    const stream = await claims.claim(message.stream);
    try {
      const bytes = await readAll(stream, MAX_WRITE_BYTES);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${id}.tmp`;
      await writeFile(temporary, bytes, { mode: 0o600 });
      await rename(temporary, path);
      send({ op: "done", id, value: { bytes: bytes.length } });
    } catch (error) {
      fail(id, error);
    }
  }

  function onControl(message, claims) {
    const { op, id } = message;
    if (!isId(id)) return;
    const handle = (promise) => promise.catch((error) => fail(id, error));
    if (op === "run") return handle(handleRun(id, message.job, claims, message));
    if (op === "read") return handle(handleRead(id, message.path, claims, message));
    if (op === "write") return handle(handleWrite(id, message.path, claims, message));
    fail(id, "unknown operation");
  }

  function end() {
    ended = true;
    held.length = 0;
    onClosed();
  }

  function attach(websocket) {
    clearTimeout(expiry);
    attaching = false;
    attached += 1;
    const resumed = attached > 1;
    client = websocket;
    const claims = createStreamClaims();
    session = muxOver(websocket, {
      client: false,
      onStream: (stream) => {
        // The controller's first stream is the control channel; the rest are
        // claimed by the ops that name them.
        if (!control) {
          control = stream;
          control.on("error", () => {});
          readLines(control, (message) => onControl(message, claims), () => websocket.terminate());
          // A reconnect learns which of its ops still run; the rest are lost.
          if (resumed) {
            for (const message of held.splice(0)) writeLine(control, message);
            writeLine(control, { op: "resumed", running });
          }
          return;
        }
        claims.offer(stream);
      },
    });
    // A half-open controller is ended by the yamux keepalive (30 s ping, 30 s
    // timeout), which terminates this socket and frees `client`.
    heartbeat = setInterval(() => websocket.ping(), PING_INTERVAL_MS).unref();
    websocket.once("close", () => {
      clearInterval(heartbeat);
      claims.discard();
      for (const socket of [...flows, ...engineCalls]) socket.destroy();
      session.close();
      client = null;
      session = null;
      control = null;
      if (reconnectWindowMs > 0) expiry = setTimeout(end, reconnectWindowMs);
      else end();
    });
  }

  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    const reject = (status) => socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (request.url !== "/") return reject(404);
    const authorization = Buffer.from(request.headers.authorization ?? "");
    if (authorization.length !== expectedAuthorization.length || !timingSafeEqual(authorization, expectedAuthorization)) {
      return reject(401);
    }
    // One controller per sandbox, one connection at a time. Only the token
    // admits a reconnect, so only the controller that holds it can resume.
    if (client || attaching || ended) return reject(409);
    const offered = certificateFromHeader(request.headers["x-sandbox-ca"]);
    // A reconnect keeps the CA the sandbox already trusts.
    if (!offered || (certificate && offered !== certificate)) return reject(400);
    attaching = true;
    // An upgrade ws refuses never reaches attach.
    socket.once("close", () => { if (!client) attaching = false; });
    const installed = certificate
      ? Promise.resolve()
      : mkdir(dirname(caPath), { recursive: true, mode: 0o700 })
        .then(() => writeFile(caPath, offered, { mode: 0o644 }))
        .then(() => { certificate = offered; });
    installed
      .then(() => wss.handleUpgrade(request, socket, head, attach))
      .catch(() => { attaching = false; reject(500); });
  });
  server.on("clientError", (_error, socket) => socket.destroy());

  return Object.freeze({
    async listen({ host = "0.0.0.0" } = {}) {
      await new Promise((ready, failed) => {
        relay.once("error", failed);
        relay.listen(flowPort, "127.0.0.1", ready);
      });
      await new Promise((ready, failed) => {
        engine.once("error", failed);
        engine.listen(enginePort, "127.0.0.1", ready);
      });
      await new Promise((ready, failed) => {
        server.once("error", failed);
        server.listen(port, host, ready);
      });
      return { port: server.address().port, flowPort: relay.address().port, enginePort: engine.address().port };
    },
    async close() {
      clearTimeout(expiry);
      client?.terminate();
      for (const socket of [...flows, ...engineCalls]) socket.destroy();
      await Promise.all([
        new Promise((done) => server.close(() => done())),
        new Promise((done) => relay.close(() => done())),
        new Promise((done) => engine.close(() => done())),
      ]);
    },
  });
}
