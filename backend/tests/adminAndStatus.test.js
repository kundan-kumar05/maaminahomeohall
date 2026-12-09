const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { PassThrough } = require('node:stream');

const app = require('../server');
const { SessionStore } = require('../services/sessionStore');
const { AppointmentStateMachine } = require('../services/appointmentStateMachine');
const {
  listAppointmentsFromSheets,
  getAppointmentByBookingId,
  updateAppointmentInSheets,
  SheetsServiceError,
} = require('../services/sheetsService');
const {
  verifyAdminCredentials,
  signAdminToken,
  verifyAdminToken,
} = require('../middleware/adminAuth');

function invokeExpressApp(method, reqPath, bodyObj = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = '127.0.0.1';
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = reqPath;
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

function getFutureIsoDate(daysAhead = 3) {
  const d = new Date(Date.now() + daysAhead * 86400000);
  return d.toISOString().slice(0, 10);
}

test('adminAuth verifies credentials, signs HMAC tokens, and rejects tampered tokens', () => {
  const prevUser = process.env.ADMIN_USERNAME;
  const prevPass = process.env.ADMIN_PASSWORD;
  const prevSecret = process.env.ADMIN_TOKEN_SECRET;
  process.env.ADMIN_USERNAME = 'clinicadmin';
  process.env.ADMIN_PASSWORD = 'StrongTestPassword!99';
  process.env.ADMIN_TOKEN_SECRET = 'test-signing-secret-123456';

  try {
    assert.equal(verifyAdminCredentials('clinicadmin', 'wrong').valid, false);
    assert.equal(verifyAdminCredentials('clinicadmin', 'StrongTestPassword!99').valid, true);

    const { token } = signAdminToken('clinicadmin');
    const verified = verifyAdminToken(token);
    assert.equal(verified.sub, 'clinicadmin');
    assert.equal(verified.role, 'clinic_staff');

    const tampered = `${token.slice(0, -3)}xxx`;
    assert.equal(verifyAdminToken(tampered), null);
  } finally {
    process.env.ADMIN_USERNAME = prevUser;
    process.env.ADMIN_PASSWORD = prevPass;
    process.env.ADMIN_TOKEN_SECRET = prevSecret;
  }
});

test('Admin routes protect /api/admin endpoints and validate login & reschedule inputs', async () => {
  const prevUser = process.env.ADMIN_USERNAME;
  const prevPass = process.env.ADMIN_PASSWORD;
  const prevSecret = process.env.ADMIN_TOKEN_SECRET;
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD = 'ClinicSecret#2026';
  process.env.ADMIN_TOKEN_SECRET = 'signing-secret-for-routes';

  try {
    // Unauthenticated access blocked
    const unauthList = await invokeExpressApp('GET', '/api/admin/appointments');
    assert.equal(unauthList.status, 401);

    const unauthPatch = await invokeExpressApp('PATCH', '/api/admin/appointments/MMH-1234ABCD/status', {
      status: 'Confirmed',
    });
    assert.equal(unauthPatch.status, 401);

    // Wrong password rejected
    const badLogin = await invokeExpressApp('POST', '/api/admin/login', {
      username: 'admin',
      password: 'wrong-password',
    });
    assert.equal(badLogin.status, 401);

    // Valid login succeeds
    const okLogin = await invokeExpressApp('POST', '/api/admin/login', {
      username: 'admin',
      password: 'ClinicSecret#2026',
    });
    assert.equal(okLogin.status, 200);
    assert.ok(okLogin.body.token);

    // Protected /api/admin/me succeeds with Bearer token
    const meRes = await invokeExpressApp('GET', '/api/admin/me', null, {
      authorization: `Bearer ${okLogin.body.token}`,
    });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.user.username, 'admin');

    // Root health check responds cleanly for Render/cloud health probes
    const rootRes = await invokeExpressApp('GET', '/', null, {
      origin: 'https://www.maameenahomeohall.online',
    });
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.body.status, 'ok');

    // Past reschedule date rejected
    const badResched = await invokeExpressApp(
      'PATCH',
      '/api/admin/appointments/MMH-1234ABCD/status',
      {
        status: 'Rescheduled',
        appointmentDate: '2020-01-01',
        preferredTime: '11:00 AM',
      },
      { authorization: `Bearer ${okLogin.body.token}` }
    );
    assert.equal(badResched.status, 400);
    assert.equal(badResched.body.code, 'INVALID_RESCHEDULE_DATE');
  } finally {
    process.env.ADMIN_USERNAME = prevUser;
    process.env.ADMIN_PASSWORD = prevPass;
    process.env.ADMIN_TOKEN_SECRET = prevSecret;
  }
});

