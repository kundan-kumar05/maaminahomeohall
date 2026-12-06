const { GoogleGenAI } = require('@google/genai');
const { buildSystemPrompt } = require('./clinicContext');

const PLACEHOLDER_KEYS = new Set([
  '',
  'YOUR_ACTUAL_GEMINI_API_KEY',
  'YOUR_GEMINI_API_KEY',
  'REPLACE_ME',
]);

class GeminiServiceError extends Error {
  constructor(message, { status = 500, code = 'GEMINI_ERROR', retryAfterSeconds = null } = {}) {
    super(message);
    this.name = 'GeminiServiceError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function getConfiguredApiKey() {
  const key = (process.env.GEMINI_API_KEY || '').trim();
  if (!key || PLACEHOLDER_KEYS.has(key)) {
    return null;
  }
  return key;
}

function isGeminiConfigured() {
  return Boolean(getConfiguredApiKey());
}

function getModelCandidates() {
  const preferred = (process.env.GEMINI_MODEL || '').trim();
  const defaults = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-3.7-flash',
  ];
  return [...new Set([preferred, ...defaults].filter(Boolean))];
}

function sanitizeErrorDetail(err) {
  const raw = String(err?.message || 'Unknown Gemini error');
  // Strip anything resembling an API key query param or AIza token before logging
  return raw
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/key=[^&\s]+/gi, 'key=[REDACTED]')
    .slice(0, 240);
}

function classifyGeminiError(err, model = '') {
  const status = err?.status || err?.statusCode || err?.code;
  const rawMessage = String(err?.message || '').toLowerCase();
  const detail = sanitizeErrorDetail(err);

  console.error(
    `❌  Gemini API failure${model ? ` [model=${model}]` : ''} [status=${status || 'unknown'}]: ${detail}`
  );

  if (
    status === 401 ||
    status === 403 ||
    rawMessage.includes('api_key_invalid') ||
    rawMessage.includes('api key not valid') ||
    rawMessage.includes('invalid api key') ||
    rawMessage.includes('permission_denied') ||
    rawMessage.includes('unauthorized')
  ) {
    return new GeminiServiceError(
      'AI assistant authentication failed (invalid or unauthorized GEMINI_API_KEY). Please verify your backend .env configuration or call +91 9135363590.',
      { status: 503, code: 'GEMINI_AUTH_ERROR' }
    );
  }

  if (
    status === 429 ||
    rawMessage.includes('resource_exhausted') ||
    rawMessage.includes('quota') ||
    rawMessage.includes('rate limit') ||
    rawMessage.includes('too many requests')
  ) {
    return new GeminiServiceError(
      'Our AI receptionist reached its Gemini usage limit right now. Please try again in a minute or contact us at +91 9135363590.',
      { status: 429, code: 'GEMINI_QUOTA_EXCEEDED', retryAfterSeconds: 60 }
    );
  }

  if (
    status === 503 ||
    rawMessage.includes('unavailable') ||
    rawMessage.includes('high demand') ||
    rawMessage.includes('timeout') ||
    rawMessage.includes('etimedout') ||
    rawMessage.includes('econnrefused') ||
    rawMessage.includes('enotfound') ||
    rawMessage.includes('fetch failed')
  ) {
    return new GeminiServiceError(
      'Gemini is temporarily experiencing high demand or network unavailability. Please try again in a moment or call +91 9135363590.',
      { status: 503, code: 'GEMINI_UNAVAILABLE' }
    );
  }

  return new GeminiServiceError(
    'Gemini could not generate a response right now. Check backend terminal logs for details or call +91 9135363590.',
    { status: 502, code: 'GEMINI_REQUEST_FAILED' }
  );
}

function isRetryableModelError(err) {
  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 404 ||
    status === 503 ||
    err?.code === 'GEMINI_ATTEMPT_TIMEOUT' ||
    (msg.includes('model') && msg.includes('not found')) ||
    msg.includes('high demand') ||
    msg.includes('unavailable') ||
    msg.includes('timed out')
  );
}

function withAttemptTimeout(promise, ms = 10000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Gemini model attempt timed out after ${ms}ms`);
      err.code = 'GEMINI_ATTEMPT_TIMEOUT';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function formatContents(history, message) {
  const contents = [];
  for (const item of history) {
    contents.push({
      role: item.role === 'model' ? 'model' : 'user',
      parts: [{ text: item.text }],
    });
  }
  contents.push({
    role: 'user',
    parts: [{ text: message }],
  });
  return contents;
}

function parseStructuredReply(rawText) {
  const trimmed = (rawText || '').trim();
  if (!trimmed) {
    return { reply: 'How may I help you with Maa Meena Homeo Hall today?', intent: 'general' };
  }

  // Strip optional markdown code fences if a model wraps JSON
  const cleaned = trimmed.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '');
  try {
    const parsed = JSON.parse(cleaned);
    const reply = typeof parsed.reply === 'string' && parsed.reply.trim()
      ? parsed.reply.trim()
      : trimmed;
    const intent = parsed.intent === 'start_booking' ? 'start_booking' : 'general';
    return { reply, intent };
  } catch {
    return { reply: trimmed, intent: 'general' };
  }
}

async function generateClinicReply({ message, history = [] }, clientFactory = null) {
  const apiKey = getConfiguredApiKey();
  if (!apiKey) {
    throw new GeminiServiceError(
      'AI assistant is not configured yet. Please contact the clinic directly at +91 9135363590.',
      { status: 503, code: 'GEMINI_NOT_CONFIGURED' }
    );
  }

  const ai = clientFactory ? clientFactory(apiKey) : new GoogleGenAI({ apiKey });
  const contents = formatContents(history, message);
  const systemInstruction = buildSystemPrompt();
  const models = getModelCandidates();

  let lastError = null;
  let lastModel = '';
  const startedAt = Date.now();
  const maxTotalMs = 28000;

  for (const model of models) {
    if (Date.now() - startedAt > maxTotalMs) {
      break;
    }
    lastModel = model;
    try {
      const response = await withAttemptTimeout(
        ai.models.generateContent({
          model,
          contents,
          config: {
            systemInstruction,
            temperature: 0.4,
            maxOutputTokens: 550,
            responseMimeType: 'application/json',
          },
        }),
        10000
      );

      const parsed = parseStructuredReply(response?.text);
      return {
        reply: parsed.reply,
        intent: parsed.intent,
        model,
      };
    } catch (err) {
      lastError = err;
      if (isRetryableModelError(err)) {
        console.warn(
          `⚠️   Gemini model "${model}" unavailable [status=${err?.status || err?.code || 'unknown'}], trying fallback if any...`
        );
        continue;
      }
      throw classifyGeminiError(err, model);
    }
  }

  throw classifyGeminiError(lastError, lastModel);
}

module.exports = {
  GeminiServiceError,
  generateClinicReply,
  isGeminiConfigured,
};
