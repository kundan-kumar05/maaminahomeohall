const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PassThrough } = require('node:stream');

const app = require('../server');
const { generateClinicReply, GeminiServiceError } = require('../services/geminiService');
const {
  submitAppointmentToSheets,
  SheetsServiceError,
} = require('../services/sheetsService');
const { buildSystemPrompt } = require('../services/clinicContext');
const {
  validateAppointmentPayload,
  validateChatPayload,
  DuplicateGuard,
  createRateLimiter,
} = require('../middleware/security');

function invokeExpressApp(method, path, bodyObj = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = '127.0.0.1';
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = path;
    req.headers = {
      host: 'localhost:5000',
      ...extraHeaders,
    };

    if (bodyObj !== null) {
      const json = JSON.stringify(bodyObj);
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(Buffer.byteLength(json));
      req.push(json);
    }
    req.push(null);

    const res = new http.ServerResponse(req);
    const resSocket = new PassThrough();
    const chunks = [];
    resSocket.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    res.assignSocket(resSocket);

    res.on('finish', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const headerEnd = raw.indexOf('\r\n\r\n');
      const bodyStr = headerEnd >= 0 ? raw.slice(headerEnd + 4) : raw;
      let json = null;
      try {
        json = JSON.parse(bodyStr);
      } catch {
        json = bodyStr;
      }
      resolve({ status: res.statusCode, body: json });
    });

    app(req, res, reject);
  });
}

function getFutureIsoDate(daysAhead = 2) {
  const d = new Date(Date.now() + daysAhead * 86400000);
  return d.toISOString().slice(0, 10);
}

test('clinic system prompt enforces verified clinic details and medical guardrails', () => {
  const prompt = buildSystemPrompt();
  assert.match(prompt, /Maa Meena Homeo Hall/);
  assert.match(prompt, /Main Road, Darbhanga, Bihar/);
  assert.match(prompt, /\+91 9135363590/);
  assert.match(prompt, /Dr\. Birju Kumar/);
  assert.match(prompt, /Dr\. Radha Kumari/);
  assert.match(prompt, /NEVER diagnose/i);
  assert.match(prompt, /NEVER prescribe/i);
  assert.match(prompt, /English or Hindi/i);
});

test('geminiService rejects missing GEMINI_API_KEY without exposing secrets', async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = '';
  try {
    await assert.rejects(
      () => generateClinicReply({ message: 'What are your timings?' }),
      (err) => err instanceof GeminiServiceError && err.code === 'GEMINI_NOT_CONFIGURED' && err.status === 503
    );
  } finally {
    process.env.GEMINI_API_KEY = prev;
  }
});

test('geminiService classifies invalid API key and quota errors properly', async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-invalid-key';

  try {
    await assert.rejects(
      () =>
        generateClinicReply({ message: 'Hello' }, () => ({
          models: {
            generateContent: async () => {
              const e = new Error('API_KEY_INVALID');
              e.status = 401;
              throw e;
            },
          },
        })),
      (err) => err instanceof GeminiServiceError && err.code === 'GEMINI_AUTH_ERROR' && err.status === 503
    );

    await assert.rejects(
      () =>
        generateClinicReply({ message: 'Hello' }, () => ({
          models: {
            generateContent: async () => {
              const e = new Error('RESOURCE_EXHAUSTED: Quota exceeded');
              e.status = 429;
              throw e;
            },
          },
        })),
      (err) => err instanceof GeminiServiceError && err.code === 'GEMINI_QUOTA_EXCEEDED' && err.status === 429
    );
  } finally {
    process.env.GEMINI_API_KEY = prev;
  }
});

test('geminiService parses structured JSON reply and booking intent', async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key-present';

  try {
    const result = await generateClinicReply(
      { message: 'Mujhe appointment book karna hai' },
      () => ({
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              reply: 'ज़रूर, मैं आपकी अपॉइंटमेंट रिक्वेस्ट दर्ज करने में मदद कर सकती हूँ।',
              intent: 'start_booking',
            }),
          }),
        },
      })
    );

    assert.equal(result.intent, 'start_booking');
    assert.match(result.reply, /अपॉइंटमेंट/);
  } finally {
    process.env.GEMINI_API_KEY = prev;
  }
});

