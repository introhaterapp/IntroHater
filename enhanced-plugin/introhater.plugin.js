/**
 * @name IntroHater
 * @description Skip intros, recaps, credits, and previews in Stremio Enhanced, using segment timings from the IntroHater community database.
 * @updateUrl https://raw.githubusercontent.com/introhaterapp/IntroHater/main/enhanced-plugin/introhater.plugin.js
 * @version 1.1.0
 * @author IntroHater
 */

// IntroHater for Stremio Enhanced.
//
// Written from scratch for the Stremio Enhanced plugin API
// (metadata block + StremioEnhancedAPI settings, as documented in
// the Stremio Enhanced wiki). Playback handling is plain DOM work:
// the plugin watches for the player's <video> element, works out
// which episode is playing from the page URL, asks the IntroHater
// API for that episode's segments, and offers a button to jump
// past a segment while it is on screen. It never auto-skips: the
// viewer always presses the button.
//
// The only network calls this file makes are reads against
// https://introhater.com/api/v1. No keys, no accounts, no
// analytics, nothing is sent anywhere else.

(() => {
    'use strict';

    const API_ROOT = 'https://introhater.com/api/v1';
    const TYPES = ['Intro', 'Recap', 'Outro', 'Credits', 'Preview'];

    // ------------------------------------------------------------------
    // Settings
    //
    // One toggle per segment type, plus one for the seek-bar markers.
    // Values are read once at startup and kept current through the
    // settings change listener, so the playback loop never has to
    // await anything.

    const prefs = {
        markers: true,
    };
    for (const t of TYPES) prefs[t] = t !== 'Preview';

    async function loadPrefs() {
        const defs = TYPES.map((t) => ({
            key: 'ih_show_' + t.toLowerCase(),
            type: 'toggle',
            label: 'Skip button for ' + t.toLowerCase(),
            defaultValue: t !== 'Preview',
        }));
        defs.push({
            key: 'ih_markers',
            type: 'toggle',
            label: 'Seek-bar markers',
            description: 'Mark segment positions on the seek bar.',
            defaultValue: true,
        });
        try {
            await StremioEnhancedAPI.registerSettings(defs);
            for (const t of TYPES) {
                const v = await StremioEnhancedAPI.getSetting('ih_show_' + t.toLowerCase());
                if (typeof v === 'boolean') prefs[t] = v;
                StremioEnhancedAPI.onSettingChange('ih_show_' + t.toLowerCase(), (nv) => {
                    prefs[t] = !!nv;
                });
            }
            const m = await StremioEnhancedAPI.getSetting('ih_markers');
            if (typeof m === 'boolean') prefs.markers = m;
            StremioEnhancedAPI.onSettingChange('ih_markers', (nv) => {
                prefs.markers = !!nv;
                drawMarkers();
            });
        } catch (e) {
            // Settings are a nicety; with the defaults above the
            // plugin still works if registration fails.
        }
    }

    // ------------------------------------------------------------------
    // Which episode is playing?
    //
    // Stremio puts the video id in the player URL, in the form
    // tt<imdb>:<season>:<episode> for episodes and a bare tt<imdb>
    // for movies. Scan the hash for that shape.

    function videoIdFromUrl() {
        const m = decodeURIComponent(window.location.hash || '').match(/tt\d+(?::\d+:\d+)?/);
        return m ? m[0] : null;
    }

    // ------------------------------------------------------------------
    // Segment fetching, with a per-episode session cache. A failed
    // fetch is retried once, a few seconds later; after that the
    // episode is left alone.

    const cache = new Map(); // videoId -> { segments } | { failed: true }

    async function fetchSegments(videoId) {
        if (cache.has(videoId)) return cache.get(videoId).segments || null;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const res = await fetch(API_ROOT + '/segments/' + videoId);
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const body = await res.json();
                const segments = (Array.isArray(body) ? body : [])
                    .filter((s) => s && typeof s.start === 'number' && typeof s.end === 'number' && s.end > s.start)
                    .map((s) => ({ start: s.start, end: s.end, label: s.label || 'Intro' }))
                    .sort((a, b) => a.start - b.start);
                cache.set(videoId, { segments });
                return segments;
            } catch (e) {
                if (attempt === 0) await new Promise((r) => setTimeout(r, 3000));
            }
        }
        cache.set(videoId, { failed: true });
        return null;
    }

    // ------------------------------------------------------------------
    // On-screen pieces: one skip button and one marker layer, both
    // owned by this plugin and removed when playback ends.

    const STYLE = `
        .ih-skip-btn {
            position: absolute; right: 4%; bottom: 12%;
            z-index: 9999; padding: 10px 22px;
            background: rgba(12, 12, 14, 0.82); color: #f5c518;
            border: 1px solid rgba(245, 197, 24, 0.65); border-radius: 6px;
            font: 600 15px/1.2 sans-serif; cursor: pointer;
        }
        .ih-skip-btn:hover { background: rgba(40, 36, 10, 0.92); }
        .ih-marker {
            position: absolute; top: 0; height: 100%;
            background: rgba(245, 197, 24, 0.55); pointer-events: none;
        }
    `;

    let styleEl = null;
    let buttonEl = null;
    let markerLayer = null;

    function ensureStyle() {
        if (styleEl) return;
        styleEl = document.createElement('style');
        styleEl.textContent = STYLE;
        document.head.appendChild(styleEl);
    }

    function playerShell(video) {
        // The positioned ancestor the button can anchor to: walk up
        // until an element that wraps the video with some room.
        let el = video.parentElement;
        while (el && el !== document.body) {
            const cs = window.getComputedStyle(el);
            if (cs.position === 'relative' || cs.position === 'absolute') return el;
            el = el.parentElement;
        }
        return video.parentElement || document.body;
    }

    function showButton(segment) {
        const video = state.video;
        if (!video) return;
        ensureStyle();
        if (!buttonEl) {
            buttonEl = document.createElement('button');
            buttonEl.className = 'ih-skip-btn';
            buttonEl.addEventListener('click', () => {
                if (state.active) {
                    state.video.currentTime = state.active.end;
                    state.dismissed = state.active;
                    hideButton();
                }
            });
        }
        const shell = playerShell(video);
        if (buttonEl.parentElement !== shell) shell.appendChild(buttonEl);
        buttonEl.textContent = 'Skip ' + segment.label;
        buttonEl.style.display = 'block';
    }

    function hideButton() {
        if (buttonEl) buttonEl.style.display = 'none';
    }

    function drawMarkers() {
        const video = state.video;
        if (markerLayer) { markerLayer.remove(); markerLayer = null; }
        if (!video || !prefs.markers || !state.segments || !video.duration) return;
        // Find the seek bar inside the player: the widest element in
        // the shell whose class mentions seeking. If there is none,
        // markers simply do not render; the button still works.
        const shell = playerShell(video);
        let bar = null;
        let best = 0;
        for (const el of shell.querySelectorAll('[class*="seek" i], [class*="progress" i]')) {
            const w = el.getBoundingClientRect().width;
            if (w > best) { best = w; bar = el; }
        }
        if (!bar) return;
        ensureStyle();
        if (window.getComputedStyle(bar).position === 'static') bar.style.position = 'relative';
        markerLayer = document.createElement('div');
        for (const s of state.segments) {
            if (!prefs[s.label]) continue;
            const mk = document.createElement('div');
            mk.className = 'ih-marker';
            mk.style.left = (100 * s.start / video.duration) + '%';
            mk.style.width = Math.max(0.3, 100 * (s.end - s.start) / video.duration) + '%';
            markerLayer.appendChild(mk);
        }
        bar.appendChild(markerLayer);
    }

    function teardownUi() {
        hideButton();
        if (buttonEl) { buttonEl.remove(); buttonEl = null; }
        if (markerLayer) { markerLayer.remove(); markerLayer = null; }
    }

    // ------------------------------------------------------------------
    // Playback state machine.

    const state = {
        videoId: null,
        video: null,
        segments: null,
        active: null,     // segment currently under the playhead
        dismissed: null,  // segment the viewer already skipped past
    };

    function onTick() {
        const video = state.video;
        if (!video || !state.segments) return;
        const now = video.currentTime;
        // Seeking back before a dismissed segment re-arms it.
        if (state.dismissed && now < state.dismissed.start - 2) state.dismissed = null;
        const hit = state.segments.find((s) => now >= s.start && now < s.end && prefs[s.label]);
        if (hit && hit !== state.dismissed) {
            if (state.active !== hit) {
                state.active = hit;
                showButton(hit);
            }
        } else {
            state.active = null;
            hideButton();
        }
    }

    async function attach(video) {
        if (state.video === video && state.videoId === videoIdFromUrl()) return;
        state.video = video;
        state.videoId = videoIdFromUrl();
        state.segments = null;
        state.active = null;
        state.dismissed = null;
        teardownUi();
        if (!state.videoId) return;
        video.addEventListener('timeupdate', onTick);
        video.addEventListener('seeked', onTick);
        video.addEventListener('loadedmetadata', drawMarkers);
        const segments = await fetchSegments(state.videoId);
        // The episode may have changed while the fetch was out.
        if (state.video !== video) return;
        state.segments = segments;
        drawMarkers();
        onTick();
    }

    function scan() {
        const video = document.querySelector('video');
        if (video) attach(video);
        else if (state.video) {
            state.video = null;
            state.videoId = null;
            state.segments = null;
            teardownUi();
        }
    }

    // ------------------------------------------------------------------

    loadPrefs();
    scan();
    setInterval(scan, 1000);
    window.addEventListener('hashchange', scan);
})();
