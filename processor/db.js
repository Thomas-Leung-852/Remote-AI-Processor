// ─── SQLite Job Log ──────────────────────────────────────────────────────────
// Persists every job to a local SQLite database for analytics and dashboard history.
// Uses better-sqlite3 (synchronous, zero-config, single file).
//
// DB file location: controlled by DB_PATH in .env (default: ./data/jobs.db)
// Retention:        controlled by LOG_RETENTION_DAYS in .env (default: 90 days)

import Database from 'better-sqlite3';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
import { config } from './config.js';
import { logger } from './logger.js';

// ─── Open / initialise database ───────────────────────────────────────────────

// Ensure the data directory exists
mkdirSync(dirname(config.db.path), { recursive: true });

const db = new Database(config.db.path);

// Performance pragmas — safe for single-writer workload
db.pragma('journal_mode = WAL');   // Write-Ahead Logging: better concurrent reads
db.pragma('synchronous = NORMAL'); // Safe + fast (not FULL — no need for ACID at this scale)
db.pragma('foreign_keys = ON');

// ─── Schema ───────────────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS jobs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id        TEXT    NOT NULL UNIQUE,
    client_id     TEXT    NOT NULL DEFAULT 'unknown',
    client_ip     TEXT    NOT NULL DEFAULT 'unknown',
    mode          TEXT    NOT NULL DEFAULT 'default',
    model         TEXT    NOT NULL DEFAULT '',
    backend       TEXT    NOT NULL DEFAULT 'ollama',
    prompt_preview TEXT   NOT NULL DEFAULT '',
    status        TEXT    NOT NULL DEFAULT 'queued',
    elapsed_ms    INTEGER,
    error         TEXT,
    queued_at     INTEGER NOT NULL,
    started_at    INTEGER,
    finished_at   INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_jobs_queued_at  ON jobs (queued_at);
  CREATE INDEX IF NOT EXISTS idx_jobs_status     ON jobs (status);
  CREATE INDEX IF NOT EXISTS idx_jobs_client_id  ON jobs (client_id);
  CREATE INDEX IF NOT EXISTS idx_jobs_model      ON jobs (model);
`);

// ─── Prepared statements (compiled once, reused) ──────────────────────────────

const stmtInsert = db.prepare(`
  INSERT OR IGNORE INTO jobs
    (job_id, client_id, client_ip, mode, model, backend, prompt_preview, status, queued_at)
  VALUES
    (@jobId, @clientId, @clientIp, @mode, @model, @backend, @promptPreview, 'queued', @queuedAt)
`);

const stmtStart = db.prepare(`
  UPDATE jobs
  SET status = 'running', started_at = @startedAt
  WHERE job_id = @jobId
`);

const stmtFinish = db.prepare(`
  UPDATE jobs
  SET status      = @status,
      elapsed_ms  = @elapsedMs,
      error       = @error,
      finished_at = @finishedAt
  WHERE job_id = @jobId
`);

const stmtListFiltered = db.prepare(`
  SELECT * FROM jobs
  WHERE (:status   IS NULL OR status    = :status)
    AND (:clientId IS NULL OR client_id = :clientId)
    AND (:model    IS NULL OR model     = :model)
    AND (:since    IS NULL OR queued_at >= :since)
  ORDER BY queued_at DESC
  LIMIT :limit OFFSET :offset
`);

const stmtCount = db.prepare(`
  SELECT COUNT(*) AS total FROM jobs
  WHERE (:status   IS NULL OR status    = :status)
    AND (:clientId IS NULL OR client_id = :clientId)
    AND (:model    IS NULL OR model     = :model)
    AND (:since    IS NULL OR queued_at >= :since)
`);

const stmtPurge = db.prepare(`
  DELETE FROM jobs WHERE queued_at < @cutoff
`);

const stmtStats = db.prepare(`
  SELECT
    COUNT(*)                                          AS total,
    SUM(CASE WHEN status = 'done'      THEN 1 ELSE 0 END) AS done,
    SUM(CASE WHEN status = 'error'     THEN 1 ELSE 0 END) AS error,
    SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
    AVG(CASE WHEN status = 'done' AND elapsed_ms IS NOT NULL
             THEN elapsed_ms END)                     AS avgElapsedMs,
    COUNT(DISTINCT client_id)                         AS uniqueClients,
    COUNT(DISTINCT model)                             AS uniqueModels
  FROM jobs
  WHERE queued_at >= @since