test('geminiService falls back to next model when primary model returns 503', async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key-present';
  const attempted = [];

  try {
    const result = await generateClinicReply(
      { message: 'Hi' },
      () => ({
        models: {
          generateContent: async ({ model }) => {
            attempted.push(model);
            if (attempted.length === 1) {
              const e = new Error('This model is currently experiencing high demand');
              e.status = 503;
              throw e;
            }
            return {
              text: JSON.stringify({ reply: 'Namaste! Welcome to Maa Meena Homeo Hall.', intent: 'general' }),
            };
          },
        },
      })
    );

    assert.equal(attempted.length, 2);
    assert.equal(result.intent, 'general');
    assert.match(result.reply, /Maa Meena Homeo Hall/);
  } finally {
    process.env.GEMINI_API_KEY = prev;
  }
});

test('geminiService falls back when primary model attempt times out', async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key-present';
  const attempted = [];

  try {
    const result = await generateClinicReply(
      { message: 'Hi' },
      () => ({
        models: {
          generateContent: async ({ model }) => {
            attempted.push(model);
            if (attempted.length === 1) {
              const e = new Error('Gemini model attempt timed out after 10000ms');
              e.code = 'GEMINI_ATTEMPT_TIMEOUT';
              throw e;
            }
            return {
              text: JSON.stringify({ reply: 'Namaste from fallback!', intent: 'general' }),
            };
          },
        },
      })
    );

    assert.equal(attempted.length, 2);
    assert.equal(result.reply, 'Namaste from fallback!');
  } finally {
    process.env.GEMINI_API_KEY = prev;
  }
});

