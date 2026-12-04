const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const ChatSession = require('../models/ChatSession');

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const UUID_OR_TOKEN_RE = /^[a-zA-Z0-9_-]{16,100}$/;

function createEmptySession(sessionId = crypto.randomUUID()) {
  const now = Date.now();
  return {
    sessionId,
    state: 'IDLE',
    consent: false,
    patientName: '',
    phoneNumber: '',
    phoneDigits: '',
    preferredDate: '',
    preferredTime: '',
    bookingId: '',
    idempotencyKey: '',
    language: 'en',
    history: [],
    createdAt: now,
    updatedAt: now,
    expiresAt: now + SESSION_TTL_MS,
  };
}

function cloneSession(session) {
  return {
    ...session,
    history: Array.isArray(session.history) ? session.history.map((m) => ({ ...m })) : [],
  };
}

class SessionStore {
  constructor({ filePath = path.join(__dirname, '..', 'data', 'sessions.json'), persistToDisk = true } = {}) {
    this.memory = new Map();
    this.locks = new Map();
    this.filePath = filePath;
    this.persistToDisk = persistToDisk;
    if (this.persistToDisk) {
      this.loadFromDisk();
    }
  }

  isMongoReady() {
    return mongoose.connection && mongoose.connection.readyState === 1;
  }

  isValidSessionId(sessionId) {
    return typeof sessionId === 'string' && UUID_OR_TOKEN_RE.test(sessionId.trim());
  }

  loadFromDisk() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const now = Date.now();
      if (parsed && typeof parsed === 'object') {
        for (const [id, sess] of Object.entries(parsed)) {
          if (sess && sess.expiresAt > now) {
            this.memory.set(id, sess);
          }
        }
      }
    } catch {
      // Ignore corrupt local session cache and start fresh
    }
  }

  flushToDisk() {
    if (!this.persistToDisk) return;
    try {
      const now = Date.now();
      const active = {};
      for (const [id, sess] of this.memory.entries()) {
        if (sess.expiresAt > now) {
          active[id] = sess;
        } else {
          this.memory.delete(id);
        }
      }
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(active), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Non-fatal in read-only environments
    }
  }

  async getSession(sessionId) {
    if (!this.isValidSessionId(sessionId)) return null;
    const id = sessionId.trim();

    if (this.isMongoReady()) {
      const doc = await ChatSession.findOne({ sessionId: id }).lean();
      if (!doc) return null;
      return {
        sessionId: doc.sessionId,
        state: doc.state,
        consent: Boolean(doc.consent),
        patientName: doc.patientName || '',
        phoneNumber: doc.phoneNumber || '',
        phoneDigits: doc.phoneDigits || '',
        preferredDate: doc.preferredDate || '',
        preferredTime: doc.preferredTime || '',
        bookingId: doc.bookingId || '',
        idempotencyKey: doc.idempotencyKey || '',
        language: doc.language || 'en',
        history: Array.isArray(doc.history) ? doc.history : [],
        createdAt: doc.createdAt ? new Date(doc.createdAt).getTime() : Date.now(),
        updatedAt: doc.updatedAt ? new Date(doc.updatedAt).getTime() : Date.now(),
        expiresAt: doc.expiresAt ? new Date(doc.expiresAt).getTime() : Date.now() + SESSION_TTL_MS,
      };
    }

    const existing = this.memory.get(id);
    if (!existing) return null;
    if (existing.expiresAt <= Date.now()) {
      this.memory.delete(id);
      this.flushToDisk();
      return null;
    }
    return cloneSession(existing);
  }

  async getOrCreateSession(requestedSessionId) {
    if (this.isValidSessionId(requestedSessionId)) {
      const existing = await this.getSession(requestedSessionId);
      if (existing) return existing;
      const created = createEmptySession(requestedSessionId.trim());
      await this.saveSession(created);
      return created;
    }
    const fresh = createEmptySession(crypto.randomUUID());
    await this.saveSession(fresh);
    return fresh;
  }

  async saveSession(session) {
    const now = Date.now();
    const updated = {
      ...cloneSession(session),
      history: (session.history || []).slice(-30),
      updatedAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };

    if (this.isMongoReady()) {
      await ChatSession.findOneAndUpdate(
        { sessionId: updated.sessionId },
        {
          $set: {
            state: updated.state,
            consent: updated.consent,
            patientName: updated.patientName,
            phoneNumber: updated.phoneNumber,
            phoneDigits: updated.phoneDigits,
            preferredDate: updated.preferredDate,
            preferredTime: updated.preferredTime,
            bookingId: updated.bookingId,
            idempotencyKey: updated.idempotencyKey,
            language: updated.language,
            history: updated.history,
            expiresAt: new Date(updated.expiresAt),
          },
        },
        { upsert: true, new: true }
      );
      return updated;
    }

    this.memory.set(updated.sessionId, updated);
    this.flushToDisk();
    return cloneSession(updated);
  }

  async resetSession(sessionId) {
    const id = this.isValidSessionId(sessionId) ? sessionId.trim() : crypto.randomUUID();
    const fresh = createEmptySession(id);
    await this.saveSession(fresh);
    return fresh;
  }

  // Serializes concurrent requests for the same sessionId (prevents duplicate submissions on rapid double-taps)
  async withSessionLock(sessionId, fn) {
    const key = sessionId || 'global';
    const prev = this.locks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    this.locks.set(key, prev.then(() => next));

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === next) {
        this.locks.delete(key);
      }
    }
  }
}

const defaultSessionStore = new SessionStore();

module.exports = {
  SessionStore,
  defaultSessionStore,
  createEmptySession,
  SESSION_TTL_MS,
};
