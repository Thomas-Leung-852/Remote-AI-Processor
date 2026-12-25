// ─── Vision test app ──────────────────────────────────────────────────────────
// A small local Express app for testing the processor's vision endpoint from
// a browser, without the browser ever talking to the (self-signed HTTPS)
// processor directly. The browser only POSTs the image to this app over
// plain http://localhost — this app then calls the real processor through
// client.js's processVisionPrompt(), which already handles base64 encoding,
// resize/compression, and the self-signed-cert-tolerant undici agent. That
// sidesteps the CORS / untrusted-certificate issues a browser hitting the
// processor's HTTPS URL directly runs into.
//
// This relays the upstream SSE stream back to the browser live (queued/start/
// token/done/cancelled/error), and a real Cancel click actually aborts the
// upstream request via processVisionPrompt's `signal` option — not just the
// local connection.
//
// Run from the client package root:  npm run vision
// Then open:                          http://localhost:<VISION_APP_PORT>
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processVisionPrompt, JobCancelledError } from '../../client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.VISION_APP_PORT ?? '4100', 10);

const PRESET_PROMPTS = {
  classify: `
Identify each distinct type of object visible in the image. Respond only in
the format "label: count", one type per line, with no other text.
`,
  fontsize: `
This screenshot shows a UI with an arrow pointing to a caption or label.
Identify exactly which caption/label the arrow points to, and phrase the
request as a single sentence in this form: "User wants to change the font
size of \\"<caption text>\\", which is <its location relative to nearby
elements>."
`,
  error: `
This screenshot shows a runtime error. Extract only the key error message —
the exception type plus a concise description of the problem — not a full
transcription of all visible text.
`,
};

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // generous local cap; processVisionPrompt
                                          // still enforces AI_MAX_IMAGE_MB after resize
});

app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/test', upload.array('images', 6), async (req, res) => {
  const { preset = 'classify', mode = 'vision', systemPrompt = '', customPrompt = '' } = req.body;

  const files = req.files || [];
  if (files.length === 0) {
    return res.status(400).json({ error: 'No image uploaded.' });
  }

  let userPrompt;
  if (preset === 'custom') {
    if (!customPrompt.trim()) {
      return res.status(400).json({ error: 'customPrompt is required when preset is "custom".' });
    }
    userPrompt = customPrompt.trim();
  } else {
    userPrompt = PRESET_PROMPTS[preset];
    if (!userPrompt) {
      return res.status(400).json({ error: `Unknown preset "${preset}".` });
    }
  }

  // Switch to SSE *after* the synchronous validation above, same as the
  // processor's own /api/v1/process route.
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  function send(obj) {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  }

  const abortCtrl = new AbortController();
  // Deliberately res.on('close'), not req.on('close') — see server.js's own
  // fix for the same issue: multer has already fully drained the request
  // body by the time this handler runs, so req's "close" would fire almost
  // immediately and cancel every request, real disconnect or not. res's
  // "close" fires on the actual response/connection teardown, and the
  // writableEnded guard excludes the normal case where it closes only
  // because we already finished sending the response.
  res.on('close', () => {
    if (!res.writableEnded) abortCtrl.abort();
  });

  const start = Date.now();
  console.log(`[vision-app] ${files.length} image(s) (${files.map(f => (f.size / 1024).toFixed(0) + 'KB').join(', ')}) — preset: ${preset}, mode: ${mode}`);

  try {
    await processVisionPrompt({
      mode,
      userPrompt,
      systemPrompt,
      images: files.map((f) => f.buffer),
      signal: abortCtrl.signal,
      onQueued: (evt) => send({ type: 'queued', position: evt.position }),
      onStart:  (evt) => send({ type: 'start', model: evt.model, mode: evt.mode }),
      onToken:  (t)   => send({ type: 'token', token: t }),
    });
    const elapsedMs = Date.now() - start;
    console.log(`[vision-app] done in ${(elapsedMs / 1000).toFixed(1)}s`);
    send({ type: 'done', elapsedMs });
  } catch (err) {
    if (err instanceof JobCancelledError) {
      console.log('[vision-app] cancelled');
      send({ type: 'cancelled' });
    } else {
      console.error(`[vision-app] error: ${err.message}`);
      send({ type: 'error', error: err.message });
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
});

app.listen(PORT, () => {
  console.log(`Vision test app running at http://localhost:${PORT}`);
  console.log(`(forwarding to AI_PROCESSOR_URL from your .env via client.js)`);
});
