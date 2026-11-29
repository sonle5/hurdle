import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { redactSecretBytes, redactSecretText } from "./evidence-redaction.mjs";
import { openLocalResultStoreReader } from "./local-result-store-reader.mjs";

const execFileAsync = promisify(execFile);

// The runner pod's run records for nexus-compiler's evaluator, which copies
// <runVolume>/hurdle (the controller's only) into RUN_DIR/hurdle, and
// <runVolume>/composer/composer-usage.jsonl next to them (docs/runner-pod.md,
// "Run records").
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
  return chunks;
}

// Source records joined as JSONL: a record without a final newline still ends
// before the next one starts.
const joinLines = (chunks) => Buffer.concat(chunks.filter((chunk) => chunk.length > 0).flatMap((chunk) => (
  chunk.at(-1) === 0x0a ? [chunk] : [chunk, Buffer.from("\n")]
)));

// Redaction also matches a secret's 8-character prefix, so a shorter secret
// would rewrite matching text all over a file. Such a secret, or a missing
// one, fails the export closed. The message names no value.
const MIN_SECRET_LENGTH = 8;
function assertSecrets(secrets) {
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
      throw new Error(`a secret to redact is shorter than ${MIN_SECRET_LENGTH} characters`);
    }
  }
}

// The guardian container writes guardian/, so a symlink there would make the
// controller export a file the Guardian cannot read itself. Neither the log nor
// the session directory is followed through a link: anything that is not a
// regular file in a real directory fails the export closed. null when the
// session wrote no log.
async function readGuardianUsageLog(sessionDir) {
  let handle;
  try {
    // O_NONBLOCK: a FIFO planted as the log would otherwise block the open,
    // and the controller would never write its exit record.
    handle = await open(join(sessionDir, "model-usage.jsonl"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error.code === "ELOOP") throw new Error("a Guardian usage log is not a regular file");
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) throw new Error("a Guardian usage log is not a regular file");
    // O_NOFOLLOW covers the last path component only.
    if (!(await lstat(sessionDir)).isDirectory()) throw new Error("a Guardian session directory is not a directory");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// The controller's exports. Each is the source records, joined as JSONL:
// - engine-calls.jsonl and transcript.jsonl: each Run's stored evidence, in Run
//   creation order, so each Run's transcript is one whole segment from its
//   session frame to its closing frame;
// - model-usage.jsonl: each Guardian session's usage log, in the order the
//   controller started the sessions, after a {"event":"session_start","session":N}
//   row (N from 1, counting the sessions that have a log).
// transcript.jsonl is written only when a Run stored a transcript. Every
// record is read before any file is written, so a failed read exports nothing.
// `secrets` are redacted as everywhere else in Hurdle's evidence; a record
// without one is copied unchanged.
export async function exportRunRecords({ resultsRoot, guardianDir, sessionIds, since, dir, secrets }) {
  assertSecrets(secrets);
  const { reader, runs } = await completeRuns(resultsRoot, since);
  const engineCalls = await readAll(reader, runs.flatMap((run) => references(run.evidence?.lifecycle?.["engine-calls"])));
  const transcript = await readAll(reader, runs.flatMap((run) => references(run.evidence?.transcript)));
  const usage = [];
  let session = 0;
  for (const id of sessionIds) {
    const log = await readGuardianUsageLog(join(guardianDir, id));
    // A session that made no model call has no usage log.
    if (!log) continue;
    // Each session's segment opens with its own row, so a reader splits the
    // sessions without guessing from run_tokens_total, which restarts per session.
    session += 1;
    usage.push(Buffer.from(`${JSON.stringify({ event: "session_start", session })}\n`), log);
  }
  const files = {
    "engine-calls.jsonl": joinLines(engineCalls),
    "model-usage.jsonl": joinLines(usage),
    "transcript.jsonl": joinLines(transcript),
  };
  for (const name of CONTROLLER_EXPORTS) {
    // The evaluator reads a transcript only when the file exists, and refuses an empty one.
    if (name === "transcript.jsonl" && files[name].length === 0) continue;
    await writeExport(dir, name, redactSecretBytes(files[name], secrets));
  }
}

// Composer's request log rows for the run window, as build contract §3 names
// them: no keys, provider config or prompts. The provider is the name Composer
// shows, falling back to the gateway provider's display name. Only the rows
// Composer's proxy logged: rows it imported from session logs would count a
// request twice.
const COMPOSER_USAGE_SQL = (since) => `SELECT l.request_id, l.session_id, l.created_at,
  COALESCE(p.name, (SELECT g.display_name FROM gateway_providers g WHERE g.client = l.app_type AND g.provider_id = l.provider_id), l.provider_id) AS provider,
  l.model, l.input_tokens, l.output_tokens, l.cache_read_tokens, l.cache_creation_tokens, l.total_cost_usd, l.status_code
FROM proxy_request_logs l LEFT JOIN providers p ON p.id = l.provider_id AND p.app_type = l.app_type
WHERE l.created_at >= ${Math.floor(since / 1000)} AND COALESCE(l.data_source, 'proxy') = 'proxy'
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
// are one proxy session. A restarted launcher exports only the rows since its
// own start.
export async function exportComposerUsage({ database, since, dir, secrets, sqlite3 = "sqlite3" }) {
  assertSecrets(secrets);
  const { stdout } = await execFileAsync(sqlite3, ["-readonly", "-json", database, COMPOSER_USAGE_SQL(since)], {
    timeout: 30_000, maxBuffer: 256 * 1024 * 1024,
  });
  // sqlite3 prints nothing for no rows.
  const rows = stdout.trim() ? JSON.parse(stdout) : [];
  const text = rows.map((row) => `${JSON.stringify(composerUsageRow(row))}\n`).join("");
  await writeExport(dir, COMPOSER_EXPORT, redactSecretText(text, secrets));
}
