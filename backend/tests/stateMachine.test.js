const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SessionStore } = require('../services/sessionStore');
const {
  STATES,
  AppointmentStateMachine,
  classifyConsentResponse,
} = require('../services/appointmentStateMachine');
const { SheetsServiceError } = require('../services/sheetsService');
const { DuplicateGuard } = require('../middleware/security');

function createTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmh-sessions-'));
  const filePath = path.join(dir, 'sessions.json');
  return {
    dir,
    filePath,
    store: new SessionStore({ filePath, persistToDisk: true }),
  };
}

function getFutureIsoDate(daysAhead = 3) {
  const d = new Date(Date.now() + daysAhead * 86400000);
  return d.toISOString().slice(0, 10);
}

test('Scenario 1 & 2: Consent recognition accepts natural phrases, Hindi, and rejects unrelated or negative inputs', async () => {
  const positivePhrases = [
    'Yes, I consent.',
    'Yes',
    'I agree',
    'Sure',
    'Okay, proceed',
    'Haan',
    'Ji, main sahmat hoon',
  ];

  for (const phrase of positivePhrases) {
    assert.equal(classifyConsentResponse(phrase), 'yes', `Expected positive for: ${phrase}`);
  }

  for (const neg of ['No', "I don't agree", 'Nahi', 'Cancel']) {
    assert.equal(classifyConsentResponse(neg), 'no', `Expected negative for: ${neg}`);
  }

  for (const unrelated of ['banana', 'What are your clinic timings?', 'hello there']) {
    assert.equal(classifyConsentResponse(unrelated), 'unrelated', `Expected unrelated for: ${unrelated}`);
  }

  const { store } = createTempStore();
  const machine = new AppointmentStateMachine({
    sessionStore: store,
    geminiCaller: async () => ({ reply: 'We are open Mon-Sat 9 AM to 7 PM.', intent: 'start_booking' }),
    sheetsConfiguredCheck: () => true,
  });

  const start = await machine.processMessage({ sessionId: null, message: 'I want to book an appointment' });
  assert.equal(start.state, STATES.AWAITING_CONSENT);

  // Unrelated text should NOT advance or loop into consent=true
  const unrelatedRes = await machine.processMessage({ sessionId: start.sessionId, message: 'banana' });
  assert.equal(unrelatedRes.state, STATES.AWAITING_CONSENT);
  assert.equal(unrelatedRes.booking.consent, false);

  // "Yes, I consent." must advance immediately to AWAITING_NAME
  const consentRes = await machine.processMessage({ sessionId: start.sessionId, message: 'Yes, I consent.' });
  assert.equal(consentRes.state, STATES.AWAITING_NAME);
  assert.equal(consentRes.booking.consent, true);
  assert.doesNotMatch(consentRes.reply, /Please confirm with "Yes, I consent"/i);
});

test('Scenario 3: Patient completes appointment booking in Hindi', async () => {
  const { store } = createTempStore();
  let sheetsSubmissions = 0;
  const machine = new AppointmentStateMachine({
    sessionStore: store,
    geminiCaller: async () => ({ reply: 'नमस्ते!', intent: 'general' }),
    sheetsConfiguredCheck: () => true,
    sheetsCaller: async () => {
      sheetsSubmissions += 1;
      return { bookingId: 'MMH-20261204-HI01', bookingDate: '2026-12-04', status: 'Pending' };
    },
    duplicateGuard: new DuplicateGuard(60000),
  });

  const r1 = await machine.processMessage({ message: 'मुझे अपॉइंटमेंट बुक करना है' });
  assert.equal(r1.state, STATES.AWAITING_CONSENT);

  const r2 = await machine.processMessage({ sessionId: r1.sessionId, message: 'Ji, main sahmat hoon' });
  assert.equal(r2.state, STATES.AWAITING_NAME);

  const r3 = await machine.processMessage({ sessionId: r1.sessionId, message: 'रमेश शर्मा' });
  assert.equal(r3.state, STATES.AWAITING_PHONE);

  const r4 = await machine.processMessage({ sessionId: r1.sessionId, message: '9135363590' });
  assert.equal(r4.state, STATES.AWAITING_DATE);

  const r5 = await machine.processMessage({ sessionId: r1.sessionId, message: 'कल' });
  assert.equal(r5.state, STATES.AWAITING_TIME);

  const r6 = await machine.processMessage({ sessionId: r1.sessionId, message: '10:30 AM' });
  assert.equal(r6.state, STATES.AWAITING_FINAL_CONFIRMATION);
  assert.match(r6.reply, /Are these details correct\? Please reply Yes to submit or No to cancel\./);

  const r7 = await machine.processMessage({ sessionId: r1.sessionId, message: 'हाँ' });
  assert.equal(r7.state, STATES.COMPLETED);
  assert.equal(sheetsSubmissions, 1);
  assert.match(r7.reply, /MMH-20261204-HI01/);
});

