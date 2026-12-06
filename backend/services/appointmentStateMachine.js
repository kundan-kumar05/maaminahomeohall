const crypto = require('crypto');
const { generateClinicReply, GeminiServiceError } = require('./geminiService');
const {
  submitAppointmentToSheets,
  getAppointmentByBookingId,
  SheetsServiceError,
  isSheetsConfigured,
} = require('./sheetsService');
const { DuplicateGuard } = require('../middleware/security');

const STATES = Object.freeze({
  IDLE: 'IDLE',
  AWAITING_CONSENT: 'AWAITING_CONSENT',
  AWAITING_NAME: 'AWAITING_NAME',
  AWAITING_PHONE: 'AWAITING_PHONE',
  AWAITING_DATE: 'AWAITING_DATE',
  AWAITING_TIME: 'AWAITING_TIME',
  AWAITING_FINAL_CONFIRMATION: 'AWAITING_FINAL_CONFIRMATION',
  SUBMITTING_APPOINTMENT: 'SUBMITTING_APPOINTMENT',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
});

const ACTIVE_BOOKING_STATES = new Set([
  STATES.AWAITING_CONSENT,
  STATES.AWAITING_NAME,
  STATES.AWAITING_PHONE,
  STATES.AWAITING_DATE,
  STATES.AWAITING_TIME,
  STATES.AWAITING_FINAL_CONFIRMATION,
  STATES.SUBMITTING_APPOINTMENT,
]);

const MONTH_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function getIstDateParts(offsetDays = 0) {
  const target = new Date(Date.now() + offsetDays * 86400000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(target);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    iso: `${map.year}-${map.month}-${map.day}`,
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
  };
}

function isSundayIso(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return false;
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(y, m - 1, d).getDay() === 0;
}

function detectLanguage(text, prevLang = 'en') {
  if (/[\u0900-\u097F]/.test(text)) return 'hi';
  if (
    /\b(mujhe|mera|meri|naam|chahiye|karna|hain|hai|sahmat|haan|nahi|kal|aaj|samay|tarikh|kahan|kab|kaise|batao|baje|subah|shaam|sham|apna|kripaya|dhanyawad)\b/i.test(
      text
    )
  ) {
    return 'hi';
  }
  if (/^[a-zA-Z0-9\s.,?!'"+:/-]+$/.test(text) && /\b(the|is|are|what|where|when|how|my|want|book|yes|no|please|name|phone|date|time|timing|clinic|thank)\b/i.test(text)) {
    return 'en';
  }
  return prevLang || 'en';
}

function normalizePhrase(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[.,!?;:।]+$/g, '')
    .replace(/\s+/g, ' ');
}

function classifyConsentResponse(text) {
  const norm = normalizePhrase(text);
  if (!norm) return 'unrelated';

  const negativeExact = new Set([
    'no', 'nope', 'nah', 'no thanks', 'no thank you', 'not now',
    "i don't agree", 'i do not agree', "don't agree", 'do not agree',
    'disagree', 'decline', 'refuse', 'cancel', 'stop', 'nevermind', 'never mind',
    'nahi', 'nahin', 'na', 'main sahmat nahi hoon', 'mai sahmat nahi hoon',
    'sahmat nahi', 'band karo', 'radd karo',
    'नहीं', 'मैं सहमत नहीं हूँ', 'सहमत नहीं', 'रद्द', 'मना',
  ]);
  if (negativeExact.has(norm)) return 'no';
  if (/\b(don'?t|do not)\s+(agree|consent)\b|\b(not\s+consent|not\s+agree|cancel|nahi|nahin)\b|नहीं/i.test(norm)) {
    return 'no';
  }

  const positiveExact = new Set([
    'yes', 'y', 'yeah', 'yep', 'yup', 'sure', 'ok', 'okay',
    'yes i consent', 'yes, i consent', 'i consent', 'consent',
    'i agree', 'yes i agree', 'yes, i agree', 'agreed', 'agree',
    'ok proceed', 'okay proceed', 'okay, proceed', 'ok, proceed',
    'proceed', 'please proceed', 'go ahead', 'continue', 'accept', 'i accept',
    'confirm', 'yes confirm', 'yes submit', 'submit', 'yes please', 'haan please',
    'ha', 'haan', 'haa', 'ji', 'haan ji', 'ji haan', 'haanji',
    'ji main sahmat hoon', 'ji, main sahmat hoon', 'main sahmat hoon', 'mai sahmat hoon',
    'ji mai sahmat hoon', 'sahmat', 'sahmat hoon', 'theek hai', 'thik hai',
    'हाँ', 'हां', 'जी', 'जी हाँ', 'जी हां', 'मैं सहमत हूँ', 'जी मैं सहमत हूँ', 'सहमत', 'सहमत हूँ', 'सहमति', 'ठीक है',
  ]);
  if (positiveExact.has(norm)) return 'yes';

  // Match affirmative openers like "Yes, my name is ..." or "Haan ji, ..."
  if (
    /^(yes|yeah|yep|sure|ok|okay|i consent|i agree|haan|ha|ji|हाँ|जी|मैं सहमत हूँ)(?:\s*,\s*|\s+)(?!.*\b(no|not|don't|do not|never|cancel|nahi|nahin)\b)/i.test(
      norm
    )
  ) {
    // Exclude unrelated questions like "ok what are your timings?"
    if (/\b(what|where|when|how|which|who|timing|timings|location|address|services|fee|fees)\b|\?/i.test(norm)) {
      return 'unrelated';
    }
    return 'yes';
  }

  return 'unrelated';
}

function isCancelIntent(text) {
  const norm = normalizePhrase(text);
  return /^(cancel|stop|exit|quit|nevermind|never mind|cancel appointment|cancel booking|band karo|radd karo|रद्द करो|बंद करो)$/i.test(
    norm
  );
}

function hasBookingStartIntent(text) {
  const lower = String(text || '').trim().toLowerCase();
  if (!lower) return false;
  if (/^(how|what|where|when|why|can i know)\b/i.test(lower) && !/\b(book|schedule)\s+(an?\s+)?appointment\s+(now|for|today|tomorrow)\b/i.test(lower)) {
    return false;
  }
  if (/अपॉइंटमेंट|डॉक्टर से मिलना|इलाज के लिए मिलना/i.test(text) && !/कैसे|कहाँ|कब/.test(text)) {
    return true;
  }
  return /\b(book|schedule|make|request|take|fix)\s+(an?\s+)?appointment\b|\bappointment\s+(book|lena|chahiye|karna|karwana)\b|\bi\s+want\s+to\s+book\b|\bdoctor\s+se\s+milna\b/i.test(
    lower
  );
}

function isLikelyClinicQuestion(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (s.includes('?')) return true;
  return /\b(timing|timings|hours|open|close|location|address|where|services|treatments|doctor|doctors|fees|fee|cost|charge|contact|email|website|kahan|kab|samay|doctor kaun)\b/i.test(
    s
  );
}

function validateAndNormalizePhone(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) {
    return { valid: false };
  }
  // If 11 digits starting with 0 (e.g. 09135363590), strip leading 0
  let normalizedDigits = digits;
  if (digits.length === 11 && digits.startsWith('0')) {
    normalizedDigits = digits.slice(1);
  }
  if (normalizedDigits.length < 10 || normalizedDigits.length > 15) {
    return { valid: false };
  }
  const phoneNumber = normalizedDigits.length === 10 ? `+91${normalizedDigits}` : `+${normalizedDigits}`;
  return { valid: true, phoneNumber, phoneDigits: normalizedDigits };
}

function validateAndNormalizeDate(isoCandidate) {
  if (!isoCandidate || !/^\d{4}-\d{2}-\d{2}$/.test(isoCandidate)) {
    return { valid: false, reason: 'format' };
  }
  const [y, m, d] = isoCandidate.split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== y ||
    parsed.getUTCMonth() !== m - 1 ||
    parsed.getUTCDate() !== d
  ) {
    return { valid: false, reason: 'invalid_calendar' };
  }

  const today = getIstDateParts(0);
  if (isoCandidate < today.iso) {
    return { valid: false, reason: 'past' };
  }
  const todayUtc = Date.UTC(today.year, today.month - 1, today.day);
  const diffDays = (parsed.getTime() - todayUtc) / 86400000;
  if (diffDays > 90) {
    return { valid: false, reason: 'too_far' };
  }

  return { valid: true, preferredDate: isoCandidate };
}

