const SECURITY = {
    TOKEN: {
        MAX_AGE_DAYS: 30,
        MIN_LENGTH: 32,
    },
    RATE_LIMITS: {
        GLOBAL: {
            WINDOW_MS: 60 * 60 * 1000,
            MAX_REQUESTS: 5000
        },
        SUBMIT: {
            WINDOW_MS: 15 * 60 * 1000,
            MAX_REQUESTS: 10
        },
        REPORT: {
            WINDOW_MS: 15 * 60 * 1000,
            MAX_REQUESTS: 5
        },
        SUBMISSION: {
            WINDOW_MS: 60 * 60 * 1000,
            MAX_REQUESTS: 5,
            MIN_GAP_MS: 2000
        },
        VOTING: {
            WINDOW_MS: 60 * 60 * 1000,
            MAX_REQUESTS: 5
        },
        // Arch plan item 5: dedicated brute-force limit for
        // POST /api/admin/login (env-tunable via ADMIN_LOGIN_MAX /
        // ADMIN_LOGIN_WINDOW_MS). Deliberately far stricter than the
        // global limiter — a human admin logs in a handful of times a
        // day; anything beyond this is a guessing attack.
        ADMIN_LOGIN: {
            WINDOW_MS: 15 * 60 * 1000,
            MAX_REQUESTS: 5
        },
        // Arch plan item 5: per-IP limit for the playback-facing
        // routes mounted at '/' (HLS manifest generation, /play,
        // Stremio stream/manifest) which previously sat outside every
        // limiter. Sized generously — see docs/RATE-LIMITS.md.
        PLAYBACK: {
            WINDOW_MS: 15 * 60 * 1000,
            MAX_REQUESTS: 600
        },
        // Arch plan item 5: defense-in-depth limit for the OIDC
        // session-gated /api/keys console routes.
        KEYS: {
            WINDOW_MS: 15 * 60 * 1000,
            MAX_REQUESTS: 120
        },
        // Arch plan item 5: limit for the OIDC login-adjacent pages
        // (/login, /callback, /logout) served by express-openid-connect.
        OIDC_PAGES: {
            WINDOW_MS: 15 * 60 * 1000,
            MAX_REQUESTS: 60
        }
    },
    SHUTDOWN: {
        FORCE_TIMEOUT_MS: 10000,
        MAINTENANCE_DELAY_MS: 60000
    }
};

const SEGMENTS = {
    DURATION: {
        MIN: 5,
        MAX: 300
    },
    GROUPING: {
        TIME_THRESHOLD: 10,
        MIN_VOTES: -3,
        MIN_VOTE_RATIO: -1
    }
};

const CACHE = {
    LEADERBOARD: {
        MAX_AGE_MS: 3600000
    }
};

const BATCH = {
    MAX_SIZE: 500
};

const SUBMISSION = {
    CHECK_EXPIRY_MS: 24 * 60 * 60 * 1000,
    UNIQUE_PER_VIDEO: true
};

const MAINTENANCE = {
    INTERVAL_MS: 24 * 60 * 60 * 1000,
    STARTUP_DELAY_MS: 60 * 1000
};


const REQUIRED_ENV_VARS = [
    'MONGODB_URI',
    'TOKEN_SECRET',
    'ADMIN_EMAILS'
];


const OPTIONAL_ENV_VARS = [
    'PORT',
    'PUBLIC_URL',
    'DATA_PROVIDER',
    'OMDB_API_KEY',
    'TMDB_API_KEY',
    'ANIME_TS_CLIENT_ID',
    'MEDIA_LOOKUP_API_KEY',
    'PUBLIC_READ_ENABLED',
    'PUBLIC_READ_RATE_LIMIT',
    'AUTH0_CLIENT_ID',
    'AUTH0_ISSUER_BASE_URL',
];

const DATA_PROVIDERS = ['OMDB', 'TMDB'];


