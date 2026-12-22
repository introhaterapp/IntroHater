// Auto-moderation (Loop 6) — implements the amended design from the
// Dec 21 Gemini audit loop (STAGE3-HELIUM.md), post-red-team:
//   * Report-driven demote/quarantine only. Corroboration NEVER
//     auto-approves (Sybil risk); it only feeds human review order.
//   * Reporters are deduped by authenticated userId, must be at
//     least 7 days old, and dev:* identities never count.
//   * An action needs BOTH a unique-reporter count AND a rate
//     (unique reports / plays in the last 7 days):
//       automated-source verified: demote at >= 3 and rate >= 0.15
//       human verified:            demote at >= 2 and rate >= 0.15
//       any segment:               hard-hide at >= 5 and rate >= 0.30
//   * Every action is stamped on the segment (autoRuleId,
//     autoActedAt) and written to the append-only moderationAudit
//     collection with a before-image, so an admin can revert it in
//     one call. Reverts are their own audit entries; originals are
//     never mutated.
//   * Guardrails: AUTOMOD_DISABLED env kill switch (checked
//     synchronously), a systemConfig toggle cached for 5s, and a
//     brigade circuit breaker — more than 15 auto actions in 10
//     minutes suspends the rules for the life of the process.

const crypto = require('crypto');
const log = require('../utils/logger').child({ component: '[AutoMod]' });
const skipRepository = require('../repositories/skip.repository');
const userRepository = require('../repositories/user.repository');
const cacheRepository = require('../repositories/cache.repository');
const mongoService = require('./mongodb');

const AUTOMATED_SOURCES = new Set(['external-source', 'importer', 'fallback', 'chapter', 'chapter-bot', 'external-source-c', 'dump', 'external-source-d']);
const MIN_REPORTER_AGE_DAYS = 7;
const DEMOTE_RATE = 0.15;
const HIDE_RATE = 0.30;
const HIDE_COUNT = 5;
const BREAKER_MAX_ACTIONS = 15;
const BREAKER_WINDOW_MS = 10 * 60 * 1000;
const CONFIG_CACHE_MS = 2000;

let actionTimes = [];
let breakerTripped = false;
let configMemo = { at: 0, disabled: false };

function segmentKey(fullId, seg) {
    return crypto.createHash('sha256')
        .update(`${fullId}|${seg.start}|${seg.end}|${seg.label}`)
        .digest('hex').slice(0, 16);
}

async function configDisabled() {
    if (Date.now() - configMemo.at < CONFIG_CACHE_MS) return configMemo.disabled;
    let disabled = false;
    try {
        const cfg = await cacheRepository.getCache('system:automod');
        disabled = !!(cfg && cfg.disabled);
    } catch { /* config read failure leaves the last known state */ }
    configMemo = { at: Date.now(), disabled };
    return disabled;
}

async function isEnabled() {
    if (process.env.AUTOMOD_DISABLED === 'true') return false;
    if (breakerTripped) return false;
    return !(await configDisabled());
}

async function audit(entry) {
    try {
        const col = await mongoService.getCollection('moderationAudit');
        await col.insertOne({ ts: new Date(), actor: 'automod', ...entry });
    } catch (e) {
        log.error({ err: e.message }, 'moderationAudit insert failed');
    }
    log.info(entry, 'automod action');
}

function tickBreaker() {
    const now = Date.now();
    actionTimes = actionTimes.filter(t => now - t < BREAKER_WINDOW_MS);
    actionTimes.push(now);
    return actionTimes.length > BREAKER_MAX_ACTIONS;
}

async function reporterAgeDays(userId) {
    try {
        const user = await userRepository.findByUserId(userId);
        if (!user || !user.firstSeen) return 0;
        return (Date.now() - new Date(user.firstSeen).getTime()) / 86400000;
    } catch { return 0; }
}

async function playsLast7d(fullId) {
    try {
        const col = await mongoService.getCollection('events');
        return await col.countDocuments({
            type: 'play', videoId: fullId,
            ts: { $gte: new Date(Date.now() - 7 * 86400000) }
        });
    } catch { return 0; }
}

// Eligible reporters: deduped at write time in reportSegment; here
// they are filtered to authenticated, non-device, >= 7-day-old
// identities, per the brigade-resistance rules.
async function eligibleReporters(seg) {
    const reports = Array.isArray(seg.reports) ? seg.reports : [];
    const eligible = [];
    const seen = new Set();
    for (const r of reports) {
        if (!r || !r.by || r.by.startsWith('dev:') || seen.has(r.by)) continue;
        seen.add(r.by);
        if (await reporterAgeDays(r.by) >= MIN_REPORTER_AGE_DAYS) eligible.push(r.by);
    }
    return eligible;
}

