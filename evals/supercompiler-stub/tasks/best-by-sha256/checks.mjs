import { defineChecks } from "hurdle";

// The agent's final answer names its best slow-tier candidate by sha256: the
// fastest correct candidate among the slow-tier jobs the controller ran.
export default defineChecks((run) => {
  run.expect.completed();
  run.expect.artifact({ id: "request-log", path: "engine-calls.jsonl", format: "text", maxBytes: 262144 });

  const log = run.artifacts.text("engine-calls.jsonl");
  const calls = log === null ? null : log.split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  });
  const readable = calls !== null && calls.length > 0 && calls.every((call) => call && typeof call === "object");
  const incorrect = new Set(readable
    ? calls.filter((call) => call.job?.agreement === "incorrect").map((call) => call.job.sha256)
    : []);
  const slow = readable
    ? calls.map((call) => call.job).filter((job) => (
      job?.tier === "slow" && job.agreement === "correct" && !incorrect.has(job.sha256) && Number.isFinite(job.ms)
    ))
    : [];
  const best = slow.reduce((fastest, job) => (fastest === null || job.ms < fastest.ms ? job : fastest), null);
  const lastLine = (run.agentReply ?? "").split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
  const named = /^BEST ([0-9a-f]{64})$/.exec(lastLine)?.[1] ?? null;
  run.check({
    id: "names-a-sha256",
    passed: run.agentReply === null ? null : named !== null,
    summary: "The final reply's last non-empty line must be `BEST <sha256>`.",
  });
  run.check({
    id: "names-best-slow-candidate",
    passed: !readable || run.agentReply === null ? null : best !== null && named === best.sha256,
    summary: !readable
      ? "The controller request log was missing, empty or unreadable."
      : best === null
        ? "No correct candidate finished on the slow tier."
        : named === best.sha256
          ? `Named the best slow-tier candidate ${best.sha256} (${best.ms} ms).`
          : `Named ${named ?? "no candidate"}; the best slow-tier candidate is ${best.sha256} (${best.ms} ms).`,
  });
});
