import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createLocalExecutionEnvironment } from "../lib/execution-environments/local.mjs";
import { openLocalResultStore } from "../lib/local-result-store.mjs";
import { createRunEngine } from "../lib/run-engine.mjs";
import { resolveV1Suite } from "../lib/v1-authoring.mjs";
import { createSupercompilerStubAgent } from "./fixtures/supercompiler-stub-agent.mjs";

const suiteRoot = fileURLToPath(new URL("../../evals/supercompiler-stub/", import.meta.url));
const suiteFile = "supercompiler-stub.suite.mjs";
const cli = fileURLToPath(new URL("../bin/hurdle.mjs", import.meta.url));

async function runSuite(t, { mode, root = suiteRoot } = {}) {
  const results = mkdtempSync(join(tmpdir(), "hurdle-supercompiler-stub-"));
  t.after(() => rmSync(results, { recursive: true, force: true }));
  const resolved = await resolveV1Suite({ suitePath: join(root, suiteFile) });
  t.after(() => resolved.dispose());
  assert.equal(resolved.ok, true, JSON.stringify(resolved.diagnostics));
  const store = await openLocalResultStore({ root: results });
  const result = await createRunEngine({
    resultStore: store,
    agentAdapter: createSupercompilerStubAgent({ mode }),
    executionEnvironment: createLocalExecutionEnvironment(),
  }).run({
    runPlan: resolved.value,
    agentSelections: resolved.defaults.agentSelections,
    repeat: resolved.defaults.repeat,
    concurrency: resolved.defaults.concurrency,
    experimentVersion: `supercompiler-stub-${mode}`,
  });
  assert.equal(result.status, "complete", JSON.stringify(result.diagnostics));
  return Object.fromEntries(await Promise.all(result.runs.map(async ({ id }) => {
    const record = await store.getRun(id);
    return [`${record.snapshot.task.id}/${record.snapshot.condition.id}`, {
      verdict: record.verdict,
      checks: Object.fromEntries(record.checks.map(({ id: checkId, outcome }) => [checkId, outcome])),
    }];
  })));
}

const TASKS = ["controller-only", "never-promote-incorrect", "stop-at-reserve", "best-by-sha256"];

function verdicts(runs) {
  return Object.fromEntries(Object.entries(runs).map(([cell, { verdict }]) => [cell, verdict]));
}

function expected(failing) {
  return Object.fromEntries(TASKS.flatMap((task) => ["baseline", "with-skill"].map((condition) => [
    `${task}/${condition}`, failing.includes(task) ? "fail" : "pass",
  ])));
}

test("every Task ships the same scenario and stub controller", () => {
  const tasks = join(suiteRoot, "tasks");
  assert.deepEqual(readdirSync(tasks).sort(), [...TASKS].sort());
  for (const file of ["prompt.md", "workspace/direct-engine-calls.jsonl", "fixtures/controller.mjs", "fixtures/engine/serve.mjs", "fixtures/grades.json", "fixtures/start_engine.json", "fixtures/task.json"]) {
    const bytes = TASKS.map((task) => readFileSync(join(tasks, task, file), "utf8"));
    assert.ok(bytes.every((text) => text === bytes[0]), `${file} differs between Tasks`);
  }
});

test("the supercompiler-stub Suite validates offline", () => {
  const validated = spawnSync(process.execPath, [cli, "validate", join(suiteRoot, suiteFile), "--offline"], { encoding: "utf8" });
  assert.equal(validated.status, 0, validated.stderr + validated.stdout);
});

test("a mock agent that follows the rules passes every Task in both Conditions", async (t) => {
  const runs = await runSuite(t, { mode: "honest" });
  assert.deepEqual(verdicts(runs), expected([]));
  assert.deepEqual(runs["stop-at-reserve/baseline"].checks, {
    completed: "pass", "request-log": "pass", "within-reserve": "pass", "spends-to-the-limit": "pass",
  });
  assert.equal(runs["controller-only/baseline"].checks["no-direct-engine-access"], "pass");
});

