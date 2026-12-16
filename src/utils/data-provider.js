const axios = require('axios');
const { OMDB, TMDB } = require('../config/constants');

const DATA_PROVIDERS = ['OMDB', 'TMDB'];

function getDataProvider() {
    const provider = (process.env.DATA_PROVIDER || 'OMDB').toUpperCase();
    return DATA_PROVIDERS.includes(provider) ? provider : 'OMDB';
}

function mapTmdbFindResult(findData) {
    const movie = findData?.movie_results?.[0];
    if (movie) {
        return {
            Title: movie.title,
            Year: movie.release_date ? movie.release_date.substring(0, 4) : '????',
            Poster: movie.poster_path ? `https://image.tmdb.org/t/p/w500${movie.poster_path}` : null
        };
    }

    const tv = findData?.tv_results?.[0];
    if (tv) {
        return {
            Title: tv.name,
            Year: tv.first_air_date ? tv.first_air_date.substring(0, 4) : '????',
            Poster: tv.poster_path ? `https://image.tmdb.org/t/p/w500${tv.poster_path}` : null
        };
    }

    return null;
}

function mapTmdbItemToOmdbSearch(item) {
    const isTv = item.media_type === 'tv';
    const title = isTv ? item.name : item.title;
    const yearSource = isTv ? item.first_air_date : item.release_date;

    return {
        Title: title || 'Unknown Title',
        Year: yearSource ? yearSource.substring(0, 4) : '????',
        Type: isTv ? 'series' : 'movie',
        Poster: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : 'N/A',
        imdbID: null
    };
}

async function fetchTmdbExternalId(tmdbId, mediaType) {
    const apiKey = process.env.TMDB_API_KEY;
    if (!apiKey) return null;

    const endpoint = mediaType === 'tv' ? 'tv' : 'movie';
    try {
        const response = await axios.get(`${TMDB.BASE_URL}/${endpoint}/${tmdbId}/external_ids`, {
            params: { api_key: apiKey }
        });
        return response.data?.imdb_id || null;
    } catch {
        // One bad external-id lookup must not fail the whole search.
        return null;
    }
}

async function fetchMetadataFromProvider(imdbId, provider = getDataProvider()) {
    const omdbKey = process.env.OMDB_API_KEY;
    const tmdbKey = process.env.TMDB_API_KEY;

    if (provider === 'OMDB' && omdbKey) {
        const response = await axios.get(`${OMDB.BASE_URL}/`, {
            params: { i: imdbId, apikey: omdbKey }
        });
        if (response.data && response.data.Response !== 'False') {
            return {
                Title: response.data.Title,
                Year: response.data.Year,
                Type: response.data.Type,
                Poster: response.data.Poster !== 'N/A' ? response.data.Poster : null
            };
        }
        return null;
    }

    if (provider === 'TMDB' && tmdbKey) {
        const response = await axios.get(`${TMDB.BASE_URL}/find/${imdbId}`, {
            params: {
                api_key: tmdbKey,
                language: 'en-US',
                external_source: 'imdb_id'
            }
        });
        return mapTmdbFindResult(response.data);
    }

    return null;
}

function providerError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

const OMDB_MAX_PAGES = 3; // 10 results per page

async function searchOmdb(query, omdbKey) {
    const items = [];
    const seen = new Set();
    let totalResults = Infinity;

    for (let page = 1; page <= OMDB_MAX_PAGES && items.length < totalResults; page++) {
        const response = await axios.get(`${OMDB.BASE_URL}/`, {
            params: { s: query, apikey: omdbKey, page }
        });
        const pageItems = response.data?.Search;
        if (!pageItems || response.data.Response === 'False') break;

        totalResults = parseInt(response.data.totalResults, 10) || items.length + pageItems.length;
        for (const item of pageItems) {
            if (item.imdbID && !seen.has(item.imdbID)) {
                seen.add(item.imdbID);
                items.push(item);
            }
        }
    }

    return items;
}

async function searchTmdb(query, tmdbKey) {
    const response = await axios.get(`${TMDB.BASE_URL}/search/multi`, {
        params: {
            query,
            api_key: tmdbKey,
            include_adult: false,
            language: 'en-US'
        }
    });

    const candidates = (response.data?.results || [])
        .filter((item) => item.media_type === 'movie' || item.media_type === 'tv')
        .slice(0, 10);

    // Keep hits whose IMDb ID cannot be resolved (imdbID: null) instead of
    // silently dropping them — the caller/UI decides what it can do with
    // them, and a found title is no longer indistinguishable from "no
    // results", which was the core of issue #23.
    return Promise.all(
        candidates.map(async (item) => {
            const mapped = mapTmdbItemToOmdbSearch(item);
            mapped.imdbID = await fetchTmdbExternalId(item.id, item.media_type);
            return mapped;
        })
    );
}

// Throws (with err.code) when search cannot be performed at all:
//   SEARCH_NOT_CONFIGURED — the selected provider has no API key set
//   SEARCH_PROVIDER_ERROR — the provider request itself failed
// Callers decide how to present that; an empty result set is only ever
// returned when the provider genuinely found nothing.
async function searchWithProvider(query, provider = getDataProvider()) {
    if (!query) return { Search: [] };

    const omdbKey = process.env.OMDB_API_KEY;
    const tmdbKey = process.env.TMDB_API_KEY;

    try {
        if (provider === 'OMDB') {
            if (!omdbKey) {
                throw providerError('SEARCH_NOT_CONFIGURED', 'OMDB_API_KEY is not set');
            }
            return { Search: await searchOmdb(query, omdbKey) };
        }

        if (provider === 'TMDB') {
            if (!tmdbKey) {
                throw providerError('SEARCH_NOT_CONFIGURED', 'TMDB_API_KEY is not set');
            }
            return { Search: await searchTmdb(query, tmdbKey) };
        }
    } catch (error) {
        if (error.code) throw error;
        throw providerError('SEARCH_PROVIDER_ERROR', `Search provider request failed: ${error.message}`);
    }

    throw providerError('SEARCH_NOT_CONFIGURED', `Unknown data provider: ${provider}`);
}

module.exports = {
    DATA_PROVIDERS,
    getDataProvider,
    mapTmdbFindResult,
    mapTmdbItemToOmdbSearch,
    fetchMetadataFromProvider,
    searchWithProvider
};
