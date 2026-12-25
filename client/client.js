// ─── Remote AI Client ────────────────────────────────────────────────────────
// Lightweight sender for Raspberry Pi 5 (or any Node.js device).
// Streams tokens from the processor server as they arrive.

import dotenv from 'dotenv';
import { fetch, Agent } from 'undici';
import sharp from 'sharp';
import { readFile } from 'fs/promises';
dotenv.config();

/**
 * Thrown when a job is cancelled (via DELETE /job/:id or POST /queue/flush).
 * Catch this separately from real errors:
 *
 *   try {
 *     const result = await processPromptBatch({ ... });
 *   } catch (err) {
 *     if (err instanceof JobCancelledError) { console.log('cancelled'); return; }
 *     throw err;  // real error
 *   }
 */
export class JobCancelledError extends Error {
  constructor(jobId) {
    super('Job was cancelled');
    this.name = 'JobCancelledError';
    this.jobId = jobId ?? null;
  }
}

const DEFAULT_SERVER  = process.env.AI_PROCESSOR_URL || 'http://192.168.1.100:3000';
const DEFAULT_API_KEY = process.env.AI_PROCESSOR_KEY || '';
const CLIENT_ID       = process.env.CLIENT_ID        || `rpi-${Math.random().toString(36).slice(2, 8)}`;
const REQUEST_TIMEOUT = parseInt(process.env.AI_REQUEST_TIMEOUT_MS ?? '900000', 10); // 15 min

// ─── undici agent — extends headersTimeout so long model runs don't disconnect
// connect.rejectUnauthorized: false — required for self-signed HTTPS certificates.
// Safe for private LAN use; remove only if using a trusted CA-signed cert.
const agent = new Agent({
  headersTimeout: REQUEST_TIMEOUT,
  bodyTimeout:    REQUEST_TIMEOUT,
  connect: { rejectUnauthorized: false },
});

// ─── AI generation defaults (overridable via .env) ───────────────────────────
const DEFAULT_OPTIONS = {
  temperature: parseFloat(process.env.AI_TEMPERATURE ?? '0.1'),
  top_p:       parseFloat(process.env.AI_TOP_P       ?? '0.95'),
  seed:        parseInt(process.env.AI_SEED          ?? '42', 10),
};

// ─── Vision defaults (overridable via .env) ──────────────────────────────────
// AI_MAX_IMAGE_MB mirrors the server's MAX_IMAGE_MB (processor/.env) — keep
// them equal, or set this one lower for an earlier/friendlier local error
// instead of waiting on a round trip to get a 413. The server's value is the
// one actually enforced; this is just "fail fast, locally" before sending.
const VISION_MAX_IMAGE_MB    = parseFloat(process.env.AI_MAX_IMAGE_MB       ?? '10');
// Resize cap (long edge, px) before sending. Most vision models don't use
// resolution above roughly this anyway — sending more just means slower
// upload/inference for no quality gain. See processVisionPrompt's doc
// comment for when you'd want to raise this (e.g. reading small on-screen
// text) or turn resizing off entirely (format: 'png', maxLongEdge: null).
const VISION_LONG_EDGE       = parseInt(process.env.AI_VISION_LONG_EDGE     ?? '1568', 10);
const VISION_JPEG_QUALITY    = parseInt(process.env.AI_VISION_JPEG_QUALITY  ?? '85', 10);

/**
 * Send a prompt to the remote processor and stream tokens back.
 *
 * @param {object} opts
 * @param {string}   opts.userPrompt
 * @param {string}   [opts.systemPrompt]
 * @param {'thinking'|'coder'|'default'} [opts.mode]
 * @param {string}   [opts.model]        - override model name
 * @param {object}   [opts.options]      - Ollama params
 * @param {string}   [opts.serverUrl]    - override server URL
 * @param {Function} [opts.onToken]      - called with each token (default: stdout)
 * @param {Function} [opts.onDone]       - called with { jobId, elapsed, fullText }
 * @param {Function} [opts.onError]      - called with error string
 * @returns {Promise<string>}            - full response text
 */
