// ─── Ollama backend ──────────────────────────────────────────────────────────
// Implements the unified LLM interface for Ollama.
// Routes per-request to the local server (http://localhost:11434) or to
// Ollama's hosted cloud API (https://ollama.com) based on the model name:
// a model tagged ":cloud" or "-cloud" (e.g. gpt-oss:120b-cloud) goes to
// cloud and is sent with an Authorization: Bearer header; everything else
// goes to the local server with no auth. listModels()/getLoadedModels()
// stay local-only — the dashboard shouldn't spend a billed cloud call just
// to poll health.
// Called only via llm.js — never imported directly by server.js.

import { config } from '../config.js';

/**
 * Is this model name an Ollama cloud model?
 * Cloud models are tagged ":cloud" (e.g. gemma4:cloud) or "-cloud" on the
 * size suffix (e.g. gpt-oss:120b-cloud) — this is Ollama's own convention,
 * not something we invented, so no API call is needed to check it.
 */
function isCloudModel(model) {
  const tag = model.split(':').pop();
  return tag === 'cloud' || tag.endsWith('-cloud');
}

/**
 * Resolve the base URL + headers to use for a given model.
 * Local models never carry auth. Cloud models require OLLAMA_CLOUD_API_KEY,
 * sent as a bearer token — if it's missing we fail fast, before sending
 * a request that would just 401 against ollama.com.
 */
function endpointFor(model) {
  if (isCloudModel(model)) {
    if (!config.ollama.cloudApiKey) {
      throw new Error(
        `Model "${model}" is an Ollama cloud model, but OLLAMA_CLOUD_API_KEY is not set.`
      );
    }
    return {
      base:    config.ollama.cloudUrl,
      headers: { Authorization: `Bearer ${config.ollama.cloudApiKey}` },
    };
  }
  return { base: config.ollama.url, headers: {} };
}

/**
 * Stream a chat completion from Ollama /api/chat.
 * Calls onToken(token) for each streamed chunk.
 *
 * Vision (mode='vision'/'vision-small'): Ollama's /api/chat wants images as
 * an `images` array of RAW base64 strings on the user message — no
 * "data:image/...;base64," prefix, and no mime type needed (Ollama
 * auto-detects the format from the bytes).
 */
export async function streamChat({ model, systemPrompt, userPrompt, images = [], options = {}, onToken, signal }) {
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({
    role: 'user',
    content: userPrompt,
    ...(images.length ? { images: images.map(img => img.data) } : {}),
  });

  const { base, headers } = endpointFor(model);

  const res = await fetch(`${base}/api/chat`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body:    JSON.stringify({
      model,
      messages,
      stream:  true,
      options: { temperature: 0.7, num_ctx: 8192, ...options },
    }),
    signal,
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Ollama /api/chat error ${res.status}: ${err}`);
  }

  let fullText = '';
  const decoder = new TextDecoder();

  for await (const chunk of res.body) {
    const lines = decoder.decode(chunk, { stream: true }).split('\n').filter(Boolean);
    for (const line of lines) {
      let parsed;
      try { parsed = JSON.parse(line); } catch { continue; }

      const token = parsed?.message?.content ?? '';
      if (token) { fullText += token; onToken(token); }
      if (parsed?.done) break;
    }
  }

  return fullText;
}

/**
 * Generate embeddings via Ollama /api/embed.
 * Returns array of embedding vectors.
 */
export async function embedText({ model, input, signal }) {
  const { base, headers } = endpointFor(model);

  const res = await fetch(`${base}/api/embed`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body:    JSON.stringify({ model, input }),
    signal,
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Ollama /api/embed error ${res.status}: ${err}`);
  }

  const data = await res.json();
  return data.embeddings ?? [];
}

/**
 * List all available models from Ollama /api/tags.
 */
export async function listModels() {
  const res = await fetch(`${config.ollama.url}/api/tags`);
  if (!res.ok) throw new Error(`Ollama /api/tags error ${res.status}`);
  const data = await res.json();
  return (data.models ?? []).map(m => m.name);
}

/**
 * Get currently loaded models from Ollama /api/ps.
 * Returns name, size, sizeVram, expiresAt per model.
 */
export async function getLoadedModels() {
  try {
    const res = await fetch(`${config.ollama.url}/api/ps`);
    if (!res.ok) return [];
    const data = await res.json();
    return (data.models ?? []).map(m => ({
      name:      m.name,
      size:      m.size      ?? 0,
      sizeVram:  m.size_vram ?? 0,
      expiresAt: m.expires_at ?? null,
    }));
  } catch {
    return [];
  }
}
