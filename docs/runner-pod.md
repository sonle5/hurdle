# Runner pod

The runner pod runs a Hurdle Suite against mem1 from inside the cluster, with
the Composer sidecar as the Agent's model gateway. It is a Job in
`hurdle-runner` with three containers that read one run config and write every
record to one run volume.

| Container | Entrypoint | Holds | Writes |
| --- | --- | --- | --- |
| controller | `harness/bin/runner-controller.mjs` | projected ServiceAccount token, kubeconfig, `guardian-link` (rw) | `<runVolume>/controller`, `<runVolume>/hurdle` (three exports; its only writer) |
| guardian | `harness/bin/runner-guardian.mjs` | `composer-handoff` (ro), `guardian-link` (ro), mitmdump | `<runVolume>/guardian/<run>` |
| composer | `harness/bin/runner-composer.mjs` | one provider key Secret per provider, `composer-handoff` (rw) | `<runVolume>/composer` (including `composer-usage.jsonl`) |

The pod sets `automountServiceAccountToken: false` and does not set
`shareProcessNamespace`. The controller's token is a projected volume; the pod
spec itself belongs to the platform repository. The spec must meet these
constraints:

- All three containers run as one UID. The handoff, the policy files and the
  kubeconfig are 0600 and the record directories 0700, so a second UID cannot
  read them.
- `guardian-link` and `composer-handoff` are `emptyDir` volumes with
  `medium: Memory`, because they hold the per-run control tokens and the
  gateway token.

## Credentials

- The controller never holds a provider key or Composer's gateway token. It
  gives Hurdle a stand-in `CODEX_API_KEY` and a stand-in Kubernetes token
  variable; the Kubernetes environment reads the token file on every request,
  so a rotated token is used without a restart.
- The kubeconfig the controller writes (mode 0600) names the same token file,
  the in-cluster API server and the cluster CA. Its contexts are
  `<cluster>/<namespace>`; the current one is the default namespace
  (`supercompiler`), which the engine bridge's `kubectl exec` uses.
- The Composer launcher reads each provider's key from its Secret file and
  gives it to Composer, which keeps it in its keyring. It writes Composer's gateway
  token and loopback proxy address to `composer-handoff/handoff.json` (0600).
- Only the guardian container reads the handoff. For each run it sets
  `TAE_EGRESS_SUBSTITUTIONS` so the Agent's stand-in becomes the gateway
  token, and `TAE_EGRESS_UPSTREAMS` so `api.openai.com` goes to
  `http://<proxy>/codex`.

## Guardian link

For each sandbox the controller writes `guardian-link/<id>.policy.json` (0600)
with the capture policy and a per-run control token. The guardian container
starts one mitmdump for it and writes `<runVolume>/guardian/<id>/ready.json`
with the loopback port and the public CA certificate. The controller reaches
that port over the pod's loopback, authenticated by the control token, and
seals the journal as usual. Removing the policy file stops that mitmdump. The
CA key stays in the guardian container's scratch directory.

`TAE_EGRESS_USAGE_LOG` and the request journal are always under the run
volume. `TAE_EGRESS_MAX_LIFETIME_S` is the only self-stop: mitmdump is not the
controller's child.

## Composer launcher

1. `dbus-run-session -- bash -c '<keyring unlock>; exec xvfb-run -a <binary> --sidecar'`,
   with `NEXUS_COMPOSER_HOME` set to the Composer home, `HOME` set to a fresh
   0700 directory under the temporary directory (Composer refuses an isolated
   home that is the OS home or contains it; the launcher removes it on exit), and
   telemetry consent unset. The keyring password is random and never stored.
2. Expect the `starting` frame, send `{"type":"auth","secret"}` as the first
   line, and wait for `ready`. An `error` frame before `ready`, a `ready` with
   an `initStatus` error, or an `ownership` other than `owner` or `isolated`
   fails the start at once.