function extractPhoneCandidate(text) {
  // Match formatted phone numbers (10-15 digits, optionally prefixed with +91 or 0)
  const matches = String(text || '').match(/(?:\+?\d[\d\s-]{8,17}\d)/g);
  if (!matches) return null;

  for (const m of matches) {
    // Skip date patterns like 2026-12-05 or 05-12-2026
    if (/^\d{4}-\d{2}-\d{2}$/.test(m.trim()) || /^\d{1,2}[/-]\d{1,2}[/-]\d{4}$/.test(m.trim())) {
      continue;
    }
    const result = validateAndNormalizePhone(m);
    if (result.valid) {
      return { rawMatch: m.trim(), ...result };
    }
  }
  return null;
}

function extractDateCandidate(text) {
  const s = String(text || '');
  const lower = s.toLowerCase();

  // YYYY-MM-DD
  const isoMatch = s.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (isoMatch) {
    return { rawMatch: isoMatch[0], iso: isoMatch[1], ...validateAndNormalizeDate(isoMatch[1]) };
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = s.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/);
  if (dmyMatch) {
    const iso = `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`;
    return { rawMatch: dmyMatch[0], iso, ...validateAndNormalizeDate(iso) };
  }

  // "10 Dec 2026" or "10 Dec"
  const dayMonthMatch = lower.match(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+(\d{4}))?\b/i
  );
  if (dayMonthMatch) {
    const today = getIstDateParts(0);
    const day = Number(dayMonthMatch[1]);
    const month = MONTH_MAP[dayMonthMatch[2].toLowerCase()];
    let year = dayMonthMatch[3] ? Number(dayMonthMatch[3]) : today.year;
    let iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (!dayMonthMatch[3] && iso < today.iso) {
      year += 1;
      iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return { rawMatch: dayMonthMatch[0], iso, ...validateAndNormalizeDate(iso) };
  }

  // "Dec 10, 2026" or "December 10"
  const monthDayMatch = lower.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/i
  );
  if (monthDayMatch) {
    const today = getIstDateParts(0);
    const month = MONTH_MAP[monthDayMatch[1].toLowerCase()];
    const day = Number(monthDayMatch[2]);
    let year = monthDayMatch[3] ? Number(monthDayMatch[3]) : today.year;
    let iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (!monthDayMatch[3] && iso < today.iso) {
      year += 1;
      iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return { rawMatch: monthDayMatch[0], iso, ...validateAndNormalizeDate(iso) };
  }

  // Relative words
  if (/\b(today|aaj)\b|आज/i.test(s)) {
    const iso = getIstDateParts(0).iso;
    return { rawMatch: s.match(/\b(today|aaj)\b|आज/i)[0], iso, ...validateAndNormalizeDate(iso) };
  }
  if (/\b(tomorrow|kal)\b|कल/i.test(s)) {
    const iso = getIstDateParts(1).iso;
    return { rawMatch: s.match(/\b(tomorrow|kal)\b|कल/i)[0], iso, ...validateAndNormalizeDate(iso) };
  }
  const afterDaysMatch = lower.match(/\bafter\s+(\d{1,2})\s+days?\b|\bin\s+(\d{1,2})\s+days?\b/);
  if (afterDaysMatch) {
    const offset = Number(afterDaysMatch[1] || afterDaysMatch[2]);
    const iso = getIstDateParts(offset).iso;
    return { rawMatch: afterDaysMatch[0], iso, ...validateAndNormalizeDate(iso) };
  }

  return null;
}

