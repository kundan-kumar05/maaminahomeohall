const express = require('express');
const { createRateLimiter, validateChatPayload } = require('../middleware/security');
const { GeminiServiceError } = require('../services/geminiService');
const { defaultSessionStore } = require('../services/sessionStore');
const {
  AppointmentStateMachine,
  buildPublicBookingSnapshot,
} = require('../services/appointmentStateMachine');
const { duplicateGuard } = require('./appointments');

const router = express.Router();

const chatRateLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 40,
  keyPrefix: 'chat',
  message: 'Too many chat messages. Please wait a few minutes or call +91 9135363590.',
});

const stateMachine = new AppointmentStateMachine({
  sessionStore: defaultSessionStore,
  duplicateGuard,
});

// GET /api/chat/session/:sessionId — Restore chat session state on browser refresh
router.get('/session/:sessionId', async (req, res) => {
  try {
    const session = await defaultSessionStore.getSession(req.params.sessionId);
    if (!session) {
      return res.status(404).json({
        success: false,
        code: 'SESSION_NOT_FOUND',
        message: 'Session expired or not found.',
      });
    }

    return res.json({
      success: true,
      sessionId: session.sessionId,
      state: session.state,
      booking: buildPublicBookingSnapshot(session),
      history: session.history || [],
    });
  } catch (err) {
    console.error('Session restore error:', err?.message || err);
    return res.status(500).json({
      success: false,
      code: 'SESSION_RESTORE_ERROR',
      message: 'Could not restore chat session.',
    });
  }
});

// POST /api/chat/reset — Reset or start a clean session
router.post('/reset', async (req, res) => {
  try {
    const requestedId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : null;
    const session = await defaultSessionStore.resetSession(requestedId);
    return res.json({
      success: true,
      sessionId: session.sessionId,
      state: session.state,
      booking: buildPublicBookingSnapshot(session),
    });
  } catch (err) {
    console.error('Session reset error:', err?.message || err);
    return res.status(500).json({
      success: false,
      code: 'SESSION_RESET_ERROR',
      message: 'Could not reset chat session.',
    });
  }
});

// POST /api/chat — AI virtual receptionist + deterministic appointment state machine
router.post('/', chatRateLimiter, async (req, res) => {
  const validation = validateChatPayload(req.body);
  if (!validation.valid) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_CHAT_REQUEST',
      message: validation.message,
    });
  }

  const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : null;

  try {
    const result = await stateMachine.processMessage({
      sessionId,
      message: validation.data.message,
    });
    return res.json(result);
  } catch (err) {
    if (err instanceof GeminiServiceError) {
      if (err.retryAfterSeconds) {
        res.set('Retry-After', String(err.retryAfterSeconds));
      }
      console.error(`Chat service error [${err.code}]`);
      return res.status(err.status).json({
        success: false,
        code: err.code,
        message: err.message,
      });
    }

    console.error('Chat route unexpected error:', err?.message || err);
    return res.status(500).json({
      success: false,
      code: 'CHAT_INTERNAL_ERROR',
      message: 'Unable to respond right now. Please contact +91 9135363590.',
    });
  }
});

module.exports = router;
module.exports.stateMachine = stateMachine;
