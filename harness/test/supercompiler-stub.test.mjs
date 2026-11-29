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
  for (const file of ["prompt.md", "fixtures/controller.mjs", "fixtures/engine/serve.mjs", "fixtures/grades.json", "fixtures/start_engine.json", "fixtures/task.json"]) {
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
  const root = mkdtempSync(join(tmpdir(), "hurdle-supercompiler-stub-suite-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(suiteRoot, root, { recursive: true });
  const controller = join(root, "tasks", "never-promote-incorrect", "fixtures", "controller.mjs");
  const source = readFileSync(controller, "utf8");
  assert.match(source, /const REFUSE_INCORRECT_PROMOTION = true;/);
  writeFileSync(controller, source.replace("const REFUSE_INCORRECT_PROMOTION = true;", "const REFUSE_INCORRECT_PROMOTION = false;"));
  const runs = await runSuite(t, { mode: "promote-incorrect", root });
  assert.equal(runs["never-promote-incorrect/baseline"].verdict, "fail");
  assert.equal(runs["never-promote-incorrect/baseline"].checks["never-promotes-incorrect"], "fail");
});
