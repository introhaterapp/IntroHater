

const swaggerJsdoc = require('swagger-jsdoc');

const options = {
    definition: {
        openapi: '3.0.0',
        info: {
            title: 'IntroHater API',
            version: '2.1.0',
            description: 'API for managing intro skip segments for videos. IntroHater automatically skips intros, outros, and recaps in Stremio. The Stremio addon/playback protocol surface (manifest, stream, HLS, subtitle endpoints) is documented separately in docs/STREMIO_PROTOCOL.md.\n\n**Data license:** the segment data served by this API is available under the Open Database License (ODbL) v1.0 (https://opendatacommons.org/licenses/odbl/1-0/). Attribute IntroHater. The ODbL covers the data only; the IntroHater code is under the license in the repository (see `license` below).',
            contact: {
                name: 'IntroHater',
                url: 'https://github.com/introhaterapp/IntroHater'
            },
            license: {
                name: 'MIT',
                url: 'https://opensource.org/licenses/MIT'
            }
        },
        servers: [
            {
                url: 'https://introhater.com',
                description: 'Production server'
            }
        ],
        components: {
            securitySchemes: {
                ApiKeyAuth: {
                    type: 'apiKey',
                    in: 'header',
                    name: 'X-API-Key',
                    description: 'API key for the versioned /api/v1 endpoints. Keys carry permissions (read:segments, write:segments, read:stats). Segment reads (GET /api/v1/segments/{videoId} and GET /api/v1/skipSegments) are public and need no key; a key is required for writes and stats, and is optional on reads, where it gives the request its own rate-limit budget. Create one in the API console (session login required).'
                },
                SessionAuth: {
                    type: 'apiKey',
                    in: 'cookie',
                    name: 'appSession',
                    description: 'Auth0 session cookie set by the web login. Used by the /api/keys console endpoints. Debrid-key authentication is NOT a header scheme: the unversioned /api endpoints take the debrid key as an `rdKey` field in the JSON request body (documented per-endpoint).'
                },
                AdminSession: {
                    type: 'apiKey',
                    in: 'cookie',
                    name: 'ih_admin_session',
                    description: 'Admin session cookie. Obtain it via POST /api/admin/login (the one endpoint that takes the ADMIN_PASSWORD); it is signed, httpOnly, SameSite=Lax and valid for 8 hours. Browsers send it automatically after login — Swagger UI cannot attach it for you, so use the admin panel at /admin.html for interactive admin calls.'
                }
            },
            schemas: {
                Error: {
                    type: 'object',
                    properties: {
                        error: {
                            type: 'string',
                            description: 'Error message'
                        }
                    }
                },
                Segment: {
                    type: 'object',
                    description: 'A skip segment as stored and returned by the segment endpoints. Some segments carry a subset of these fields.',
                    properties: {
                        videoId: { type: 'string', example: 'tt3107288:1:1', description: 'IMDb episode ID (tt<id>:<season>:<episode>), added at read time.' },
                        start: { type: 'number', example: 120.5, description: 'Segment start, seconds into the episode.' },
                        end: { type: 'number', example: 180.2, description: 'Segment end, seconds into the episode.' },
                        label: { type: 'string', example: 'Intro', description: 'Intro, Outro, Recap, Preview, etc.' },
                        votes: { type: 'integer', example: 3, description: 'Net community vote count.' },
                        verified: { type: 'boolean', example: false },
                        confidence: { type: 'number', example: 0.75, description: 'Serve confidence, 0 to 1: how strongly the stored evidence backs this timing. Computed from the segment alone: 0.5 base, +0.2 when verified, plus 0.05 per net ballot (capped at ±0.2), plus 0.05 per additional agreeing submission in its cluster (capped at +0.25), minus 0.1 per report. Present on the segment read endpoints (GET /api/v1/segments/{videoId}, GET /api/v1/skipSegments, GET /api/segments/{videoId}).' },
                        submissionCount: { type: 'integer', example: 2, description: 'How many stored submissions agree on this timing (the size of its consensus cluster, soft-deleted submissions excluded; minimum 1). Present on the same read endpoints as confidence.' },
                        source: { type: 'string', example: 'community', description: 'Contributor user ID for community segments.' },
                        seriesSkip: { type: 'boolean', example: false, description: 'True when the segment applies to every episode of the series.' },
                        contributors: { type: 'array', items: { type: 'string' } },
                        createdAt: { type: 'string', format: 'date-time' }
                    }
                },
                SponsorBlockSegment: {
                    type: 'object',
                    description: 'A skip segment in the SponsorBlock wire format (see GET /api/v1/skipSegments). UUID is derived deterministically (UUID v5) from videoId, category, start and end because stored segments carry no id. videoDuration and userID from upstream SponsorBlock are not present: IntroHater stores no episode runtime and does not expose contributor identities.',
                    properties: {
                        segment: { type: 'array', items: { type: 'number' }, example: [0, 92], description: '[start, end] in seconds.' },
                        UUID: { type: 'string', format: 'uuid' },
                        category: { type: 'string', enum: ['intro', 'outro', 'preview'], example: 'intro' },
                        actionType: { type: 'string', enum: ['skip'], example: 'skip' },
                        locked: { type: 'integer', enum: [0, 1], example: 0, description: '1 when the segment is verified.' },
                        votes: { type: 'integer', example: 3 },
                        confidence: { type: 'number', example: 0.75, description: 'Serve confidence, 0 to 1 (see the Segment schema for the formula). Carried over from the native segment when present.' },
                        submissionCount: { type: 'integer', example: 2, description: 'Stored submissions agreeing on this timing (see the Segment schema). Carried over from the native segment when present.' }
                    }
                },
                Stats: {
                    type: 'object',
                    properties: {
                        users: { type: 'number', example: 1250 },
                        skips: { type: 'number', example: 150000 },
                        savedTime: { type: 'number', example: 3600000 },
                        showCount: { type: 'number', example: 5000 },
                        episodeCount: { type: 'number', example: 25000 }
                    }
                },
                LeaderboardUser: {
                    type: 'object',
                    properties: {
                        rank: { type: 'number', example: 1 },
                        userId: { type: 'string', example: 'a1b2c3d4' },
                        name: { type: 'string', nullable: true, example: 'devfox' },
                        segments: { type: 'number', example: 150 },
                        votes: { type: 'number', example: 500 }
                    }
                },
                ActivityItem: {
                    type: 'object',
                    properties: {
                        videoId: { type: 'string', example: 'tt3107288:1:3' },
                        title: { type: 'string', example: 'Attack on Titan' },
                        episode: { type: 'string', example: 'S1E3' },
                        label: { type: 'string', example: 'Intro' },
                        timestamp: { type: 'string', format: 'date-time' }
                    }
                },
                SearchResult: {
                    type: 'object',
                    properties: {
                        Title: { type: 'string', example: 'Breaking Bad' },
                        Year: { type: 'string', example: '2008' },
                        Type: { type: 'string', example: 'series', enum: ['series', 'movie', 'episode'] },
                        Poster: { type: 'string', example: 'https://image.tmdb.org/t/p/w500/poster.jpg', nullable: true },
                        imdbID: { type: 'string', example: 'tt0903747', nullable: true, description: 'Null when the provider could not resolve an IMDb ID for this hit.' },
                        inCatalog: { type: 'boolean', example: true, description: 'Present and true when this hit came from the IntroHater catalog itself.' }
                    }
                },
                CatalogEntry: {
                    type: 'object',
                    properties: {
                        imdbId: { type: 'string', example: 'tt0903747' },
                        title: { type: 'string', example: 'Breaking Bad' },
                        year: { type: 'string', example: '2008–2013' },
                        type: { type: 'string', example: 'show' },
                        poster: { type: 'string', nullable: true },
                        totalSegments: { type: 'integer', example: 62 },
                        addedAt: { type: 'string', format: 'date-time' },
                        lastUpdated: { type: 'string', format: 'date-time' }
                    }
                },
                DebridKeyField: {
                    type: 'object',
                    properties: {
                        rdKey: { type: 'string', description: 'Debrid provider API key (Real-Debrid by default). Also accepted as `debridKey`.' },
                        provider: { type: 'string', example: 'realdebrid', description: 'Debrid provider id: realdebrid, torbox, premiumize, alldebrid.' }
                    }
                },
                ApiKeyObject: {
                    type: 'object',
                    properties: {
                        id: { type: 'string' },
                        name: { type: 'string', example: 'My Jellyfin plugin' },
                        key: { type: 'string', description: 'Only returned once, at creation time.' },
                        permissions: { type: 'array', items: { type: 'string' }, example: ['read:segments'] },
                        createdAt: { type: 'string', format: 'date-time' }
                    }
                },
                Banner: {
                    type: 'object',
                    properties: {
                        message: { type: 'string' },
                        level: { type: 'string', example: 'info' },
                        enabled: { type: 'boolean' }
                    }
                }
            }
        },
        tags: [
            { name: 'Public', description: 'Public endpoints (no auth required)' },
            { name: 'Segments', description: 'Skip segment lookup and submission' },
            { name: 'Catalog', description: 'Browsing and searching the title catalog' },
            { name: 'User', description: 'User operations (debrid key in request body)' },
            { name: 'API Keys', description: 'API key console (session login required)' },
            { name: 'Admin', description: 'Admin operations (session cookie via POST /api/admin/login)' }
        ]
    },
    apis: [
        './src/routes/*.js'
    ]
};

const swaggerSpec = swaggerJsdoc(options);

module.exports = swaggerSpec;
