const crypto = require('crypto');

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function createRateLimiter({ windowMs, max, keyPrefix = 'rl', message }) {
  const hits = new Map();

  return function rateLimiter(req, res, next) {
    const now = Date.now();
    const key = `${keyPrefix}:${getClientIp(req)}`;
    const timestamps = (hits.get(key) || []).filter((ts) => now - ts < windowMs);

    if (timestamps.length >= max) {
      const oldest = timestamps[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        message: message || 'Too many requests. Please wait a moment and try again.',
        retryAfterSeconds,
      });
    }

    timestamps.push(now);
    hits.set(key, timestamps);

    // Opportunistic cleanup so memory does not grow unbounded
    if (hits.size > 2000) {
      for (const [k, list] of hits.entries()) {
        const active = list.filter((ts) => now - ts < windowMs);
        if (active.length === 0) hits.delete(k);
        else hits.set(k, active);
      }
    }

    return next();
  };
}

function validateChatPayload(body) {
  if (!body || typeof body !== 'object') {
    return { valid: false, message: 'Invalid request body.' };
  }

  const rawMessage = typeof body.message === 'string' ? body.message.trim() : '';
  if (!rawMessage) {
    return { valid: false, message: 'Please enter a message.' };
  }
  if (rawMessage.length > 1000) {
    return { valid: false, message: 'Message is too long (maximum 1000 characters).' };
  }

  const sanitizedHistory = [];
  if (Array.isArray(body.history)) {
    const slice = body.history.slice(-16);
    for (const item of slice) {
      if (!item || typeof item !== 'object') continue;
      const text = typeof item.text === 'string' ? item.text.trim() : '';
      if (!text) continue;
      sanitizedHistory.push({
        role: item.role === 'model' ? 'model' : 'user',
        text: text.slice(0, 1500),
      });
    }
  }

  return {
    valid: true,
    data: {
      message: rawMessage,
      history: sanitizedHistory,
    },
  };
}

function getTodayIstIso() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function validateAppointmentPayload(body) {
  if (!body || typeof body !== 'object') {
    return { valid: false, message: 'Invalid appointment payload.' };
  }

  if (body.consent !== true) {
    return {
      valid: false,
      message: 'Patient consent is required before collecting and submitting appointment details.',
    };
  }

  if (body.confirmed !== true) {
    return {
      valid: false,
      message: 'Explicit patient confirmation is required before submitting the appointment.',
    };
  }

  const patientName = typeof body.patientName === 'string' ? body.patientName.trim().replace(/\s+/g, ' ') : '';
  if (patientName.length < 2 || patientName.length > 80) {
    return { valid: false, message: 'Please provide a valid patient name (2–80 characters).' };
  }
  if (!/^[\p{L}\p{M}\s.'-]+$/u.test(patientName)) {
    return { valid: false, message: 'Patient name contains unsupported characters.' };
  }

  const rawPhone = typeof body.phoneNumber === 'string' ? body.phoneNumber.trim() : '';
  const digits = rawPhone.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) {
    return { valid: false, message: 'Please provide a valid 10 to 15 digit phone number.' };
  }
  const normalizedPhone = digits.length === 10 ? `+91${digits}` : `+${digits}`;

  const preferredDate = typeof body.preferredDate === 'string' ? body.preferredDate.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(preferredDate)) {
    return { valid: false, message: 'Preferred appointment date must be in YYYY-MM-DD format.' };
  }

  const [y, m, d] = preferredDate.split('-').map(Number);
  const parsedDate = new Date(Date.UTC(y, m - 1, d));
  if (
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.getUTCFullYear() !== y ||
    parsedDate.getUTCMonth() !== m - 1 ||
    parsedDate.getUTCDate() !== d
  ) {
    return { valid: false, message: 'Preferred appointment date is not a valid calendar date.' };
  }

  const todayIso = getTodayIstIso();
  if (preferredDate < todayIso) {
    return { valid: false, message: 'Preferred appointment date cannot be in the past.' };
  }

  const [ty, tm, td] = todayIso.split('-').map(Number);
  const todayUtc = Date.UTC(ty, tm - 1, td);
  const diffDays = (parsedDate.getTime() - todayUtc) / (1000 * 60 * 60 * 24);
  if (diffDays > 90) {
    return { valid: false, message: 'Preferred appointment date must be within the next 90 days.' };
  }

  const preferredTime = typeof body.preferredTime === 'string' ? body.preferredTime.trim().replace(/\s+/g, ' ') : '';
  if (preferredTime.length < 2 || preferredTime.length > 40) {
    return { valid: false, message: 'Please provide a valid preferred appointment time.' };
  }

  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim().slice(0, 80)
      : null;

  return {
    valid: true,
    data: {
      patientName,
      phoneNumber: normalizedPhone,
      phoneDigits: digits,
      preferredDate,
      preferredTime,
      idempotencyKey,
    },
  };
}

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class DuplicateGuard {
  constructor(ttlMs = 15 * 60 * 1000) {
    this.ttlMs = ttlMs;
    this.submitted = new Map();
    this.inFlight = new Set();
  }

  buildSignature({ phoneDigits, preferredDate, preferredTime }) {
    return `${phoneDigits}|${preferredDate}|${preferredTime.toLowerCase()}`;
  }

  prune(now = Date.now()) {
    for (const [key, expiresAt] of this.submitted.entries()) {
      if (expiresAt <= now) this.submitted.delete(key);
    }
  }

  tryAcquire({ phoneDigits, preferredDate, preferredTime, idempotencyKey }) {
    const now = Date.now();
    this.prune(now);

    const sig = this.buildSignature({ phoneDigits, preferredDate, preferredTime });
    const keys = [sig];
    if (idempotencyKey) keys.push(`idem:${idempotencyKey}`);

    for (const key of keys) {
      if (this.inFlight.has(key) || this.submitted.has(key)) {
        return { acquired: false, keys };
      }
    }

    for (const key of keys) {
      this.inFlight.add(key);
    }
    return { acquired: true, keys };
  }

  commit(keys) {
    const expiresAt = Date.now() + this.ttlMs;
    for (const key of keys) {
      this.inFlight.delete(key);
      this.submitted.set(key, expiresAt);
    }
  }

  release(keys) {
    for (const key of keys) {
      this.inFlight.delete(key);
    }
  }
}

module.exports = {
  createRateLimiter,
  validateChatPayload,
  validateAppointmentPayload,
  constantTimeEquals,
  DuplicateGuard,
};