function validateEnv() {
    const missing = [];
    const warnings = [];


    for (const varName of REQUIRED_ENV_VARS) {
        if (!process.env[varName]) {
            missing.push(varName);
        }
    }


    for (const varName of OPTIONAL_ENV_VARS) {
        if (!process.env[varName]) {
            warnings.push(varName);
        }
    }


    if (warnings.length > 0) {
        console.warn(`⚠️  Optional environment variables not set: ${warnings.join(', ')}`);
    }

    const dataProvider = (process.env.DATA_PROVIDER || 'OMDB').toUpperCase();
    if (process.env.DATA_PROVIDER && !DATA_PROVIDERS.includes(dataProvider)) {
        console.warn(`⚠️  Invalid DATA_PROVIDER "${process.env.DATA_PROVIDER}", defaulting to OMDB`);
    }

    if (missing.length > 0) {
        console.error('\n❌ FATAL: Missing required environment variables:');
        missing.forEach(v => console.error(`   - ${v}`));
        console.error('\n   Please set these in your .env file or environment.');
        console.error('   See .env.example for reference.\n');
        process.exit(1);
    }

    // Additional validation for OIDC
    const issuer = process.env.AUTH0_ISSUER_BASE_URL;
    const clientId = process.env.AUTH0_CLIENT_ID;
    if (clientId && issuer) {
        try {
            const url = new URL(issuer);
            if (url.protocol !== 'https:') {
                console.warn(`⚠️  AUTH0_ISSUER_BASE_URL should use HTTPS: ${issuer}`);
            }
            // Check if it's likely a misconfigured local URL
            if (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname.includes('introhater.com')) {
                console.warn(`⚠️  AUTH0_ISSUER_BASE_URL looks like a local or app-specific URL: ${issuer}. It should typically be your Auth0 domain (e.g., https://dev-xxxx.us.auth0.com).`);
            }
            // Check for common incorrect suffixes
            if (url.pathname !== '/' && url.pathname !== '') {
                console.warn(`⚠️  AUTH0_ISSUER_BASE_URL contains a path suffix (${url.pathname}). It should usually just be the base domain (e.g., https://dev-xxxx.us.auth0.com).`);
            }
        } catch {
            console.error(`❌ INVALID AUTH0_ISSUER_BASE_URL: ${issuer}. Must be a valid URL.`);
        }
    }

    console.log('✅ Environment validation passed');
}

const OMDB = {
    API_KEY: process.env.OMDB_API_KEY,
    BASE_URL: 'https://www.omdbapi.com'
};

const TMDB = {
    API_KEY: process.env.TMDB_API_KEY,
    BASE_URL: 'https://api.themoviedb.org/3'
};

const ANIME_TS = {
    // B-3: env only — the client ID must never be committed to source.
    // When unset, ExternalSourceE features degrade gracefully (callers check).
    CLIENT_ID: process.env.ANIME_TS_CLIENT_ID || null,
    BASE_URL: 'https://upstream.invalid/graphql'
};

const INTRO_LOOKUP = {
    BASE_URL: 'https://upstream.invalid'
};

const MEDIA_LOOKUP = {
    // Per-episode media lookup service. It is a different service from IntroLookup
    // above, with a different response shape. This used to point at the other service's host, so
    // every MediaLookup lookup silently hit the wrong service.
    BASE_URL: 'https://upstream.invalid/v4',
    // Optional. Env only, never committed. Without a key the API allows
    // 5,000 lookups/day per IP; with one it allows 100,000/day.
    API_KEY: process.env.MEDIA_LOOKUP_API_KEY || null
};

const DUMP_IMPORT = {
    // A public segment catalog publishes its whole database as a daily JSON
    // dump. The importer is opt-in: it only runs when the env flag is
    // set to 'true', so a deploy never starts an import on its own.
    DUMP_URL: 'https://upstream.invalid/api/dump',
    // The dump is also published as a daily GitHub release asset; the
    // importer resolves the current asset URL from the Releases API
    // and only falls back to DUMP_URL when that lookup fails.
    RELEASES_API_URL: 'https://api.github.com/repos/ExternalSourceC-TV/external-source-c/releases/latest',
    DUMP_ASSET_NAME: 'external-source-c-dump.json',
    ENABLED: process.env.DUMP_IMPORT_ENABLED === 'true'
};

const SERVER = {
    PORT: process.env.PORT || 7005,
    PUBLIC_URL: process.env.PUBLIC_URL
};

const STATS = {
    EXTERNAL_ESTIMATE: 145000,
    REFRESH_INTERVAL_MS: 15 * 60 * 1000
};

const MANIFEST = {
    ID: "org.introhater",
    VERSION: "2.1.0",
    NAME: "IntroHater",
    DESCRIPTION: "Universal Skip Intro for Stremio (TV/Mobile/PC)",
    resources: ["stream"],
    types: ["movie", "series", "anime"],
    idPrefixes: ["tt"]
};

const PROBE = {
    TIMEOUT_MS: 15000,
    SPLICE_TIMEOUT_MS: 20000,
    CHAPTER_TIMEOUT_MS: 10000,
    CACHE_TTL_MS: 30 * 60 * 1000
};

module.exports = {
    SECURITY,
    SEGMENTS,
    CACHE,
    BATCH,
    SUBMISSION,
    MAINTENANCE,
    REQUIRED_ENV_VARS,
    OPTIONAL_ENV_VARS,
    validateEnv,
    DATA_PROVIDERS,
    OMDB,
    TMDB,
    ANIME_TS,
    INTRO_LOOKUP,
    MEDIA_LOOKUP,
    DUMP_IMPORT,
    SERVER,
    STATS,
    MANIFEST,
    PROBE
};