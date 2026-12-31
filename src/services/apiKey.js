const { ObjectId } = require('mongodb');
const crypto = require('crypto');
const mongoService = require('./mongodb');
const log = require('../utils/logger').apiKey;
require('dotenv').config();

// Keys are 256-bit random values, so a plain SHA-256 of the key is a safe
// stored form: the database never holds a usable credential, and validation
// is a hash lookup. The plaintext is returned exactly once, at creation.
function hashApiKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

// Fill a per-day count series for the last `days` days (arm127,
// design audit section 2, API console): the console's sparkline
// needs one point per day including the quiet ones, and the fill
// is pure so it is unit-testable without a database. Rows are
// { _id: 'YYYY-MM-DD', count } in UTC, matching the $dateToString
// grouping in getDailyUsage below.
function fillDailySeries(rows, days = 30, now = new Date()) {
  const byDay = new Map((rows || []).map((r) => [r._id, r.count]));
  const out = [];
  const cursor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  cursor.setUTCDate(cursor.getUTCDate() - (days - 1));
  for (let i = 0; i < days; i++) {
    const key = cursor.toISOString().slice(0, 10);
    out.push({ date: key, count: byDay.get(key) || 0 });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

class ApiKeyService {
  constructor() {
    this.apiKeys = null;
    this.apiUsage = null;
  }

  async init() {
    if (this.apiKeys && this.apiUsage) return;

    try {
      this.apiKeys = await mongoService.getCollection('apiKeys');
      this.apiUsage = await mongoService.getCollection('apiUsage');

      
      await this.apiKeys.createIndex({ key: 1 }, { unique: true, sparse: true });
      await this.apiKeys.createIndex({ keyHash: 1 });
      await this.apiKeys.createIndex({ userId: 1 });
      await this.apiUsage.createIndex({ apiKeyId: 1, timestamp: 1 });

      log.info('API Key service initialized successfully');
    } catch (error) {
      log.error({ err: error }, 'Failed to initialize API Key service');
      throw error;
    }
  }

  async generateApiKey(userId, name, permissions = [], expiresAt = null, isAdminKey = false) {
    await this.init();

    
    const existingKeys = await this.apiKeys.find({
      userId,
      isActive: true
    }).toArray();

    if (existingKeys.length > 0) {
      throw new Error('You already have an active API key. Please revoke your existing key before generating a new one.');
    }

    
    const keyLength = parseInt(process.env.API_KEY_LENGTH) || 32;
    const apiKey = crypto.randomBytes(keyLength).toString('hex');

    const keyDoc = {
      userId,
      name,
      keyHash: hashApiKey(apiKey),
      keyPrefix: apiKey.slice(0, 8),
      permissions,
      expiresAt,
      createdAt: new Date(),
      lastUsed: null,
      isActive: true,
      isAdminKey
    };

    const result = await this.apiKeys.insertOne(keyDoc);
    // The plaintext rides along on the return value only - it is never
    // stored, so this response is the one chance to copy it.
    return { ...keyDoc, _id: result.insertedId, key: apiKey };
  }

  async validateApiKey(apiKey) {
    await this.init();

    let keyDoc = await this.apiKeys.findOne({ keyHash: hashApiKey(apiKey), isActive: true });

    if (!keyDoc) {
      // Legacy row from before hashing: match the plaintext once, then
      // migrate the row to the hashed form so the plaintext disappears.
      keyDoc = await this.apiKeys.findOne({ key: apiKey, isActive: true });
      if (keyDoc) {
        await this.apiKeys.updateOne(
          { _id: keyDoc._id },
          { $set: { keyHash: hashApiKey(apiKey), keyPrefix: String(apiKey).slice(0, 8) }, $unset: { key: '' } }
        );
        delete keyDoc.key;
        keyDoc.keyHash = hashApiKey(apiKey);
      }
    }

    if (!keyDoc) {
      return null;
    }

    
    if (keyDoc.expiresAt && new Date() > new Date(keyDoc.expiresAt)) {
      return null;
    }

    
    await this.apiKeys.updateOne(
      { _id: keyDoc._id },
      { $set: { lastUsed: new Date() } }
    );

    return keyDoc;
  }

  async trackUsage(apiKeyId, endpoint, responseTime, statusCode) {
    await this.init();

    const usage = {
      apiKeyId,
      endpoint,
      timestamp: new Date(),
      responseTime,
      statusCode
    };

    await this.apiUsage.insertOne(usage);
  }

  async getKeysByUser(userId) {
    await this.init();
    return await this.apiKeys.find({ userId }).toArray();
  }

  // Add permissions to a user's OWN existing key (arm107: the
  // "enable segment submissions" console action). The key value does
  // not change and nothing is revoked or re-minted: the permissions
  // array gains the new entries via $addToSet. Ownership is part of
  // the match, so a key that belongs to someone else (or is inactive,
  // or does not exist) simply does not match and returns null.
  async addPermissionsToKey(userId, keyId, permissions) {
    await this.init();

    if (!ObjectId.isValid(keyId)) return null;
    const objectId = new ObjectId(keyId);
    const clean = [...new Set((permissions || []).map(String))];
    if (!clean.length) return null;

    const result = await this.apiKeys.updateOne(
      { _id: objectId, userId, isActive: true },
      { $addToSet: { permissions: { $each: clean } } }
    );
    if (!result.matchedCount) return null;
    return await this.apiKeys.findOne({ _id: objectId });
  }

  async revokeKey(keyId) {
    await this.init();

    // A malformed ID is a client error, not a 500 (R1).
    if (!ObjectId.isValid(keyId)) return false;

    const objectId = new ObjectId(keyId);

    
    const result = await this.apiKeys.deleteOne({ _id: objectId });

    
    await this.apiUsage.deleteMany({ apiKeyId: objectId });

    return result.deletedCount > 0;
  }

  async getUsageStats(apiKeyId, startDate, endDate) {
    await this.init();

    if (!ObjectId.isValid(apiKeyId)) return [];

    const query = { apiKeyId: new ObjectId(apiKeyId) };

    if (startDate || endDate) {
      query.timestamp = {};
      if (startDate) query.timestamp.$gte = new Date(startDate);
      if (endDate) query.timestamp.$lte = new Date(endDate);
    }

    const stats = await this.apiUsage.aggregate([
      { $match: query },
      {
        $group: {
          _id: "$endpoint",
          count: { $sum: 1 },
          avgResponseTime: { $avg: "$responseTime" },
          statusCodes: { $push: "$statusCode" }
        }
      }
    ]).toArray();

    return stats;
  }

  // Per-day request counts for one key over the last `days` days
  // (arm127): the console's usage card has promised "last 30 days"
  // in its copy while serving all-time endpoint totals; this is
  // the series that makes the copy true, drawn as a sparkline.
  async getDailyUsage(apiKeyId, days = 30) {
    await this.init();

    if (!ObjectId.isValid(apiKeyId)) return fillDailySeries([], days);

    const since = new Date();
    since.setUTCDate(since.getUTCDate() - (days - 1));
    since.setUTCHours(0, 0, 0, 0);

    const rows = await this.apiUsage.aggregate([
      { $match: { apiKeyId: new ObjectId(apiKeyId), timestamp: { $gte: since } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$timestamp' } },
          count: { $sum: 1 }
        }
      }
    ]).toArray();

    return fillDailySeries(rows, days);
  }

  async getAllKeys() {
    await this.init();
    return await this.apiKeys.find({}).toArray();
  }

  async getKeyDetails(keyId) {
    await this.init();
    if (!ObjectId.isValid(keyId)) return null;
    return await this.apiKeys.findOne({ _id: new ObjectId(keyId) });
  }

  async getKeysWithUserInfo() {
    await this.init();

    
    const keysWithUsers = await this.apiKeys.aggregate([
      {
        $lookup: {
          from: "users",
          localField: "userId",
          foreignField: "userId",
          as: "userInfo"
        }
      },
      {
        $project: {
          _id: 1,
          userId: 1,
          name: 1,
          key: 1,
          keyPrefix: 1,
          permissions: 1,
          createdAt: 1,
          lastUsed: 1,
          isActive: 1,
          expiresAt: 1,
          userEmail: { $arrayElemAt: ["$userInfo.email", 0] },
          userName: { $arrayElemAt: ["$userInfo.name", 0] }
        }
      }
    ]).toArray();

    // Mask for display: hashed rows show their stored prefix; legacy rows
    // (not yet migrated) mask the plaintext. The full key never leaves.
    return keysWithUsers.map((row) => {
      const display = row.key
        ? row.key.slice(0, 4) + '...' + row.key.slice(-4)
        : (row.keyPrefix ? row.keyPrefix + '...' : '...');
      const { key, keyPrefix, ...rest } = row;
      return { ...rest, key: display };
    });
  }

  async getUsageForAllKeys(startDate, endDate) {
    await this.init();

    const query = {};

    if (startDate || endDate) {
      query.timestamp = {};
      if (startDate) query.timestamp.$gte = new Date(startDate);
      if (endDate) query.timestamp.$lte = new Date(endDate);
    }

    const stats = await this.apiUsage.aggregate([
      { $match: query },
      {
        $group: {
          _id: "$apiKeyId",
          totalCalls: { $sum: 1 },
          avgResponseTime: { $avg: "$responseTime" },
          endpoints: { $addToSet: "$endpoint" }
        }
      },
      {
        $lookup: {
          from: "apiKeys",
          localField: "_id",
          foreignField: "_id",
          as: "keyInfo"
        }
      },
      {
        $project: {
          _id: 1,
          totalCalls: 1,
          avgResponseTime: 1,
          endpoints: 1,
          userId: { $arrayElemAt: ["$keyInfo.userId", 0] },
          keyName: { $arrayElemAt: ["$keyInfo.name", 0] },
          isActive: { $arrayElemAt: ["$keyInfo.isActive", 0] }
        }
      }
    ]).toArray();

    return stats;
  }
}

module.exports = new ApiKeyService();
module.exports.hashApiKey = hashApiKey;
module.exports.fillDailySeries = fillDailySeries;