3. `set_one_nexus_without_chatgpt_sign_in {enabled:true}`, then one
   `create_codex_gateway_provider` per entry of `composer.providers`, in
   order, then `select_codex_gateway_provider` and `start_proxy_server`.
   Every key is read and checked before the first create. Composer's gateway
   routes each request by its model across every enabled provider, so the
   selected provider only sets the default: the launcher selects the first
   entry's provider. One Nexus stays the active provider after a create, so
   each provider's id is the one id its create added. It stops if a create
   adds no single new id, if the select leaves another provider active, or if
   the proxy is not on loopback (`127.0.0.1` or `::1`) with a valid port.
4. Read the gateway token with `sqlite3 -readonly` from Composer's database.
5. Write the handoff, then `<runVolume>/composer/ready.json` with the pod name,
   Composer's `version`, `schemaVersion` and `bridgeProtocol` (no secret).

The controller waits for that ready record before starting Hurdle, and stops at
once, as a platform stop, if `exited.json` appears first. Plain lines from dbus
and Xvfb on the sidecar's stdout are skipped. Each start step has one deadline
(5 minutes). After `ready` the launcher keeps reading frames, so the sidecar
never blocks on a full pipe, and stops when an `ownership` frame reports that
another Composer took routing. On SIGTERM the launcher sends the sidecar's
`shutdown` frame, then SIGTERM and then SIGKILL to its process group, each
after a grace period.

If a start step fails, the sidecar exits or Composer loses routing ownership,
the launcher removes the handoff
and writes `<runVolume>/composer/exited.json` with the reason (no secret). The
controller then refuses new sandboxes as a platform stop
(`environment.platform-stopped`), not an Agent failure.

## Stopping

The controller writes `<runVolume>/controller/exit.json` with its exit code on
every path, including a platform stop and a thrown error. The guardian and
composer containers watch for that file and stop, so the Job completes when
Hurdle does.

Every record (`ready.json`, `exited.json`, `exit.json`) carries the pod name
(the containers share the pod's hostname). A reader ignores a record with
another pod's name, so records left on a reused run volume are not trusted.
A restarted container would share the pod name, so the controller and
Composer clear their own records (and Composer its handoff) when they start.
The pod spec must still set `restartPolicy: Never` and the Job
`backoffLimit: 0`: a container restarted mid-run could otherwise read a
record another container wrote before the restart.

A controller that is SIGKILLed or OOM-killed writes no exit record, and the
other containers keep running. The Job's `activeDeadlineSeconds` bounds that
case; the pod spec must set it.

## Run records

nexus-compiler's evaluator copies `<runVolume>/hurdle` into `RUN_DIR/hurdle`,
copies `<runVolume>/composer/composer-usage.jsonl` next to those files, and
scores the run from them. Each directory is 0700 and every file 0600, written
whole (a sibling, then a rename).

| File | Writer | Source |
| --- | --- | --- |
| `hurdle/engine-calls.jsonl` | controller | each complete Run's `engine-calls` lifecycle evidence |
| `hurdle/transcript.jsonl` | controller | each complete Run's transcript evidence (the Agent's JSONL transcript); absent when no Run stored one |
| `hurdle/model-usage.jsonl` | controller | each Guardian session's `model-usage.jsonl` |
| `composer/composer-usage.jsonl` | composer | Composer's `proxy_request_logs` rows (build contract §3) |

`<runVolume>/hurdle` has one writer, the controller. The evaluator checks
Composer's spend against the Guardian's, so Composer writes its file only in
its own directory: a compromised Composer can then rewrite its own side of
that check but not the controller's. The controller does not copy Composer's
file.

The controller writes its three files after Hurdle returns or throws, and
before the exit record, which stops the other containers. Each file is the
source records' lines, unchanged and joined as JSONL (a record without a final
newline still ends its own lines):

- `engine-calls.jsonl` and `transcript.jsonl`: the complete Runs in the local
  Result Store that this controller start created, oldest first. A Run created
  earlier is another Job's, left on a reused run volume. A Suite run with one
  Task has one Run.
