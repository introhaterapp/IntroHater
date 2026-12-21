// Opaque install tokens (Design Proposal 2, approved 2026-12-17).
//
// The Stremio install link used to carry the user's debrid config in plain
// text (provider:key pairs). A token link carries only a random token; the
// server stores a SHA-256 hash of the token plus the config payload
// encrypted with AES-256-GCM under CONFIG_ENCRYPTION_KEY. The database never
// holds a usable credential, a leaked link can be revoked in one click, and
// the debrid key itself never leaves the user's devices after setup.
//
// The service fails closed: without a valid CONFIG_ENCRYPTION_KEY no token
// can be minted or resolved, and nothing is ever stored in plaintext.

const crypto = require('crypto');
const mongoService = require('./mongodb');
const { parseConfig } = require('../middleware/debridAuth');
const log = require('../utils/logger').child({ component: '[InstallTokens]' });

const TOKEN_BYTES = 32;
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 5000;
const LAST_USED_THROTTLE_MS = 10 * 60 * 1000;

function hashToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// Accepts a 64-char hex string or a base64 string, both decoding to exactly
// 32 bytes. Returns a Buffer, or null when the value is missing or invalid.
function loadEncryptionKey(env = process.env) {
    const raw = env.CONFIG_ENCRYPTION_KEY;
    if (!raw) return null;
    const trimmed = String(raw).trim();
    try {
        if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
            return Buffer.from(trimmed, 'hex');
        }
        const buf = Buffer.from(trimmed, 'base64');
        if (buf.length === 32) return buf;
    } catch { /* fall through */ }
    return null;
}

function requireEncryptionKey() {
    const key = loadEncryptionKey();
    if (!key) {
        const err = new Error('CONFIG_ENCRYPTION_KEY is not configured');
        err.code = 'CONFIG_ENCRYPTION_KEY_MISSING';
        throw err;
    }
    return key;
}

function encryptPayload(key, plaintext) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    return {
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64')
    };
}

function decryptPayload(key, payload) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    const data = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]);
    return data.toString('utf8');
}

class InstallTokenService {
    constructor() {
        this.tokens = null;
        this.cache = new Map(); // tokenHash -> { configStr, expires }
    }

    async init() {
        if (this.tokens) return;
        this.tokens = await mongoService.getCollection('installTokens');
        await this.tokens.createIndex({ tokenHash: 1 }, { unique: true });
        await this.tokens.createIndex({ ownerSub: 1 });
        log.info('Install token service initialized');
    }

    cacheGet(tokenHash) {
        const entry = this.cache.get(tokenHash);
        if (!entry) return null;
        if (entry.expires <= Date.now()) {
            this.cache.delete(tokenHash);
            return null;
        }
        return entry.configStr;
    }

    cacheSet(tokenHash, configStr) {
        if (this.cache.size >= MAX_CACHE_ENTRIES) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) this.cache.delete(oldest);
        }
        this.cache.set(tokenHash, { configStr, expires: Date.now() + CACHE_TTL_MS });
    }

    cacheClear(tokenHash) {
        this.cache.delete(tokenHash);
    }

    // Mint a token for a legacy-format config string. Returns the plaintext
    // token exactly once; only its hash and the encrypted payload persist.
    async createToken(configStr, { ownerSub = null } = {}) {
        const key = requireEncryptionKey();
        const parsed = parseConfig(configStr);
        const providerNames = Object.keys(parsed.providers || {});
        if (providerNames.length === 0) {
            const err = new Error('Config contains no valid debrid provider');
            err.code = 'INVALID_CONFIG';
            throw err;
        }
        await this.init();
        const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
        const tokenHash = hashToken(token);
        const now = new Date();
        await this.tokens.insertOne({
            tokenHash,
            payload: encryptPayload(key, configStr),
            providers: providerNames,
            ownerSub,
            createdAt: now,
            lastUsedAt: null,
            revokedAt: null
        });
        return { token, providers: providerNames, createdAt: now };
    }

    // Resolve a plaintext token to its config string, or null when the
    // token is unknown, revoked, or its payload no longer decrypts.
    async resolveToken(token) {
        if (!token || typeof token !== 'string') return null;
        const tokenHash = hashToken(token);
        const cached = this.cacheGet(tokenHash);
        if (cached !== null) return cached;
        const key = requireEncryptionKey();
        await this.init();
        const doc = await this.tokens.findOne({ tokenHash });
        if (!doc || doc.revokedAt) return null;
        let configStr;
        try {
            configStr = decryptPayload(key, doc.payload);
        } catch {
            log.warn({ tokenHash: tokenHash.substring(0, 12) }, 'Install token payload failed to decrypt');
            return null;
        }
        this.cacheSet(tokenHash, configStr);
        const lastUsed = doc.lastUsedAt ? new Date(doc.lastUsedAt).getTime() : 0;
        if (Date.now() - lastUsed > LAST_USED_THROTTLE_MS) {
            this.tokens.updateOne({ tokenHash }, { $set: { lastUsedAt: new Date() } })
                .catch(() => { /* best effort */ });
        }
        return configStr;
    }

    async revokeToken(token) {
        if (!token || typeof token !== 'string') return false;
        const tokenHash = hashToken(token);
        await this.init();
        const result = await this.tokens.updateOne(
            { tokenHash, revokedAt: null },
            { $set: { revokedAt: new Date() } }
        );
        this.cacheClear(tokenHash);
        return result.modifiedCount > 0;
    }

    // Management view for one signed-in owner: metadata only, never keys.
    async listTokensForOwner(ownerSub) {
        if (!ownerSub) return [];
        await this.init();
        const docs = await this.tokens.find({ ownerSub }).toArray();
        return docs
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            .map((doc) => ({
                id: doc.tokenHash.substring(0, 12),
                providers: doc.providers || [],
                createdAt: doc.createdAt,
                lastUsedAt: doc.lastUsedAt,
                revokedAt: doc.revokedAt
            }));
    }

    async revokeTokenById(ownerSub, id) {
        if (!ownerSub || !id) return false;
        await this.init();
        const docs = await this.tokens.find({ ownerSub }).toArray();
        const doc = docs.find((d) => d.tokenHash.startsWith(id) && !d.revokedAt);
        if (!doc) return false;
        await this.tokens.updateOne({ tokenHash: doc.tokenHash }, { $set: { revokedAt: new Date() } });
        this.cacheClear(doc.tokenHash);
        return true;
    }
}

const service = new InstallTokenService();
service.hashToken = hashToken;
service.loadEncryptionKey = loadEncryptionKey;
service.encryptPayload = encryptPayload;
service.decryptPayload = decryptPayload;
module.exports = service;