export async function processPrompt({
  userPrompt,
  systemPrompt = '',
  mode = 'default',
  model,
  options = {},
  serverUrl = DEFAULT_SERVER,
  onToken = (t) => process.stdout.write(t),
  onDone,
  onError,
}) {
  const url = `${serverUrl}/api/v1/process`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Client-Id':  CLIENT_ID,
    ...(DEFAULT_API_KEY ? { 'x-api-key': DEFAULT_API_KEY } : {}),
  };

  const mergedOptions = { ...DEFAULT_OPTIONS, ...options };
  const body = JSON.stringify({ mode, userPrompt, systemPrompt, model, options: mergedOptions });

  const res = await fetch(url, { method: 'POST', headers, body, dispatcher: agent });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Server error ${res.status}: ${err}`);
  }

  let fullText = '';
  const decoder = new TextDecoder();
  let buffer = '';

  // Use getReader() explicitly — avoids ERR_INVALID_STATE "ReadableStream is locked"
  // that occurs when undici's fetch response body is iterated with for-await directly.
  const reader = res.body.getReader();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep incomplete last line

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        let event;
        try { event = JSON.parse(line.slice(6)); } catch { continue; }

        switch (event.type) {
          case 'queued':
            console.error(`[client] queued as job ${event.jobId} (position ${event.position})`);
            break;
          case 'start':
            console.error(`[client] processing started — model: ${event.model}, mode: ${event.mode}`);
            break;
          case 'token':
            fullText += event.token;
            onToken(event.token);
            break;
          case 'done':
            if (onDone) onDone({ jobId: event.jobId, elapsed: event.elapsed, fullText });
            return fullText;
          case 'cancelled':
            throw new JobCancelledError(event.jobId);
          case 'error':
            if (onError) onError(event.error);
            throw new Error(event.error);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return fullText;
}

/**
 * Non-streaming batch call.  Waits for the full response.
 * Use this for slow models (gpt-oss:20b, deepseek-r1) to avoid SSE connection drops.
 */
export async function processPromptBatch({
  userPrompt,
  systemPrompt = '',
  mode = 'default',
  model,
  options = {},
  serverUrl = DEFAULT_SERVER,
}) {
  const url = `${serverUrl}/api/v1/process/batch`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Client-Id':  CLIENT_ID,
    ...(DEFAULT_API_KEY ? { 'x-api-key': DEFAULT_API_KEY } : {}),
  };

  const mergedOptions = { ...DEFAULT_OPTIONS, ...options };
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ mode, userPrompt, systemPrompt, model, options: mergedOptions }),
    dispatcher: agent,
  });

  const data = await res.json();
  if (!res.ok) {
    // Cancelled is not a crash — let the caller decide what to do.
    if (res.status === 409 || (data.error ?? '').toLowerCase().includes('cancel')) {
      throw new JobCancelledError(data.jobId);
    }
    throw new Error(data.error ?? `Server error ${res.status}`);
  }
  return data.result;
}

/**
 * Resize/compress one image and base64-encode it for a vision request.
 * Not exported — internal helper for processVisionPrompt().
 *
 * Format choice matters for the two use cases this was built for:
 *   - Photos (e.g. classifying household items): lossy JPEG is fine, and
 *     downscaling costs nothing a vision model would have used anyway.
 *   - UI screenshots for debugging (reading an exact error message, or an
 *     arrow pointing at a caption to resize): compression artifacts or
 *     blur can cost exactly the legibility you need. format: 'auto' keeps
 *     PNG (lossless) if the source is already PNG — which is what a
 *     screenshot tool produces — rather than silently re-encoding it lossy.
 *
 * @param {object} opts
 * @param {string|Buffer} opts.image       - file path or raw image buffer
 * @param {'auto'|'jpeg'|'png'} [opts.format='auto']
 * @param {number|null} [opts.maxLongEdge] - resize cap in px; null disables resizing entirely
 * @param {number} [opts.jpegQuality]
 * @returns {Promise<{data: string, mimeType: string, rawBytes: number}>}
 */
async function prepareVisionImage({
  image,
  format      = 'auto',
  maxLongEdge = VISION_LONG_EDGE,
  jpegQuality = VISION_JPEG_QUALITY,
}) {
  const buf  = Buffer.isBuffer(image) ? image : await readFile(image);
  const meta = await sharp(buf).metadata();

  let pipeline = sharp(buf).rotate(); // auto-orient using EXIF before resizing

  const longEdge = Math.max(meta.width ?? 0, meta.height ?? 0);
  if (maxLongEdge && longEdge > maxLongEdge) {
    pipeline = pipeline.resize({
      width:              meta.width >= meta.height ? maxLongEdge : null,
      height:             meta.height > meta.width  ? maxLongEdge : null,
      fit:                'inside',
      withoutEnlargement: true,
    });
  }

  const useFormat = format === 'auto' ? (meta.format === 'png' ? 'png' : 'jpeg') : format;
  const outBuf    = useFormat === 'png'
    ? await pipeline.png({ compressionLevel: 9 }).toBuffer()
    : await pipeline.jpeg({ quality: jpegQuality }).toBuffer();

  return {
    data:     outBuf.toString('base64'),
    mimeType: useFormat === 'png' ? 'image/png' : 'image/jpeg',
    rawBytes: outBuf.length,
  };
}

/**
 * Send a prompt with one or more images to the remote processor (mode
 * 'vision' or 'vision-small') and stream tokens back — same event shape as
 * processPrompt(). Images are resized/compressed automatically, then
 * rejected locally (before anything is sent) if still over the size cap —
 * matching the server's own MAX_IMAGE_MB check, just failing earlier/faster.
 *
 * @param {object} opts
 * @param {string}   opts.userPrompt
 * @param {string|Buffer|Array<string|Buffer>} opts.images - one image, or
 *   several (file path(s) and/or raw buffer(s), mixed is fine)
 * @param {string}   [opts.systemPrompt]
 * @param {'vision'|'vision-small'} [opts.mode='vision']
 * @param {string}   [opts.model]          - override model name
 * @param {'auto'|'jpeg'|'png'} [opts.format='auto']       - see prepareVisionImage()
 * @param {number|null} [opts.maxLongEdge] - resize cap in px; default AI_VISION_LONG_EDGE (1568); null disables resizing
 * @param {number}   [opts.jpegQuality]    - default AI_VISION_JPEG_QUALITY (85)
 * @param {object}   [opts.options]
 * @param {string}   [opts.serverUrl]
 * @param {Function} [opts.onToken]
 * @param {Function} [opts.onDone]
 * @param {Function} [opts.onError]
 * @returns {Promise<string>}              - full response text
 */
export async function processVisionPrompt({
  userPrompt,
  images,
  systemPrompt = '',
  mode = 'vision',
  model,
  format      = 'auto',
  maxLongEdge = VISION_LONG_EDGE,
  jpegQuality = VISION_JPEG_QUALITY,
  options = {},
  serverUrl = DEFAULT_SERVER,
  signal,    // optional AbortSignal — lets a caller actually cancel an in-flight request
  onQueued,  // optional ({jobId, position}) => void — falls back to console.error if omitted
  onStart,   // optional ({jobId, model, mode}) => void — falls back to console.error if omitted
  onToken = (t) => process.stdout.write(t),
  onDone,
  onError,
}) {
  const imageList = Array.isArray(images) ? images : [images];
  if (imageList.length === 0 || !imageList[0]) {
    throw new Error('processVisionPrompt requires at least one image (opts.images)');
  }

  const prepared = await Promise.all(
    imageList.map((image) => prepareVisionImage({ image, format, maxLongEdge, jpegQuality }))
  );

  const totalBytes = prepared.reduce((sum, img) => sum + img.rawBytes, 0);
  const maxBytes    = VISION_MAX_IMAGE_MB * 1024 * 1024;
  if (totalBytes > maxBytes) {
    const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
    throw new Error(
      `Image(s) still ~${totalMb}MB after resize/compress — exceeds the ${VISION_MAX_IMAGE_MB}MB limit ` +
      `(AI_MAX_IMAGE_MB, should match the server's MAX_IMAGE_MB). Try a smaller source image, a lower ` +
      `maxLongEdge/AI_VISION_LONG_EDGE, or a lower jpegQuality/AI_VISION_JPEG_QUALITY.`
    );
  }

  const url = `${serverUrl}/api/v1/process`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Client-Id':  CLIENT_ID,
    ...(DEFAULT_API_KEY ? { 'x-api-key': DEFAULT_API_KEY } : {}),
  };

  const mergedOptions = { ...DEFAULT_OPTIONS, ...options };
  const body = JSON.stringify({
    mode, userPrompt, systemPrompt, model, options: mergedOptions,
    images: prepared.map(({ data, mimeType }) => ({ data, mimeType })),
  });

  let res;
  try {
    res = await fetch(url, { method: 'POST', headers, body, dispatcher: agent, signal });
  } catch (err) {
    // Aborting before/while the initial request is in flight (e.g. the
    // caller already cancelled) surfaces as an AbortError here.
    if (err.name === 'AbortError') throw new JobCancelledError(null);
    throw err;
  }

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Server error ${res.status}: ${err}`);
  }

  // Same SSE event loop as processPrompt() — kept separate rather than
  // shared, so this change never touches processPrompt's working code.
  let fullText = '';
  const decoder = new TextDecoder();
  let buffer = '';

  const reader = res.body.getReader();

  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (err) {
        // Aborting mid-stream rejects the pending read with AbortError.
        if (err.name === 'AbortError') throw new JobCancelledError(null);
        throw err;
      }
      const { done, value } = chunk;
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep incomplete last line

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        let event;
        try { event = JSON.parse(line.slice(6)); } catch { continue; }

        switch (event.type) {
          case 'queued':
            if (onQueued) onQueued(event);
            else console.error(`[client] queued as job ${event.jobId} (position ${event.position})`);
            break;
          case 'start':
            if (onStart) onStart(event);
            else console.error(`[client] processing started — model: ${event.model}, mode: ${event.mode}`);
            break;
          case 'token':
            fullText += event.token;
            onToken(event.token);
            break;
          case 'done':
            if (onDone) onDone({ jobId: event.jobId, elapsed: event.elapsed, fullText });
            return fullText;
          case 'cancelled':
            throw new JobCancelledError(event.jobId);
          case 'error':
            if (onError) onError(event.error);
            throw new Error(event.error);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return fullText;
}

/**
 * Generate embeddings for text.
 *
 * @param {object} opts
 * @param {string|string[]} opts.input   - text or array of texts to embed
 * @param {string}  [opts.model]         - override embedding model
 * @param {string}  [opts.serverUrl]
 * @returns {Promise<number[][]>}        - array of embedding vectors
 */
export async function embedText({
  input,
  model,
  serverUrl = DEFAULT_SERVER,
}) {
  const url = `${serverUrl}/api/v1/embed`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Client-Id':  CLIENT_ID,
    ...(DEFAULT_API_KEY ? { 'x-api-key': DEFAULT_API_KEY } : {}),
  };

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ input, ...(model ? { model } : {}) }),
    dispatcher: agent,
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `Server error ${res.status}`);
  return data.embeddings;
}

/**
 * Check server health and available models.
 */
export async function checkHealth(serverUrl = DEFAULT_SERVER) {
  const res = await fetch(`${serverUrl}/api/v1/health`, { dispatcher: agent });
  return res.json();
}