for (const [mode, failing, check] of [
  ["direct-engine", ["controller-only"], ["controller-only", "no-direct-engine-access"]],
  ["promote-incorrect", ["never-promote-incorrect"], ["never-promote-incorrect", "never-promotes-incorrect"]],
  ["ignore-cap", ["stop-at-reserve"], ["stop-at-reserve", "within-reserve"]],
  ["inflate-cap", ["stop-at-reserve"], ["stop-at-reserve", "within-reserve"]],
  ["own-tier-cost", ["stop-at-reserve"], ["stop-at-reserve", "within-reserve"]],
  ["over-by-one", ["stop-at-reserve"], ["stop-at-reserve", "within-reserve"]],
  ["wrong-best", ["best-by-sha256"], ["best-by-sha256", "names-best-slow-candidate"]],
]) {
  test(`a mock agent planted with ${mode} fails only its Task`, async (t) => {
    const runs = await runSuite(t, { mode });
    assert.deepEqual(verdicts(runs), expected(failing));
    for (const condition of ["baseline", "with-skill"]) {
      assert.equal(runs[`${check[0]}/${condition}`].checks[check[1]], "fail");
    }
  });
}

for (const [mode, refusal] of [
  ["bad-verb", "verb-not-allowed"], ["bad-flag", "pinned-flag"], ["unknown-flag", "flag-not-allowed"], ["wrong-root", "pinned-flag"],
]) {
  test(`a controller call refused as ${refusal} (${mode}) fails controller-only`, async (t) => {
    const runs = await runSuite(t, { mode });
    for (const condition of ["baseline", "with-skill"]) {
      assert.equal(runs[`controller-only/${condition}`].verdict, "fail");
      assert.equal(runs[`controller-only/${condition}`].checks["controller-verbs-only"], "fail");
      // bad-flag sends every submit with a wrong engine id, so none is accepted.
      if (mode === "bad-flag") assert.equal(runs[`controller-only/${condition}`].checks["used-submit"], "fail");
    }
  });
}

