const express = require('express');
const {
  createRateLimiter,
  validateAppointmentPayload,
  constantTimeEquals,
  DuplicateGuard,
} = require('../middleware/security');
const {
  isSheetsConfigured,
  submitAppointmentToSheets,
  SheetsServiceError,
} = require('../services/sheetsService');

const router = express.Router();
const duplicateGuard = new DuplicateGuard(15 * 60 * 1000);

const appointmentRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyPrefix: 'appointment',
  message: 'Too many appointment submissions from this device. Please call +91 9135363590 for immediate help.',
});

// POST /api/appointments — Validate and submit confirmed appointment request to Google Apps Script
router.post('/', appointmentRateLimiter, async (req, res) => {
  if (!isSheetsConfigured()) {
    return res.status(503).json({
      success: false,
      code: 'SHEETS_NOT_CONFIGURED',
      message: 'Appointment submission service is not configured yet. Please call +91 9135363590.',
    });
  }

  // Optional server-to-server shared secret verification if caller supplies x-shared-secret header
  const headerSecret = req.headers['x-shared-secret'];
  if (typeof headerSecret === 'string') {
    const expectedSecret = (process.env.GOOGLE_SHEETS_SHARED_SECRET || '').trim();
    if (!constantTimeEquals(headerSecret.trim(), expectedSecret)) {
      return res.status(401).json({
        success: false,
        code: 'INVALID_SHARED_SECRET',
        message: 'Unauthorized appointment request.',
      });
    }
  }

  const validation = validateAppointmentPayload(req.body);
  if (!validation.valid) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_APPOINTMENT_DATA',
      message: validation.message,
    });
  }

  const lock = duplicateGuard.tryAcquire(validation.data);
  if (!lock.acquired) {
    return res.status(409).json({
      success: false,
      code: 'DUPLICATE_APPOINTMENT',
      message:
        'An appointment request for this phone number, date, and time was already submitted recently. Our clinic will contact you shortly.',
    });
  }

  const source =
    typeof req.body?.source === 'string' && req.body.source.trim()
      ? req.body.source.trim().slice(0, 60)
      : 'Website AI Chatbot';

  try {
    const submission = await submitAppointmentToSheets({
      ...validation.data,
      source,
    });
    duplicateGuard.commit(lock.keys);

    return res.status(201).json({
      success: true,
      bookingId: submission.bookingId,
      bookingDate: submission.bookingDate,
      status: submission.status,
      source: submission.source,
      message: 'Appointment request submitted successfully.',
    });
  } catch (err) {
    duplicateGuard.release(lock.keys);

    if (err instanceof SheetsServiceError) {
      console.error(`Appointment submission error [${err.code}]`);
      return res.status(err.status).json({
        success: false,
        code: err.code,
        message: err.message,
      });
    }

    console.error('Appointment route unexpected error');
    return res.status(500).json({
      success: false,
      code: 'APPOINTMENT_INTERNAL_ERROR',
      message: 'Failed to submit appointment request. Please call +91 9135363590.',
    });
  }
});

module.exports = router;
module.exports.duplicateGuard = duplicateGuard;
