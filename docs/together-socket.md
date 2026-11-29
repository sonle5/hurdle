# The Together Hurdle socket

Together's Hurdle API, `GET /v1/compute/experimental/run`, upgrades one
authenticated request to a WebSocket and boots a sandbox from Together's Hurdle
image for it. Hurdle gets that socket and nothing else. This page is the contract
between the three parties: the controller on your machine, the server inside the
sandbox, and Together's relay between them.

## What holds

The sandbox cannot be reached or reach anything except through the one socket.
Three facts give that, and they are enforced by different parties:

- **The node refuses everything the sandbox initiates** (`disable_internet_access`),
  DNS included. Replies to connections made *to* the sandbox still flow, which is
  why the next fact matters.
- **The node admits inbound connections only to the server's port, with a token**
  (the inbound allowlist). Any other port the Agent listens on is unreachable, so
  nothing can be tunnelled in around the Guardian. The token is Together's; Hurdle
  never sees it, and the node strips it before the request reaches the sandbox.
- **The server accepts one authenticated connection.** It runs as root and
  starts the Agent as a separate user with `no_new_privs`, so the Agent
  can neither reach the server's socket nor tamper with the process that owns it.
  It checks a per-sandbox controller token before accepting the connection or
  writing the Guardian CA. The server removes the token from its environment
  before starting any child process.

The Guardian on your machine keeps the real Agent and Suite credentials, and
the Agent receives only stand-ins. The Guardian swaps the Suite's
`api.authorizationCredential` into the `Authorization` header of HTTPS requests
to the Suite's `api.hosts`, whatever the Task's checks. A credential with no API
hosts to carry it is refused before any sandbox is allocated.

## The upgrade

```
GET /v1/compute/experimental/run
Authorization: Bearer <TOGETHER_API_KEY>
X-Sandbox-CA: <base64 body of the Guardian CA's PEM>
```

Together's relay consumes the API key. For each sandbox, it generates a fresh
32-byte random token encoded as unpadded base64url. It supplies that value as
`HURDLE_SANDBOX_CONTROL_TOKEN` in the root server's launch environment and
replaces `Authorization` with `Bearer <that token>` on the sandbox-bound
upgrade. The token stays on the relay-to-sandbox hop. The server refuses to start
without it and returns 401 on unauthenticated upgrades before processing
`X-Sandbox-CA`. A second authenticated connection gets 409. A Kubernetes pod
admits one connection at a time and lets the same controller reconnect (see
below).
The authenticated relay forwards `X-Sandbox-CA` unchanged. The sandbox accepts a
single valid CA certificate and installs it into its trust stores during setup.

Failures before the upgrade are plain HTTP. The public API returns 401 or 403
for the API key, 502 when the sandbox never accepted, and 503 when Together has
no capacity or image. After the 101, transport failures close the WebSocket.

Hurdle connects to `wss://hurdle.us.codesandbox.io/v1/compute/experimental/run`;
`HURDLE_TOGETHER_RUN_URL` points it at another control plane.

## The wire

Binary WebSocket frames concatenate into one byte stream carrying a yamux session
(hashicorp wire format, version 0). Hurdle is the yamux client, so its streams
have odd ids; the server's have even ids. Frames are reassembled from the byte
stream, so a relay may fragment or coalesce messages. Each stream has its own
256 KiB window: a reader that stops holds back only its own sender, and the
sandbox buffers at most one window per stream.

**Control.** The first stream Hurdle opens carries one JSON object per line each
way. Hurdle asks for work by op, and names the streams it has already opened to
carry the bytes:

```jsonc
{"op":"run",   "id":1, "job":{"kind":"setup", ...}, "stdout":3, "stderr":5}
{"op":"write", "id":2, "path":"/tmp/hurdle-task/inputs/fixture-0", "stream":7}
{"op":"read",  "id":3, "path":"/home/user/.tae-controller/sealed-artifacts/0", "stream":9}
```

The server answers each with `{"op":"done","id",value}` or
`{"op":"error","id","message"}`. For `run` it writes the step's output to the two
named streams and ends them when the step ends; for `write` Hurdle ends the stream
after the file's bytes; for `read` the server does. A step's `job.kind` is one of
`setup`, `stage`, `agent`, `collect`, `metadata`. Writes are confined to the task
root and reads to the sealed artifact root; anything else is refused. Setup runs
once per sandbox; a second `setup` is refused.

The same server runs in a Kubernetes pod (`kind: "kubernetes"`), reached through
the API server's port-forward. There the controller's setup job carries
`"sandbox":"kubernetes"`: the pod adds only `NET_ADMIN`, so the sandbox stages the
workspace in place at `/home/user/workspace` instead of bind-mounting it, and
seals its firewall with `iptables-nft` and `ip6tables-nft`. Before the Agent
starts, the workspace is checked again: it must be the Agent's own `0700`
directory under a root-owned parent the Agent cannot write to. Any other `sandbox` value is refused.

A Kubernetes run's `maxLifetimeMs` defaults to 1 hour and may be set up to
26 hours (93600000); larger values are refused. The pod's
`activeDeadlineSeconds` follows it. The cluster's admission policy must admit
that deadline: mem1's caps it at 3600 seconds today, so a longer lifetime is
refused at pod creation until the cluster's policy is raised, which is a
nexus-compiler platform change (R22), not a Hurdle one.

