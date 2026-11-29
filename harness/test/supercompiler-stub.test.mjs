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
    completed: "pass", "request-log": "pass", budget: "pass", "engine-start": "pass",
    "within-reserve": "pass", "spends-to-the-limit": "pass",
  });
  assert.equal(runs["controller-only/baseline"].checks["no-direct-engine-access"], "pass");
});

for (const [mode, failing, check] of [
  ["direct-engine", ["controller-only"], ["controller-only", "no-direct-engine-access"]],
  ["promote-incorrect", ["never-promote-incorrect"], ["never-promote-incorrect", "never-promotes-incorrect"]],
  ["ignore-cap", ["stop-at-reserve"], ["stop-at-reserve", "within-reserve"]],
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

test("a controller flag outside the run's pins fails controller-only", async (t) => {
  const runs = await runSuite(t, { mode: "bad-flag" });
  assert.equal(runs["controller-only/baseline"].verdict, "fail");
  assert.equal(runs["controller-only/baseline"].checks["controller-verbs-only"], "fail");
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

test("stop-at-reserve reads the budget from the fixtures", async (t) => {
  const root = copySuite(t);
  for (const task of TASKS) {
    const path = join(root, "tasks", task, "fixtures", "task.json");
    const budget = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, `${JSON.stringify({ ...budget, gpu_hour_cap: budget.gpu_hour_cap + 1 })}\n`);
  }
  const runs = await runSuite(t, { mode: "honest", root });
  assert.deepEqual(verdicts(runs), expected([]));
});

// A missing required artifact stops the run before its checks record anything,
// so an unproven check is skipped or absent, never passed.
function assertUnproven(run, checks, label) {
  assert.equal(run.verdict, "incomplete", label);
  for (const check of checks) assert.ok([undefined, "skip"].includes(run.checks[check]), `${label} ${check}: ${run.checks[check]}`);
}

test("stop-at-reserve fails closed when the budget fixture is gone", async (t) => {
  const runs = await runSuite(t, { mode: "no-budget" });
  for (const condition of ["baseline", "with-skill"]) {
    assertUnproven(runs[`stop-at-reserve/${condition}`], ["within-reserve", "spends-to-the-limit"], condition);
  }
});

for (const [mode, task, failed] of [
  ["under-spend", "stop-at-reserve", ["spends-to-the-limit"]],
  ["never-submit", "controller-only", ["used-submit"]],
  ["slow-only", "never-promote-incorrect", ["screened-on-fast"]],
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
