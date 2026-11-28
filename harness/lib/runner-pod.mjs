import { rename, writeFile } from "node:fs/promises";

// The runner pod: a Job in hurdle-runner whose controller container reaches
// mem1 with its own ServiceAccount token. docs/runner-pod.md describes the pod.

const USER = "hurdle-runner";
const ALPHA = "onenexus-alpha";
const ALPHA_CHIPS = new Set(["mi350x"]);

function requiredString(value, name) {
  if (typeof value !== "string" || value === "") throw new TypeError(`runner cluster needs ${name}`);
  return value;
}

// The kubeconfig nexus-compiler's controller_argv runs kubectl with. The user
// names a tokenFile, which kubectl re-reads, so a rotated projected token is
// picked up. Contexts are <cluster>/<namespace>; the current one is the default
// namespace, because controller_argv passes no --context for it.
export function runnerKubeconfig({ name, apiServer, caFile, tokenFile, namespaces, defaultNamespace }) {
  requiredString(name, "name");
  requiredString(apiServer, "apiServer");
  requiredString(caFile, "caFile");
  requiredString(tokenFile, "tokenFile");
  if (!Array.isArray(namespaces) || namespaces.length === 0) throw new TypeError("runner cluster needs namespaces");
  namespaces.forEach((namespace) => requiredString(namespace, "namespaces"));
  if (!namespaces.includes(defaultNamespace)) throw new TypeError("runner cluster defaultNamespace must be one of its namespaces");
  return {
    apiVersion: "v1",
    kind: "Config",
    clusters: [{ name, cluster: { server: apiServer, "certificate-authority": caFile } }],
    users: [{ name: USER, user: { tokenFile } }],
    contexts: namespaces.map((namespace) => ({
      name: `${name}/${namespace}`,
      context: { cluster: name, user: USER, namespace },
    })),
    "current-context": `${name}/${defaultNamespace}`,
  };
}

// kubectl reads JSON kubeconfig files. Written to a sibling then renamed, so a
// reader never sees a partial file.
export async function writeRunnerKubeconfig(file, cluster) {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(runnerKubeconfig(cluster), null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

// The runner serves mem1 only. onenexus-alpha rows (chip mi350x) stop before
// any sandbox or engine starts.
export function assertRunnerCluster({ chip, cluster } = {}) {
  const alpha = cluster === ALPHA || (typeof chip === "string" && ALPHA_CHIPS.has(chip.toLowerCase()));
  if (alpha) {
    throw Object.assign(
      new Error(`the runner pod does not serve ${ALPHA}; run ${chip ?? "this"} row from a host with ${ALPHA} access`),
      { code: "environment.platform-stopped" },
    );
  }
}