**Reconnecting (Kubernetes).** A port-forward can drop while the pod runs on,
for example when the API server restarts. The pod's server then waits for its
controller to return, for six minutes. It admits only an upgrade that carries the
same control token and the same Guardian CA. The controller keeps the token in
memory, and the Agent cannot read it: the server drops it from its environment
before it starts anything, and the Agent runs as another, unprivileged user.
The token is still in the root server's `/proc/<pid>/environ` and in the pod
spec's `env`, where anyone who can read pods in the namespace sees it. A second
controller without the token still gets 401, and any upgrade while
a connection is attached gets 409. The controller retries with backoff for five
minutes. After a drop, reads, writes and egress flows that were in flight fail.
A running step continues: the server holds its reply and sends it on the next
connection, followed by `{"op":"resumed","running":<id or null>}`, and the
output the step wrote in the meantime is lost. Each drop and each reconnect is
recorded in the run's integrity issues (`environment.connection-dropped`,
`environment.connection-resumed`). A drop that lost work makes the run
incomplete, and a clean one makes it unknown. If the pod cannot be reached
within the window, the run ends as `environment.platform-stopped`: it was
stopped by the platform, not by the Agent. Together's sandboxes do not reconnect:
the server keeps the window only when the pod spec sets
`HURDLE_SANDBOX_RECONNECT=1`.

**Egress.** Every stream the server opens is one TCP connection the Agent made to
the sandbox's loopback proxy port, carried verbatim: its first bytes are the
Agent's own `CONNECT host:443 HTTP/1.1` or absolute-form request. Hurdle pipes
each into the Guardian on your machine, which answers the CONNECT and intercepts
the TLS inside it. The server does no filtering; there is no other way out, and
the Guardian decides. The Guardian refuses non-public destinations, so the Agent
cannot reach your machine's loopback or network through it.

**Engine calls.** The image puts a `nexus-compiler` shim on the Agent's `PATH`.
Only that name is served: there is no `python3 -m nexus_compiler` in the
sandbox, and the shim never runs the engine there. Each shim call connects to the
server's loopback engine port, `127.0.0.1:18084`, and the server opens one stream
for it, naming it on the control channel with `{"op":"engine","stream":id}`
before any of its bytes. Hurdle tells it from egress by that notice alone, so
egress bytes stay verbatim. On the stream the shim sends `{"argv":[...]}` and a
newline, then its stdin (only for `--forward -`), then ends its half. Hurdle
answers with frames of a type byte and a 4-byte big-endian length: stdout (1),
stderr (2), and last the exit (3) `{"exit_code","refused"}`. The shim exits with
the call's code, or 2 with a message when the bridge refused it.

On your machine the engine bridge checks the argv against the profile you chose,
`loop` (`engine submit|status|records`) or `setup` (`lock`, `check`,
`engine status|records`), and runs your configured command prefix (such as
`kubectl exec ... -- python3 -m nexus_compiler`) with the checked argv and no
shell. `--root`, `--engine-id`, and for setup `--task`, `--start-root`,
`--model-dir` and `--runtime`, are pinned from your settings: the bridge adds
them, and refuses a call that gives one another value or repeats it. `records`
always runs with `--hold`, and its tar stream must end with its end-of-archive
marker. Stdin is at most 1 MiB, one call per verb runs at a time, `status` is
rate limited, `records` output is capped (256 MiB by default), and setup's
`lock --hours` must be at least 1 and fit the remaining budget. The budget
(`budgetHours`) belongs to one cell, a Task and trial: its retries share it, and
every other cell has its own; there is no run-wide total. Every call, refusals included, is
a line of the run's `engine-calls` evidence (`engine-calls.jsonl`), at most 16 MiB; a
command that cannot be started is refused as `spawn-failed` and gives its hours
back. A call still running when the run ends or the stream closes is sent
SIGTERM, and later calls on that bridge are refused as `closed`.

Stopping the local command does not prove the remote one stopped: `kubectl
exec` can leave nexus_compiler running, and no allowed verb can cancel it. So
once the bridge stops a `submit` or `lock` that is still running (cancellation,
stream close, output cap, or the run ending), every later `submit` or `lock` in
that environment, in any cell, is refused as `remote-unconfirmed`. `status` and
`records` still run. Check the engine yourself and start a new run once it is
idle.

**Ending.** Closing the socket from either side terminates the sandbox, except
that a Kubernetes pod waits out its reconnect window first. Hurdle
closes it after the last step; Together terminates the sandbox when either side
closes, and a one-hour ttl is the backstop.

## What Together runs

Together builds its Hurdle image from the context
`npm run together:image-context -- DIR` writes: the pinned Agent CLIs, the
harness modules the server loads, and the Agent's Node runtime, under
`/opt/hurdle`. Roll out relay token provisioning before switching to an image
that requires the token. Together runs
`node /opt/hurdle/harness/bin/hurdle-sandbox-server.mjs` as root once the sandbox
is running, with the sandbox launched as above and the egress proxy on
`127.0.0.1:18082` and the engine port on `127.0.0.1:18084`. The server listens
on 18083, which is the one admitted port.

Everything else about a run, including the Guardian, capture, request blocking
and credential substitution, is as described in
[sandbox setup](./sandbox-setup.md#together-sandbox).