test('sheetsService list, getByBookingId, updateStatus, and outdated script detection work cleanly', async () => {
  const prevUrl = process.env.GOOGLE_APPS_SCRIPT_URL;
  const prevSecret = process.env.GOOGLE_SHEETS_SHARED_SECRET;
  process.env.GOOGLE_APPS_SCRIPT_URL = 'https://script.google.com/macros/s/demo/exec';
  process.env.GOOGLE_SHEETS_SHARED_SECRET = 'test-secret';

  try {
    const listed = await listAppointmentsFromSheets(async (_url, opts) => {
      const body = JSON.parse(opts.body);
      assert.equal(body.action, 'list');
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            success: true,
            appointments: [
              {
                bookingId: 'MMH-1122AABB',
                bookingDate: '2026-12-06 10:00:00 IST',
                patientName: 'Ramesh Sharma',
                phoneNumber: '+919135363590',
                appointmentDate: '2026-12-10',
                preferredTime: '10:30 AM',
                status: 'Pending',
                source: 'Website AI Chatbot',
              },
            ],
          }),
      };
    });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].bookingId, 'MMH-1122AABB');

    const updated = await updateAppointmentInSheets(
      { bookingId: 'MMH-1122AABB', status: 'Confirmed' },
      async (_url, opts) => {
        const body = JSON.parse(opts.body);
        assert.equal(body.action, 'updateStatus');
        assert.equal(body.status, 'Confirmed');
        return {
          ok: true,
          text: async () =>
            JSON.stringify({
              success: true,
              appointment: {
                bookingId: 'MMH-1122AABB',
                patientName: 'Ramesh Sharma',
                phoneNumber: '+919135363590',
                appointmentDate: '2026-12-10',
                preferredTime: '10:30 AM',
                status: 'Confirmed',
                source: 'Website AI Chatbot',
              },
            }),
        };
      }
    );
    assert.equal(updated.status, 'Confirmed');

    const fetched = await getAppointmentByBookingId('MMH-1122AABB', async (_url, opts) => {
      const body = JSON.parse(opts.body);
      assert.equal(body.action, 'getByBookingId');
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            success: true,
            appointment: {
              bookingId: 'MMH-1122AABB',
              status: 'Rescheduled',
              appointmentDate: getFutureIsoDate(5),
              preferredTime: '05:00 PM',
            },
          }),
      };
    });
    assert.equal(fetched.status, 'Rescheduled');

    // Outdated Apps Script fallback detection
    await assert.rejects(
      () =>
        listAppointmentsFromSheets(async () => ({
          ok: true,
          text: async () =>
            JSON.stringify({ success: false, message: 'All appointment details are required' }),
        })),
      (err) => err instanceof SheetsServiceError && err.code === 'SHEETS_SCRIPT_OUTDATED'
    );
  } finally {
    process.env.GOOGLE_APPS_SCRIPT_URL = prevUrl;
    process.env.GOOGLE_SHEETS_SHARED_SECRET = prevSecret;
  }
});

test('Maya chatbot retrieves latest status from Google Sheets for Pending, Confirmed, Rejected, and Rescheduled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmh-status-'));
  const store = new SessionStore({ filePath: path.join(dir, 'sessions.json'), persistToDisk: true });

  const records = {
    'MMH-PEND0001': {
      bookingId: 'MMH-PEND0001',
      patientName: 'Aarav',
      appointmentDate: '2026-12-10',
      preferredTime: '10:00 AM',
      status: 'Pending',
    },
    'MMH-CONF0002': {
      bookingId: 'MMH-CONF0002',
      patientName: 'Sita',
      appointmentDate: '2026-12-11',
      preferredTime: '11:30 AM',
      status: 'Confirmed',
    },
    'MMH-REJT0003': {
      bookingId: 'MMH-REJT0003',
      patientName: 'Mohan',
      appointmentDate: '2026-12-12',
      preferredTime: '04:00 PM',
      status: 'Rejected',
    },
    'MMH-RSCH0004': {
      bookingId: 'MMH-RSCH0004',
      patientName: 'Priya',
      appointmentDate: '2026-12-15',
      preferredTime: '05:30 PM',
      status: 'Rescheduled',
    },
  };

  const machine = new AppointmentStateMachine({
    sessionStore: store,
    geminiCaller: async () => ({ reply: 'Hello!', intent: 'general' }),
    sheetsConfiguredCheck: () => true,
    bookingLookupCaller: async (bookingId) => {
      const rec = records[bookingId];
      if (!rec) {
        throw new SheetsServiceError('Not found', { status: 404, code: 'BOOKING_NOT_FOUND' });
      }
      return rec;
    },
  });

  const askPrompt = await machine.processMessage({ message: 'Can you check my appointment status?' });
  assert.match(askPrompt.reply, /Booking ID/i);

  const pendingRes = await machine.processMessage({
    sessionId: askPrompt.sessionId,
    message: 'Check status for MMH-PEND0001',
  });
  assert.match(pendingRes.reply, /awaiting confirmation from our clinic/i);

  const confirmedRes = await machine.processMessage({
    sessionId: askPrompt.sessionId,
    message: 'MMH-CONF0002',
  });
  assert.match(confirmedRes.reply, /appointment has been confirmed/i);

  const rejectedRes = await machine.processMessage({
    sessionId: askPrompt.sessionId,
    message: 'MMH-REJT0003',
  });
  assert.match(rejectedRes.reply, /could not confirm your requested appointment/i);

  const rescheduledRes = await machine.processMessage({
    sessionId: askPrompt.sessionId,
    message: 'MMH-RSCH0004',
  });
  assert.match(rescheduledRes.reply, /rescheduled to the updated date and time/i);
  assert.match(rescheduledRes.reply, /2026-12-15/);
  assert.match(rescheduledRes.reply, /05:30 PM/);

  const missingRes = await machine.processMessage({
    sessionId: askPrompt.sessionId,
    message: 'MMH-NOTFOUND9',
  });
  assert.match(missingRes.reply, /could not find an appointment/i);
});