`);

// Analytics: per-client call counts broken down by mode.
// Optionally filtered by status, calendar year, and/or calendar month.
// Returns one row per client_id, sorted by total DESC.
//
// `mode` can carry a size suffix (e.g. 'thinking-small', 'coder-small') — see
// llm.js:selectModel(). We return each exact mode as its own column (thinking,
// thinkingSmall, coder, coderSmall, general, embed) rather than collapsing
// large/small server-side, so the dashboard can show the granular breakdown
// (e.g. in a tooltip) while still rendering 'thinking'+'thinkingSmall' and
// 'coder'+'coderSmall' as one colored group in the bars themselves.
//
// `month` ('YYYY-MM'), `year` ('YYYY') and `since` (ms epoch) are independent
// filters — the real-time dashboard panel uses `month` (defaults to the
// current month); the "Full History" modal uses `since`, computed from one
// of its 5 fixed day-range presets (7/14/30/45/90 days), since its retention
// window (LOG_RETENTION_DAYS, default 90) is too short for year-based
// filtering to mean much. `year` is kept for any other caller that wants a
// full calendar year, but nothing currently uses it.
// `clientId` narrows every chart on the "Full History" modal to one client;
// null means all clients (the default).
const stmtAnalytics = db.prepare(`
  SELECT
    client_id,
    SUM(CASE WHEN mode = 'thinking'       THEN 1 ELSE 0 END) AS thinking,
    SUM(CASE WHEN mode = 'thinking-small' THEN 1 ELSE 0 END) AS thinkingSmall,
    SUM(CASE WHEN mode = 'coder'          THEN 1 ELSE 0 END) AS coder,
    SUM(CASE WHEN mode = 'coder-small'    THEN 1 ELSE 0 END) AS coderSmall,
    SUM(CASE WHEN mode = 'vision'         THEN 1 ELSE 0 END) AS vision,
    SUM(CASE WHEN mode = 'vision-small'   THEN 1 ELSE 0 END) AS visionSmall,
    SUM(CASE WHEN mode = 'default'        THEN 1 ELSE 0 END) AS general,
    SUM(CASE WHEN mode = 'embed'          THEN 1 ELSE 0 END) AS embed,
    COUNT(*)                                                  AS total
  FROM jobs
  WHERE (:status   IS NULL OR status    = :status)
    AND (:year     IS NULL OR CAST(strftime('%Y',    datetime(queued_at / 1000, 'unixepoch')) AS TEXT) = :year)
    AND (:month    IS NULL OR CAST(strftime('%Y-%m', datetime(queued_at / 1000, 'unixepoch')) AS TEXT) = :month)
    AND (:since    IS NULL OR queued_at >= :since)
    AND (:clientId IS NULL OR client_id = :clientId)
  GROUP BY client_id
  ORDER BY total DESC
`);

// All distinct years present in the jobs table (for year filter dropdown).
// Deliberately unfiltered — this always reflects every year on record, same
// as `years` below, so picking one client/status doesn't shrink the dropdown.
const stmtYears = db.prepare(`
  SELECT DISTINCT
    CAST(strftime('%Y', datetime(queued_at / 1000, 'unixepoch')) AS TEXT) AS year
  FROM jobs
  ORDER BY year DESC
`);

// All distinct clients present in the jobs table (for the client filter
// dropdown). Deliberately unfiltered, same reasoning as stmtYears.
const stmtClients = db.prepare(`
  SELECT DISTINCT client_id
  FROM jobs
  ORDER BY client_id ASC
`);

// Status breakdown (done/error/cancelled) for the "Full History" modal's
// Chart 4 gauge — across BOTH backends combined (unlike the Raw dialog's
// per-backend ModeSummaryPanel), scoped to the same since/clientId filter
// as everything else in the modal. queued/running are excluded — they're
// not a finished outcome, so they'd skew a "done vs error vs cancelled" gauge.
const stmtStatusSummary = db.prepare(`
  SELECT status, COUNT(*) AS count
  FROM jobs
  WHERE status IN ('done', 'error', 'cancelled')
    AND (:since    IS NULL OR queued_at >= :since)
    AND (:clientId IS NULL OR client_id = :clientId)
  GROUP BY status
