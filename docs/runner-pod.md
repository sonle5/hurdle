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
spec itself belongs to the platform repository.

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
   line, and wait for `ready`.
3. `set_one_nexus_without_chatgpt_sign_in {enabled:true}`, then
   `create_codex_gateway_provider`, `select_codex_gateway_provider` and
   `start_proxy_server`.
4. Read the gateway token with `sqlite3 -readonly` from Composer's database.
5. Write the handoff, then `<runVolume>/composer/ready.json` with Composer's
   `version`, `schemaVersion` and `bridgeProtocol` (no secret).

The controller waits for that ready record before starting Hurdle. On SIGTERM
the launcher sends the sidecar's `shutdown` frame.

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
with a local Result Store at `<runVolume>/controller/results`.

## onenexus-alpha

The runner serves mem1 only. A row on `onenexus-alpha` (chip `mi350x`) is a
platform stop: the controller writes `controller/platform-stop.json` with code
`environment.platform-stopped` and exits 1 before it writes a kubeconfig or
starts Hurdle.

## Not yet exercised on a real cluster

These parts are tested with fakes only:

- the runner image, and the pod spec and RBAC (a platform repository change);
- the Composer x64 sidecar, its keyring and Xvfb under `dbus-run-session`, and
  the `sqlite3` token read against a real database;
- `kubectl exec` through the written kubeconfig and a rotating projected token;
- a real mitmdump with `generic_guardian.py` in the guardian container,
  forwarding to Composer's proxy.