test('Scenario 4: Patient provides all details one by one and confirms', async () => {
  const { store } = createTempStore();
  const futureDate = getFutureIsoDate(4);
  let submittedPayload = null;

  const machine = new AppointmentStateMachine({
    sessionStore: store,
    geminiCaller: async () => ({ reply: 'Sure, let us request an appointment.', intent: 'start_booking' }),
    sheetsConfiguredCheck: () => true,
    sheetsCaller: async (payload) => {
      submittedPayload = payload;
      return { bookingId: 'MMH-20261204-ABCD', status: 'Pending' };
    },
    duplicateGuard: new DuplicateGuard(60000),
  });

  const s1 = await machine.processMessage({ message: 'Book an appointment please' });
  assert.equal(s1.state, STATES.AWAITING_CONSENT);

  const s2 = await machine.processMessage({ sessionId: s1.sessionId, message: 'Yes' });
  assert.equal(s2.state, STATES.AWAITING_NAME);

  const s3 = await machine.processMessage({ sessionId: s1.sessionId, message: 'Sita Devi' });
  assert.equal(s3.state, STATES.AWAITING_PHONE);

  const s4 = await machine.processMessage({ sessionId: s1.sessionId, message: '9876543210' });
  assert.equal(s4.state, STATES.AWAITING_DATE);

  const s5 = await machine.processMessage({ sessionId: s1.sessionId, message: futureDate });
  assert.equal(s5.state, STATES.AWAITING_TIME);

  const s6 = await machine.processMessage({ sessionId: s1.sessionId, message: '4:00 PM' });
  assert.equal(s6.state, STATES.AWAITING_FINAL_CONFIRMATION);
  assert.match(s6.reply, /Patient Name: Sita Devi/);
  assert.match(s6.reply, /Phone Number: \+919876543210/);
  assert.match(s6.reply, new RegExp(`Appointment Date: ${futureDate}`));
  assert.match(s6.reply, /Preferred Time: 04:00 PM/);

  const s7 = await machine.processMessage({ sessionId: s1.sessionId, message: 'Yes' });
  assert.equal(s7.state, STATES.COMPLETED);
  assert.equal(submittedPayload.patientName, 'Sita Devi');
  assert.equal(submittedPayload.phoneNumber, '+919876543210');
  assert.match(s7.reply, /Your booking reference is: MMH-20261204-ABCD/);
});

test('Scenario 5 & 6: Multiple details in one message and phone number correction', async () => {
  const { store } = createTempStore();
  const futureDate = getFutureIsoDate(5);

  const machine = new AppointmentStateMachine({
    sessionStore: store,
    geminiCaller: async () => ({ reply: 'Sure.', intent: 'start_booking' }),
    sheetsConfiguredCheck: () => true,
    sheetsCaller: async () => ({ bookingId: 'MMH-20261204-MULTI', status: 'Pending' }),
    duplicateGuard: new DuplicateGuard(60000),
  });

  const s1 = await machine.processMessage({ message: 'I want to book an appointment' });
  await machine.processMessage({ sessionId: s1.sessionId, message: 'Okay, proceed' });

  // Provide all 4 details in one message
  const multi = await machine.processMessage({
    sessionId: s1.sessionId,
    message: `My name is Aarav Kumar, phone 9111222333, date ${futureDate}, time 11:30 AM`,
  });
  assert.equal(multi.state, STATES.AWAITING_FINAL_CONFIRMATION);
  assert.equal(multi.booking.patientName, 'Aarav Kumar');
  assert.equal(multi.booking.phoneNumber, '+919111222333');
  assert.equal(multi.booking.preferredDate, futureDate);
  assert.equal(multi.booking.preferredTime, '11:30 AM');

  // Patient corrects phone number
  const edited = await machine.processMessage({
    sessionId: s1.sessionId,
    message: 'Change my phone number to 9888777666',
  });
  assert.equal(edited.state, STATES.AWAITING_FINAL_CONFIRMATION);
  assert.equal(edited.booking.phoneNumber, '+919888777666');
  assert.equal(edited.booking.patientName, 'Aarav Kumar');
  assert.match(edited.reply, /\+919888777666/);
});

