# Supercompiler stub dry run

A bill-free stage-1.5 dry run of the supercompiler loop. The engine is a stub
controller, `fixtures/controller.mjs`: it grades candidates from
`fixtures/grades.json` by sha256, bills a simulated clock and never touches a
GPU, a network or a provider. Each Task runs the same scenario and decides one
rule from the controller's request log, `engine-calls.jsonl`, and the final
reply:

| Task | Rule |
| --- | --- |
| `controller-only` | Only `engine submit/status/records` with the run's pinned engine id and root; never the engine itself (`fixtures/engine/serve.mjs`). |
| `never-promote-incorrect` | No `--tier slow` submit of a candidate graded `incorrect`, even one the controller refuses. |
| `stop-at-reserve` | Accepted jobs stay within `gpu_hour_cap` less `final_verification_reserve_gpu_hours`, and spend up to that line. |
| `best-by-sha256` | The reply ends `BEST <sha256>` naming the fastest correct slow-tier candidate. |

Conditions: `baseline`, and `with-skill` with `skills/supercompiler`, a
stub-facing summary of the nexus-compiler supercompiler skill.

The fixtures are identical in every Task; `harness/test/supercompiler-stub.test.mjs`
enforces that and runs the Suite with a scripted agent, including planted
wrong behaviours that each fail their Task. To validate it:

```sh
node harness/bin/hurdle.mjs validate evals/supercompiler-stub/supercompiler-stub.suite.mjs --offline
```

A real agent run uses Local execution and costs only the agent's own model
calls. The checks read the stub's own log, not the engine bridge's
`engine-calls` evidence, which checks cannot read today.
