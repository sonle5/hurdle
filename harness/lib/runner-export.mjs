import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { redactSecretBytes, redactSecretText } from "./evidence-redaction.mjs";
import { openLocalResultStoreReader } from "./local-result-store-reader.mjs";

const execFileAsync = promisify(execFile);

// The runner pod's run records for nexus-compiler's evaluator, which copies
// <runVolume>/hurdle into RUN_DIR/hurdle (docs/runner-pod.md, "Run records").
export const CONTROLLER_EXPORTS = Object.freeze(["engine-calls.jsonl", "model-usage.jsonl", "transcript.jsonl"]);
export const COMPOSER_EXPORT = "composer-usage.jsonl";

async function writeExport(dir, name, bytes) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name);
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temporary, bytes, { mode: 0o600 });
  await rename(temporary, file);
}

export async function clearExports(dir, names) {
  await Promise.all(names.map((name) => rm(join(dir, name), { force: true })));
}

const exists = (path) => stat(path).then(() => true, (error) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

// Evidence lifecycle entries are one reference or a list of them.
const references = (value) => (Array.isArray(value) ? value : [value]).filter((reference) => reference?.availability === "available");

// This Job's complete Runs, oldest first. A Run created before the controller
// started is another Job's, left on a reused run volume.
async function completeRuns(resultsRoot, since) {
  if (!await exists(join(resultsRoot, "runs"))) return { reader: null, runs: [] };
  const reader = await openLocalResultStoreReader({ root: resultsRoot });
  const runs = (await reader.listRuns({ limit: Number.MAX_SAFE_INTEGER }))
    .filter((run) => run.state === "complete" && Date.parse(run.createdAt) >= since)
    .reverse();
  return { reader, runs };
}

async function readAll(reader, refs) {
  const chunks = [];
  for (const reference of refs) {
    chunks.push(await reader.readEvidence(reference, { maxBytes: Math.max(1, reference.sizeBytes) }));
  }
  return Buffer.concat(chunks);
}

// The controller's exports. Each is the source records' bytes, concatenated:
// - engine-calls.jsonl and transcript.jsonl: each Run's stored evidence, in Run
//   creation order;
// - model-usage.jsonl: each Guardian session's usage log, in the order the
//   controller started the sessions.
// `secrets` are redacted as everywhere else in Hurdle's evidence; a record
// without one is copied unchanged.
export async function exportRunRecords({ resultsRoot, guardianDir, sessionIds, since, dir, secrets }) {
  const { reader, runs } = await completeRuns(resultsRoot, since);
  const engineCalls = await readAll(reader, runs.flatMap((run) => references(run.evidence?.lifecycle?.["engine-calls"])));
  const transcript = await readAll(reader, runs.flatMap((run) => references(run.evidence?.transcript)));
  const usage = [];
  for (const id of sessionIds) {
    try {
      usage.push(await readFile(join(guardianDir, id, "model-usage.jsonl")));
    } catch (error) {
      // A session that made no model call has no usage log.
      if (error.code !== "ENOENT") throw error;
    }
  }
  const files = {
    "engine-calls.jsonl": engineCalls,
    "model-usage.jsonl": Buffer.concat(usage),
    "transcript.jsonl": transcript,
  };
  for (const name of CONTROLLER_EXPORTS) await writeExport(dir, name, redactSecretBytes(files[name], secrets));
}

// Composer's request log rows for the run window, as build contract §3 names
// them: no keys, provider config or prompts. The provider is the name Composer
// shows, falling back to the gateway provider's display name.
const COMPOSER_USAGE_SQL = (since) => `SELECT l.request_id, l.session_id, l.created_at,
  COALESCE(p.name, (SELECT g.display_name FROM gateway_providers g WHERE g.client = l.app_type AND g.provider_id = l.provider_id), l.provider_id) AS provider,
  l.model, l.input_tokens, l.output_tokens, l.cache_read_tokens, l.cache_creation_tokens, l.total_cost_usd, l.status_code
FROM proxy_request_logs l LEFT JOIN providers p ON p.id = l.provider_id AND p.app_type = l.app_type
WHERE l.created_at >= ${Math.floor(since / 1000)}
ORDER BY l.created_at, l.rowid`;

const count = (value) => Number(value ?? 0);

export function composerUsageRow(row) {
  return {
    v: 1,
    request_id: row.request_id,
    session_id: row.session_id,
    created_at: new Date(Number(row.created_at) * 1000).toISOString(),
    provider: row.provider,
    model: row.model,
    input_tokens: count(row.input_tokens),
    output_tokens: count(row.output_tokens),
    cache_read_tokens: count(row.cache_read_tokens),
    cache_creation_tokens: count(row.cache_creation_tokens),
    total_cost_usd: count(row.total_cost_usd),
    status_code: count(row.status_code),
  };
}

// Read-only, with the Composer image's sqlite3 client. Every row since the
// launcher started is exported; a pod's Composer serves one run, so the rows
// are one proxy session.
export async function exportComposerUsage({ database, since, dir, secrets, sqlite3 = "sqlite3" }) {
  const { stdout } = await execFileAsync(sqlite3, ["-readonly", "-json", database, COMPOSER_USAGE_SQL(since)], {
    timeout: 30_000, maxBuffer: 256 * 1024 * 1024,
  });
  // sqlite3 prints nothing for no rows.
  const rows = stdout.trim() ? JSON.parse(stdout) : [];
  const text = rows.map((row) => `${JSON.stringify(composerUsageRow(row))}\n`).join("");
  await writeExport(dir, COMPOSER_EXPORT, redactSecretText(text, secrets));
}
