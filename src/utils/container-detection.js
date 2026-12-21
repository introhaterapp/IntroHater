/**
 * Detect video container from URL for byte-range HLS compatibility.
 */

function detectContainer(url) {
    if (!url) return 'unknown';
    const lower = url.toLowerCase().split('?')[0];
    if (lower.includes('.mkv') || lower.includes('matroska')) return 'mkv';
    if (lower.includes('.mp4') || lower.includes('.m4v')) return 'mp4';
    return 'unknown';
}

function canByteRangeSkipOnClient(container, clientInfo, faststart) {
    // Non-faststart MP4 (moov atom at the end of the file): every playlist
    // shape we generate starts with the file's first bytes, which carry no
    // moov, so strict (constrained) players cannot start playback at all.
    // Prefer Direct for those clients. Lenient clients keep the skip
    // attempt. faststart === true/null (unknown) changes nothing — the
    // probe fails open to the historical behavior.
    if (container === 'mp4' && faststart === false && clientInfo && clientInfo.needsConstrainedPlayer) return false;
    if (container === 'mp4' || container === 'unknown') return true;
    if (container === 'mkv' && clientInfo && !clientInfo.needsConstrainedPlayer) return true;
    return false;
}

module.exports = {
    detectContainer,
    canByteRangeSkipOnClient
};
