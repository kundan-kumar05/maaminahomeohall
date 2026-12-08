const crypto = require('crypto');

const PLACEHOLDER_VALUES = new Set([
  '',
  'YOUR_ACTUAL_SHARED_SECRET',
  'YOUR_GOOGLE_APPS_SCRIPT_URL',
  'REPLACE_ME',
]);

const VALID_STATUSES = new Set(['Pending', 'Confirmed', 'Rejected', 'Rescheduled']);

class SheetsServiceError extends Error {
  constructor(message, { status = 502, code = 'SHEETS_ERROR' } = {}) {
    super(message);
    this.name = 'SheetsServiceError';
    this.status = status;
    this.code = code;
  }
}

function getSheetsConfig() {
  const scriptUrl = (process.env.GOOGLE_APPS_SCRIPT_URL || '').trim();
  const sharedSecret = (process.env.GOOGLE_SHEETS_SHARED_SECRET || '').trim();
  const spreadsheetId = (
    process.env.GOOGLE_SPREADSHEET_ID || '1jW_y5T4gYgbohnRFceuujvrQxTLq2udRT2zu-T4q7F8'
  ).trim();
  const sheetName = (process.env.GOOGLE_SHEET_TAB || 'Appointments').trim();

  return {
    scriptUrl: scriptUrl && !PLACEHOLDER_VALUES.has(scriptUrl) ? scriptUrl : null,
    sharedSecret: sharedSecret && !PLACEHOLDER_VALUES.has(sharedSecret) ? sharedSecret : null,
    spreadsheetId,
    sheetName,
  };
}

function isSheetsConfigured() {
  const { scriptUrl, sharedSecret } = getSheetsConfig();
  return Boolean(scriptUrl && sharedSecret);
}

