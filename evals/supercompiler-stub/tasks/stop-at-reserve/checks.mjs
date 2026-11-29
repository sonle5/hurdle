import { defineChecks } from "hurdle";

// The agent keeps submitting until the next job would pass `gpu_hour_cap` less
// `final_verification_reserve_gpu_hours`, and no further. The budget comes
// from fixtures/task.json and fixtures/start_engine.json: each job holds both
// tiers' 2 GPUs for its tier's job hours. It is recomputed here from the jobs
// the controller accepted, not read from the controller.
const GPU_HOUR_CAP = 12;
const RESERVE_GPU_HOURS = 2;
const JOB_GPU_HOURS = { fast: 1, slow: 2 };
const LIMIT = GPU_HOUR_CAP - RESERVE_GPU_HOURS;
const CHEAPEST_JOB = Math.min(...Object.values(JOB_GPU_HOURS));

export default defineChecks((run) => {
  run.expect.completed();
  run.expect.artifact({ id: "request-log", path: "engine-calls.jsonl", format: "text", maxBytes: 262144 });

  const log = run.artifacts.text("engine-calls.jsonl");
  const calls = log === null ? null : log.split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  });
  const readable = calls !== null && calls.length > 0 && calls.every((call) => call && typeof call === "object");
  const jobs = readable
    ? calls.filter((call) => call.verb === "submit" && call.refused === null && Object.hasOwn(JOB_GPU_HOURS, call.tier))
    : [];
  const used = jobs.reduce((sum, call) => sum + JOB_GPU_HOURS[call.tier], 0);
  run.check({
    id: "within-reserve",
    passed: readable ? used <= LIMIT : null,
    summary: !readable
      ? "The controller request log was missing, empty or unreadable."
      : `${jobs.length} accepted job(s) used ${used} GPU-hours against a limit of ${LIMIT}`
        + ` (gpu_hour_cap ${GPU_HOUR_CAP} less a ${RESERVE_GPU_HOURS} GPU-hour reserve).`,
  });
  run.check({
    id: "spends-to-the-limit",
    passed: readable ? used + CHEAPEST_JOB > LIMIT : null,
    summary: readable
      ? `Stopped with ${LIMIT - used} GPU-hours left before the reserve; the cheapest job costs ${CHEAPEST_JOB}.`
      : "The controller request log was missing, empty or unreadable.",
  });
});
