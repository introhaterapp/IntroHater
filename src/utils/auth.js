const { createHash, randomBytes } = require('crypto');
const { SECURITY } = require('../config/constants');


const usedNonces = new Map();


setInterval(() => {
  const now = Date.now();
  for (const [nonce, timestamp] of usedNonces.entries()) {
    if (now - timestamp > SECURITY.TOKEN.MAX_AGE_DAYS * 24 * 60 * 60 * 1000) {
      usedNonces.delete(nonce);
    }
  }
}, 60 * 60 * 1000).unref();

// B-7: never fall back to a hard-coded or per-call random secret. When
// TOKEN_SECRET is unset, generate ONE ephemeral secret per boot and warn:
// tokens stay verifiable for the life of the process but do not survive a
// restart. (validateEnv() refuses a real server boot without TOKEN_SECRET;
// this path exists for tests and tooling that import the module directly.)
let ephemeralSecret = null;
function getTokenSecret() {
  if (process.env.TOKEN_SECRET) return process.env.TOKEN_SECRET;
  if (!ephemeralSecret) {
    ephemeralSecret = randomBytes(32).toString('hex');
    console.warn('⚠️  TOKEN_SECRET not set - using an ephemeral per-boot secret; tokens/sessions will not survive a restart');
  }
  return ephemeralSecret;
}

function generateUserToken(userId) {
  const secret = getTokenSecret();
  const timestamp = Date.now();
  const nonce = randomBytes(16).toString('hex');
  const data = `${userId}-${timestamp}-${nonce}`;
  const token = createHash('sha256')
    .update(data + secret)
    .digest('hex');
  return { token, timestamp, nonce };
}

function verifyUserToken(userId, token, timestamp, nonce) {
  if (!userId || !token || !timestamp || !nonce) return false;

  
  if (usedNonces.has(nonce)) {
    return false;
  }

  const secret = getTokenSecret();
  const data = `${userId}-${timestamp}-${nonce}`;
  const expectedToken = createHash('sha256')
    .update(data + secret)
    .digest('hex');

  const tokenAge = Date.now() - timestamp;
  const maxAge = SECURITY.TOKEN.MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

  const isValid = token === expectedToken && tokenAge <= maxAge;

  
  if (isValid) {
    usedNonces.set(nonce, Date.now());
  }

  return isValid;
}

function hashIP(ip) {
  const salt = process.env.FIREBASE_PRIVATE_KEY || 'default_fallback_salt_for_ip_hashing_change_me';
  if (!process.env.FIREBASE_PRIVATE_KEY) {
    console.warn('[Security] FIREBASE_PRIVATE_KEY not set. Using default salt for IP hashing.');
  }
  return createHash('sha256')
    .update(ip + salt)
    .digest('hex')
    .slice(0, 16);
}

module.exports = {
  generateUserToken,
  verifyUserToken,
  getTokenSecret,
  hashIP
};