test('validateAppointmentPayload enforces consent, confirmation, phone, and future date', () => {
  const futureDate = getFutureIsoDate(3);

  assert.equal(
    validateAppointmentPayload({
      consent: false,
      confirmed: true,
      patientName: 'Aarav Kumar',
      phoneNumber: '9135363590',
      preferredDate: futureDate,
      preferredTime: '10:00 AM',
    }).valid,
    false
  );

  assert.equal(
    validateAppointmentPayload({
      consent: true,
      confirmed: false,
      patientName: 'Aarav Kumar',
      phoneNumber: '9135363590',
      preferredDate: futureDate,
      preferredTime: '10:00 AM',
    }).valid,
    false
  );

  assert.equal(
    validateAppointmentPayload({
      consent: true,
      confirmed: true,
      patientName: 'Aarav Kumar',
      phoneNumber: '12345',
      preferredDate: futureDate,
      preferredTime: '10:00 AM',
    }).valid,
    false
  );

  assert.equal(
    validateAppointmentPayload({
      consent: true,
      confirmed: true,
      patientName: 'Aarav Kumar',
      phoneNumber: '9135363590',
      preferredDate: '2020-01-01',
      preferredTime: '10:00 AM',
    }).valid,
    false
  );

  const ok = validateAppointmentPayload({
    consent: true,
    confirmed: true,
    patientName: 'Aarav Kumar',
    phoneNumber: '9135363590',
    preferredDate: futureDate,
    preferredTime: '10:00 AM',
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.data.phoneNumber, '+919135363590');
});

test('DuplicateGuard prevents duplicate submissions and releases on failed submission', () => {
  const guard = new DuplicateGuard(60000);
  const sample = {
    phoneDigits: '9135363590',
    preferredDate: getFutureIsoDate(2),
    preferredTime: '10:00 AM',
    idempotencyKey: 'idem-1',
  };

  const lock1 = guard.tryAcquire(sample);
  assert.equal(lock1.acquired, true);

  // Concurrent double-submit blocked
  const lock2 = guard.tryAcquire(sample);
  assert.equal(lock2.acquired, false);

  // Release after failure allows retry
  guard.release(lock1.keys);
  const lock3 = guard.tryAcquire(sample);
  assert.equal(lock3.acquired, true);

  // Commit blocks duplicate for TTL
  guard.commit(lock3.keys);
  const lock4 = guard.tryAcquire({ ...sample, idempotencyKey: 'idem-2' });
  assert.equal(lock4.acquired, false);
});

test('sheetsService sends expected payload and handles failures safely', async () => {
  const prevUrl = process.env.GOOGLE_APPS_SCRIPT_URL;
  const prevSecret = process.env.GOOGLE_SHEETS_SHARED_SECRET;
  process.env.GOOGLE_APPS_SCRIPT_URL = 'https://script.google.com/macros/s/demo/exec';
  process.env.GOOGLE_SHEETS_SHARED_SECRET = 'top-secret-test';

  try {
    let sentBody = null;
    const okResult = await submitAppointmentToSheets(
      {
        patientName: 'Ramesh Sharma',
        phoneNumber: '+919135363590',
        preferredDate: getFutureIsoDate(2),
        preferredTime: '11:00 AM',
      },
      async (_url, opts) => {
        sentBody = JSON.parse(opts.body);
        return {
          ok: true,
          text: async () => JSON.stringify({ success: true }),
        };
      }
    );

    assert.equal(sentBody.secret, 'top-secret-test');
    assert.equal(sentBody.sheetName, 'Appointments');
    assert.equal(sentBody.appointmentDate, sentBody.preferredDate);
    assert.equal(sentBody.status, 'Pending');
    assert.equal(sentBody.source, 'Website AI Chatbot');
    assert.match(okResult.bookingId, /^MMH-\d{8}-[A-F0-9]{4}$/);

    // HTML permission error from Apps Script
    await assert.rejects(
      () =>
        submitAppointmentToSheets(
          {
            patientName: 'Ramesh Sharma',
            phoneNumber: '+919135363590',
            preferredDate: getFutureIsoDate(2),
            preferredTime: '11:00 AM',
          },
          async () => ({
            ok: true,
            text: async () => '<!DOCTYPE html><html>Sign in</html>',
          })
        ),
      (err) => err instanceof SheetsServiceError && err.code === 'SHEETS_PERMISSION_ERROR'
    );

    // Rejected shared secret from Apps Script
    await assert.rejects(
      () =>
        submitAppointmentToSheets(
          {
            patientName: 'Ramesh Sharma',
            phoneNumber: '+919135363590',
            preferredDate: getFutureIsoDate(2),
            preferredTime: '11:00 AM',
          },
          async () => ({
            ok: true,
            text: async () => JSON.stringify({ success: false, error: 'Unauthorized secret' }),
          })
        ),
      (err) => err instanceof SheetsServiceError && err.code === 'SHEETS_AUTH_ERROR'
    );
  } finally {
    process.env.GOOGLE_APPS_SCRIPT_URL = prevUrl;
    process.env.GOOGLE_SHEETS_SHARED_SECRET = prevSecret;
  }
});

test('HTTP routes validate payloads, health endpoint, and missing secrets cleanly', async () => {
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevUrl = process.env.GOOGLE_APPS_SCRIPT_URL;
  const prevSecret = process.env.GOOGLE_SHEETS_SHARED_SECRET;
  process.env.GEMINI_API_KEY = '';
  process.env.GOOGLE_APPS_SCRIPT_URL = '';
  process.env.GOOGLE_SHEETS_SHARED_SECRET = '';

  try {
    const health = await invokeExpressApp('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.status, 'ok');
    assert.equal(health.body.geminiConfigured, false);
    assert.equal(health.body.sheetsConfigured, false);

    const emptyChat = await invokeExpressApp('POST', '/api/chat', { message: '   ' });
    assert.equal(emptyChat.status, 400);

    const unconfiguredChat = await invokeExpressApp('POST', '/api/chat', { message: 'Clinic timing?' });
    assert.equal(unconfiguredChat.status, 503);

    const unconfiguredAppt = await invokeExpressApp('POST', '/api/appointments', {
      consent: true,
      confirmed: true,
      patientName: 'Sita Devi',
      phoneNumber: '9135363590',
      preferredDate: getFutureIsoDate(2),
      preferredTime: '10:00 AM',
    });
    assert.equal(unconfiguredAppt.status, 503);
  } finally {
    process.env.GEMINI_API_KEY = prevGemini;
    process.env.GOOGLE_APPS_SCRIPT_URL = prevUrl;
    process.env.GOOGLE_SHEETS_SHARED_SECRET = prevSecret;
  }
});

test('createRateLimiter enforces max requests and sets Retry-After', () => {
  const limiter = createRateLimiter({ windowMs: 60000, max: 2, keyPrefix: 'test' });
  let nextCount = 0;
  let lastStatus = null;
  const headers = {};
  const req = { headers: {}, ip: '127.0.0.1' };
  const res = {
    set(k, v) {
      headers[k] = v;
    },
    status(code) {
      lastStatus = code;
      return { json: (body) => body };
    },
  };

  limiter(req, res, () => {
    nextCount += 1;
  });
  limiter(req, res, () => {
    nextCount += 1;
  });
  limiter(req, res, () => {
    nextCount += 1;
  });

  assert.equal(nextCount, 2);
  assert.equal(lastStatus, 429);
  assert.ok(Number(headers['Retry-After']) >= 1);
  assert.equal(validateChatPayload({ message: 'Hi' }).valid, true);
});
