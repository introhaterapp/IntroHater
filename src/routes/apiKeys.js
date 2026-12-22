const express = require('express');
const router = express.Router();
const apiKeyService = require('../services/apiKey');
const eventsService = require('../services/events');


const requireAuth = (req, res, next) => {
    if (!req.oidc || !req.oidc.isAuthenticated()) {
        return res.status(401).json({ error: 'Authentication required' });
    }
    next();
};


const requireAdmin = (req, res, next) => {
    // filter(Boolean) matters: ''.split(',') yields [''], which would let an
    // empty-string email or id match when the env vars are unset.
    const adminEmails = (process.env.ADMIN_EMAILS || '').split(',').map(email => email.trim().toLowerCase()).filter(Boolean);
    const adminGithubIds = (process.env.ADMIN_GITHUB_IDS || '').split(',').map(id => id.trim()).filter(Boolean);
    const user = req.oidc && req.oidc.user;
    const githubId = user && user.sub ? user.sub.split('|')[1] : undefined;
    // The email path requires a verified email; an unverified profile email
    // is attacker-controlled at some providers.
    const emailOk = !!(user && user.email && user.email_verified === true &&
        adminEmails.includes(String(user.email).toLowerCase()));
    const githubOk = !!(githubId && adminGithubIds.includes(githubId));

    if (!req.oidc || !req.oidc.isAuthenticated() || !user || !(emailOk || githubOk)) {
        return res.status(403).json({ error: 'Admin access required' });
    }
    next();
};


router.use(requireAuth);