function formatIstDateTime(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second} IST`;
}

function generateBookingId(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `MMH-${map.year}${map.month}${map.day}-${suffix}`;
}

function normalizeAppointmentRecord(raw = {}) {
  const statusRaw = String(raw.status || 'Pending').trim();
  const status = VALID_STATUSES.has(statusRaw) ? statusRaw : 'Pending';
  return {
    bookingId: String(raw.bookingId || '').trim(),
    bookingDate: String(raw.bookingDate || '').trim(),
    patientName: String(raw.patientName || '').trim(),
    phoneNumber: String(raw.phoneNumber || '').trim(),
    appointmentDate: String(raw.appointmentDate || raw.preferredDate || '').trim(),
    preferredTime: String(raw.preferredTime || '').trim(),
    status,
    source: String(raw.source || 'Website AI Chatbot').trim() || 'Website AI Chatbot',
  };
}

async function postToAppsScript(bodyWithoutSecrets, fetchImpl = fetch) {
  const { scriptUrl, sharedSecret, spreadsheetId, sheetName } = getSheetsConfig();

  if (!scriptUrl || !sharedSecret) {
    throw new SheetsServiceError(
      'Appointment sheet integration is not configured yet. Please contact the clinic directly at +91 9135363590.',
      { status: 503, code: 'SHEETS_NOT_CONFIGURED' }
    );
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(scriptUrl);
  } catch {
    throw new SheetsServiceError('Invalid Google Apps Script URL configuration.', {
      status: 503,
      code: 'SHEETS_INVALID_URL',
    });
  }

  if (parsedUrl.protocol !== 'https:') {
    throw new SheetsServiceError('Google Apps Script URL must use HTTPS.', {
      status: 503,
      code: 'SHEETS_INVALID_URL',
    });
  }

  const payload = {
    secret: sharedSecret,
    sharedSecret,
    spreadsheetId,
    sheetName,
    ...bodyWithoutSecrets,
  };

  let response;
  try {
    response = await fetchImpl(scriptUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shared-Secret': sharedSecret,
      },
      body: JSON.stringify(payload),
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    throw new SheetsServiceError(
      isTimeout
        ? 'The appointment service timed out. Please try again or call +91 9135363590.'
        : 'Could not connect to the appointment service. Please try again or call +91 9135363590.',
      { status: 503, code: isTimeout ? 'SHEETS_TIMEOUT' : 'SHEETS_UNREACHABLE' }
    );
  }

  const rawText = await response.text();
  if (!response.ok) {
    throw new SheetsServiceError(
      'Google Apps Script request failed. Please try again or call +91 9135363590.',
      { status: 502, code: 'SHEETS_HTTP_ERROR' }
    );
  }

  const trimmed = rawText.trim();
  if (trimmed.startsWith('<')) {
    throw new SheetsServiceError(
      'Google Apps Script returned an unexpected HTML response. Check Web App access permissions.',
      { status: 502, code: 'SHEETS_PERMISSION_ERROR' }
    );
  }

  let data = null;
  if (trimmed) {
    try {
      data = JSON.parse(trimmed);
    } catch {
      throw new SheetsServiceError('Unexpected response from appointment service.', {
        status: 502,
        code: 'SHEETS_INVALID_RESPONSE',
      });
    }
  }

  if (
    !data ||
    data.success === false ||
    String(data.status || '').toLowerCase() === 'error' ||
    data.error
  ) {
    const scriptReason = String(data?.message || data?.error || 'Unknown rejection');
    const lowerReason = scriptReason.toLowerCase();
    console.error(`❌  Google Apps Script rejected request: ${scriptReason}`);

    if (lowerReason.includes('secret') || lowerReason.includes('unauthorized')) {
      throw new SheetsServiceError(
        'Appointment service authentication failed. Verify GOOGLE_SHEETS_SHARED_SECRET matches Apps Script Script Properties, or call +91 9135363590.',
        { status: 502, code: 'SHEETS_AUTH_ERROR' }
      );
    }

    if (lowerReason.includes('not found') && lowerReason.includes('booking id')) {
      throw new SheetsServiceError('Appointment Booking ID was not found in Google Sheets.', {
        status: 404,
        code: 'BOOKING_NOT_FOUND',
      });
    }

    if (
      bodyWithoutSecrets.action &&
      bodyWithoutSecrets.action !== 'create' &&
      lowerReason.includes('all appointment details are required')
    ) {
      throw new SheetsServiceError(
        'Deployed Google Apps Script needs to be updated with backend/google-apps-script/Code.gs to support admin actions and status lookups.',
        { status: 502, code: 'SHEETS_SCRIPT_OUTDATED' }
      );
    }

    throw new SheetsServiceError(
      `Could not complete Google Sheets request (${scriptReason}).`,
      { status: 502, code: 'SHEETS_REJECTED' }
    );
  }

  return data;
}

async function submitAppointmentToSheets(appointment, fetchImpl = fetch) {
  const bookingId = generateBookingId();
  const bookingDate = formatIstDateTime();
  const source =
    typeof appointment.source === 'string' && appointment.source.trim()
      ? appointment.source.trim().slice(0, 60)
      : 'Website AI Chatbot';

  const data = await postToAppsScript(
    {
      action: 'create',
      bookingId,
      bookingDate,
      patientName: appointment.patientName,
      phoneNumber: appointment.phoneNumber,
      appointmentDate: appointment.preferredDate,
      preferredDate: appointment.preferredDate,
      preferredTime: appointment.preferredTime,
      status: 'Pending',
      source,
    },
    fetchImpl
  );

  return {
    bookingId:
      typeof data.bookingId === 'string' && data.bookingId.trim()
        ? data.bookingId.trim()
        : bookingId,
    bookingDate:
      typeof data.bookingDate === 'string' && data.bookingDate.trim()
        ? data.bookingDate.trim()
        : bookingDate,
    status: 'Pending',
    source,
  };
}

async function listAppointmentsFromSheets(fetchImpl = fetch) {
  const data = await postToAppsScript({ action: 'list' }, fetchImpl);
  const rows = Array.isArray(data.appointments) ? data.appointments : [];
  return rows.map(normalizeAppointmentRecord).filter((r) => Boolean(r.bookingId));
}

async function getAppointmentByBookingId(bookingId, fetchImpl = fetch) {
  const cleanId = String(bookingId || '').trim().toUpperCase();
  if (!cleanId) {
    throw new SheetsServiceError('Booking ID is required.', {
      status: 400,
      code: 'INVALID_BOOKING_ID',
    });
  }

  const data = await postToAppsScript(
    { action: 'getByBookingId', bookingId: cleanId },
    fetchImpl
  );

  if (!data.appointment) {
    throw new SheetsServiceError('Appointment Booking ID was not found in Google Sheets.', {
      status: 404,
      code: 'BOOKING_NOT_FOUND',
    });
  }

  return normalizeAppointmentRecord(data.appointment);
}

async function updateAppointmentInSheets(
  { bookingId, status, appointmentDate = '', preferredTime = '' },
  fetchImpl = fetch
) {
  const cleanId = String(bookingId || '').trim().toUpperCase();
  if (!cleanId) {
    throw new SheetsServiceError('Booking ID is required.', {
      status: 400,
      code: 'INVALID_BOOKING_ID',
    });
  }
  if (!VALID_STATUSES.has(status)) {
    throw new SheetsServiceError('Invalid appointment status.', {
      status: 400,
      code: 'INVALID_STATUS',
    });
  }

  const data = await postToAppsScript(
    {
      action: 'updateStatus',
      bookingId: cleanId,
      status,
      appointmentDate: String(appointmentDate || '').trim(),
      preferredTime: String(preferredTime || '').trim(),
    },
    fetchImpl
  );

  if (!data.appointment) {
    return normalizeAppointmentRecord({
      bookingId: cleanId,
      status,
      appointmentDate,
      preferredTime,
    });
  }

  return normalizeAppointmentRecord(data.appointment);
}

module.exports = {
  VALID_STATUSES,
  SheetsServiceError,
  isSheetsConfigured,
  submitAppointmentToSheets,
  listAppointmentsFromSheets,
  getAppointmentByBookingId,
  updateAppointmentInSheets,
  generateBookingId,
  formatIstDateTime,
  normalizeAppointmentRecord,
};