function extractTimeCandidate(text) {
  const s = String(text || '');

  // Explicit 12h time e.g. 10:30 AM, 4 pm, 4:00 p.m.
  const amPmMatch = s.match(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm|a\.m\.|p\.m\.)\b/i);
  if (amPmMatch) {
    const hour = amPmMatch[1].padStart(2, '0');
    const min = amPmMatch[2] || '00';
    const meridiem = amPmMatch[3].replace(/\./g, '').toUpperCase();
    return { rawMatch: amPmMatch[0], preferredTime: `${hour}:${min} ${meridiem}` };
  }

  // 24h time e.g. 16:30 or 09:30
  const twentyFourMatch = s.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (twentyFourMatch) {
    const h = Number(twentyFourMatch[1]);
    const m = twentyFourMatch[2];
    const meridiem = h >= 12 ? 'PM' : 'AM';
    const h12 = String(h % 12 === 0 ? 12 : h % 12).padStart(2, '0');
    return { rawMatch: twentyFourMatch[0], preferredTime: `${h12}:${m} ${meridiem}` };
  }

  // Hindi "subah 10 baje" / "sham 5 baje"
  const bajeMatch = s.match(/(?:\b(subah|dopahar|sham|shaam)\s+)?\b(1[0-2]|0?[1-9])\s*baje\b/i);
  if (bajeMatch) {
    const period = (bajeMatch[1] || '').toLowerCase();
    const hourNum = Number(bajeMatch[2]);
    const meridiem =
      period === 'subah' || (period === '' && hourNum >= 8 && hourNum <= 11) ? 'AM' : 'PM';
    return {
      rawMatch: bajeMatch[0],
      preferredTime: `${String(hourNum).padStart(2, '0')}:00 ${meridiem}`,
    };
  }

  // General slot words
  if (/\b(morning|subah)\b|सुबह/i.test(s)) {
    return { rawMatch: s.match(/\b(morning|subah)\b|सुबह/i)[0], preferredTime: 'Morning (10:00 AM)' };
  }
  if (/\b(afternoon|dopahar)\b|दोपहर/i.test(s)) {
    return { rawMatch: s.match(/\b(afternoon|dopahar)\b|दोपहर/i)[0], preferredTime: 'Afternoon (12:30 PM)' };
  }
  if (/\b(evening|sham|shaam)\b|शाम/i.test(s)) {
    return { rawMatch: s.match(/\b(evening|sham|shaam)\b|शाम/i)[0], preferredTime: 'Evening (05:00 PM)' };
  }

  return null;
}

