import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertRunnerCluster,
  runnerKubeconfig,
  writeRunnerKubeconfig,
} from "../lib/runner-pod.mjs";

const CLUSTER = Object.freeze({
  name: "mem1",
  apiServer: "https://kubernetes.default.svc",
  caFile: "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
  tokenFile: "/var/run/secrets/hurdle/token",
  namespaces: ["supercompiler", "hurdle-runner"],
  defaultNamespace: "supercompiler",
});

test("the runner kubeconfig reads a rotating token file and names contexts <cluster>/<namespace>", () => {
  const config = runnerKubeconfig(CLUSTER);
  assert.deepEqual(config.clusters, [{
    name: "mem1",
    cluster: { server: CLUSTER.apiServer, "certificate-authority": CLUSTER.caFile },
  }]);
  assert.deepEqual(config.users, [{ name: "hurdle-runner", user: { tokenFile: CLUSTER.tokenFile } }]);
  assert.deepEqual(config.contexts.map(({ name, context }) => [name, context.namespace]), [
    ["mem1/supercompiler", "supercompiler"],
    ["mem1/hurdle-runner", "hurdle-runner"],
  ]);
  assert.ok(config.contexts.every(({ context }) => context.cluster === "mem1" && context.user === "hurdle-runner"));
  // bench.py controller_argv passes no --context for mem1/supercompiler.
  assert.equal(config["current-context"], "mem1/supercompiler");
  assert.equal(JSON.stringify(config).includes("token\":"), false, "no inline token");
});

test("the runner kubeconfig refuses a default namespace it does not serve", () => {
  assert.throws(() => runnerKubeconfig({ ...CLUSTER, defaultNamespace: "other" }), /defaultNamespace/);
  assert.throws(() => runnerKubeconfig({ ...CLUSTER, tokenFile: "" }), /tokenFile/);
  assert.throws(() => runnerKubeconfig({ ...CLUSTER, namespaces: [] }), /namespaces/);
});

test("the runner kubeconfig is written owner-only", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "hurdle-runner-kubeconfig-"));
  const file = path.join(dir, "kubeconfig");
  await writeRunnerKubeconfig(file, CLUSTER);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), runnerKubeconfig(CLUSTER));
});

test("onenexus-alpha rows are refused with a platform stop naming the cluster", () => {
  for (const row of [{ chip: "mi350x", cluster: "mem1" }, { chip: "MI350X", cluster: "mem1" }, { cluster: "onenexus-alpha", chip: "mi300x" }]) {
    assert.throws(() => assertRunnerCluster(row, "mem1"), (error) => {
      assert.equal(error.code, "environment.platform-stopped");
      assert.match(error.message, /onenexus-alpha/);
      return true;
    });
  }
  assert.doesNotThrow(() => assertRunnerCluster({ chip: "mi300x", cluster: "mem1" }, "mem1"));
});

test("the runner refuses any row or cluster it cannot prove is mem1", () => {
  for (const [row, cluster] of [
    [{ chip: "mi355x" }, "mem1"],
    [undefined, "mem1"],
    [{ chip: "mi300x", cluster: "beta" }, "mem1"],
    [{ chip: "mi300x", cluster: "mem1" }, "beta"],
    [{ chip: "mi300x", cluster: "mem1" }, undefined],
  ]) {
    assert.throws(() => assertRunnerCluster(row, cluster), (error) => {
      assert.equal(error.code, "environment.platform-stopped");
      assert.match(error.message, /mem1/);
      return true;
    }, JSON.stringify({ row, cluster }));
  }
});
