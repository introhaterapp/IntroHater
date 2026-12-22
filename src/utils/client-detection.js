/**
 * Detect Stremio client platform from User-Agent and Origin headers.
 */

function detectClient(userAgent = '', origin = '') {
    const ua = (userAgent || '').toLowerCase();
    const orig = (origin || '').toLowerCase();

    const isWebStremio = ua.includes('stremio/web') || orig.includes('strem.io') || orig.includes('stremio.com');
    // Fire TV model tokens all start with "aft" (AFTM, AFTB, AFTT, AFTS,
    // AFTR, AFTKM, AFTSS, ...) — enumerating three of them missed the rest
    // of the family, and an unmatched Fire Stick fell through to "desktop"
    // and got no TV stream variants (issue #20).
    const isFireTv = /\baft[a-z0-9]+\b/.test(ua) || ua.includes('fire tv') || ua.includes('firetv') || ua.includes('silk/');
    const isTizen = ua.includes('tizen');
    const isWebOs = ua.includes('webos') || ua.includes('web0s');
    const isSmartTv = ua.includes('hbbtv') || ua.includes('netcast') || ua.includes('smarttv') || ua.includes('smart-tv') || ua.includes('viera');
    const isAndroid = ua.includes('android') || ua.includes('exoplayer') || ua.includes('shield') || ua.includes('google tv') || ua.includes('bravia');
    const isAndroidTv = isAndroid && (ua.includes('android tv') || ua.includes('aft') || ua.includes('google tv') || ua.includes('bravia') || ua.includes('shield'));
    const isIos = ua.includes('iphone') || ua.includes('ipad') || (ua.includes('ios') && !ua.includes('stremio'));

    let client = 'desktop';
    if (isWebStremio) client = 'web';
    else if (isFireTv) client = 'fire-tv';
    else if (isTizen) client = 'tizen';
    else if (isWebOs) client = 'webos';
    else if (isSmartTv) client = 'smart-tv';
    else if (isAndroidTv) client = 'android-tv';
    else if (isAndroid) client = 'android';
    else if (isIos) client = 'ios';

    const needsConstrainedPlayer = isWebStremio || isAndroid || isFireTv || isTizen || isWebOs || isSmartTv;
    const canUseByteRangeHls = !needsConstrainedPlayer || isIos;
    const isDesktop = client === 'desktop';
    const isTvMobile = needsConstrainedPlayer;

    return {
        client,
        needsConstrainedPlayer,
        canUseByteRangeHls,
        isDesktop,
        isTvMobile,
        isWebStremio,
        isAndroid,
        isIos,
        isFireTv,
        isSmartTv
    };
}

function isProxyStreamUrl(url) {
    if (!url) return false;
    const lower = url.toLowerCase();
    return url.includes('/playback/') ||
        lower.includes('stremthru') ||
        lower.includes('mediafusion') ||
        lower.includes('aiostreams');
}

function buildHlsManifestUrl(baseUrl, params) {
    const {
        streamUrl,
        infoHash,
        id,
        userKeyPrefix,
        provider,
        rdKey,
        skipStart,
        skipEnd,
        skip2Start,
        skip2End,
        client,
        preferMp4
    } = params;

    const parts = [`${baseUrl}/hls/manifest.m3u8`];
    const query = [];

    if (infoHash) {
        query.push(`infoHash=${infoHash}`);
    } else if (streamUrl) {
        query.push(`stream=${encodeURIComponent(streamUrl)}`);
    }

    if (id) query.push(`id=${id}`);
    if (userKeyPrefix) query.push(`user=${userKeyPrefix}`);
    if (provider) query.push(`provider=${provider}`);
    if (rdKey) query.push(`rdKey=${rdKey}`);
    if (skipStart != null && skipEnd != null) {
        query.push(`start=${skipStart}`, `end=${skipEnd}`);
    }
    // Phase 0 WS4: chained second span (recap ending at the intro start).
    if (skip2Start != null && skip2End != null) {
        query.push(`start2=${skip2Start}`, `end2=${skip2End}`);
    }
    if (client) query.push(`client=${client}`);
    if (preferMp4) query.push('preferMp4=true');

    return parts[0] + '?' + query.join('&');
}

module.exports = {
    detectClient,
    isProxyStreamUrl,
    buildHlsManifestUrl
};