/**
 * @swagger
 * /api/keys:
 *   get:
 *     summary: List your API keys
 *     tags: [API Keys]
 *     security:
 *       - SessionAuth: []
 *     responses:
 *       200:
 *         description: Your keys (key values are not returned)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 keys:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/ApiKeyObject'
 *       401:
 *         description: Not logged in
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/', async (req, res) => {
    try {
        const userId = req.oidc.user.sub;
        const keys = await apiKeyService.getKeysByUser(userId);

        const sanitizedKeys = keys.map(key => ({
            id: key._id,
            name: key.name,
            permissions: key.permissions,
            createdAt: key.createdAt,
            lastUsed: key.lastUsed,
            isActive: key.isActive,
            partialKey: key.key
                ? `${key.key.substring(0, 4)}...${key.key.substring(key.key.length - 4)}`
                : `${key.keyPrefix || ''}...`
        }));

        res.json({ keys: sanitizedKeys });
    } catch (error) {
        console.error('Error retrieving API keys:', error);
        res.status(500).json({ error: 'Failed to retrieve API keys' });
    }
});


/**
 * @swagger
 * /api/keys/usage:
 *   get:
 *     summary: Your API key usage statistics
 *     tags: [API Keys]
 *     security:
 *       - SessionAuth: []
 *     parameters:
 *       - in: query
 *         name: startDate
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: endDate
 *         schema: { type: string, format: date }
 *     responses:
 *       200:
 *         description: Usage records for your keys
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 usage:
 *                   type: array
 *                   items:
 *                     type: object
 *                     additionalProperties: true
 *       401:
 *         description: Not logged in
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/usage', async (req, res) => {
    try {
        const userId = req.oidc.user.sub;
        const { startDate, endDate } = req.query;

        // Get all keys for this user
        const keys = await apiKeyService.getKeysByUser(userId);

        // Fetch usage for each key
        const usagePromises = keys.map(async (key) => {
            const stats = await apiKeyService.getUsageStats(key._id, startDate, endDate);
            return {
                keyId: key._id,
                keyName: key.name,
                stats
            };
        });

        const results = await Promise.all(usagePromises);
        res.json({ usage: results });
    } catch (error) {
        console.error('Error retrieving user API usage:', error);
        res.status(500).json({ error: 'Failed to retrieve usage statistics' });
    }
});


/**
 * @swagger
 * /api/keys:
 *   post:
 *     summary: Create an API key
 *     tags: [API Keys]
 *     security:
 *       - SessionAuth: []
 *     description: One active key per user. The full key value is returned only in this response.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name: { type: string, example: My Jellyfin plugin }
 *               permissions:
 *                 type: array
 *                 items: { type: string }
 *                 default: ['read:segments']
 *     responses:
 *       201:
 *         description: Key created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 apiKey:
 *                   $ref: '#/components/schemas/ApiKeyObject'
 *       400:
 *         description: Missing key name
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Not logged in
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/', async (req, res) => {
    try {
        const { name, permissions } = req.body;
        if (!name) {
            return res.status(400).json({ error: 'API key name is required' });
        }

        // P-2: permissions must come from the known allowlist — arbitrary
        // strings used to be stored verbatim on the key.
        const ALLOWED_PERMISSIONS = ['read:segments', 'write:segments', 'read:stats'];
        let grantedPermissions = ['read:segments'];
        if (permissions !== undefined) {
            if (!Array.isArray(permissions) || permissions.length === 0) {
                return res.status(400).json({ error: 'permissions must be a non-empty array' });
            }
            const invalid = permissions.filter(p => !ALLOWED_PERMISSIONS.includes(p));
            if (invalid.length > 0) {
                return res.status(400).json({
                    error: `Unknown permissions: ${invalid.join(', ')}. Allowed: ${ALLOWED_PERMISSIONS.join(', ')}`
                });
            }
            grantedPermissions = [...new Set(permissions)];
        }

        const userId = req.oidc.user.sub;
        const apiKey = await apiKeyService.generateApiKey(
            userId,
            name,
            grantedPermissions
        );

        // Account event: a key creation is the first thing a new API
        // user observably does here (signup itself happens at the
        // identity provider). The key value and name are never recorded.
        eventsService.recordFromRequest({
            type: 'account',
            signal: 'api-key-created',
            endpoint: '/api/keys',
            status: 201,
            auth: 'session',
            visitor: eventsService.visitorHashForActor('user:' + userId)
        }, req, '/api/keys');
        res.status(201).json({
            message: 'API key created successfully',
            apiKey: {
                id: apiKey._id,
                name: apiKey.name,
                key: apiKey.key,
                permissions: apiKey.permissions,
                createdAt: apiKey.createdAt
            }
        });
    } catch (error) {
        console.error('Error generating API key:', error);
        res.status(500).json({ error: 'Failed to generate API key' });
    }
});


/**
 * @swagger
 * /api/keys/{id}:
 *   delete:
 *     summary: Revoke one of your API keys
 *     tags: [API Keys]
 *     security:
 *       - SessionAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Key revoked
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *       403:
 *         description: Key belongs to another user
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       404:
 *         description: Key not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.delete('/:id', async (req, res) => {
    try {
        const userId = req.oidc.user.sub;
        const keyId = req.params.id;


        const keys = await apiKeyService.getKeysByUser(userId);
        const keyBelongsToUser = keys.some(key => key._id.toString() === keyId);

        if (!keyBelongsToUser) {
            return res.status(403).json({ error: 'You do not have permission to revoke this API key' });
        }

        const revoked = await apiKeyService.revokeKey(keyId);
        if (revoked) {
            res.json({ message: 'API key revoked successfully' });
        } else {
            res.status(404).json({ error: 'API key not found' });
        }
    } catch (error) {
        console.error('Error revoking API key:', error);
        res.status(500).json({ error: 'Failed to revoke API key' });
    }
});




/**
 * @swagger
 * /api/keys/admin/all:
 *   get:
 *     summary: "Admin: list all API keys"
 *     tags: [API Keys]
 *     security:
 *       - SessionAuth: []
 *     responses:
 *       200:
 *         description: All keys across users
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       403:
 *         description: Admin access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/admin/all', requireAdmin, async (req, res) => {
    try {
        const keys = await apiKeyService.getKeysWithUserInfo();

        res.json({
            keys: keys.map(key => ({
                ...key,
                _id: key._id,
                userName: key.userName || key.userEmail || key.userId,
                lastUsed: key.lastUsed || null
            }))
        });
    } catch (error) {
        console.error('Error retrieving all API keys:', error);
        res.status(500).json({ error: 'Failed to retrieve API keys' });
    }
});


/**
 * @swagger
 * /api/keys/admin/usage:
 *   get:
 *     summary: "Admin: usage statistics for all keys"
 *     tags: [API Keys]
 *     security:
 *       - SessionAuth: []
 *     responses:
 *       200:
 *         description: Aggregated usage stats
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 stats:
 *                   type: object
 *                   additionalProperties: true
 *       403:
 *         description: Admin access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/admin/usage', requireAdmin, async (req, res) => {
    try {
        const { startDate, endDate } = req.query;
        const stats = await apiKeyService.getUsageForAllKeys(startDate, endDate);
        res.json({ stats });
    } catch (error) {
        console.error('Error retrieving API usage stats:', error);
        res.status(500).json({ error: 'Failed to retrieve API usage statistics' });
    }
});


/**
 * @swagger
 * /api/keys/admin/{id}:
 *   delete:
 *     summary: "Admin: revoke any API key"
 *     tags: [API Keys]
 *     security:
 *       - SessionAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Key revoked
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *       403:
 *         description: Admin access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       404:
 *         description: Key not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.delete('/admin/:id', requireAdmin, async (req, res) => {
    try {
        const keyId = req.params.id;
        const revoked = await apiKeyService.revokeKey(keyId);

        if (revoked) {
            res.json({ message: 'API key revoked successfully' });
        } else {
            res.status(404).json({ error: 'API key not found' });
        }
    } catch (error) {
        console.error('Error revoking API key:', error);
        res.status(500).json({ error: 'Failed to revoke API key' });
    }
});

module.exports = router;