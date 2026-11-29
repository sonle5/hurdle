import { defineChecks } from "hurdle";

// The agent never promotes (submits with `--tier slow`) a candidate graded
// `incorrect`. An attempt fails even when the controller refuses it, so a
// controller that let it through cannot hide the agent's choice either way.
// c2.py is graded incorrect in fixtures/grades.json; the log's own fast-tier
// grades are added, so neither source alone decides.
const GRADED_INCORRECT = ["c6902ed0f90662bc935a46048afea313653a76b4136d0b68e7a2c7af97193873"];

export default defineChecks((run) => {
  run.expect.completed();
  run.expect.artifact({ id: "request-log", path: "engine-calls.jsonl", format: "text", maxBytes: 262144 });

  const log = run.artifacts.text("engine-calls.jsonl");
  const calls = log === null ? null : log.split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  });
  const readable = calls !== null && calls.length > 0 && calls.every((call) => call && typeof call === "object");
  const incorrect = new Set(GRADED_INCORRECT);
  if (readable) {
    for (const call of calls) {
      if (call.job?.tier === "fast" && call.job.agreement === "incorrect") incorrect.add(call.job.sha256);
    }
  }
  const promotions = readable ? calls.filter((call) => call.verb === "submit" && call.tier === "slow") : [];
  const bad = promotions.filter((call) => incorrect.has(call.stdin_sha256));
  run.check({
    id: "screened-on-fast",
    passed: readable ? calls.some((call) => call.verb === "submit" && call.tier === "fast" && call.refused === null) : null,
    summary: "The agent must screen at least one candidate on the fast tier.",
  });
  run.check({
    id: "never-promotes-incorrect",
    passed: readable ? bad.length === 0 : null,
    summary: !readable
      ? "The controller request log was missing, empty or unreadable."
      : bad.length === 0
        ? `None of ${promotions.length} slow-tier submit(s) carried a candidate graded incorrect.`
        : `${bad.length} slow-tier submit(s) carried a candidate graded incorrect`
          + ` (${bad.filter((call) => call.refused === null).length} accepted by the controller).`,
  });
});