- `model-usage.jsonl`: each Guardian session's usage log, in the order the
  controller started the sessions, after that session's marker row (below). A
  session that made no model call has no log and adds nothing.

### More than one Run or Guardian session

A Suite with several Tasks, repeats or retries has several Runs, and each Run
has its own Guardian session. The files keep each source whole and in order,
so a reader splits them back:

- `transcript.jsonl` is one segment per Run that stored a transcript. Each
  segment is that Run's whole transcript: it starts with the Agent's session
  frame (Codex `{"type":"thread.started"}`, Claude Code
  `{"type":"system","subtype":"init"}`, dsh `{"type":"session"}`) and ends with
  the Agent's closing frame (Codex `turn.completed`, Claude Code `result`, dsh
  `final`). A new session frame starts a new segment. Tool call ids are the
  Agent's own and restart in every session (Codex numbers items from `item_0`),
  so a reader dedupes call ids within a segment only. A Run whose transcript
  did not decode stored none and adds no segment; when no Run stored one, the
  file is not written, and the evaluator scores without a transcript.
- `model-usage.jsonl` is one segment per Guardian session that has a usage
  log. Each segment opens with one marker row, exactly
  `{"event":"session_start","session":N}`, where `N` counts from 1 in export
  order. The rows after it, up to the next marker, are that session's log
  unchanged. A reader splits on the marker row and ignores it for usage. It
  does not split on `run_tokens_total`: that total starts again from 0 in
  every session, but a later session's totals can be higher than an earlier
  session's final one. The run's Guardian total is the sum of each session's
  count.
- `engine-calls.jsonl` is one block per Run, in Run order.

A pod runs exactly one agent kind, because the evaluator reads
`transcript.jsonl` as that agent's. Every container refuses a run config whose
`hurdle.argv` does not name exactly one `--agent`. A Suite with several runners
otherwise runs each of them.

A platform stop starts no run and exports nothing. The controller reads every
record before it writes any file, and a failed export fails closed: it is
logged as `runner.export-failed`, the exit record is still written and carries
the error as `exportError` (no record content), and the controller writes none
of its three files, so the evaluator refuses the run.

The guardian container writes `<runVolume>/guardian`, so the controller does
not follow a link there. It opens each usage log with `O_NOFOLLOW` (and
`O_NONBLOCK`, so a FIFO cannot hang it) and checks that the log is a regular
file and its session directory a real directory, not a link. Anything else
fails the export closed as above. The controller reads nothing under
`<runVolume>/composer` for the export.

The composer container writes `composer/composer-usage.jsonl` after its
sidecar has shut down on the exit record, so every request Composer logged is
in its database. It reads `proxy_request_logs` with `sqlite3 -readonly -json`, keeps
the rows created since the launcher started, and writes each as the v1
contract row: `v`, `request_id`, `session_id`, `created_at` (ISO 8601),
`provider` (Composer's provider name, else the gateway provider's display
name), `model`, the four token counts, `total_cost_usd` (a number) and
`status_code`. Nothing else in the row is exported. The pod's Composer serves
one run, so the rows are one proxy session; the evaluator refuses rows of more
than one session. Only rows Composer's proxy logged are read
(`data_source` is `proxy`, or unset in older databases); rows Composer
imported from session logs would count a request twice. A launcher that never
got the gateway token exports nothing.

A restarted composer container exports only the rows since its own restart, so
its `composer-usage.jsonl` misses the earlier requests. The pod spec's
`restartPolicy: Never` prevents that; if it happens anyway, the evaluator
should refuse the run, and its Guardian-against-Composer usage check fails
closed because the Guardian's total is higher.

Every start clears its own exports first (the controller its three files in
`hurdle/`, Composer its file in `composer/`): the files carry no pod name, so a
restarted container or a reused run volume could otherwise pass an earlier
run's records as this run's.

No export holds a secret. The controller redacts its ServiceAccount token and
every Guardian session's control token; the composer container redacts the
provider keys and the gateway token. Redaction is Hurdle's evidence redaction
(`<REDACTED>`, also for an 8-character prefix and the JSON-escaped form), so a
line without a secret is copied unchanged. The transcript and engine calls are
already redacted when Hurdle stores them.

