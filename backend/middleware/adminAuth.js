const crypto = require('crypto');

const PLACEHOLDER_PASSWORDS = new Set([
  '',
  'YOUR_STRONG_ADMIN_PASSWORD',
  'REPLACE_ME',
]);

// Fallback process-scoped secret if ADMIN_TOKEN_SECRET is omitted in local dev
const EPHEMERAL_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_SECONDS = 8 * 60 * 60;

function getAdminConfig() {
  const username = (process.env.ADMIN_USERNAME || 'admin').trim();
  const rawPassword = (process.env.ADMIN_PASSWORD || '').trim();
  const password = rawPassword && !PLACEHOLDER_PASSWORDS.has(rawPassword) ? rawPassword : null;
  const tokenSecret = (process.env.ADMIN_TOKEN_SECRET || '').trim() || EPHEMERAL_TOKEN_SECRET;

  return { username, password, tokenSecret };
}

function isAdminConfigured() {
  return Boolean(getAdminConfig().password);
}

function safeCompareStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function verifyAdminCredentials(username, password) {
  const config = getAdminConfig();
  if (!config.password) {
    return { configured: false, valid: false };
  }
  const userOk = safeCompareStrings(String(username || '').trim(), config.username);
  const passOk = safeCompareStrings(String(password || ''), config.password);
  return { configured: true, valid: userOk && passOk, username: config.username };
}

function base64UrlEncode(input) {
  return Buffer.from(input, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(input) {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded, 'base64').toString('utf8');
}

function signAdminToken(username) {
  const { tokenSecret } = getAdminConfig();
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    sub: username,
    role: 'clinic_staff',
    iat: nowSec,
    exp: nowSec + TOKEN_TTL_SECONDS,
  };
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = crypto
    .createHmac('sha256', tokenSecret)
    .update(encodedPayload)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');

  return {
    token: `${encodedPayload}.${signature}`,
    expiresInSeconds: TOKEN_TTL_SECONDS,
  };
}

function verifyAdminToken(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [encodedPayload, signature] = parts;
  if (!encodedPayload || !signature) return null;

  const { tokenSecret } = getAdminConfig();
  const expectedSig = crypto
    .createHmac('sha256', tokenSecret)
    .update(encodedPayload)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');

  if (!safeCompareStrings(signature, expectedSig)) {
    return null;
  }

  try {
    const payload = JSON.parse(base64UrlDecode(encodedPayload));
    if (!payload || payload.role !== 'clinic_staff') return null;
    if (typeof payload.exp !== 'number' || payload.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function requireAdminAuth(req, res, next) {
  if (!isAdminConfigured()) {
    return res.status(503).json({
      success: false,
      code: 'ADMIN_NOT_CONFIGURED',
      message: 'Admin authentication is not configured. Set ADMIN_PASSWORD in backend .env.',
    });
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const payload = verifyAdminToken(token);

  if (!payload) {
    return res.status(401).json({
      success: false,
      code: 'ADMIN_UNAUTHORIZED',
      message: 'Authentication required. Please log in to continue.',
    });
  }

  req.adminUser = { username: payload.sub, role: payload.role };
  return next();
}

module.exports = {
  isAdminConfigured,
  verifyAdminCredentials,
  signAdminToken,
  verifyAdminToken,
  requireAdminAuth,
};
