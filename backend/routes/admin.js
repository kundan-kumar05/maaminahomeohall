const express = require('express');
const { createRateLimiter } = require('../middleware/security');
const {
  isAdminConfigured,
  verifyAdminCredentials,
  signAdminToken,
  requireAdminAuth,
} = require('../middleware/adminAuth');
const {
  listAppointmentsFromSheets,
  updateAppointmentInSheets,
  SheetsServiceError,
  isSheetsConfigured,
} = require('../services/sheetsService');
const { validateAndNormalizeDate } = require('../services/appointmentStateMachine');

const router = express.Router();

const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyPrefix: 'admin-login',
  message: 'Too many login attempts. Please wait 15 minutes and try again.',
});

const ACTION_TO_STATUS = {
  confirm: 'Confirmed',
  Confirmed: 'Confirmed',
  reject: 'Rejected',
  Rejected: 'Rejected',
  reschedule: 'Rescheduled',
  Rescheduled: 'Rescheduled',
};

function computeStatusCounts(appointments) {
  const counts = {
    all: appointments.length,
    Pending: 0,
    Confirmed: 0,
    Rejected: 0,
    Rescheduled: 0,
  };
  for (const appt of appointments) {
    if (Object.prototype.hasOwnProperty.call(counts, appt.status)) {
      counts[appt.status] += 1;
    }
  }
  return counts;
}

// POST /api/admin/login — Authenticate clinic staff
router.post('/login', loginRateLimiter, (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!username || !password) {
    return res.status(400).json({
      success: false,
      code: 'MISSING_CREDENTIALS',
      message: 'Username and password are required.',
    });
  }

  const check = verifyAdminCredentials(username, password);
  if (!check.configured) {
    return res.status(503).json({
      success: false,
      code: 'ADMIN_NOT_CONFIGURED',
      message: 'Admin password is not configured on the server yet. Set ADMIN_PASSWORD in backend .env.',
    });
  }

  if (!check.valid) {
    return res.status(401).json({
      success: false,
      code: 'INVALID_CREDENTIALS',
      message: 'Invalid username or password.',
    });
  }

  const { token, expiresInSeconds } = signAdminToken(check.username);
  return res.json({
    success: true,
    token,
    expiresInSeconds,
    user: { username: check.username, role: 'clinic_staff' },
  });
});

// GET /api/admin/me — Verify current admin session token
router.get('/me', requireAdminAuth, (req, res) => {
  return res.json({
    success: true,
    user: req.adminUser,
    adminConfigured: isAdminConfigured(),
    sheetsConfigured: isSheetsConfigured(),
  });
});

// GET /api/admin/appointments — Fetch all appointments from Google Sheets
router.get('/appointments', requireAdminAuth, async (req, res) => {
  try {
    const appointments = await listAppointmentsFromSheets();
    const counts = computeStatusCounts(appointments);

    const statusFilter = typeof req.query?.status === 'string' ? req.query.status.trim() : '';
    const filtered =
      statusFilter && statusFilter !== 'All'
        ? appointments.filter((a) => a.status.toLowerCase() === statusFilter.toLowerCase())
        : appointments;

    return res.json({
      success: true,
      appointments: filtered,
      counts,
    });
  } catch (err) {
    if (err instanceof SheetsServiceError) {
      return res.status(err.status).json({
        success: false,
        code: err.code,
        message: err.message,
      });
    }
    console.error('Admin fetch appointments error:', err?.message || err);
    return res.status(500).json({
      success: false,
      code: 'ADMIN_FETCH_FAILED',
      message: 'Could not load appointments from Google Sheets.',
    });
  }
});

// PATCH /api/admin/appointments/:bookingId/status — Confirm, Reject, or Reschedule
router.patch('/appointments/:bookingId/status', requireAdminAuth, async (req, res) => {
  const bookingId = String(req.params.bookingId || '').trim().toUpperCase();
  if (!/^MMH-[A-Z0-9-]{4,24}$/.test(bookingId)) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_BOOKING_ID',
      message: 'Invalid Booking ID format.',
    });
  }

  const requestedAction = String(req.body?.status || req.body?.action || '').trim();
  const nextStatus = ACTION_TO_STATUS[requestedAction];

  if (!nextStatus) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_STATUS_ACTION',
      message: 'Status must be Confirmed, Rejected, or Rescheduled.',
    });
  }

  let appointmentDate = '';
  let preferredTime = '';

  if (nextStatus === 'Rescheduled') {
    const rawDate = typeof req.body?.appointmentDate === 'string' ? req.body.appointmentDate.trim() : '';
    const rawTime =
      typeof req.body?.preferredTime === 'string' ? req.body.preferredTime.trim().replace(/\s+/g, ' ') : '';

    const dateCheck = validateAndNormalizeDate(rawDate);
    if (!dateCheck.valid) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_RESCHEDULE_DATE',
        message: 'Please provide a valid reschedule date (YYYY-MM-DD, today or within 90 days).',
      });
    }

    if (rawTime.length < 2 || rawTime.length > 30) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_RESCHEDULE_TIME',
        message: 'Please provide a valid reschedule time (2–30 characters).',
      });
    }

    appointmentDate = dateCheck.preferredDate;
    preferredTime = rawTime;
  }

  try {
    const updated = await updateAppointmentInSheets({
      bookingId,
      status: nextStatus,
      appointmentDate,
      preferredTime,
    });

    return res.json({
      success: true,
      message: `Appointment ${bookingId} updated to ${nextStatus}.`,
      appointment: updated,
    });
  } catch (err) {
    if (err instanceof SheetsServiceError) {
      return res.status(err.status).json({
        success: false,
        code: err.code,
        message: err.message,
      });
    }
    console.error('Admin update appointment error:', err?.message || err);
    return res.status(500).json({
      success: false,
      code: 'ADMIN_UPDATE_FAILED',
      message: 'Failed to update appointment in Google Sheets.',
    });
  }
});

module.exports = router;