function cleanNameValue(raw) {
  return String(raw || '')
    .replace(/\b(and|phone|mobile|number|contact|date|time|preferred|appointment|is|hai|mera|naam|name)\b/gi, ' ')
    .replace(/[.,;:!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isValidPatientName(name) {
  if (!name || name.length < 2 || name.length > 80) return false;
  if (/\d/.test(name)) return false;
  if (isLikelyClinicQuestion(name)) return false;
  if (isCancelIntent(name)) return false;
  const lower = name.toLowerCase();
  if (classifyConsentResponse(name) !== 'unrelated') {
    return false;
  }
  if (
    [
      'yes', 'no', 'ok', 'okay', 'hi', 'hello', 'hey', 'haan', 'nahi', 'confirm', 'submit',
      'my', 'me', 'mine', 'your', 'this', 'that', 'the', 'name', 'phone', 'mobile', 'number',
      'date', 'time', 'please', 'book', 'appointment', 'consent', 'agree', 'proceed',
      'i consent', 'i agree', 'okay proceed', 'main sahmat hoon',
    ].includes(lower)
  ) {
    return false;
  }
  return /^[\p{L}\p{M}\s.'-]+$/u.test(name);
}

function extractNameCandidate(text, state, extractedTokens = []) {
  const s = String(text || '');

  // Explicit intro pattern
  const explicitMatch = s.match(
    /(?:my name is|patient name is|name is|patient is|i am|this is|mera naam|naam)\s*[:\-]?\s*([^,\n\d]+?)(?=\s*(?:,|phone|mobile|number|contact|date|time|on|at|for|tomorrow|today|kal|aaj|\d|$))/i
  );
  if (explicitMatch) {
    const candidate = explicitMatch[1].replace(/\b(hai|hain)\b$/i, '').trim();
    if (isValidPatientName(candidate)) {
      return candidate;
    }
  }

  // Strip already extracted phone/date/time tokens and field labels like "my phone is"
  let remainder = s
    .replace(/\b(?:my\s+)?(?:phone|mobile|contact|number|date|time)\s*(?:is|no\.?)?\s*[:\-]?/gi, ' ');
  for (const token of extractedTokens) {
    if (token) {
      remainder = remainder.replace(token, ' ');
    }
  }

  // Strip leading consent words if someone said "Yes, my name is..." or "Ramesh Kumar, 9876543210"
  remainder = remainder.replace(/^(yes|yeah|ok|okay|sure|haan|ha|ji)[,\s]+/i, '');

  // If in AWAITING_NAME or multi-detail message contains comma-separated leading name
  if (state === STATES.AWAITING_NAME || extractedTokens.length >= 1) {
    // Take first segment before comma if comma-separated
    const firstPart = remainder.split(',')[0];
    const cleaned = cleanNameValue(firstPart);
    if (isValidPatientName(cleaned)) {
      return cleaned;
    }
  }

  return null;
}

function extractBookingFields(text, state) {
  const phone = extractPhoneCandidate(text);
  const date = extractDateCandidate(text);
  const time = extractTimeCandidate(text);
  const tokens = [phone?.rawMatch, date?.rawMatch, time?.rawMatch].filter(Boolean);
  const name = extractNameCandidate(text, state, tokens);

  return {
    patientName: name,
    phone,
    date,
    time,
  };
}

function detectFieldEdit(text) {
  const s = String(text || '').trim();
  const hasEditVerb =
    /\b(change|update|edit|correct|modify|replace|wrong|badal|badalna|galat)\b/i.test(s) ||
    /^(phone|mobile|number|name|date|time)\s*[:\-]/i.test(s);

  if (!hasEditVerb) return null;

  if (/\b(edit\s+details|change\s+details|update\s+details|start\s+over)\b/i.test(s)) {
    return { field: 'all' };
  }
  if (/\b(phone|mobile|number|contact|नंबर|फोन|मोबाइल)\b/i.test(s)) {
    return { field: 'phone' };
  }
  if (/\b(name|naam|नाम)\b/i.test(s)) {
    return { field: 'name' };
  }
  if (/\b(date|tarikh|तारीख|दिन)\b/i.test(s)) {
    return { field: 'date' };
  }
  if (/\b(time|slot|samay|समय)\b/i.test(s)) {
    return { field: 'time' };
  }
  return null;
}

function getNextMissingState(session) {
  if (!session.consent) return STATES.AWAITING_CONSENT;
  if (!session.patientName) return STATES.AWAITING_NAME;
  if (!session.phoneNumber) return STATES.AWAITING_PHONE;
  if (!session.preferredDate) return STATES.AWAITING_DATE;
  if (!session.preferredTime) return STATES.AWAITING_TIME;
  return STATES.AWAITING_FINAL_CONFIRMATION;
}

function buildPromptForState(state, session) {
  const isHi = session.language === 'hi';

  switch (state) {
    case STATES.AWAITING_CONSENT:
      return isHi
        ? 'आगे बढ़ने से पहले मुझे आपकी सहमति चाहिए: मैं आपका नाम, संपर्क नंबर, और अपॉइंटमेंट की पसंदीदा तारीख व समय केवल इसलिए ले रही हूँ ताकि Maa Meena Homeo Hall की टीम आपसे संपर्क कर के अपॉइंटमेंट कन्फर्म कर सके।\n\nक्या आप ये विवरण साझा करने की सहमति देते हैं? (कृपया "Yes" या "Haan" लिखें, या रद्द करने के लिए "No" लिखें।)'
        : 'Before we begin, I need your consent: I will collect your name, phone number, and preferred appointment date and time solely so Maa Meena Homeo Hall can contact you to confirm your appointment request.\n\nDo you give your consent to share these details?';

    case STATES.AWAITING_NAME:
      return isHi
        ? 'सहमति के लिए धन्यवाद! कृपया मरीज़ का पूरा नाम बताएं।'
        : "Thank you! What is the patient's full name?";

    case STATES.AWAITING_PHONE:
      return isHi
        ? `धन्यवाद, ${session.patientName}। कृपया अपना 10 अंकों का मोबाइल / WhatsApp नंबर बताएं ताकि क्लिनिक आपसे संपर्क कर सके।`
        : `Thank you, ${session.patientName}. Please share your 10-digit phone number so our clinic can contact you.`;

    case STATES.AWAITING_DATE:
      return isHi
        ? 'आप किस तारीख को अपॉइंटमेंट लेना चाहते हैं? (जैसे YYYY-MM-DD, Today, या Tomorrow)'
        : 'Which appointment date would you prefer? You can pick a date below or type it (e.g., YYYY-MM-DD, Today, or Tomorrow).';

    case STATES.AWAITING_TIME: {
      const hoursNote = isSundayIso(session.preferredDate)
        ? ' (Sunday hours: 10:00 AM – 2:00 PM)'
        : ' (Mon–Sat hours: 9:00 AM – 7:00 PM)';
      return isHi
        ? `ठीक है (${session.preferredDate})। कृपया अपना पसंदीदा समय चुनें या लिखें।${hoursNote}`
        : `Got it (${session.preferredDate}). What preferred time works best for you?${hoursNote}`;
    }

    case STATES.AWAITING_FINAL_CONFIRMATION:
      return (
        `Patient Name: ${session.patientName}\n` +
        `Phone Number: ${session.phoneNumber}\n` +
        `Appointment Date: ${session.preferredDate}\n` +
        `Preferred Time: ${session.preferredTime}\n\n` +
        `Are these details correct? Please reply Yes to submit or No to cancel.`
      );

    default:
      return 'How may I help you today?';
  }
}

function resetBookingFields(session) {
  session.consent = false;
  session.patientName = '';
  session.phoneNumber = '';
  session.phoneDigits = '';
  session.preferredDate = '';
  session.preferredTime = '';
  session.bookingId = '';
  session.idempotencyKey = '';
}

function buildPublicBookingSnapshot(session) {
  return {
    consent: Boolean(session.consent),
    patientName: session.patientName || '',
    phoneNumber: session.phoneNumber || '',
    preferredDate: session.preferredDate || '',
    preferredTime: session.preferredTime || '',
    bookingId: session.bookingId || '',
  };
}

class AppointmentStateMachine {
  constructor({
    sessionStore,
    geminiCaller = generateClinicReply,
    sheetsCaller = submitAppointmentToSheets,
    bookingLookupCaller = getAppointmentByBookingId,
    sheetsConfiguredCheck = isSheetsConfigured,
    duplicateGuard = new DuplicateGuard(15 * 60 * 1000),
  }) {
    this.sessionStore = sessionStore;
    this.geminiCaller = geminiCaller;
    this.sheetsCaller = sheetsCaller;
    this.bookingLookupCaller = bookingLookupCaller;
    this.sheetsConfiguredCheck = sheetsConfiguredCheck;
    this.duplicateGuard = duplicateGuard;
  }

  extractBookingIdReference(text) {
    const match = String(text || '').match(/\b(MMH-[A-Z0-9-]{4,24})\b/i);
    return match ? match[1].toUpperCase() : null;
  }

  isStatusLookupIntent(text) {
    const s = String(text || '').trim().toLowerCase();
    return /\b(status|update|track|check)\b.*\b(appointment|booking|request|ref|reference|id)\b|\b(appointment|booking)\s+(status|update)\b/i.test(
      s
    );
  }

  formatBookingStatusReply(appt, isHi = false) {
    const details =
      `\n\nBooking ID: ${appt.bookingId}` +
      (appt.patientName ? `\nPatient Name: ${appt.patientName}` : '') +
      (appt.appointmentDate ? `\nAppointment Date: ${appt.appointmentDate}` : '') +
      (appt.preferredTime ? `\nPreferred Time: ${appt.preferredTime}` : '') +
      `\nStatus: ${appt.status}`;

    switch (appt.status) {
      case 'Confirmed':
        return (
          (isHi
            ? 'आपकी अपॉइंटमेंट कन्फर्म हो चुकी है। (Your appointment has been confirmed.)'
            : 'Your appointment has been confirmed.') + details
        );
      case 'Rejected':
        return (
          (isHi
            ? 'हमारा क्लिनिक आपकी अनुरोधित अपॉइंटमेंट की पुष्टि नहीं कर सका। कृपया हमसे +91 9135363590 पर संपर्क करें। (Our clinic could not confirm your requested appointment. Please contact us.)'
            : 'Our clinic could not confirm your requested appointment. Please contact us at +91 9135363590.') +
          details
        );
      case 'Rescheduled':
        return (
          (isHi
            ? `आपकी अपॉइंटमेंट नई तारीख (${appt.appointmentDate}) और समय (${appt.preferredTime}) पर पुनर्निर्धारित (Reschedule) की गई है। (Your appointment has been rescheduled to the updated date and time.)`
            : `Your appointment has been rescheduled to the updated date and time (${appt.appointmentDate} at ${appt.preferredTime}).`) +
          details
        );
      case 'Pending':
      default:
        return (
          (isHi
            ? 'आपका अपॉइंटमेंट अनुरोध क्लिनिक की पुष्टि की प्रतीक्षा में है। (Your appointment request is awaiting confirmation from our clinic.)'
            : 'Your appointment request is awaiting confirmation from our clinic.') + details
        );
    }
  }

  recordTurn(session, userText, replyText, variant = null) {
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    session.history = session.history || [];
    session.history.push({ role: 'user', text: userText, variant: null, timestamp: time });
    session.history.push({ role: 'model', text: replyText, variant, timestamp: time });
  }

  applyExtractedFields(session, extracted) {
    const errors = [];
    if (extracted.patientName && !session.patientName) {
      session.patientName = extracted.patientName;
    }
    if (extracted.phone) {
      if (extracted.phone.valid && !session.phoneNumber) {
        session.phoneNumber = extracted.phone.phoneNumber;
        session.phoneDigits = extracted.phone.phoneDigits;
      }
    }
    if (extracted.date) {
      if (extracted.date.valid && !session.preferredDate) {
        session.preferredDate = extracted.date.preferredDate;
      } else if (!extracted.date.valid && !session.preferredDate) {
        errors.push(
          extracted.date.reason === 'past'
            ? 'Appointment date cannot be in the past.'
            : 'Please provide a valid appointment date within the next 90 days.'
        );
      }
    }
    if (extracted.time && !session.preferredTime) {
      session.preferredTime = extracted.time.preferredTime;
    }
    return errors;
  }

  async answerClinicQuestionWithoutLosingState(session, message) {
    try {
      const aiRes = await this.geminiCaller({
        message,
        history: (session.history || []).slice(-12),
      });
      const prompt = buildPromptForState(session.state, session);
      return `${aiRes.reply}\n\n${prompt}`;
    } catch {
      const prompt = buildPromptForState(session.state, session);
      return prompt;
    }
  }

  async handleFieldCorrection(session, editReq, message) {
    if (editReq.field === 'all') {
      session.patientName = '';
      session.phoneNumber = '';
      session.phoneDigits = '';
      session.preferredDate = '';
      session.preferredTime = '';
      session.idempotencyKey = '';
      session.state = STATES.AWAITING_NAME;
      return session.language === 'hi'
        ? 'ठीक है, आइए विवरण दोबारा दर्ज करते हैं। कृपया मरीज़ का पूरा नाम बताएं।'
        : "Sure, let's update your details. What is the patient's full name?";
    }

    const extracted = extractBookingFields(message, session.state);

    if (editReq.field === 'phone') {
      if (extracted.phone?.valid) {
        session.phoneNumber = extracted.phone.phoneNumber;
        session.phoneDigits = extracted.phone.phoneDigits;
        session.idempotencyKey = crypto.randomUUID();
        session.state = getNextMissingState(session);
        return `Updated Phone Number to ${session.phoneNumber}.\n\n${buildPromptForState(session.state, session)}`;
      }
      session.phoneNumber = '';
      session.phoneDigits = '';
      session.idempotencyKey = '';
      session.state = STATES.AWAITING_PHONE;
      return 'Sure — please enter the updated 10-digit phone number.';
    }

    if (editReq.field === 'name') {
      const candidate = message
        .replace(/^(?:change|update|edit|correct)\s+(?:my\s+)?(?:patient\s+)?name\s*(?:to|as)?\s*/i, '')
        .trim();
      if (isValidPatientName(candidate)) {
        session.patientName = candidate;
        session.idempotencyKey = crypto.randomUUID();
        session.state = getNextMissingState(session);
        return `Updated Patient Name to ${session.patientName}.\n\n${buildPromptForState(session.state, session)}`;
      }
      session.patientName = '';
      session.idempotencyKey = '';
      session.state = STATES.AWAITING_NAME;
      return "Sure — please enter the updated patient's full name.";
    }

    if (editReq.field === 'date') {
      if (extracted.date?.valid) {
        session.preferredDate = extracted.date.preferredDate;
        session.idempotencyKey = crypto.randomUUID();
        session.state = getNextMissingState(session);
        return `Updated Appointment Date to ${session.preferredDate}.\n\n${buildPromptForState(session.state, session)}`;
      }
      session.preferredDate = '';
      session.idempotencyKey = '';
      session.state = STATES.AWAITING_DATE;
      return 'Sure — please enter or choose the updated appointment date (e.g., YYYY-MM-DD or Tomorrow).';
    }

    if (editReq.field === 'time') {
      if (extracted.time?.preferredTime) {
        session.preferredTime = extracted.time.preferredTime;
        session.idempotencyKey = crypto.randomUUID();
        session.state = getNextMissingState(session);
        return `Updated Preferred Time to ${session.preferredTime}.\n\n${buildPromptForState(session.state, session)}`;
      }
      session.preferredTime = '';
      session.idempotencyKey = '';
      session.state = STATES.AWAITING_TIME;
      return 'Sure — please enter or select the updated preferred appointment time.';
    }

    return buildPromptForState(session.state, session);
  }

  async handleFinalSubmission(session) {
    if (session.state === STATES.SUBMITTING_APPOINTMENT) {
      return {
        reply: 'Your appointment request is currently being submitted. Please wait a moment.',
        variant: null,
      };
    }

    if (session.state === STATES.COMPLETED && session.bookingId) {
      return {
        reply:
          `Your appointment request has already been submitted successfully.\n\n` +
          `Your booking reference is: ${session.bookingId}\n\n` +
          `Our clinic will contact you to confirm your appointment.`,
        variant: 'success',
      };
    }

    if (!this.sheetsConfiguredCheck()) {
      session.state = STATES.AWAITING_FINAL_CONFIRMATION;
      return {
        reply: 'Appointment submission is not configured yet. Please call +91 9135363590.',
        variant: 'error',
      };
    }

    if (!session.idempotencyKey) {
      session.idempotencyKey = crypto.randomUUID();
    }

    const lock = this.duplicateGuard.tryAcquire({
      phoneDigits: session.phoneDigits,
      preferredDate: session.preferredDate,
      preferredTime: session.preferredTime,
      idempotencyKey: session.idempotencyKey,
    });

    if (!lock.acquired) {
      session.state = STATES.AWAITING_FINAL_CONFIRMATION;
      return {
        reply:
          'An appointment request with this phone number, date, and time was already submitted recently. Our clinic will contact you shortly.',
        variant: 'error',
      };
    }

    session.state = STATES.SUBMITTING_APPOINTMENT;
    await this.sessionStore.saveSession(session);

    try {
      const submission = await this.sheetsCaller({
        patientName: session.patientName,
        phoneNumber: session.phoneNumber,
        preferredDate: session.preferredDate,
        preferredTime: session.preferredTime,
      });

      if (!submission || !submission.bookingId) {
        throw new SheetsServiceError('Missing booking reference from Google Sheets.', {
          status: 502,
          code: 'SHEETS_INVALID_RESPONSE',
        });
      }

      this.duplicateGuard.commit(lock.keys);
      session.state = STATES.COMPLETED;
      session.bookingId = submission.bookingId;

      return {
        reply:
          `Thank you! Your appointment request has been submitted successfully.\n\n` +
          `Your booking reference is: ${submission.bookingId}\n\n` +
          `Our clinic will contact you to confirm your appointment.`,
        variant: 'success',
      };
    } catch (err) {
      this.duplicateGuard.release(lock.keys);
      // Revert to confirmation step so patient can retry or cancel; never claim success or invent booking ID
      session.state = STATES.AWAITING_FINAL_CONFIRMATION;
      const errMessage =
        err instanceof SheetsServiceError
          ? err.message
          : 'We could not save your appointment request right now. Please try again or call +91 9135363590.';
      return {
        reply: `${errMessage}\n\nPlease reply Yes to try submitting again or No to cancel.`,
        variant: 'error',
      };
    }
  }

  async processMessage({ sessionId, message }) {
    return this.sessionStore.withSessionLock(sessionId, async () => {
      const session = await this.sessionStore.getOrCreateSession(sessionId);
      const trimmed = String(message || '').trim();
      session.language = detectLanguage(trimmed, session.language);

      let reply = '';
      let variant = null;

      // 1. Handle already-completed or cancelled sessions gracefully
      if (session.state === STATES.COMPLETED) {
        if (classifyConsentResponse(trimmed) === 'yes') {
          reply =
            `Your appointment request has already been submitted successfully.\n\n` +
            `Your booking reference is: ${session.bookingId}\n\n` +
            `Our clinic will contact you to confirm your appointment.`;
          variant = 'success';
          this.recordTurn(session, trimmed, reply, variant);
          await this.sessionStore.saveSession(session);
          return this.formatResponse(session, reply, variant);
        }
        // Start a fresh conversation cycle from COMPLETED
        resetBookingFields(session);
        session.state = STATES.IDLE;
      } else if (session.state === STATES.CANCELLED) {
        resetBookingFields(session);
        session.state = STATES.IDLE;
      }

      // 2. If currently in an active booking state, handle deterministically in backend
      if (ACTIVE_BOOKING_STATES.has(session.state)) {
        if (session.state === STATES.SUBMITTING_APPOINTMENT) {
          reply = 'Your appointment request is currently being submitted. Please wait a moment.';
          this.recordTurn(session, trimmed, reply, variant);
          await this.sessionStore.saveSession(session);
          return this.formatResponse(session, reply, variant);
        }

        if (isCancelIntent(trimmed)) {
          resetBookingFields(session);
          session.state = STATES.CANCELLED;
          reply =
            session.language === 'hi'
              ? 'आपका अपॉइंटमेंट अनुरोध रद्द कर दिया गया है। आप कभी भी क्लिनिक से जुड़ा कोई सवाल पूछ सकते हैं या +91 9135363590 पर कॉल कर सकते हैं।'
              : 'Your appointment request has been cancelled. Feel free to ask any clinic questions or call us at +91 9135363590.';
          this.recordTurn(session, trimmed, reply, variant);
          await this.sessionStore.saveSession(session);
          return this.formatResponse(session, reply, variant);
        }

        // State: AWAITING_CONSENT
        if (session.state === STATES.AWAITING_CONSENT) {
          const decision = classifyConsentResponse(trimmed);
          if (decision === 'yes') {
            session.consent = true;
            // Only extract pre-supplied details if user explicitly stated them alongside consent (never mistake consent phrase for name)
            const extracted = extractBookingFields(trimmed, STATES.IDLE);
            this.applyExtractedFields(session, extracted);
            session.state = getNextMissingState(session);
            reply = buildPromptForState(session.state, session);
          } else if (decision === 'no') {
            resetBookingFields(session);
            session.state = STATES.CANCELLED;
            reply =
              session.language === 'hi'
                ? 'कोई बात नहीं — मैं आपकी संपर्क जानकारी नहीं लूँगी। आप क्लिनिक के बारे में कोई भी सामान्य प्रश्न पूछ सकते हैं या +91 9135363590 पर कॉल कर सकते हैं।'
                : 'Understood — I will not collect your contact details. You can still ask general clinic questions or call us at +91 9135363590.';
          } else if (isLikelyClinicQuestion(trimmed)) {
            reply = await this.answerClinicQuestionWithoutLosingState(session, trimmed);
          } else {
            reply =
              session.language === 'hi'
                ? 'कृपया आगे बढ़ने के लिए "Yes" या "Haan" लिखकर सहमति दें, या रद्द करने के लिए "No" लिखें।'
                : 'Please confirm with "Yes, I consent" or "Yes" to proceed with collecting your appointment details, or "No" to cancel.';
          }

          this.recordTurn(session, trimmed, reply, variant);
          await this.sessionStore.saveSession(session);
          return this.formatResponse(session, reply, variant);
        }

        // Check for explicit field edit/correction request at any collection/confirmation step
        const editReq = detectFieldEdit(trimmed);
        if (editReq && session.consent) {
          reply = await this.handleFieldCorrection(session, editReq, trimmed);
          this.recordTurn(session, trimmed, reply, variant);
          await this.sessionStore.saveSession(session);
          return this.formatResponse(session, reply, variant);
        }

        // State: AWAITING_FINAL_CONFIRMATION
        if (session.state === STATES.AWAITING_FINAL_CONFIRMATION) {
          const decision = classifyConsentResponse(trimmed);
          if (decision === 'yes') {
            const submissionRes = await this.handleFinalSubmission(session);
            reply = submissionRes.reply;
            variant = submissionRes.variant;
          } else if (decision === 'no') {
            resetBookingFields(session);
            session.state = STATES.CANCELLED;
            reply =
              session.language === 'hi'
                ? 'ठीक है, अपॉइंटमेंट अनुरोध सबमिट नहीं किया गया है। यदि आप दोबारा शुरू करना चाहें या कोई सवाल पूछना चाहें तो बताएं।'
                : 'No problem, your appointment request was not submitted. Let me know if you want to start over or ask any clinic question.';
          } else if (isLikelyClinicQuestion(trimmed)) {
            reply = await this.answerClinicQuestionWithoutLosingState(session, trimmed);
          } else {
            reply =
              `Please reply Yes to submit or No to cancel.\n\n` +
              buildPromptForState(STATES.AWAITING_FINAL_CONFIRMATION, session);
          }

          this.recordTurn(session, trimmed, reply, variant);
          await this.sessionStore.saveSession(session);
          return this.formatResponse(session, reply, variant);
        }

        // Answer clinic questions mid-collection without losing collected details or state
        if (isLikelyClinicQuestion(trimmed)) {
          reply = await this.answerClinicQuestionWithoutLosingState(session, trimmed);
          this.recordTurn(session, trimmed, reply, variant);
          await this.sessionStore.saveSession(session);
          return this.formatResponse(session, reply, variant);
        }

        // States: AWAITING_NAME, AWAITING_PHONE, AWAITING_DATE, AWAITING_TIME
        const extracted = extractBookingFields(trimmed, session.state);
        const dateErrors = this.applyExtractedFields(session, extracted);

        // Validate single-step input if the current required field is still missing
        if (session.state === STATES.AWAITING_NAME && !session.patientName) {
          reply =
            session.language === 'hi'
              ? 'कृपया मरीज़ का सही पूरा नाम दर्ज करें (कम से कम 2 अक्षर, बिना अंकों के)।'
              : "Please enter a valid patient's full name (at least 2 letters, without numbers).";
        } else if (session.state === STATES.AWAITING_PHONE && !session.phoneNumber) {
          reply =
            session.language === 'hi'
              ? 'कृपया 10 से 15 अंकों का सही मोबाइल नंबर दर्ज करें (उदाहरण: 9135363590)।'
              : 'Please enter a valid 10 to 15 digit phone number (for example: 9135363590).';
        } else if (session.state === STATES.AWAITING_DATE && !session.preferredDate) {
          reply =
            dateErrors[0] ||
            (session.language === 'hi'
              ? 'कृपया आज या आने वाली सही तारीख दर्ज करें (जैसे YYYY-MM-DD, Today, या Tomorrow)।'
              : 'Please provide a valid appointment date from today onwards (for example: YYYY-MM-DD, Today, or Tomorrow).');
        } else if (session.state === STATES.AWAITING_TIME && !session.preferredTime) {
          const cleanTime = trimmed.replace(/\s+/g, ' ');
          if (cleanTime.length >= 2 && cleanTime.length <= 40 && !/^\d{5,}$/.test(cleanTime)) {
            session.preferredTime = cleanTime;
            session.state = getNextMissingState(session);
            reply = buildPromptForState(session.state, session);
          } else {
            reply = 'Please enter or choose a valid preferred appointment time (for example: 10:30 AM).';
          }
        } else {
          // Field(s) accepted — advance deterministically to next missing field or confirmation
          session.state = getNextMissingState(session);
          if (session.state === STATES.AWAITING_FINAL_CONFIRMATION && !session.idempotencyKey) {
            session.idempotencyKey = crypto.randomUUID();
          }
          reply = buildPromptForState(session.state, session);
        }

        this.recordTurn(session, trimmed, reply, variant);
        await this.sessionStore.saveSession(session);
        return this.formatResponse(session, reply, variant);
      }

      // 3. IDLE state: check for Booking ID status lookup first
      const lookupBookingId = this.extractBookingIdReference(trimmed);
      if (lookupBookingId) {
        if (!this.sheetsConfiguredCheck()) {
          reply = 'Appointment lookup is not configured right now. Please call +91 9135363590.';
          variant = 'error';
        } else {
          try {
            const appt = await this.bookingLookupCaller(lookupBookingId);
            reply = this.formatBookingStatusReply(appt, session.language === 'hi');
            variant = appt.status === 'Rejected' ? 'error' : 'success';
          } catch (err) {
            if (err instanceof SheetsServiceError && err.code === 'BOOKING_NOT_FOUND') {
              reply =
                session.language === 'hi'
                  ? `Booking ID ${lookupBookingId} हमारे रिकॉर्ड में नहीं मिला। कृपया अपना सही Booking ID जांचें या +91 9135363590 पर कॉल करें।`
                  : `I could not find an appointment with Booking ID ${lookupBookingId}. Please check your booking reference or contact +91 9135363590.`;
            } else {
              reply =
                err instanceof SheetsServiceError
                  ? err.message
                  : 'Unable to check your appointment status right now. Please call +91 9135363590.';
              variant = 'error';
            }
          }
        }
        this.recordTurn(session, trimmed, reply, variant);
        await this.sessionStore.saveSession(session);
        return this.formatResponse(session, reply, variant);
      }

      if (this.isStatusLookupIntent(trimmed) && !hasBookingStartIntent(trimmed)) {
        reply =
          session.language === 'hi'
            ? 'अपनी अपॉइंटमेंट की ताज़ा स्थिति जानने के लिए कृपया अपना Booking ID (उदाहरण: MMH-XXXXXXXX) लिखें।'
            : 'Please share your Booking ID (for example: MMH-XXXXXXXX) and I will check the latest status of your appointment.';
        this.recordTurn(session, trimmed, reply, variant);
        await this.sessionStore.saveSession(session);
        return this.formatResponse(session, reply, variant);
      }

      // 4. IDLE state: check for booking intent or delegate general Q&A to Gemini
      if (hasBookingStartIntent(trimmed)) {
        resetBookingFields(session);
        // If patient included details in the initial booking request, preserve them until consent!
        const initialFields = extractBookingFields(trimmed, STATES.IDLE);
        this.applyExtractedFields(session, initialFields);
        session.state = STATES.AWAITING_CONSENT;
        reply = buildPromptForState(STATES.AWAITING_CONSENT, session);
        this.recordTurn(session, trimmed, reply, variant);
        await this.sessionStore.saveSession(session);
        return this.formatResponse(session, reply, variant);
      }

      // Call Gemini for clinic Q&A (Gemini NEVER directly changes state other than signalling start_booking)
      try {
        const aiResult = await this.geminiCaller({
          message: trimmed,
          history: (session.history || []).slice(-14),
        });

        if (aiResult.intent === 'start_booking') {
          resetBookingFields(session);
          const initialFields = extractBookingFields(trimmed, STATES.IDLE);
          this.applyExtractedFields(session, initialFields);
          session.state = STATES.AWAITING_CONSENT;
          reply = `${aiResult.reply}\n\n${buildPromptForState(STATES.AWAITING_CONSENT, session)}`;
        } else {
          session.state = STATES.IDLE;
          reply = aiResult.reply;
        }
      } catch (err) {
        if (err instanceof GeminiServiceError) {
          throw err;
        }
        throw new GeminiServiceError(
          'Unable to respond right now. Please contact +91 9135363590.',
          { status: 500, code: 'CHAT_INTERNAL_ERROR' }
        );
      }

      this.recordTurn(session, trimmed, reply, variant);
      await this.sessionStore.saveSession(session);
      return this.formatResponse(session, reply, variant);
    });
  }

  formatResponse(session, reply, variant = null) {
    return {
      success: true,
      sessionId: session.sessionId,
      reply,
      state: session.state,
      booking: buildPublicBookingSnapshot(session),
      variant,
    };
  }
}

module.exports = {
  STATES,
  ACTIVE_BOOKING_STATES,
  AppointmentStateMachine,
  classifyConsentResponse,
  extractBookingFields,
  detectFieldEdit,
  validateAndNormalizePhone,
  validateAndNormalizeDate,
  buildPublicBookingSnapshot,
};