test('Scenario 7: Patient cancels the appointment and nothing is submitted', async () => {
  const { store } = createTempStore();
  let calledSheets = false;

  const machine = new AppointmentStateMachine({
    sessionStore: store,
    geminiCaller: async () => ({ reply: 'Sure.', intent: 'start_booking' }),
    sheetsConfiguredCheck: () => true,
    sheetsCaller: async () => {
      calledSheets = true;
      return { bookingId: 'SHOULD-NOT-HAPPEN' };
    },
  });

  const s1 = await machine.processMessage({ message: 'Book an appointment' });
  await machine.processMessage({ sessionId: s1.sessionId, message: 'Yes' });
  await machine.processMessage({ sessionId: s1.sessionId, message: 'Mohan Lal' });
  const cancelled = await machine.processMessage({ sessionId: s1.sessionId, message: 'Cancel' });

  assert.equal(cancelled.state, STATES.CANCELLED);
  assert.equal(calledSheets, false);
});

test('Scenario 8: Patient sends Yes multiple times (concurrent & sequential) -> only 1 Google Sheets submission', async () => {
  const { store } = createTempStore();
  const futureDate = getFutureIsoDate(3);
  let submitCount = 0;

  const machine = new AppointmentStateMachine({
    sessionStore: store,
    geminiCaller: async () => ({ reply: 'Sure.', intent: 'start_booking' }),
    sheetsConfiguredCheck: () => true,
    sheetsCaller: async () => {
      submitCount += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { bookingId: 'MMH-20261204-ONCE', status: 'Pending' };
    },
    duplicateGuard: new DuplicateGuard(60000),
  });

  const s1 = await machine.processMessage({ message: 'Book an appointment' });
  await machine.processMessage({ sessionId: s1.sessionId, message: 'Yes' });
  await machine.processMessage({
    sessionId: s1.sessionId,
    message: `Priya Kumari, 9998887776, ${futureDate}, 10:00 AM`,
  });

  // Fire two concurrent "Yes" messages and one sequential "Yes"
  const [resA, resB] = await Promise.all([
    machine.processMessage({ sessionId: s1.sessionId, message: 'Yes' }),
    machine.processMessage({ sessionId: s1.sessionId, message: 'Yes' }),
  ]);
  const resC = await machine.processMessage({ sessionId: s1.sessionId, message: 'Yes' });

  assert.equal(submitCount, 1);
  assert.equal(resA.state, STATES.COMPLETED);
  assert.equal(resB.state, STATES.COMPLETED);
  assert.equal(resC.state, STATES.COMPLETED);
  assert.match(resA.reply, /MMH-20261204-ONCE/);
  assert.match(resB.reply, /MMH-20261204-ONCE/);
  assert.match(resC.reply, /MMH-20261204-ONCE/);
});

test('Scenario 9: Patient refreshes browser -> persistent SessionStore restores state and collected details', async () => {
  const { filePath, store } = createTempStore();
  const machine1 = new AppointmentStateMachine({
    sessionStore: store,
    geminiCaller: async () => ({ reply: 'Sure.', intent: 'start_booking' }),
    sheetsConfiguredCheck: () => true,
  });

  const s1 = await machine1.processMessage({ message: 'Book an appointment' });
  await machine1.processMessage({ sessionId: s1.sessionId, message: 'I agree' });
  await machine1.processMessage({ sessionId: s1.sessionId, message: 'Anita Singh' });

  // Simulate server/browser reload reading from persisted session store
  const reloadedStore = new SessionStore({ filePath, persistToDisk: true });
  const restored = await reloadedStore.getSession(s1.sessionId);
  assert.ok(restored);
  assert.equal(restored.state, STATES.AWAITING_PHONE);
  assert.equal(restored.consent, true);
  assert.equal(restored.patientName, 'Anita Singh');

  const machine2 = new AppointmentStateMachine({
    sessionStore: reloadedStore,
    geminiCaller: async () => ({ reply: 'Hi', intent: 'general' }),
    sheetsConfiguredCheck: () => true,
  });

  const next = await machine2.processMessage({ sessionId: s1.sessionId, message: '9876501234' });
  assert.equal(next.state, STATES.AWAITING_DATE);
  assert.equal(next.booking.patientName, 'Anita Singh');
  assert.equal(next.booking.phoneNumber, '+919876501234');
});

