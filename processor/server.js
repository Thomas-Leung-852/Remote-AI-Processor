// ─── Remote AI Processor Server ─────────────────────────────────────────────
import express from 'express';
import cors from 'cors';
import { randomUUID } from 'crypto';
import https from 'https';
import http from 'http';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { config } from './config.js';
import { logger } from './logger.js';
import { streamChat, embedText, listModels, getLoadedModels, activeBackend, selectModel } from './llm.js';
import { logJobQueued, logJobStarted, logJobFinished, queryJobs, queryStats, queryAnalytics, queryMonthlyAnalytics, queryDailyAnalytics, queryRawJobs, queryModeSummary } from './db.js';
import {
  queue, expressQueue,
  registerJob, updateJob, getJob,
  registerAbortController, unregisterAbortController,
  cancelJob, flushQueues, getJobStats, getQueueTotals,
} from './queue.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Fixed day-range presets the "Full History" modal's dropdown offers for
// /api/v1/jobs/analytics and /api/v1/jobs/analytics/monthly. Kept to a small
// fixed set (rather than an arbitrary ?days=N) because the dashboard always
// renders exactly these 5 options — any other value is rejected below.
// Chosen to fit inside the default LOG_RETENTION_DAYS=90 retention window;
// if an operator raises LOG_RETENTION_DAYS beyond 90, older-but-still-
// retained rows simply aren't reachable through this endpoint — add a
// larger preset here (and in AnalyticsModal.jsx) if that's ever wanted.
const ANALYTICS_DAY_PRESETS = [7, 14, 30, 45, 90];

const app = express();
app.use(cors());

// Body size limit is derived from config.maxImageMb (vision images are sent
// base64-encoded in the JSON body): base64 inflates raw bytes by ~4/3, plus a
// margin for the prompt text and JSON structure overhead. Raising
// MAX_IMAGE_MB alone keeps this in sync — nothing else needs to change.
const BODY_LIMIT_MB = Math.ceil(config.maxImageMb * 4 / 3) + 2;
app.use(express.json({ limit: `${BODY_LIMIT_MB}mb` }));

// ─── Request logger middleware ────────────────────────────────────────────────
app.use(logger.requestMiddleware());

// ─── Serve dashboard (Vite build output) ─────────────────────────────────────
app.use(express.static(join(__dirname, 'public')));

