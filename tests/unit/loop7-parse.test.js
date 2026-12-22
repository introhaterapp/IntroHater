// Loop 7 — parseFullId: the canonical fullId parser. The naive
// split(':')[0] parse produced seriesId 'kitsu'/'mal' and wrong
// season/episode for every prefixed ID family (audit F14/F16).
const { parseFullId } = require('../../src/utils/validate');

describe('parseFullId', () => {
    test('IMDb episode', () => {
        expect(parseFullId('tt0903747:1:2')).toEqual(
            { seriesId: 'tt0903747', season: 1, episode: 2, isEpisode: true });
    });
    test('IMDb bare series / movie', () => {
        expect(parseFullId('tt0903747')).toEqual(
            { seriesId: 'tt0903747', season: null, episode: null, isEpisode: false });
    });
    test('kitsu episode: series is two parts, last part is the episode, season implied 1', () => {
        expect(parseFullId('kitsu:12345:7')).toEqual(
            { seriesId: 'kitsu:12345', season: 1, episode: 7, isEpisode: true });
    });
    test('kitsu bare series', () => {
        expect(parseFullId('kitsu:12345')).toEqual(
            { seriesId: 'kitsu:12345', season: null, episode: null, isEpisode: false });
    });
    test('mal episode: series is two parts, then season and episode', () => {
        expect(parseFullId('mal:5114:2:3')).toEqual(
            { seriesId: 'mal:5114', season: 2, episode: 3, isEpisode: true });
    });
    test('anidb and tvdb follow the prefixed shape', () => {
        expect(parseFullId('anidb:999:1:1').seriesId).toBe('anidb:999');
        expect(parseFullId('tvdb:777:4:9')).toEqual(
            { seriesId: 'tvdb:777', season: 4, episode: 9, isEpisode: true });
    });
    test('empty and junk input degrade to a bare series result', () => {
        expect(parseFullId('').seriesId).toBe('');
        expect(parseFullId(null).isEpisode).toBe(false);
        expect(parseFullId('tt0903747:1').isEpisode).toBe(false);
    });
});