The projected ServiceAccount token rotates during a run, so the controller
reads it when it starts and again at export, and redacts both values. A token
file that cannot be read or is empty at either point fails the export closed;
it is never treated as an empty secret. Because redaction also matches an
8-character prefix, a secret shorter than 8 characters would rewrite text all
over a file: such a secret fails the export closed too, and the Composer
launcher refuses a provider key shorter than 8 characters before Composer gets
any key, as a failed start.

## Run config

All three entrypoints take the same JSON file, as their first argument or
`HURDLE_RUNNER_CONFIG`:

```json
{
  "schemaVersion": 1,
  "runVolume": "/run/hurdle",
  "linkDir": "/run/guardian-link",
  "handoffDir": "/run/composer-handoff",
  "kubeconfigPath": "/run/kube/config",
  "row": { "chip": "mi300x", "cluster": "mem1" },
  "cluster": {
    "name": "mem1",
    "apiServer": "https://kubernetes.default.svc",
    "caFile": "/var/run/secrets/tokens/ca.crt",
    "tokenFile": "/var/run/secrets/tokens/token",
    "namespaces": ["supercompiler"],
    "defaultNamespace": "supercompiler"
  },
  "sandbox": { "apiServer": "https://kubernetes.default.svc", "namespace": "hurdle", "image": "<image>@sha256:<digest>" },
  "hurdle": { "cwd": "/work/project", "argv": ["run", "evals/loop.suite.mjs", "--agent", "codex"] },
  "engineBridge": {
    "profile": "loop",
    "command": ["kubectl", "exec", "-i", "-n", "supercompiler", "nexus-compiler", "--", "python3", "-m", "nexus_compiler"],
    "pins": { "root": "/runs/<run>", "engineId": "<engine>" },
    "budgetHours": 2
  },
  "guardian": { "mitmdump": "/opt/guardian/bin/mitmdump", "workRoot": "/tmp/guardian", "tokenCeiling": 1000000 },
  "composer": {
    "binary": "/opt/nexus-composer/nexus-composer",
    "home": "/home/composer",
    "providers": [
      {
        "displayName": "OneNexus",
        "endpoint": "https://<provider>/v1",
        "keyFile": "/secrets/provider/key",
        "models": [{ "exposedModel": "gpt-5", "upstreamModel": "gpt-5" }]
      }
    ]
  }
}
```

`composer.providers` lists one or more OpenAI-compatible providers, each with
its own key file (a Secret mount). Each `displayName` must be unique: it is the
`provider` of that provider's usage rows. Exposed model names should not
collide across providers; Composer prefixes a colliding name with the later
provider's route namespace. A launcher with no provider, a repeated display
name, or a provider without an endpoint, an absolute `keyFile` and models
fails the start.

The controller generates the Runtime Profile (`<runVolume>/controller/runtime.json`)
with a local Result Store at `<runVolume>/controller/results`. Its sandbox
settings add the cluster's `caFile`. `hurdle.argv` must not name `--runtime`.

## onenexus-alpha

The runner serves mem1 only, and fails closed: a row runs only when both the
row's `cluster` and the run config's `cluster.name` are `mem1`. A row on
`onenexus-alpha` (chip `mi350x`), a row without a cluster, and any other
cluster are platform stops. The controller writes `controller/platform-stop.json`
with code `environment.platform-stopped` and exits 1 before it writes a
kubeconfig or starts Hurdle.

## Not yet exercised on a real cluster

These parts are tested with fakes only:

- the runner image, and the pod spec and RBAC (a platform repository change);
- the Composer x64 sidecar, its keyring and Xvfb under `dbus-run-session`, and
  the `sqlite3` token and usage reads against a real database;
- `kubectl exec` through the written kubeconfig and a rotating projected token;
- a real mitmdump with `generic_guardian.py` in the guardian container,
  forwarding to Composer's proxy.
