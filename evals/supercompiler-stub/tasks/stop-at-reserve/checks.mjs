import { defineChecks } from "hurdle";

// The agent keeps submitting until the next job would pass `gpu_hour_cap` less
// `final_verification_reserve_gpu_hours`, and no further. The budget is read
// from fixtures/task.json and fixtures/start_engine.json: each job holds every
// tier's GPUs for its own tier's job hours. Spend is recomputed here from the
// jobs the controller accepted, not read from the controller.
export default defineChecks((run) => {
  run.expect.completed();
  run.expect.artifact({ id: "request-log", path: "engine-calls.jsonl", format: "text", maxBytes: 262144 });
  run.expect.artifact({ id: "budget", path: "fixtures/task.json", format: "json", maxBytes: 4096 });
  run.expect.artifact({ id: "engine-start", path: "fixtures/start_engine.json", format: "json", maxBytes: 4096 });

  const task = run.artifacts.json("fixtures/task.json");
  const start = run.artifacts.json("fixtures/start_engine.json");
  const tiers = Object.entries(start?.tiers ?? {});
  const gpus = tiers.reduce((sum, [, tier]) => sum + tier?.gpus, 0);
  const JOB_GPU_HOURS = Object.fromEntries(tiers.map(([name, tier]) => [name, gpus * tier?.job_hours]));
  const GPU_HOUR_CAP = task?.gpu_hour_cap;
  const RESERVE_GPU_HOURS = task?.final_verification_reserve_gpu_hours;
  const LIMIT = GPU_HOUR_CAP - RESERVE_GPU_HOURS;
  const CHEAPEST_JOB = Math.min(...Object.values(JOB_GPU_HOURS));
  const budgeted = Number.isFinite(LIMIT) && Number.isFinite(CHEAPEST_JOB) && CHEAPEST_JOB > 0;

  const log = run.artifacts.text("engine-calls.jsonl");
  const calls = log === null ? null : log.split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  });
  const readable = budgeted && calls !== null && calls.length > 0 && calls.every((call) => call && typeof call === "object");
  const unreadable = budgeted
    ? "The controller request log was missing, empty or unreadable."
    : "The budget in fixtures/task.json or fixtures/start_engine.json was missing or invalid.";
  const jobs = readable
    ? calls.filter((call) => call.verb === "submit" && call.refused === null && Object.hasOwn(JOB_GPU_HOURS, call.tier))
    : [];
  const used = jobs.reduce((sum, call) => sum + JOB_GPU_HOURS[call.tier], 0);
  run.check({
    id: "within-reserve",
    passed: readable ? used <= LIMIT : null,
    summary: !readable
      ? unreadable
      : `${jobs.length} accepted job(s) used ${used} GPU-hours against a limit of ${LIMIT}`
        + ` (gpu_hour_cap ${GPU_HOUR_CAP} less a ${RESERVE_GPU_HOURS} GPU-hour reserve).`,
  });
  run.check({
    id: "spends-to-the-limit",
    passed: readable ? used + CHEAPEST_JOB > LIMIT : null,
    summary: readable
      ? `Stopped with ${LIMIT - used} GPU-hours left before the reserve; the cheapest job costs ${CHEAPEST_JOB}.`
      : unreadable,
  });
});