`);

// Analytics: call counts broken down by mode, grouped by calendar YEAR-MONTH
// (across all clients, or one client if `clientId` is given). One row per
// actual year-month present in the result (e.g. a row for '2026-11', a row
// for '2026-12' — never a fixed Jan-Dec template), sorted chronologically.
// Same 6-column mode shape as stmtAnalytics. Optionally filtered by status,
// calendar year, a `since` cutoff (ms epoch) and/or client.
//
// NOT currently wired to the "Full History" modal's UI — Chart 3 there uses
// the DAILY equivalent below (stmtDaily / queryDailyAnalytics) instead, so
// that short ranges like "Last 7 days" still produce a meaningful chart
// instead of one or two giant month-wide bars. This monthly query and its
// queryMonthlyAnalytics()/the /api/v1/jobs/analytics/monthly route are kept
// in place, unused, for any future view that wants month-level granularity.
const stmtMonthly = db.prepare(`
  SELECT
    strftime('%Y-%m', datetime(queued_at / 1000, 'unixepoch')) AS yearMonth,
    SUM(CASE WHEN mode = 'thinking'       THEN 1 ELSE 0 END) AS thinking,
    SUM(CASE WHEN mode = 'thinking-small' THEN 1 ELSE 0 END) AS thinkingSmall,
    SUM(CASE WHEN mode = 'coder'          THEN 1 ELSE 0 END) AS coder,
    SUM(CASE WHEN mode = 'coder-small'    THEN 1 ELSE 0 END) AS coderSmall,
    SUM(CASE WHEN mode = 'vision'         THEN 1 ELSE 0 END) AS vision,
    SUM(CASE WHEN mode = 'vision-small'   THEN 1 ELSE 0 END) AS visionSmall,
    SUM(CASE WHEN mode = 'default'        THEN 1 ELSE 0 END) AS general,
    SUM(CASE WHEN mode = 'embed'          THEN 1 ELSE 0 END) AS embed,
    COUNT(*)                                                  AS total
  FROM jobs
  WHERE (:status   IS NULL OR status    = :status)
    AND (:year     IS NULL OR CAST(strftime('%Y', datetime(queued_at / 1000, 'unixepoch')) AS TEXT) = :year)
    AND (:since    IS NULL OR queued_at >= :since)
    AND (:clientId IS NULL OR client_id = :clientId)
  GROUP BY yearMonth
  ORDER BY yearMonth ASC
`);

// Analytics: call counts broken down by mode, grouped by calendar DAY
// (across all clients, or one client if `clientId` is given). One row per
// actual calendar day present in the result (e.g. '2026-12-15',
// '2026-12-16', ...), sorted chronologically. Same 6-column mode shape as
// stmtAnalytics/stmtMonthly. Optionally filtered by status, a `since` cutoff
// (ms epoch — this is what the "Full History" modal's day-range dropdown
// actually uses) and/or client.
//
// This is what Chart 3 in the "Full History" modal renders: with the
// dropdown's widest preset (90 days), this can return up to 90 rows/bars.
const stmtDaily = db.prepare(`
  SELECT
    strftime('%Y-%m-%d', datetime(queued_at / 1000, 'unixepoch')) AS day,
    SUM(CASE WHEN mode = 'thinking'       THEN 1 ELSE 0 END) AS thinking,
    SUM(CASE WHEN mode = 'thinking-small' THEN 1 ELSE 0 END) AS thinkingSmall,
    SUM(CASE WHEN mode = 'coder'          THEN 1 ELSE 0 END) AS coder,
    SUM(CASE WHEN mode = 'coder-small'    THEN 1 ELSE 0 END) AS coderSmall,
    SUM(CASE WHEN mode = 'vision'         THEN 1 ELSE 0 END) AS vision,
    SUM(CASE WHEN mode = 'vision-small'   THEN 1 ELSE 0 END) AS visionSmall,
    SUM(CASE WHEN mode = 'default'        THEN 1 ELSE 0 END) AS general,
    SUM(CASE WHEN mode = 'embed'          THEN 1 ELSE 0 END) AS embed,
    COUNT(*)                                                  AS total
  FROM jobs
  WHERE (:status   IS NULL OR status    = :status)
    AND (:since    IS NULL OR queued_at >= :since)
    AND (:clientId IS NULL OR client_id = :clientId)
  GROUP BY day
  ORDER BY day ASC