// ─── Auth middleware ──────────────────────────────────────────────────────────
function authMiddleware(req, res, next) {
  if (!config.apiKey) return next(); // auth disabled
  const key = req.headers['x-api-key'] ?? req.query.apiKey;
  if (key !== config.apiKey) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

// ─── Vision image validation ──────────────────────────────────────────────────
// Shared by /api/v1/process and /api/v1/process/batch. The client (client.js's
// processVisionPrompt()) is expected to resize/compress before sending, but
// any client could call this API directly, so the cap (config.maxImageMb) is
// re-enforced here against the SUM of all images in one request — not just
// each individually — since that sum is what actually has to fit in the body.
//
// Returns null if OK, or an error string naming the problem.
function validateImages(images) {
  if (!Array.isArray(images) || images.length === 0) return null;

  const maxBytes = config.maxImageMb * 1024 * 1024;
  let totalBytes = 0;

  for (const img of images) {
    if (!img || typeof img.data !== 'string' || !img.data) {
      return 'each image must be an object with a non-empty base64 "data" string';
    }
    // Raw size from a base64 string, without fully decoding it: every 4
    // base64 chars encode 3 raw bytes (minus 1-2 for "=" padding, which this
    // slightly overestimates by at most 2 bytes — fine for a size check).
    totalBytes += Math.ceil(img.data.length * 3 / 4);
  }

  if (totalBytes > maxBytes) {
    const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
    return `images total ~${totalMb}MB exceeds the ${config.maxImageMb}MB limit (MAX_IMAGE_MB) — resize/compress before sending`;
  }
  return null;
}

// ─── GET /api/v1/health ───────────────────────────────────────────────────────
app.get('/api/v1/health', async (req, res) => {
  const stats  = getJobStats();
  const totals = getQueueTotals();
  const mem    = process.memoryUsage();

  // Backend calls are best-effort — processor stays up even if backend is down
  let models        = [];
  let loadedModels  = [];
  let backendStatus = 'ok';
  let backendError  = null;

  try {
    [models, loadedModels] = await Promise.all([listModels(), getLoadedModels()]);
  } catch (err) {
    backendStatus = 'unreachable';
    backendError  = err.message;
  }

  res.json({
    status:  backendStatus === 'ok' ? 'ok' : 'degraded',
    backend: activeBackend,
    backendStatus,
    ...(backendError ? { backendError } : {}),
    queues: {
      llm:     { waiting: queue.size,        running: queue.pending,        total: totals.llm     },
      express: { waiting: expressQueue.size, running: expressQueue.pending, total: totals.express },
    },
    jobs: stats,
    llm: {
      models,
      loaded: loadedModels,
    },
    memory: {
      rss:       Math.round(mem.rss       / 1024 / 1024),
      heapUsed:  Math.round(mem.heapUsed  / 1024 / 1024),
      heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
      external:  Math.round(mem.external  / 1024 / 1024),
    },
    config: {
      concurrency:        config.concurrency,
      concurrencyExpress: config.concurrencyExpress,
      // Hardcoded safe-net range each value above was clamped into — see
      // config.js's CONCURRENCY_LIMITS. Exposed so the dashboard can tell
      // users what range they're adjusting CONCURRENCY/CONCURRENCY_EXPRESS within.
      concurrencyLimits:  config.concurrencyLimits,
      models:             config.models,
    },
  });
});

// ─── POST /api/v1/process  (streaming via SSE) ───────────────────────────────
//
// Request body:
// {
//   "mode":         "thinking" | "thinking-small" | "coder" | "coder-small" | "vision" | "vision-small" | "default",
//   "userPrompt":   "...",
//   "systemPrompt": "...",          // optional
//   "model":        "llama3.2:3b",  // optional override
//   "images":       [{ "data": "<base64>", "mimeType": "image/jpeg" }],  // optional, vision/vision-small — see validateImages() for the MAX_IMAGE_MB cap
//   "options":      { "temperature": 0.5 }  // optional Ollama params
// }
//
// Response: text/event-stream
//   data: {"type":"queued","jobId":"...","position":N}
//   data: {"type":"start","jobId":"...","model":"...","mode":"..."}
//   data: {"type":"token","token":"..."}
//   data: {"type":"done","jobId":"...","elapsed":1234}
//   data: {"type":"error","jobId":"...","error":"..."}
//   data: {"type":"cancelled","jobId":"..."}
//
app.post('/api/v1/process', authMiddleware, async (req, res) => {
  const { mode = 'default', userPrompt, systemPrompt = '', model: modelOverride, images = [], options = {} } = req.body;

  if (!userPrompt) {
    return res.status(400).json({ error: 'userPrompt is required' });
  }

  const imagesError = validateImages(images);
  if (imagesError) return res.status(413).json({ error: imagesError });

  const jobId    = randomUUID();
  const clientId = req.headers['x-client-id'] ?? 'unknown';
  const model    = modelOverride ?? selectModel(mode);

  registerJob(jobId, { clientId, mode, model, startedAt: null });
  logJobQueued({ jobId, clientId, clientIp: req.ip, mode, model, backend: activeBackend, userPrompt });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Job-Id', jobId);
  res.flushHeaders();

  function send(obj) {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  }

  const abortCtrl = new AbortController();
  registerAbortController(jobId, abortCtrl);
  // NOTE: deliberately res.on('close'), not req.on('close'). req's "close"
  // fires as soon as the request body has been fully read (express.json()
  // already does this before this handler even runs), which is *not* the
  // same as the client disconnecting — using it aborts every job almost
  // immediately. res.on('close') fires when the response/connection itself
  // closes; guarding with writableEnded excludes the normal case where it
  // closes only because we already finished sending the response.
  res.on('close', () => {
    if (!res.writableEnded) abortCtrl.abort();
  });

  // Auto-abort if the job runs longer than JOB_TIMEOUT_MS
  const timeoutId = setTimeout(() => {
    logger.warn('job timeout', { jobId, timeoutMs: config.jobTimeoutMs });
    abortCtrl.abort();
  }, config.jobTimeoutMs);

  send({ type: 'queued', jobId, position: queue.size + queue.pending });

  queue.add(async () => {
    if (abortCtrl.signal.aborted) {
      clearTimeout(timeoutId);
      unregisterAbortController(jobId);
      return;
    }

    const startedAt = Date.now();
    updateJob(jobId, { status: 'running', startedAt });
    logJobStarted({ jobId });
    logger.info('job start', { jobId, model, mode, clientId });
    send({ type: 'start', jobId, model, mode });

    try {
      await streamChat({
        model, systemPrompt, userPrompt, images, options,
        signal: abortCtrl.signal,
        onToken: (token) => send({ type: 'token', token }),
      });

      const elapsed = Date.now() - startedAt;
      updateJob(jobId, { status: 'done', finishedAt: Date.now() });
      logJobFinished({ jobId, status: 'done', elapsedMs: elapsed });
      logger.info('job done', { jobId, elapsedMs: elapsed });
      send({ type: 'done', jobId, elapsed });
    } catch (err) {
      if (err.name === 'AbortError') {
        updateJob(jobId, { status: 'cancelled', finishedAt: Date.now() });
        logJobFinished({ jobId, status: 'cancelled' });
        logger.info('job cancelled', { jobId });
        send({ type: 'cancelled', jobId });
      } else {
        logger.error('job error', { jobId, error: err.message });
        updateJob(jobId, { status: 'error', error: err.message, finishedAt: Date.now() });
        logJobFinished({ jobId, status: 'error', error: err.message });
        send({ type: 'error', jobId, error: err.message });
      }
    } finally {
      clearTimeout(timeoutId);
      unregisterAbortController(jobId);
      res.end();
    }
  });
});

// ─── POST /api/v1/process/batch  (non-streaming) ─────────────────────────────
app.post('/api/v1/process/batch', authMiddleware, async (req, res) => {
  const { mode = 'default', userPrompt, systemPrompt = '', model: modelOverride, images = [], options = {} } = req.body;

  if (!userPrompt) return res.status(400).json({ error: 'userPrompt is required' });

  const imagesError = validateImages(images);
  if (imagesError) return res.status(413).json({ error: imagesError });

  const jobId    = randomUUID();
  const clientId = req.headers['x-client-id'] ?? 'unknown';
  const model    = modelOverride ?? selectModel(mode);
  registerJob(jobId, { clientId, mode, model });
  logJobQueued({ jobId, clientId, clientIp: req.ip, mode, model, backend: activeBackend, userPrompt });

  const abortCtrl = new AbortController();
  registerAbortController(jobId, abortCtrl);

  // Abort when client disconnects before the response is sent.
  // Use res 'close' (not req 'close') — req closes as soon as the JSON body is
  // consumed by express.json(), which is immediately and would abort every job.
  // res 'close' only fires when the socket is destroyed before we finish writing.
  res.on('close', () => {
    if (!res.writableEnded) abortCtrl.abort();
  });

  // Auto-abort if the job runs longer than JOB_TIMEOUT_MS
  const timeoutId = setTimeout(() => {
    logger.warn('job timeout', { jobId, timeoutMs: config.jobTimeoutMs });
    abortCtrl.abort();
  }, config.jobTimeoutMs);

  try {
    const startedAt = Date.now();
    const result = await queue.add(async () => {
      if (abortCtrl.signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      updateJob(jobId, { status: 'running', startedAt });
      logJobStarted({ jobId });
      let full = '';
      await streamChat({
        model, systemPrompt, userPrompt, images, options,
        signal: abortCtrl.signal,
        onToken: (t) => { full += t; },
      });
      return full;
    });

    const elapsed = Date.now() - startedAt;
    clearTimeout(timeoutId);
    unregisterAbortController(jobId);
    updateJob(jobId, { status: 'done', finishedAt: Date.now() });
    logJobFinished({ jobId, status: 'done', elapsedMs: elapsed });
    res.json({ jobId, result });
  } catch (err) {
    clearTimeout(timeoutId);
    unregisterAbortController(jobId);
    if (err.name === 'AbortError') {
      updateJob(jobId, { status: 'cancelled', finishedAt: Date.now() });
      logJobFinished({ jobId, status: 'cancelled' });
      return res.status(409).json({ jobId, error: 'Job was cancelled' });
    }
    updateJob(jobId, { status: 'error', error: err.message, finishedAt: Date.now() });
    logJobFinished({ jobId, status: 'error', error: err.message });
    res.status(500).json({ jobId, error: err.message });
  }
});

// ─── POST /api/v1/embed ───────────────────────────────────────────────────────
app.post('/api/v1/embed', authMiddleware, async (req, res) => {
  const { input, model: modelOverride } = req.body;

  if (!input) return res.status(400).json({ error: 'input is required' });

  const jobId    = randomUUID();
  const clientId = req.headers['x-client-id'] ?? 'unknown';
  const model    = modelOverride ?? config.models.embed;
  registerJob(jobId, { clientId, mode: 'embed', model });
  logJobQueued({ jobId, clientId, clientIp: req.ip, mode: 'embed', model, backend: activeBackend, userPrompt: Array.isArray(input) ? input[0] : input });

  const abortCtrl = new AbortController();
  registerAbortController(jobId, abortCtrl);

  try {
    const startedAt  = Date.now();
    const embeddings = await expressQueue.add(async () => {
      if (abortCtrl.signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      updateJob(jobId, { status: 'running', startedAt });
      logJobStarted({ jobId });
      return embedText({ model, input, signal: abortCtrl.signal });
    });

    const elapsed = Date.now() - startedAt;
    unregisterAbortController(jobId);
    updateJob(jobId, { status: 'done', finishedAt: Date.now() });
    logJobFinished({ jobId, status: 'done', elapsedMs: elapsed });
    res.json({ jobId, embeddings });
  } catch (err) {
    unregisterAbortController(jobId);
    if (err.name === 'AbortError') {
      updateJob(jobId, { status: 'cancelled', finishedAt: Date.now() });
      logJobFinished({ jobId, status: 'cancelled' });
      return res.status(409).json({ jobId, error: 'Job was cancelled' });
    }
    updateJob(jobId, { status: 'error', error: err.message, finishedAt: Date.now() });
    logJobFinished({ jobId, status: 'error', error: err.message });
    res.status(500).json({ jobId, error: err.message });
  }
});

// ─── GET /api/v1/jobs  (paginated job history from SQLite) ───────────────────
//
// Query params (all optional):
//   status    — queued | running | done | error | cancelled
//   clientId  — filter by client
//   model     — filter by model name
//   since     — ISO date string or ms timestamp
//   page      — page number (default 1)
//   pageSize  — results per page (default 50, max 200)
//
app.get('/api/v1/jobs', authMiddleware, (req, res) => {
  const { status, clientId, model, since, page = '1', pageSize = '50' } = req.query;

  const sinceMs  = since ? (isNaN(since) ? Date.parse(since) : Number(since)) : null;
  const pageNum  = Math.max(1, parseInt(page, 10));
  const pageSz   = Math.min(200, Math.max(1, parseInt(pageSize, 10)));

  const result = queryJobs({
    status:   status   || null,
    clientId: clientId || null,
    model:    model    || null,
    since:    sinceMs  || null,
    page:     pageNum,
    pageSize: pageSz,
  });

  res.json(result);
});

// ─── GET /api/v1/jobs/stats  (aggregate stats) ────────────────────────────────
//
// Query params:
//   days — look-back window in days (default 7)
//
app.get('/api/v1/jobs/stats', authMiddleware, (req, res) => {
  const days = Math.min(365, Math.max(1, parseInt(req.query.days || '7', 10)));
  res.json(queryStats(days));
});

// ─── GET /api/v1/jobs/analytics ───────────────────────────────────────────────
//
// Per-client call counts broken down by mode (thinking / thinking-small /
// coder / coder-small / general / embed). Used by the dashboard analytics
// charts.
//
// Query params (all optional):
//   status   — filter by job status (queued | running | done | error | cancelled)
//   days     — one of 7 | 14 | 30 | 45 | 90 — "last N days" cutoff, used by the
//              "Full History" modal's range dropdown (defaults to 90 there).
//              An unrecognized value is ignored (treated as no cutoff).
//   year     — filter by calendar year e.g. 2026 — alternate filter, kept for
//              any caller that wants a full calendar year; the dashboard
//              itself only ever sends `days`, not `year`.
//   month    — filter by calendar month e.g. 2026-12 — used by the real-time
//              dashboard panel, which defaults to the current month
//   clientId — filter to one client — used by the "Full History" modal's
//              client dropdown; absent/empty means all clients
//   `days`, `year` and `month` are independent; the caller should pass only
//   one in practice, but passing more than one ANDs them together.
//
// Response:
// {
//   "byClient": [
//     { "client_id": "rpi-kitchen", "thinking": 12, "thinkingSmall": 3, "coder": 5, "coderSmall": 9, "general": 83, "embed": 234, "total": 334 },
//     ...
//   ],
//   "years":   ["2026", "2025"]              // all years present in the DB, newest first
//   "clients": ["rpi-dev", "rpi-kitchen"]    // all client_ids present in the DB
// }
//
app.get('/api/v1/jobs/analytics', authMiddleware, (req, res) => {
  const { status, days, year, month, clientId } = req.query;

  // Validate days — must be one of the fixed presets, or absent
  const daysVal  = ANALYTICS_DAY_PRESETS.includes(Number(days)) ? Number(days) : null;
  const sinceVal = daysVal ? Date.now() - daysVal * 24 * 60 * 60 * 1000 : null;

  // Validate year — must be 4-digit number string or absent
  const yearVal = year && /^\d{4}$/.test(year) ? year : null;

  // Validate month — must be 'YYYY-MM' or absent
  const monthVal = month && /^\d{4}-\d{2}$/.test(month) ? month : null;

  // clientId is a free-form string (whatever x-client-id headers have been
  // sent as) — just require non-empty.
  const clientIdVal = clientId && clientId.trim() ? clientId.trim() : null;

  res.json(queryAnalytics({
    status:   status || null,
    year:     yearVal,
    month:    monthVal,
    since:    sinceVal,
    clientId: clientIdVal,
  }));
});

// ─── GET /api/v1/jobs/analytics/monthly ───────────────────────────────────────
//
// Call counts by mode, grouped by calendar YEAR-MONTH (one row per actual
// year-month present, chronological — never a fixed Jan-Dec template),
// across all clients combined (or one client, if `clientId` is given).
//
// NOT currently called by the dashboard — Chart 3 in the "Full History"
// modal uses /api/v1/jobs/analytics/daily (below) instead, so that short
// ranges like "Last 7 days" still produce a useful chart. This route is kept
// in place, unused, for any future view that wants month-level granularity.
//
// Query params (all optional):
//   status   — filter by job status (queued | running | done | error | cancelled)
//   days     — one of 7 | 14 | 30 | 45 | 90 — same day-range presets as above
//   year     — filter to one calendar year e.g. 2026 — alternate filter, see above
//   clientId — filter to one client; absent/empty means all clients
//
// Response:
// {
//   "byMonth": [
//     { "yearMonth": "2026-11", "thinking": 4, "thinkingSmall": 1, "coder": 7, "coderSmall": 12, "general": 2, "embed": 0, "total": 26 },
//     ...
//   ]
// }
//
app.get('/api/v1/jobs/analytics/monthly', authMiddleware, (req, res) => {
  const { status, days, year, clientId } = req.query;

  const daysVal  = ANALYTICS_DAY_PRESETS.includes(Number(days)) ? Number(days) : null;
  const sinceVal = daysVal ? Date.now() - daysVal * 24 * 60 * 60 * 1000 : null;

  const yearVal     = year && /^\d{4}$/.test(year) ? year : null;
  const clientIdVal = clientId && clientId.trim() ? clientId.trim() : null;

  res.json({
    byMonth: queryMonthlyAnalytics({
      status:   status || null,
      year:     yearVal,
      since:    sinceVal,
      clientId: clientIdVal,
    }),
  });
});

// ─── GET /api/v1/jobs/analytics/daily ──────────────────────────────────────────
//
// Call counts by mode, grouped by calendar DAY (one row per actual day
// present, chronological), across all clients combined (or one client, if
// `clientId` is given). This is what feeds the "Full History" modal's Chart
// 3 — with the widest day-range preset (90 days) this can return up to 90
// rows/bars.
//
// Query params (all optional):
//   status   — filter by job status (queued | running | done | error | cancelled)
//   days     — one of 7 | 14 | 30 | 45 | 90 — same day-range presets as
//              /api/v1/jobs/analytics; this is what the "Full History"
//              modal's dropdown actually sends
//   clientId — filter to one client; absent/empty means all clients
//
// Response:
// {
//   "byDay": [
//     { "day": "2026-12-15", "thinking": 1, "thinkingSmall": 0, "coder": 3, "coderSmall": 2, "general": 1, "embed": 0, "total": 7 },
//     ...
//   ]
// }
//
app.get('/api/v1/jobs/analytics/daily', authMiddleware, (req, res) => {
  const { status, days, clientId } = req.query;

  const daysVal  = ANALYTICS_DAY_PRESETS.includes(Number(days)) ? Number(days) : null;
  const sinceVal = daysVal ? Date.now() - daysVal * 24 * 60 * 60 * 1000 : null;

  const clientIdVal = clientId && clientId.trim() ? clientId.trim() : null;

  res.json({
    byDay: queryDailyAnalytics({
      status:   status || null,
      since:    sinceVal,
      clientId: clientIdVal,
    }),
  });
});

// ─── GET /api/v1/jobs/raw ──────────────────────────────────────────────────────
//
// Every column of the `jobs` table, for the "Full History" modal's "Raw"
// data viewer — the fields the charts don't visualize (model, backend,
// status, error, exact timestamps, etc.). Scoped to an explicit date range
// (the viewer's own start-date/end-date pickers, which can target anything
// from one calendar day — e.g. clicking a bar in the daily chart — to a
// multi-day span) + client filter, plus its own search/sort/pagination (the
// other charts don't need any of those).
//
// Query params (all optional):
//   since    — ms epoch, inclusive lower bound (e.g. a day's 00:00:00.000)
//   until    — ms epoch, inclusive upper bound (e.g. a day's 23:59:59.999)
//   days     — LEGACY fallback, one of 7 | 14 | 30 | 45 | 90 — same rolling
//              day-range presets as /api/v1/jobs/analytics. Only used to
//              compute `since` when `since` itself is absent — the current
//              dashboard always sends explicit `since`/`until` instead, so
//              this only matters for an older client build or direct API use.
//   clientId — filter to one client; absent/empty means all clients
//   search   — partial, case-insensitive match across client_id, client_ip,
//              mode, model, backend, status, error, prompt_preview
//   sortBy   — one of: id, job_id, client_id, client_ip, mode, model,
//              backend, status, elapsed_ms, queued_at, started_at,
//              finished_at — unrecognized values fall back to queued_at
//   sortDir  — 'asc' | 'desc' (default desc)
//   page     — page number (default 1)
//   pageSize — results per page (default 100, max 500)
//
// Response:
// {
//   "rows":     [ { "id": 1, "job_id": "...", "client_id": "...", ... }, ... ],
//   "total":    1234,
//   "page":     1,
//   "pageSize": 100
// }
//
app.get('/api/v1/jobs/raw', authMiddleware, (req, res) => {
  const { since, until, days, clientId, search, sortBy, sortDir, page = '1', pageSize = '100' } = req.query;

  // Explicit since/until (ms epoch) take priority — this is what the
  // dashboard's date-range pickers send. `days` is kept only as a fallback
  // for callers that don't pass since/until at all.
  let sinceVal = since !== undefined && since !== '' && !isNaN(Number(since)) ? Number(since) : null;
  const untilVal = until !== undefined && until !== '' && !isNaN(Number(until)) ? Number(until) : null;

  if (sinceVal === null && untilVal === null) {
    const daysVal = ANALYTICS_DAY_PRESETS.includes(Number(days)) ? Number(days) : null;
    sinceVal = daysVal ? Date.now() - daysVal * 24 * 60 * 60 * 1000 : null;
  }

  const clientIdVal = clientId && clientId.trim() ? clientId.trim() : null;
  const searchVal   = search && search.trim() ? search.trim() : null;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const pageSz  = Math.min(500, Math.max(1, parseInt(pageSize, 10) || 100));

  res.json(queryRawJobs({
    since:    sinceVal,
    until:    untilVal,
    clientId: clientIdVal,
    search:   searchVal,
    sortBy:   sortBy || 'queued_at',
    sortDir:  (sortDir || 'desc').toUpperCase(),
    page:     pageNum,
    pageSize: pageSz,
  }));
});

// ─── GET /api/v1/jobs/mode-summary ─────────────────────────────────────────────
//
// Per-backend summary for the "Ollama" / "OpenAI Compatible" tab at the
// bottom of the Raw dialog: use count per category, avg elapsed time per
// category (done jobs only), status counts (done/error/cancelled), and a
// model × category breakdown. Everything is grouped by whatever `mode`/
// `model` strings are actually present — never a hardcoded category list.
//
// Query params:
//   backend  — 'ollama' | 'openai' (required)
//   since    — ms epoch, inclusive lower bound — this and `until` are what
//              the dashboard's Raw dialog actually sends, kept in sync with
//              whatever date range is selected in its own Raw table above
//              this summary (see AnalyticsModal.jsx's `rawRange` state).
//   until    — ms epoch, inclusive upper bound
//   days     — LEGACY fallback, one of 7 | 14 | 30 | 45 | 90 — only used to
//              compute `since` when `since` itself is absent.
//   clientId — filter to one client; absent/empty means all clients
//
// Response:
// {
//   "byMode":           [ { "mode": "coder", "count": 20 }, ... ],
//   "avgElapsedByMode": [ { "mode": "coder", "avgElapsedMs": 184032, "doneCount": 18 }, ... ],
//   "statusCounts":     [ { "status": "done", "count": 90 }, { "status": "error", "count": 5 }, ... ],
//   "byModelMode":      [ { "model": "qwen4:35b-a3b-q4_K_M", "mode": "coder", "count": 10 }, ... ]
// }
//
app.get('/api/v1/jobs/mode-summary', authMiddleware, (req, res) => {
  const { backend, since, until, days, clientId } = req.query;

  if (backend !== 'ollama' && backend !== 'openai') {
    return res.status(400).json({ error: "backend must be 'ollama' or 'openai'" });
  }

  let sinceVal = since !== undefined && since !== '' && !isNaN(Number(since)) ? Number(since) : null;
  const untilVal = until !== undefined && until !== '' && !isNaN(Number(until)) ? Number(until) : null;

  if (sinceVal === null && untilVal === null) {
    const daysVal = ANALYTICS_DAY_PRESETS.includes(Number(days)) ? Number(days) : null;
    sinceVal = daysVal ? Date.now() - daysVal * 24 * 60 * 60 * 1000 : null;
  }

  const clientIdVal = clientId && clientId.trim() ? clientId.trim() : null;

  res.json(queryModeSummary({
    backend,
    since:    sinceVal,
    until:    untilVal,
    clientId: clientIdVal,
  }));
});

// ─── GET /api/v1/job/:id ──────────────────────────────────────────────────────
app.get('/api/v1/job/:id', authMiddleware, (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// ─── DELETE /api/v1/job/:id ───────────────────────────────────────────────────
app.delete('/api/v1/job/:id', authMiddleware, (req, res) => {
  const result = cancelJob(req.params.id);
  if (!result.ok) {
    const status = result.reason === 'not_found' ? 404 : 409;
    return res.status(status).json({ error: result.reason, ...result });
  }
  res.json({ jobId: req.params.id, cancelled: true });
});

// ─── POST /api/v1/queue/flush ─────────────────────────────────────────────────
app.post('/api/v1/queue/flush', authMiddleware, (req, res) => {
  flushQueues();
  res.json({ flushed: true, message: 'All queues cleared and running jobs cancelled' });
});

// ─── Start ────────────────────────────────────────────────────────────────────
const { keyPath, certPath } = config.ssl;
const useHttps = keyPath && certPath;

function onListening(protocol) {
  logger.info('server ready', {
    url      : `${protocol}://${config.host}:${config.port}`,
    dashboard: `${protocol}://localhost:${config.port}/`,
    backend  : activeBackend,
    tls      : useHttps ? 'https' : 'http',
    auth     : config.apiKey ? 'enabled' : 'disabled',
    concurrency    : config.concurrency,
    concurrencyExpress: config.concurrencyExpress,
    logLevel : config.log.level,
    logFormat: config.log.format,
    models   : config.models,
  });
}

if (useHttps) {
  let key, cert;
  try {
    key  = readFileSync(keyPath);
    cert = readFileSync(certPath);
  } catch (err) {
    logger.error('SSL cert/key load failed — check SSL_KEY_PATH and SSL_CERT_PATH in .env', {
      error: err.message,
    });
    process.exit(1);
  }
  https.createServer({ key, cert }, app).listen(config.port, config.host, () => onListening('https'));
} else {
  http.createServer(app).listen(config.port, config.host, () => onListening('http'));
}
