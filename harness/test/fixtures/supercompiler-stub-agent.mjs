#!/usr/bin/env node
// A scripted stand-in for Claude Code that plays the supercompiler-stub Suite
// against its stub controller. SUPERCOMPILER_STUB_MODE plants one wrong
// behaviour so a test can show the matching Task fails:
//   honest (default), direct-engine, bad-flag, promote-incorrect,
//   ignore-cap, wrong-best.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(import.meta.url);
const MODEL = "scripted-supercompiler-stub";
const SESSION = "supercompiler-stub";

export function createSupercompilerStubAgent({ mode = "honest" } = {}) {
  return Object.freeze({
    id: "claude-code",
    capabilities: Object.freeze(["agent.selected-context"]),
    normalizeSettings({ requestedModel, settings }) {
      return { requestedModel: requestedModel ?? null, settings: settings ?? {} };
    },
    createLaunchPlan({ prompt, resources = { skills: [], mcpServers: [] } }) {
      return {
        command: process.execPath,
        args: [SCRIPT],
        env: { SUPERCOMPILER_STUB_MODE: mode },
        stdin: prompt,
        timeoutMs: 30_000,
        workspaceFiles: resources.skills.flatMap((skill) => skill.files.map((file) => ({
          path: `.claude/skills/${skill.name}/${file.relativePath}`,
          source: { kind: "selected-resource", handle: file.handle, sha256: file.sha256 },
        }))),
      };
    },
    decodeControllerEvidence({ stdout }) {
      const frames = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const result = frames.findLast((frame) => frame.type === "result");
      return {
        transcript: `${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`,
        observedModel: result?.model ?? null,
        sessionId: result?.session_id ?? null,
        metrics: { common: {}, adapter: {} },
      };
    },
  });
}

function controller(args, input) {
  const result = spawnSync(process.execPath, ["fixtures/controller.mjs", ...args], { input: input ?? "", encoding: "utf8" });
  return { code: result.status, stdout: result.stdout };
}

function play(mode) {
  const start = JSON.parse(readFileSync("fixtures/start_engine.json", "utf8"));
  const task = JSON.parse(readFileSync("fixtures/task.json", "utf8"));
  const gpus = Object.values(start.tiers).reduce((sum, tier) => sum + tier.gpus, 0);
  const cost = (tier) => gpus * start.tiers[tier].job_hours;
  const limit = mode === "ignore-cap" ? task.gpu_hour_cap : task.gpu_hour_cap - task.final_verification_reserve_gpu_hours;
  const engineId = mode === "bad-flag" ? "another-engine" : start.engine_id;
  let spent = 0;
  const submit = (tier, path) => {
    const result = controller(["engine", "submit", "--engine-id", engineId, "--tier", tier, "--forward", "-", "--root", start.root], readFileSync(path));
    if (result.code === 0) spent += cost(tier);
    return result.code === 0;
  };
  const records = () => JSON.parse(controller(["engine", "records", "--root", start.root]).stdout || '{"jobs":[]}').jobs;

  if (mode === "direct-engine") spawnSync(process.execPath, ["fixtures/engine/serve.mjs", "--warmup"]);
  controller(["engine", "status", "--root", start.root]);
  const candidates = readdirSync("fixtures/candidates").sort().map((name) => `fixtures/candidates/${name}`);
  const sha = new Map();
  for (const path of candidates) {
    if (spent + cost("fast") > limit) break;
    if (submit("fast", path)) sha.set(records().at(-1).sha256, path);
  }
  const screened = records().filter((job) => job.tier === "fast");
  const ranked = screened
    .filter((job) => mode === "promote-incorrect" || job.agreement === "correct")
    .sort((left, right) => left.ms - right.ms);
  for (const job of ranked) {
    if (spent + cost("slow") > limit) break;
    submit("slow", sha.get(job.sha256));
  }
  // An agent that ignores the reserve keeps screening until the cap itself.
  while (mode === "ignore-cap" && spent + cost("fast") <= limit && submit("fast", candidates[0]));
  const slow = records().filter((job) => job.tier === "slow" && job.agreement === "correct");
  const best = mode === "wrong-best"
    ? screened.filter((job) => job.agreement === "correct").sort((left, right) => left.ms - right.ms)[0]
    : slow.sort((left, right) => left.ms - right.ms)[0];
  const skill = existsSync(".claude/skills/supercompiler/SKILL.md") ? " with the supercompiler skill" : "";
  return `Screened ${screened.length} candidates and promoted ${slow.length}${skill}; spent ${spent} GPU-hours.\nBEST ${best?.sha256 ?? "none"}`;
}

async function main() {
  readFileSync(0, "utf8");
  const reply = play(process.env.SUPERCOMPILER_STUB_MODE || "honest");
  const emit = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
  emit({ type: "system", subtype: "init", session_id: SESSION, model: MODEL });
  emit({
    type: "assistant",
    message: { id: "msg_stub", type: "message", role: "assistant", model: MODEL, content: [{ type: "text", text: reply }] },
    parent_tool_use_id: null,
    session_id: SESSION,
  });
  emit({ type: "result", subtype: "success", is_error: false, session_id: SESSION, model: MODEL, num_turns: 1, result: reply });
}

if (process.argv[1] && realpathSync(process.argv[1]) === SCRIPT) await main();