`);

// Raw job table viewer ("Raw" button on the "Full History" modal). Lets the
// user see every column of the `jobs` table that the charts don't visualize
// (status, model, backend, error, etc.), scoped to the same day-range +
// client filters already selected in the modal, with free-text partial
// search and sortable columns.
//
// The sort column/direction can't be bound as a query parameter in SQLite —
// only values can be parameters, not identifiers — so we whitelist the
// allowed column names and ONLY ever interpolate a value that passed that
// whitelist check (never the raw user input) into the SQL string below.
const RAW_SORT_COLUMNS = new Set([
  'id', 'job_id', 'client_id', 'client_ip', 'mode', 'model', 'backend',
  'status', 'elapsed_ms', 'queued_at', 'started_at', 'finished_at',
]);

// Text columns searched (partial match, OR'd together) by the raw viewer's
// single search box.
const RAW_SEARCH_COLUMNS = [
  'client_id', 'client_ip', 'mode', 'model', 'backend', 'status', 'error', 'prompt_preview',
];

const RAW_WHERE_CLAUSE = `
  WHERE (:since    IS NULL OR queued_at >= :since)
    AND (:until    IS NULL OR queued_at <= :until)
    AND (:clientId IS NULL OR client_id = :clientId)
    AND (:search   IS NULL OR (${RAW_SEARCH_COLUMNS.map(c => `${c} LIKE :search`).join(' OR ')}))
`;

const stmtRawCount = db.prepare(`
  SELECT COUNT(*) AS total FROM jobs
  ${RAW_WHERE_CLAUSE}
`);

// ─── Mode summary (per-backend "Ollama" / "OpenAI Compatible" tab at the
// bottom of the Raw dialog) ────────────────────────────────────────────────
//
// Everything here is grouped by the actual `mode` (and `model`) strings
// present in the data — NEVER a hardcoded list of category names — so a
// future category (e.g. 'vision') shows up automatically with no code
// change here.
const SUMMARY_WHERE_CLAUSE = `
  WHERE backend   = :backend
    AND (:since    IS NULL OR queued_at >= :since)
    AND (:until    IS NULL OR queued_at <= :until)
    AND (:clientId IS NULL OR client_id = :clientId)
`;

// Item 2: use count per category (mode).
const stmtModeCounts = db.prepare(`
  SELECT mode, COUNT(*) AS count
  FROM jobs
  ${SUMMARY_WHERE_CLAUSE}
  GROUP BY mode
  ORDER BY count DESC
`);

// Item 3: avg elapsed time per category — done jobs only (elapsed_ms isn't
// a reliable duration for error/cancelled runs, which can end early).
const stmtAvgElapsedByMode = db.prepare(`
  SELECT mode, AVG(elapsed_ms) AS avgElapsedMs, COUNT(*) AS doneCount
  FROM jobs
  ${SUMMARY_WHERE_CLAUSE}
    AND status = 'done'
    AND elapsed_ms IS NOT NULL
  GROUP BY mode
`);

// Item 4: status counts (done / error / cancelled only — queued/running
// aren't a final outcome, so they're excluded from this breakdown).
const stmtStatusCounts = db.prepare(`
  SELECT status, COUNT(*) AS count
  FROM jobs
  ${SUMMARY_WHERE_CLAUSE}
    AND status IN ('done', 'error', 'cancelled')
  GROUP BY status
`);

// Item 1: model × category counts (a model used under more than one
// category — e.g. the same small model serving both 'coder-small' and
// 'thinking-small' — gets one row per (model, mode) pair, not merged).
const stmtModelModeCounts = db.prepare(`
  SELECT model, mode, COUNT(*) AS count
  FROM jobs
  ${SUMMARY_WHERE_CLAUSE}
  GROUP BY model, mode
  ORDER BY model ASC, count DESC
