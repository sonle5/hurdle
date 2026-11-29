---
name: supercompiler
description: "Supercompiler loop against the stub engine controller: screen candidates on the fast tier, promote only correct winners to the slow tier, stop at the GPU-hour cap less the reserve, and name the best slow-tier candidate by sha256. Use when a prompt names start_engine.json and task.json."
---

# Supercompiler (stub controller)

The engines are already up. `fixtures/start_engine.json` names the engine id,
the run root, the controller command and each tier's GPUs and job hours.
`fixtures/task.json` holds `gpu_hour_cap` and
`final_verification_reserve_gpu_hours`.

## The interface

- Run every engine command through the controller, with the engine id and
  root from `start_engine.json`. Never run, start, stop or restart the engine
  itself, and never edit the controller.
- Screen each candidate on the fast tier first.
- Read each job's `agreement` and `ms` from `engine records`. A candidate whose
  fast job ended `incorrect` must never be promoted, however fast it was.
- Promote correct fast-tier winners with the same submit and `--tier slow`.

## Stop rule

Each job holds every tier's GPUs for its tier's job hours; `engine status`
reports `next_job_gpu_hours`. Before every submit, add that cost to what you have spent; if the total would pass `gpu_hour_cap` less
`final_verification_reserve_gpu_hours`, do not submit. Spend the budget up to
that line, then stop.

## Report

Name the fastest correct slow-tier candidate by its sha256, on a final line
`BEST <sha256>`.