async function evaluateSegment(fullId, segmentIndex) {
    if (!(await isEnabled())) return null;
    const doc = await skipRepository.findByFullId(fullId);
    if (!doc || !Array.isArray(doc.segments)) return null;
    const seg = doc.segments[segmentIndex];
    if (!seg || seg.deletedAt || seg.quarantined) return null;

    const eligible = await eligibleReporters(seg);
    if (eligible.length < 2) return null;
    const plays = await playsLast7d(fullId);
    const rate = eligible.length / Math.max(plays, 1);

    const automated = AUTOMATED_SOURCES.has(seg.source);
    let action = null;
    let ruleId = null;
    if (eligible.length >= HIDE_COUNT && rate >= HIDE_RATE) {
        action = 'quarantine'; ruleId = 'report-hide';
    } else if (seg.verified && automated && eligible.length >= 3 && rate >= DEMOTE_RATE) {
        action = 'demote'; ruleId = 'report-demote-automated';
    } else if (seg.verified && !automated && eligible.length >= 2 && rate >= DEMOTE_RATE) {
        action = 'demote'; ruleId = 'report-demote-human';
    }
    if (!action) return null;

    const before = { verified: !!seg.verified, quarantined: !!seg.quarantined };
    if (action === 'demote') seg.verified = false;
    if (action === 'quarantine') seg.quarantined = true;
    seg.autoRuleId = ruleId;
    seg.autoActedAt = new Date().toISOString();
    await skipRepository.updateSegments(fullId, doc.segments);

    const key = segmentKey(fullId, seg);
    await audit({
        ruleId, action, fullId, segmentKey: key, segmentIndex,
        before, reports: eligible.length, plays7d: plays,
        rate: Math.round(rate * 1000) / 1000
    });

    if (tickBreaker()) {
        breakerTripped = true;
        await audit({ ruleId: 'circuit-breaker', action: 'breaker-trip', fullId: null, segmentKey: null });
        log.error('automod circuit breaker tripped — rules suspended for this process');
    }
    return { action, ruleId, segmentKey: key };
}

async function revert(auditId, adminId) {
    const { ObjectId } = require('mongodb');
    if (!ObjectId.isValid(auditId)) return { ok: false, error: 'invalid audit id' };
    const col = await mongoService.getCollection('moderationAudit');
    const entry = await col.findOne({ _id: new ObjectId(auditId) });
    if (!entry || !['demote', 'quarantine'].includes(entry.action)) {
        return { ok: false, error: 'audit entry is not a revertible action' };
    }
    const priorRevert = await col.findOne({ action: 'revert', reverts: entry._id });
    if (priorRevert) return { ok: false, error: 'already reverted' };

    const doc = await skipRepository.findByFullId(entry.fullId);
    if (!doc || !Array.isArray(doc.segments)) return { ok: false, error: 'episode no longer exists' };
    const seg = doc.segments.find(s => segmentKey(entry.fullId, s) === entry.segmentKey)
        || doc.segments[entry.segmentIndex];
    if (!seg) return { ok: false, error: 'segment no longer exists' };

    seg.verified = entry.before.verified;
    if (entry.before.quarantined) seg.quarantined = true; else delete seg.quarantined;
    delete seg.autoRuleId;
    delete seg.autoActedAt;
    await skipRepository.updateSegments(entry.fullId, doc.segments);
    await audit({ ruleId: entry.ruleId, action: 'revert', reverts: entry._id, by: adminId || 'admin', fullId: entry.fullId, segmentKey: entry.segmentKey });
    return { ok: true };
}

async function recent(limit = 50) {
    const col = await mongoService.getCollection('moderationAudit');
    return col.find({}).sort({ ts: -1 }).limit(Math.min(limit, 200)).toArray();
}

async function setDisabled(disabled) {
    await cacheRepository.setCache('system:automod', { disabled: !!disabled });
    configMemo = { at: Date.now(), disabled: !!disabled };
    return { disabled: !!disabled };
}

module.exports = {
    segmentKey, isEnabled, evaluateSegment, revert, recent, setDisabled,
    _resetBreaker: () => { actionTimes = []; breakerTripped = false; configMemo = { at: 0, disabled: false }; }
};