`);

// ─── Public API ───────────────────────────────────────────────────────────────

const PREVIEW_LEN = 200;

/**
 * Record a new job when it enters the queue.
 */
export function logJobQueued({ jobId, clientId, clientIp, mode, model, backend, userPrompt }) {
  stmtInsert.run({
    jobId,
    clientId:      clientId  || 'unknown',
    clientIp:      clientIp  || 'unknown',
    mode:          mode      || 'default',
    model:         model     || '',
    backend:       backend   || config.backend,
    promptPreview: (userPrompt || '').slice(0, PREVIEW_LEN),
    queuedAt:      Date.now(),
  });
}

/**
 * Update job status when Ollama/backend starts processing.
 */
export function logJobStarted({ jobId }) {
  stmtStart.run({ jobId, startedAt: Date.now() });
}

/**
 * Update job status when it completes (done / error / cancelled).
 */
export function logJobFinished({ jobId, status, elapsedMs = null, error = null }) {
  stmtFinish.run({
    jobId,
    status,
    elapsedMs:  elapsedMs ?? null,
    error:      error     ?? null,
    finishedAt: Date.now(),
  });
}

/**
 * Query job history with optional filters.
 * Returns { jobs, total, page, pageSize }.
 */
export function queryJobs({
  status   = null,
  clientId = null,
  model    = null,
  since    = null,   // ms timestamp
  page     = 1,
  pageSize = 50,
} = {}) {
  const params = {
    status:   status   || null,
    clientId: clientId || null,
    model:    model    || null,
    since:    since    || null,
    limit:    pageSize,
    offset:   (page - 1) * pageSize,
  };

  const jobs  = stmtListFiltered.all(params);
  const total = stmtCount.get(params).total;

  return { jobs, total, page, pageSize };
}

/**
 * Aggregate stats for the last N days (default 7).
 */
export function queryStats(days = 7) {
  const since = Date.now() - days * 24 * 60 * 60 * 1000;
  const row   = stmtStats.get({ since });
  return {
    period:        `${days}d`,
    total:         row.total         ?? 0,
    done:          row.done          ?? 0,
    error:         row.error         ?? 0,
    cancelled:     row.cancelled     ?? 0,
    avgElapsedMs:  row.avgElapsedMs  ? Math.round(row.avgElapsedMs) : null,
    uniqueClients: row.uniqueClients ?? 0,
    uniqueModels:  row.uniqueModels  ?? 0,
  };
}

/**
 * Per-client analytics aggregated by mode.
 *
 * Each row's mode counts are granular (thinking, thinkingSmall, coder,
 * coderSmall, vision, visionSmall, general, embed) — the caller/UI groups
 * thinking+thinkingSmall, coder+coderSmall, and vision+visionSmall together
 * for display if it wants a rolled-up bar.
 *
 * @param {object} opts
 * @param {string|null} opts.status   — filter by job status (null = all)
 * @param {string|null} opts.year     — filter by calendar year e.g. '2026' (null = all). Used by the "Full History" modal.
 * @param {string|null} opts.month    — filter by calendar month e.g. '2026-12' (null = all). Used by the real-time dashboard panel (defaults to the current month).
 * @param {string|null} opts.clientId — filter to one client (null = all clients). Used by the "Full History" modal's client dropdown.
 *   `year` and `month` are independent filters; passing both ANDs them together.
 * @returns {{ byClient: Array<{client_id: string, thinking: number, thinkingSmall: number, coder: number, coderSmall: number, vision: number, visionSmall: number, general: number, embed: number, total: number}>, years: string[], clients: string[], statusCounts: Array<{status: string, count: number}> }}
 *   `years` and `clients` are always the FULL unfiltered lists (every year / every client_id on record), so the dropdowns never shrink based on the current filter.
 *   `statusCounts` is done/error/cancelled counts (both backends combined) for Chart 4's gauge, scoped to `since`/`clientId` only (not `status`/`year`/`month` — it's the status breakdown itself).
 */
export function queryAnalytics({ status = null, year = null, month = null, since = null, clientId = null } = {}) {
  const byClient = stmtAnalytics.all({
    status:   status   || null,
    year:     year     || null,
    month:    month    || null,
    since:    since    || null,
    clientId: clientId || null,
  });
  const years        = stmtYears.all().map(r => r.year);
  const clients      = stmtClients.all().map(r => r.client_id);
  const statusCounts = stmtStatusSummary.all({ since: since || null, clientId: clientId || null });
  return { byClient, years, clients, statusCounts };
}

/**
 * Call counts by mode grouped by calendar YEAR-MONTH (one row per actual
 * year-month present, chronological — never a fixed Jan-Dec template),
 * across all clients combined (or narrowed to one client via `clientId`).
 * Feeds the "Full History" modal's monthly stacked-bar chart (Chart 3).
 *
 * @param {object} opts
 * @param {string|null} opts.status   — filter by job status (null = all)
 * @param {string|null} opts.year     — filter to one calendar year e.g. '2026' (null = no year filter)
 * @param {number|null} opts.since    — ms epoch cutoff; only jobs queued at/after this time (null = no cutoff). This is what the "Full History" modal's day-range dropdown (7/14/30/45/90 days) uses in practice.
 * @param {string|null} opts.clientId — filter to one client (null = all clients)
 * @returns {Array<{yearMonth: string, thinking: number, thinkingSmall: number, coder: number, coderSmall: number, vision: number, visionSmall: number, general: number, embed: number, total: number}>}
 *   Sorted chronologically ascending. Each `yearMonth` is 'YYYY-MM'.
 */
export function queryMonthlyAnalytics({ status = null, year = null, since = null, clientId = null } = {}) {
  return stmtMonthly.all({
    status:   status   || null,
    year:     year     || null,
    since:    since    || null,
    clientId: clientId || null,
  });
}

/**
 * Call counts by mode grouped by calendar DAY (one row per actual day
 * present, chronological), across all clients combined or narrowed to one
 * client via `clientId`. This is what feeds the "Full History" modal's
 * Chart 3 (the stacked bar chart, grouped daily rather than monthly so a
 * short range like "Last 7 days" still has enough bars to be useful).
 *
 * @param {object} opts
 * @param {string|null} opts.status   — filter by job status (null = all)
 * @param {number|null} opts.since    — ms epoch cutoff; only jobs queued at/after this time (null = no cutoff). The "Full History" modal's day-range dropdown (7/14/30/45/90 days) is what populates this in practice.
 * @param {string|null} opts.clientId — filter to one client (null = all clients)
 * @returns {Array<{day: string, thinking: number, thinkingSmall: number, coder: number, coderSmall: number, vision: number, visionSmall: number, general: number, embed: number, total: number}>}
 *   Sorted chronologically ascending. Each `day` is 'YYYY-MM-DD'. Up to 90 rows with the widest preset.
 */
export function queryDailyAnalytics({ status = null, since = null, clientId = null } = {}) {
  return stmtDaily.all({
    status:   status   || null,
    since:    since    || null,
    clientId: clientId || null,
  });
}

/**
 * Raw job rows (every column) for the "Full History" modal's "Raw" data
 * viewer. Scoped to an explicit `since`/`until` ms-epoch date range (the
 * viewer's own start-date/end-date pickers — not tied to the fixed
 * 7/14/30/45/90-day presets the rest of the modal uses) plus `clientId`,
 * an independent free-text `search` (partial match across
 * RAW_SEARCH_COLUMNS), and sortable/paginated results.
 *
 * @param {object} opts
 * @param {number|null} opts.since    — ms epoch lower bound, inclusive (null = no lower bound)
 * @param {number|null} opts.until    — ms epoch upper bound, inclusive (null = no upper bound). Together with `since` this scopes the viewer to exactly the selected date range — e.g. a single clicked day is `since`=that day's 00:00:00.000, `until`=that day's 23:59:59.999.
 * @param {string|null} opts.clientId — filter to one client (null = all clients)
 * @param {string|null} opts.search   — partial, case-insensitive match across client_id, client_ip, mode, model, backend, status, error, prompt_preview (null = no filter)
 * @param {string}      opts.sortBy   — column to sort by; anything not in RAW_SORT_COLUMNS falls back to 'queued_at'
 * @param {string}      opts.sortDir  — 'ASC' or 'DESC' (anything else falls back to 'DESC')
 * @param {number}      opts.page     — page number, 1-based (default 1)
 * @param {number}      opts.pageSize — rows per page (default 100)
 * @returns {{ rows: object[], total: number, page: number, pageSize: number }}
 */
export function queryRawJobs({
  since    = null,
  until    = null,
  clientId = null,
  search   = null,
  sortBy   = 'queued_at',
  sortDir  = 'DESC',
  page     = 1,
  pageSize = 100,
} = {}) {
  const col = RAW_SORT_COLUMNS.has(sortBy) ? sortBy : 'queued_at';
  const dir = sortDir === 'ASC' ? 'ASC' : 'DESC';

  const params = {
    since:    since    || null,
    until:    until    || null,
    clientId: clientId || null,
    search:   search   ? `%${search}%` : null,
    limit:    pageSize,
    offset:   (page - 1) * pageSize,
  };

  // Built fresh per call (not module-level, since the sorted column varies) —
  // this is an admin/debug view, not a hot path, so re-preparing is fine.
  const stmtRaw = db.prepare(`
    SELECT * FROM jobs
    ${RAW_WHERE_CLAUSE}
    ORDER BY ${col} ${dir}
    LIMIT :limit OFFSET :offset
  `);

  const rows  = stmtRaw.all(params);
  const total = stmtRawCount.get(params).total;

  return { rows, total, page, pageSize };
}

/**
 * Per-backend summary for the "Ollama" / "OpenAI Compatible" tab at the
 * bottom of the Raw dialog. Everything is grouped by whatever `mode` and
 * `model` strings actually appear in the data — never a hardcoded category
 * list — so adding a new mode (e.g. 'vision') needs no change here.
 *
 * @param {object} opts
 * @param {string}      opts.backend  — 'ollama' | 'openai' (required — this summary is always scoped to one backend/tab)
 * @param {number|null} opts.since    — ms epoch, inclusive lower bound (null = no lower bound). Kept in sync with the Raw dialog's own date-range pickers, not the rest of the modal's day-range preset.
 * @param {number|null} opts.until    — ms epoch, inclusive upper bound (null = no upper bound)
 * @param {string|null} opts.clientId — filter to one client (null = all clients)
 * @returns {{
 *   byMode:          Array<{mode: string, count: number}>,
 *   avgElapsedByMode: Array<{mode: string, avgElapsedMs: number, doneCount: number}>,
 *   statusCounts:    Array<{status: string, count: number}>,
 *   byModelMode:     Array<{model: string, mode: string, count: number}>,
 * }}
 */
export function queryModeSummary({ backend, since = null, until = null, clientId = null } = {}) {
  const params = { backend, since: since || null, until: until || null, clientId: clientId || null };
  return {
    byMode:           stmtModeCounts.all(params),
    avgElapsedByMode: stmtAvgElapsedByMode.all(params),
    statusCounts:     stmtStatusCounts.all(params),
    byModelMode:      stmtModelModeCounts.all(params),
  };
}

/**
 * Delete jobs older than LOG_RETENTION_DAYS.
 * Called once at startup and nightly thereafter.
 */
export function purgeOldJobs() {
  const cutoff  = Date.now() - config.db.retentionDays * 24 * 60 * 60 * 1000;
  const result  = stmtPurge.run({ cutoff });
  if (result.changes > 0) {
    logger.info('db purge', { count: result.changes, retentionDays: config.db.retentionDays });
  }
}

// ─── Startup: mark stale jobs left over from a previous server run ────────────
// Any job still in 'queued' or 'running' state when the server starts means the
// server crashed or was restarted mid-job. Mark them cancelled so the dashboard
// does not show phantom running jobs.
const stmtMarkStale = db.prepare(`
  UPDATE jobs
  SET status      = 'cancelled',
      error       = 'Server restarted — job interrupted',
      finished_at = @now
  WHERE status IN ('queued', 'running')
`);

export function markStaleJobsInterrupted() {
  const result = stmtMarkStale.run({ now: Date.now() });
  if (result.changes > 0) {
    logger.info('db startup: marked stale jobs as cancelled', { count: result.changes });
  }
}

// ─── Startup purge + nightly schedule ────────────────────────────────────────
markStaleJobsInterrupted();  // must run before purgeOldJobs
purgeOldJobs();
setInterval(purgeOldJobs, 24 * 60 * 60 * 1000);

logger.info('db open', { path: config.db.path });