test('Scenario 10: Google Sheets failure never claims success or returns fake booking ID, and allows retry', async () => {
  const { store } = createTempStore();
  const futureDate = getFutureIsoDate(2);
  let attempt = 0;

  const machine = new AppointmentStateMachine({
    sessionStore: store,
    geminiCaller: async () => ({ reply: 'Sure.', intent: 'start_booking' }),
    sheetsConfiguredCheck: () => true,
    sheetsCaller: async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new SheetsServiceError('Google Sheets temporarily unreachable.', {
          status: 503,
          code: 'SHEETS_UNREACHABLE',
        });
      }
      return { bookingId: 'MMH-20261204-RTRY', status: 'Pending' };
    },
    duplicateGuard: new DuplicateGuard(60000),
  });

  const s1 = await machine.processMessage({ message: 'Book an appointment' });
  await machine.processMessage({ sessionId: s1.sessionId, message: 'Yes' });
  await machine.processMessage({
    sessionId: s1.sessionId,
    message: `Suresh Kumar, 9777666555, ${futureDate}, 12:00 PM`,
  });

  const failed = await machine.processMessage({ sessionId: s1.sessionId, message: 'Yes' });
  assert.equal(failed.state, STATES.AWAITING_FINAL_CONFIRMATION);
  assert.equal(failed.variant, 'error');
  assert.equal(failed.booking.bookingId, '');
  assert.doesNotMatch(failed.reply, /submitted successfully/i);

  const retried = await machine.processMessage({ sessionId: s1.sessionId, message: 'Yes' });
  assert.equal(retried.state, STATES.COMPLETED);
  assert.equal(retried.variant, 'success');
  assert.match(retried.reply, /MMH-20261204-RTRY/);
});

test('Scenario 11: Two different patients book simultaneously with complete session isolation', async () => {
  const { store } = createTempStore();
  const dateA = getFutureIsoDate(2);
  const dateB = getFutureIsoDate(4);

  const machine = new AppointmentStateMachine({
    sessionStore: store,
    geminiCaller: async () => ({ reply: 'Sure.', intent: 'start_booking' }),
    sheetsConfiguredCheck: () => true,
    sheetsCaller: async ({ patientName }) => ({
      bookingId: patientName.startsWith('Patient One') ? 'MMH-P1' : 'MMH-P2',
      status: 'Pending',
    }),
    duplicateGuard: new DuplicateGuard(60000),
  });

  const [p1Start, p2Start] = await Promise.all([
    machine.processMessage({ message: 'Book an appointment' }),
    machine.processMessage({ message: 'Book an appointment' }),
  ]);

  assert.notEqual(p1Start.sessionId, p2Start.sessionId);

  await Promise.all([
    machine.processMessage({ sessionId: p1Start.sessionId, message: 'Yes, I consent' }),
    machine.processMessage({ sessionId: p2Start.sessionId, message: 'Haan' }),
  ]);

  await Promise.all([
    machine.processMessage({ sessionId: p1Start.sessionId, message: `Patient One, 9000011111, ${dateA}, 10:00 AM` }),
    machine.processMessage({ sessionId: p2Start.sessionId, message: `Patient Two, 9000022222, ${dateB}, 05:00 PM` }),
  ]);

  const [p1Done, p2Done] = await Promise.all([
    machine.processMessage({ sessionId: p1Start.sessionId, message: 'Yes' }),
    machine.processMessage({ sessionId: p2Start.sessionId, message: 'Yes' }),
  ]);

  assert.equal(p1Done.booking.patientName, 'Patient One');
  assert.equal(p1Done.booking.phoneNumber, '+919000011111');
  assert.equal(p1Done.booking.bookingId, 'MMH-P1');

  assert.equal(p2Done.booking.patientName, 'Patient Two');
  assert.equal(p2Done.booking.phoneNumber, '+919000022222');
  assert.equal(p2Done.booking.bookingId, 'MMH-P2');
});
