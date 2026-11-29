# Runner pod

The runner pod runs a Hurdle Suite against mem1 from inside the cluster, with
the Composer sidecar as the Agent's model gateway. It is a Job in
`hurdle-runner` with three containers that read one run config and write every
record to one run volume.

| Container | Entrypoint | Holds | Writes |
| --- | --- | --- | --- |
| controller | `harness/bin/runner-controller.mjs` | projected ServiceAccount token, kubeconfig, `guardian-link` (rw) | `<runVolume>/controller` |
| guardian | `harness/bin/runner-guardian.mjs` | `composer-handoff` (ro), `guardian-link` (ro), mitmdump | `<runVolume>/guardian/<run>` |
| composer | `harness/bin/runner-composer.mjs` | provider key Secret, `composer-handoff` (rw) | `<runVolume>/composer` |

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
- The Composer launcher reads the provider key from its Secret file and gives
  it to Composer, which keeps it in its keyring. It writes Composer's gateway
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
   with `HOME` and `NEXUS_COMPOSER_HOME` set to the Composer home and telemetry
   consent unset. The keyring password is random and never stored.
2. Expect the `starting` frame, send `{"type":"auth","secret"}` as the first
   line, and wait for `ready`. An `error` frame before `ready`, a `ready` with
   an `initStatus` error, or an `ownership` other than `owner` or `isolated`
   fails the start at once.
3. `set_one_nexus_without_chatgpt_sign_in {enabled:true}`, then
   `create_codex_gateway_provider`, `select_codex_gateway_provider` and
   `start_proxy_server`. One Nexus stays the active provider after a create,
   so the launcher selects the one provider id the create added. It stops if
   the create adds no single new id, if the select leaves another provider
   active, or if the proxy is not on loopback (`127.0.0.1` or `::1`) with a
   valid port.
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
    "keyFile": "/secrets/provider/key",
    "endpoint": "https://<provider>/v1",
    "models": [{ "exposedModel": "gpt-5", "upstreamModel": "gpt-5" }]
  }
}
```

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
  the `sqlite3` token read against a real database;
- `kubectl exec` through the written kubeconfig and a rotating projected token;
- a real mitmdump with `generic_guardian.py` in the guardian container,
  forwarding to Composer's proxy.

Not built yet: the `composer-usage.jsonl` export of Composer's
`proxy_request_logs` (build contract §3). The Guardian's usage log is the only
usage record for now.
