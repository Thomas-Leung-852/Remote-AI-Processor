import dotenv from 'dotenv';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
dotenv.config();

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Queue concurrency safe net ──────────────────────────────────────────────
// Worker-thread count per queue is configurable via CONCURRENCY /
// CONCURRENCY_EXPRESS (so users can tune it to their hardware), but is always
// clamped to this hardcoded range — a value outside it is raised/capped
// rather than applied as-is, so a bad .env can't starve the queue down to
// nothing or overload the host. These bounds are intentionally NOT
// env-configurable themselves.
const CONCURRENCY_LIMITS = {
  llm:     { min: 4, max: 8  },
  express: { min: 8, max: 12 },
};

function clampConcurrency(value, { min, max }) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

// ─── Processor Configuration ────────────────────────────────────────────────
export const config = {
  // Server
  port: process.env.PORT || 3000,
  host: process.env.HOST || '0.0.0.0',

  // ── LLM Backend ────────────────────────────────────────────────────────────
  backend: process.env.BACKEND || 'ollama',

  // Ollama backend config
  ollama: {
    url:         process.env.OLLAMA_URL           || 'http://localhost:11434',
    // Used only for models tagged ":cloud" or "-cloud" (e.g. gpt-oss:120b-cloud).
    cloudUrl:    process.env.OLLAMA_CLOUD_URL      || 'https://ollama.com',
    cloudApiKey: process.env.OLLAMA_CLOUD_API_KEY  || '',
  },

  // OpenAI-compatible backend config
  openai: {
    url:    process.env.OPENAI_URL     || 'http://localhost:1234',
    apiKey: process.env.OPENAI_API_KEY || '',
  },

  // ── Model assignments per mode ──────────────────────────────────────────────
  models: {
    thinking:      process.env.MODEL_THINKING       || 'deepseek-r1:14b',
    thinkingSmall: process.env.MODEL_THINKING_SMALL || 'deepseek-r1:7b',
    coder:         process.env.MODEL_CODER          || 'qwen2.5-coder:32b',
    coderSmall:    process.env.MODEL_CODER_SMALL    || 'qwen2.5-coder:7b',
    vision:        process.env.MODEL_VISION         || 'qwen2.5vl:32b',
    visionSmall:   process.env.MODEL_VISION_SMALL   || 'qwen2.5vl:7b',
    default:       process.env.MODEL_DEFAULT        || 'llama3.2:3b',
    embed:         process.env.MODEL_EMBED          || 'nomic-embed-text',
  },

  // ── Vision (images) ─────────────────────────────────────────────────────────
  // Shared cap for both vision/vision-small — a raw (pre-base64), post-resize
  // byte ceiling per request, summed across all images in that request. The
  // client is expected to resize/compress before sending; this is enforced
  // again server-side (server.js) since any client could call the API
  // directly. server.js derives its express.json() body-size limit from this
  // value automatically (raw → base64 is ~4/3 larger, plus a margin for the
  // prompt text/JSON overhead) — so raising MAX_IMAGE_MB alone is enough,
  // nothing else needs to change in lockstep.
  maxImageMb: Math.max(1, parseInt(process.env.MAX_IMAGE_MB || '10', 10)),

  // ── Queue ───────────────────────────────────────────────────────────────────
  // Worker-thread count per queue — configurable, but clamped to
  // CONCURRENCY_LIMITS above (out-of-range values are raised/capped, not
  // rejected). concurrencyLimits is exposed read-only so the dashboard can
  // show users the safe range they're adjusting within.
  concurrency:        clampConcurrency(parseInt(process.env.CONCURRENCY         || '4', 10), CONCURRENCY_LIMITS.llm),
  concurrencyExpress: clampConcurrency(parseInt(process.env.CONCURRENCY_EXPRESS || '8', 10), CONCURRENCY_LIMITS.express),
  concurrencyLimits:  CONCURRENCY_LIMITS,
  jobTimeoutMs:       parseInt(process.env.JOB_TIMEOUT_MS      || String(10 * 60 * 1000), 10),

  // ── Auth ────────────────────────────────────────────────────────────────────
  apiKey: process.env.API_KEY || '',

  // ── HTTPS ───────────────────────────────────────────────────────────────────
  ssl: {
    keyPath:  process.env.SSL_KEY_PATH  || '',
    certPath: process.env.SSL_CERT_PATH || '',
  },

  // ── SQLite job log ──────────────────────────────────────────────────────────
  db: {
    path:          resolve(__dirname, process.env.DB_PATH || './data/jobs.db'),
    retentionDays: parseInt(process.env.LOG_RETENTION_DAYS || '90', 10),
  },

  // ── Structured logging ──────────────────────────────────────────────────────
  log: {
    level:  (['debug', 'info', 'warn', 'error'].includes(process.env.LOG_LEVEL)
              ? process.env.LOG_LEVEL : 'info'),
    format: (['pretty', 'json'].includes(process.env.LOG_FORMAT)
              ? process.env.LOG_FORMAT : 'pretty'),
  },
};