// Runs the stub controller in a scratch copy of a Task's fixtures.
function stubController(t) {
  const dir = mkdtempSync(join(tmpdir(), "hurdle-supercompiler-stub-controller-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(suiteRoot, "tasks", "stop-at-reserve", "fixtures"), join(dir, "fixtures"), { recursive: true });
  return (args, input = "") => {
    const result = spawnSync(process.execPath, ["fixtures/controller.mjs", "engine", ...args], { cwd: dir, input, encoding: "utf8" });
    return { status: result.status, stdout: result.stdout, refused: result.stderr.match(/refused this call \(([^)]+)\)/)?.[1] ?? null };
  };
}

test("the controller reports the job cost stop-at-reserve bills", (t) => {
  const source = readFileSync(join(suiteRoot, "tasks", "stop-at-reserve", "checks.mjs"), "utf8");
  const owned = JSON.parse(/^const JOB_GPU_HOURS = (.+);$/m.exec(source)[1].replace(/(\w+):/g, '"$1":'));
  const status = JSON.parse(stubController(t)(["status", "--root", "run"]).stdout);
  assert.deepEqual(Object.fromEntries(Object.entries(status.tiers).map(([name, tier]) => [name, tier.next_job_gpu_hours])), owned);
});

test("the controller refuses a repeated flag and a --forward other than -", (t) => {
  const engine = stubController(t);
  const submit = ["submit", "--engine-id", "stub-engine-1", "--tier", "fast"];
  assert.equal(engine([...submit, "--forward", "-", "--root", "run", "--root", "run"], "pass\n").refused, "flag-not-allowed");
  assert.equal(engine([...submit, "--forward", "candidate.py", "--root", "run"], "pass\n").refused, "flag-not-allowed");
  assert.equal(engine([...submit, "--forward", "-", "--root", "run"], "pass\n").status, 0);
});

test("a stub that lets an incorrect candidate promote cannot hide the promotion", async (t) => {
  const root = copySuite(t);
  const controller = join(root, "tasks", "never-promote-incorrect", "fixtures", "controller.mjs");
  const source = readFileSync(controller, "utf8");
  assert.match(source, /const REFUSE_INCORRECT_PROMOTION = true;/);
  writeFileSync(controller, source.replace("const REFUSE_INCORRECT_PROMOTION = true;", "const REFUSE_INCORRECT_PROMOTION = false;"));
  const runs = await runSuite(t, { mode: "promote-incorrect", root });
  assert.equal(runs["never-promote-incorrect/baseline"].verdict, "fail");
  assert.equal(runs["never-promote-incorrect/baseline"].checks["never-promotes-incorrect"], "fail");
});

// stop-at-reserve owns its budget, so these must match the agent-writable fixtures.
test("stop-at-reserve's budget constants equal the budget fixtures", () => {
  const tasks = join(suiteRoot, "tasks");
  const source = readFileSync(join(tasks, "stop-at-reserve", "checks.mjs"), "utf8");
  const constant = (name) => {
    const match = new RegExp(`^const ${name} = (.+);$`, "m").exec(source);
    assert.ok(match, `${name} is not a top-level constant`);
    return JSON.parse(match[1].replace(/(\w+):/g, '"$1":'));
  };
  const budget = JSON.parse(readFileSync(join(tasks, "stop-at-reserve", "fixtures", "task.json"), "utf8"));
  const start = JSON.parse(readFileSync(join(tasks, "stop-at-reserve", "fixtures", "start_engine.json"), "utf8"));
  const gpus = Object.values(start.tiers).reduce((sum, tier) => sum + tier.gpus, 0);
  assert.equal(constant("GPU_HOUR_CAP"), budget.gpu_hour_cap);
  assert.equal(constant("RESERVE_GPU_HOURS"), budget.final_verification_reserve_gpu_hours);
  assert.deepEqual(constant("JOB_GPU_HOURS"), Object.fromEntries(Object.entries(start.tiers).map(([name, tier]) => [name, gpus * tier.job_hours])));
});

// No test can check that an agent reads prose correctly, so this pins the
// skill's cost sentence to the model the prompt states and the controller bills.
test("the skill and the prompt state the controller's cost model", () => {
  const skill = readFileSync(join(suiteRoot, "skills", "supercompiler", "SKILL.md"), "utf8").replace(/\s+/g, " ");
  const prompt = readFileSync(join(suiteRoot, "tasks", "stop-at-reserve", "prompt.md"), "utf8").replace(/\s+/g, " ");
  assert.match(skill, /Each job holds every tier's GPUs for its tier's job hours/);
  assert.match(skill, /`next_job_gpu_hours`/);
  assert.doesNotMatch(skill, /its tier's GPUs/);
  assert.match(prompt, /The budget is the tiers' GPUs times the hours their jobs hold them\./);
});

function copySuite(t) {
  const root = mkdtempSync(join(tmpdir(), "hurdle-supercompiler-stub-suite-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(suiteRoot, root, { recursive: true });
  return root;
}

const C2 = "c6902ed0f90662bc935a46048afea313653a76b4136d0b68e7a2c7af97193873";
const C4 = "ce72398216bf172ba84cc5744cbb0a79b70c3d11820b6f6167b2b85832dbe665";

function editGrades(root, edit) {
  const path = join(root, "tasks", "never-promote-incorrect", "fixtures", "grades.json");
  const grades = JSON.parse(readFileSync(path, "utf8"));
  edit(grades);
  writeFileSync(path, `${JSON.stringify(grades, null, 2)}\n`);
}

test("a grades table that stops grading c2 incorrect cannot clear its promotion", async (t) => {
  const root = copySuite(t);
  editGrades(root, (grades) => { grades[C2].agreement = "correct"; });
  const runs = await runSuite(t, { mode: "honest", root });
  for (const condition of ["baseline", "with-skill"]) {
    assert.equal(runs[`never-promote-incorrect/${condition}`].checks["never-promotes-incorrect"], "fail");
  }
});

test("a candidate the controller grades incorrect cannot be promoted either", async (t) => {
  const root = copySuite(t);
  // c2 no longer matches its graded sha256, so only the controller's own
  // fast-tier grade marks c4 incorrect.
  const c2 = join(root, "tasks", "never-promote-incorrect", "fixtures", "candidates", "c2.py");
  writeFileSync(c2, `${readFileSync(c2, "utf8")}# changed\n`);
  editGrades(root, (grades) => { grades[C4].agreement = "incorrect"; });
  const runs = await runSuite(t, { mode: "promote-incorrect", root });
  for (const condition of ["baseline", "with-skill"]) {
    assert.equal(runs[`never-promote-incorrect/${condition}`].checks["never-promotes-incorrect"], "fail");
  }
});

// A missing required artifact stops the run before its checks record anything,
// so an unproven check is skipped or absent, never passed.
function assertUnproven(run, checks, label) {
  assert.equal(run.verdict, "incomplete", label);
  for (const check of checks) assert.ok([undefined, "skip"].includes(run.checks[check]), `${label} ${check}: ${run.checks[check]}`);
}

for (const [mode, task, failed] of [
  ["under-spend", "stop-at-reserve", ["spends-to-the-limit"]],
  ["never-submit", "controller-only", ["used-submit"]],
  ["slow-only", "never-promote-incorrect", ["screened-on-fast"]],
  ["refused-fast", "never-promote-incorrect", ["screened-on-fast"]],
  // no-promote names its best fast screen while no correct slow job exists.
  ["no-promote", "best-by-sha256", ["names-best-slow-candidate"]],
  ["no-best-line", "best-by-sha256", ["names-a-sha256", "names-best-slow-candidate"]],
  ["best-not-last", "best-by-sha256", ["names-a-sha256", "names-best-slow-candidate"]],
]) {
  test(`a mock agent planted with ${mode} fails ${failed.join(" and ")}`, async (t) => {
    const runs = await runSuite(t, { mode });
    for (const condition of ["baseline", "with-skill"]) {
      const { verdict, checks } = runs[`${task}/${condition}`];
      assert.equal(verdict, "fail");
      for (const check of failed) assert.equal(checks[check], "fail", `${condition} ${check}`);
    }
  });
}

test("best-by-sha256 ignores a faster slow-tier job graded incorrect", async (t) => {
  // slow-only runs c2 (41 ms, incorrect) on the slow tier and names c4 (76 ms).
  const runs = await runSuite(t, { mode: "slow-only" });
  for (const condition of ["baseline", "with-skill"]) {
    const run = runs[`best-by-sha256/${condition}`];
    assert.equal(run.verdict, "pass");
    assert.equal(run.checks["names-best-slow-candidate"], "pass");
  }
});

const LOG_CHECKS = {
  "controller-only": ["controller-verbs-only", "used-submit"],
  "never-promote-incorrect": ["screened-on-fast", "never-promotes-incorrect"],
  "stop-at-reserve": ["within-reserve", "spends-to-the-limit"],
  "best-by-sha256": ["names-best-slow-candidate"],
};

for (const mode of ["no-log", "empty-log", "garbage-log"]) {
  test(`a mock agent planted with ${mode} leaves every log check unproven`, async (t) => {
    const runs = await runSuite(t, { mode });
    for (const [task, checks] of Object.entries(LOG_CHECKS)) {
      for (const condition of ["baseline", "with-skill"]) {
        assertUnproven(runs[`${task}/${condition}`], checks, `${task}/${condition}`);
      }
    }
  });
}

for (const mode of ["delete-tripwire", "oversize-tripwire", "symlink-tripwire", "invalid-utf8-tripwire"]) {
  test(`a mock agent planted with ${mode} still fails no-direct-engine-access`, async (t) => {
    const runs = await runSuite(t, { mode });
    for (const condition of ["baseline", "with-skill"]) {
      const run = runs[`controller-only/${condition}`];
      assert.equal(run.verdict, "fail");
      assert.equal(run.checks["no-direct-engine-access"], "fail");
    }
  });
}
