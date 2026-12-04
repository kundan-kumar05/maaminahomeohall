const crypto = require('crypto');

const PLACEHOLDER_VALUES = new Set([
  '',
  'YOUR_ACTUAL_SHARED_SECRET',
  'YOUR_GOOGLE_APPS_SCRIPT_URL',
  'REPLACE_ME',
]);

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

async function submitAppointmentToSheets(appointment, fetchImpl = fetch) {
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

  const bookingId = generateBookingId();
  const bookingDate = formatIstDateTime();

  const payload = {
    secret: sharedSecret,
    sharedSecret,
    spreadsheetId,
    sheetName,
    bookingId,
    bookingDate,
    patientName: appointment.patientName,
    phoneNumber: appointment.phoneNumber,
    preferredDate: appointment.preferredDate,
    preferredTime: appointment.preferredTime,
    status: 'Pending',
    source: 'Website AI Chatbot',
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
      'Appointment request could not be saved right now. Please try again or call +91 9135363590.',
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
    const unauthorized = String(data?.message || data?.error || '')
      .toLowerCase()
      .includes('secret') ||
      String(data?.message || data?.error || '').toLowerCase().includes('unauthorized');

    throw new SheetsServiceError(
      unauthorized
        ? 'Appointment service authentication failed. Please contact the clinic at +91 9135363590.'
        : 'Failed to save appointment request. Please try again or call +91 9135363590.',
      { status: unauthorized ? 502 : 502, code: unauthorized ? 'SHEETS_AUTH_ERROR' : 'SHEETS_REJECTED' }
    );
  }

  return {
    bookingId: typeof data.bookingId === 'string' && data.bookingId.trim() ? data.bookingId.trim() : bookingId,
    bookingDate: typeof data.bookingDate === 'string' && data.bookingDate.trim() ? data.bookingDate.trim() : bookingDate,
    status: 'Pending',
    source: 'Website AI Chatbot',
  };
}

module.exports = {
  SheetsServiceError,
  isSheetsConfigured,
  submitAppointmentToSheets,
  generateBookingId,
  formatIstDateTime,
};
