// Copyright (C) 2026 IntroHater
//
// IntroHater plugin for Stremio Enhanced.
//
// Mirrors the structure of the reference Stremio Enhanced plugin
// one self-contained
// file, an in-file metadata header, settings registered through
// StremioEnhancedAPI, episode detection from the player state with a
// URL-parsing fallback, per-type skip buttons, and no auto-skip — the
// viewer always presses the button. Segment data comes from the
// IntroHater API, which is keyless for reads, so this plugin sends no
// API key and has no key setting.

/**
 * @name IntroHater
 * @description Skip intros, recaps, credits, and previews in TV shows and movies in Stremio Enhanced using the IntroHater API
 * @updateUrl https://raw.githubusercontent.com/introhaterapp/IntroHater/main/enhanced-plugin/introhater.plugin.js
 * @version 1.0.0
 * @author IntroHater
 */
/* jshint esversion: 11, browser: true, devel: true */
/* global StremioEnhancedAPI */

(function() {
	"use strict";

	const PLUGIN_VERSION = "1.0.0";
	const SERVER_URL = "https://introhater.com/api/v1";
	const ACTIVE_BTN_ID = "introhater-active-btn";
	const MAX_RETRIES = 3;
	const RETRY_DELAY = 2000;
	// A 429's advertised reset can be a daily budget hours out; past this the
	// plugin gives up instead of parking the player on a timer. Same cap
	// the reference plugin uses.
	const MAX_RATE_LIMIT_WAIT = 30000;
	// Settings keys are prefixed so they cannot collide with another
	// plugin's settings in Stremio Enhanced's shared settings store.
	const SETTINGS_PREFIX = "introhater_";

	const SEGMENT_BUTTON_SETTINGS = {
		intro: "show_intro_button",
		recap: "show_recap_button",
		credits: "show_credits_button",
		preview: "show_preview_button"
	};
	const SEGMENT_TYPES = Object.keys(SEGMENT_BUTTON_SETTINGS);
	const SEGMENT_LABELS = Object.freeze({
		intro: "Skip Intro",
		recap: "Skip Recap",
		credits: "Skip Credits",
		preview: "Skip Preview"
	});
	const SEGMENT_COLORS = Object.freeze({
		intro: "rgba(255, 217, 0, 0.6)",
		recap: "rgba(255, 165, 0, 0.6)",
		credits: "rgba(100, 149, 237, 0.6)",
		preview: "rgba(144, 238, 144, 0.6)"
	});
	// The IntroHater API returns a `label` per segment; map it onto the
	// plugin's segment types. Unknown labels are ignored.
	const LABEL_TO_TYPE = Object.freeze({
		intro: "intro",
		recap: "recap",
		credits: "credits",
		credit: "credits",
		preview: "preview"
	});
	const HIDE_TIMEOUT = 5000;
	const SKIP_BUTTON_POSITION = Object.freeze({
		bottom: "130px",
		right: "10vh"
	});
	// Gap between the skip button and Stremio's next-episode card when it sits above it.
	const NEXT_CARD_GAP = 12;
	const SKIP_BUTTON_FADE = 500;
	// Quicker, so the button is mostly gone before the card finishes sliding in.
	const SKIP_BUTTON_FADE_OUT_FOR_CARD = 250;

	function capitalize(value) {
		const text = String(value || "");
		return text.charAt(0).toUpperCase() + text.slice(1);
	}

	function normalizeToggleValue(value) {
		if (value === undefined || value === null) return true;
		if (typeof value === "boolean") return value;
		if (typeof value === "string") return value !== "false" && value !== "0";
		return Boolean(value);
	}

	function emptySegments() {
		return {
			intro: [],
			recap: [],
			credits: [],
			preview: []
		};
	}

	// The one URL this plugin talks to:
	// GET /api/v1/segments/<imdbId>:<season>:<episode> — keyless, no headers
	// beyond Accept. A movie is just the bare IMDb id.
	function buildSegmentsUrl(imdbId, season, episode) {
		let videoId = String(imdbId);
		if (season != null && episode != null) videoId += `:${season}:${episode}`;
		return `${SERVER_URL}/segments/${encodeURIComponent(videoId)}`;
	}

	// The API answers with an array of segments in seconds:
	//   [{ start: 11, end: 13, label: "Intro", ... }, ...]
	// `end` can be null when a segment runs to the end of the file (typical
	// for credits); that is kept as null here and resolved against the
	// video's duration when the segment is used.
	function parseSegmentsResponse(json) {
		const segments = emptySegments();
		if (!Array.isArray(json)) return segments;
		for (const item of json) {
			if (!item || typeof item !== "object") continue;
			const type = LABEL_TO_TYPE[String(item.label || "").toLowerCase()];
			if (!type) continue;
			const start = Number(item.start);
			const end = item.end == null ? null : Number(item.end);
			if (!Number.isFinite(start)) continue;
			if (end !== null && !Number.isFinite(end)) continue;
			// Drop empty placeholders (0 to 0), the same filter the reference
			// plugin applies to its millisecond segments.
			if (!(start > 0 || (end || 0) > 0)) continue;
			segments[type].push({ start, end });
		}
		for (const type of SEGMENT_TYPES) {
			segments[type].sort((a, b) => a.start - b.start);
		}
		return segments;
	}

	// Which segment, if any, is on screen at `currentTime` (seconds). A
	// segment with a null end runs to the end of the video; before the
	// duration is known that is treated as open-ended.
	function computeActiveSegment(segments, currentTime, duration) {
		if (!segments) return null;
		for (const type of SEGMENT_TYPES) {
			const list = segments[type] || [];
			for (const segment of list) {
				const end = segment.end == null
					? (Number.isFinite(duration) && duration > 0 ? duration : Infinity)
					: segment.end;
				if (currentTime >= segment.start && currentTime < end) {
					return { type, start: segment.start, end };
				}
			}
		}
		return null;
	}

	// "metaId:season:episode" for an episode, "metaId" for a movie. The
	// trailing pair is matched first so an id containing a colon survives.
	function parseEpisodeTarget(episodeId) {
		const value = String(episodeId == null ? "" : episodeId).trim();
		if (!value) return null;
		const trailing = value.match(/^(.*?):(\d+):(\d+)$/);
		return {
			metaId: trailing ? trailing[1] : value,
			season: trailing ? trailing[2] : null,
			episode: trailing ? trailing[3] : null,
			isTvShow: Boolean(trailing)
		};
	}

	// The first IMDb id ("tt...") in a value, or null. The IntroHater API is
	// IMDb-keyed, so an episode without an IMDb id cannot be looked up.
	function imdbIdFrom(value) {
		if (value == null) return null;
		const match = String(value).match(/tt\d+/i);
		return match ? match[0] : null;
	}

	// How long a 429 asks us to wait, in milliseconds, bounded by
	// MAX_RATE_LIMIT_WAIT. 0 means "do not wait" (the advertised wait is
	// past the cap); a response with no usable hint falls back to
	// RETRY_DELAY.
	function rateLimitDelayMs(res) {
		let seconds = null;
		try {
			const raw = res && res.headers && typeof res.headers.get === "function"
				? res.headers.get("Retry-After")
				: null;
			if (raw) {
				const value = Number(raw);
				if (Number.isFinite(value) && value > 0) seconds = value;
				else {
					const dateMs = Date.parse(raw);
					if (Number.isFinite(dateMs)) seconds = (dateMs - Date.now()) / 1000;
				}
			}
		} catch (err) { /* fall through to the default delay */ }
		if (seconds === null || !(seconds > 0)) return RETRY_DELAY;
		return seconds * 1000 > MAX_RATE_LIMIT_WAIT ? 0 : Math.round(seconds * 1000);
	}

	class IntroHaterPlugin {
		constructor() {
			this.video = null;
			this.episodeId = null;
			this.title = null;
			this.segments = emptySegments();
			this.activeSegment = null;
			this.displayedSegmentType = null;
			this.skipButtonTimeout = null;
			this.overlayObserver = null;
			this.trackObserver = null;
			this.nextCardObserver = null;
			this.nextCard = null;
			this.onWindowResize = null;
			this.onTimeUpdate = null;
			this.onSeekedHandler = null;
			this.onMouseMoveHandler = null;
			this.onLoadedMetadataHandler = null;
			this.segmentButtonVisibility = Object.fromEntries(SEGMENT_TYPES.map((type) => [type, true]));
			this.settingsReady = this.initializeSettings();
			this._checkingPlayback = false;
			this._lastSeenUrl = null;
			this._lastStateContext = null;
			this._lastStateCheckAt = 0;
			this._lastVideoSource = null;
			this._checkTimer = null;
			this._observer = null;
			this.init();
		}

		init() {
			this._observer = new MutationObserver(() => {
				this.checkPlaybackChange();
			});
			this._observer.observe(document.body, {
				childList: true,
				subtree: true
			});
			this._checkTimer = setInterval(() => this.checkPlaybackChange(), 2000);
			this.checkPlaybackChange();
		}

		async initializeSettings() {
			if (typeof StremioEnhancedAPI === "undefined") {
				return;
			}

			if (window.__introhaterSettingsRegistered) {
				return;
			}

			try {
				const schema = [];
				for (const segmentType of SEGMENT_TYPES) {
					schema.push({
						key: SETTINGS_PREFIX + SEGMENT_BUTTON_SETTINGS[segmentType],
						type: "toggle",
						label: `Show ${capitalize(segmentType)} Button`,
						defaultValue: true
					});
				}

				await StremioEnhancedAPI.registerSettings(schema);
				window.__introhaterSettingsRegistered = true;

				if (typeof StremioEnhancedAPI.onSettingsSaved === "function") {
					StremioEnhancedAPI.onSettingsSaved(() => {
						this.loadSettings();
					});
				}
			} catch (err) {
				const message = err && err.message ? String(err.message) : "";
				if (message.includes("settings schema registered")) {
					window.__introhaterSettingsRegistered = true;
					return;
				}
				console.warn("[IntroHater] Failed to register settings:", err);
			}
		}

		async loadSettings() {
			if (typeof StremioEnhancedAPI === "undefined") {
				return;
			}

			const visibility = {};
			for (const [segmentType, settingKey] of Object.entries(SEGMENT_BUTTON_SETTINGS)) {
				visibility[segmentType] = normalizeToggleValue(await StremioEnhancedAPI.getSetting(SETTINGS_PREFIX + settingKey));
			}
			this.segmentButtonVisibility = visibility;
		}

		isSegmentButtonEnabled(segmentType) {
			return this.segmentButtonVisibility[segmentType] !== false;
		}

		getVideoSource(video) {
			if (!video) return null;
			return video.currentSrc || video.src || null;
		}

		async resolvePlaybackContext(urlChanged, sourceChanged) {
			const urlContext = (() => {
				const episodeId = this.extractEpisodeIdFromUrl();
				return episodeId ? { episodeId, title: null } : null;
			})();
			// Player state is authoritative but expensive to read, so it is
			// refreshed at most every couple of seconds and whenever the URL
			// or the video source changed — the same compromise the reference
			// plugin makes.
			const now = Date.now();
			const shouldRefreshState = urlChanged || sourceChanged || !this._lastStateContext || (now - this._lastStateCheckAt > 2000);
			if (!shouldRefreshState && !urlChanged) return urlContext || this._lastStateContext;
			if (shouldRefreshState) {
				this._lastStateCheckAt = now;
				this._lastStateContext = await this.getPlaybackContextFromState();
			}
			return this._lastStateContext || urlContext;
		}

		async checkPlaybackChange() {
			if (this._checkingPlayback) return;
			this._checkingPlayback = true;

			const video = document.querySelector("video");
			try {
				// Leaving the player ends this media. The player's controls, and
				// with them the skip button and timeline markers, go away with
				// it, so reopening the same episode in the same video element
				// has to start from scratch.
				if (!String(window.location.hash).startsWith("#/player")) {
					if (this.video || this.episodeId) this.cleanup();
					return;
				}
				if (!video) return;
				const currentUrl = window.location.href;
				const urlChanged = currentUrl !== this._lastSeenUrl;
				const videoChanged = video !== this.video;
				const currentVideoSource = this.getVideoSource(video);
				const sourceChanged = Boolean(currentVideoSource && currentVideoSource !== this._lastVideoSource);
				this._lastSeenUrl = currentUrl;
				this._lastVideoSource = currentVideoSource;

				const context = await this.resolvePlaybackContext(urlChanged, sourceChanged);
				const nextEpisodeId = context && context.episodeId ? context.episodeId : null;
				if (!nextEpisodeId) return;

				const episodeChanged = nextEpisodeId !== this.episodeId;
				if (!episodeChanged && !videoChanged) {
					return;
				}
				if (this.video || this.episodeId) this.cleanup();

				this.video = video;
				this.episodeId = nextEpisodeId;
				this.title = context.title || null;

				if (!this.onLoadedMetadataHandler) this.onLoadedMetadataHandler = () => this.checkPlaybackChange();
				this.video.removeEventListener("loadedmetadata", this.onLoadedMetadataHandler);
				this.video.addEventListener("loadedmetadata", this.onLoadedMetadataHandler);

				await this.settingsReady;
				await this.loadSettings();

				console.log(`[IntroHater] \nEpisode ID: ${this.episodeId}, \nTitle: ${this.title || "Unknown Title"}`);
				await this.fetchData();
			} finally {
				this._checkingPlayback = false;
			}
		}

		extractEpisodeIdFromUrl() {
			const url = window.location.href;
			let m = url.match(/\/detail\/series\/(tt\d+)\/(\d+)\/(\d+)/i);
			if (m) return `${m[1]}:${m[2]}:${m[3]}`;
			m = url.match(/\/detail\/series\/(tt\d+)/i);
			if (m) {
				const s = url.match(/[?&]season=(\d+)/),
					e = url.match(/[?&]episode=(\d+)/);
				if (s && e) return `${m[1]}:${s[1]}:${e[1]}`;
			}
			m = url.match(/\/detail\/movie\/(tt\d+)/i);
			if (m) return m[1];

			try {
				const decoded = decodeURIComponent(url);

				m = decoded.match(/\/series\/[^/]+\/(tt\d+):(\d+):(\d+)/i);
				if (m) return `${m[1]}:${m[2]}:${m[3]}`;

				m = decoded.match(/\/movie\/[^/]+\/(tt\d+)/i);
				if (m) return m[1];
			} catch (err) { /* a malformed URL just means no fallback id */ }

			return null;
		}

		async getPlaybackContextFromState() {
			const state = await this.waitForPlayerState();
			const meta = state && state.metaItem ? state.metaItem.content : null;
			if (!meta || !meta.id) return null;

			// The IntroHater API is IMDb-keyed: the meta id itself when it is
			// an IMDb id, otherwise the item's imdb_id field.
			const imdbId = imdbIdFrom(meta.id) || imdbIdFrom(meta.imdb_id);
			if (!imdbId) return null;

			const seriesInfo = state.seriesInfo;
			// A season 0 episode is an episode, so this is a null check rather
			// than a truthiness test.
			const hasEpisode = Boolean(seriesInfo) && seriesInfo.season != null && seriesInfo.episode != null;
			const episodeId = hasEpisode ? `${imdbId}:${seriesInfo.season}:${seriesInfo.episode}` : imdbId;

			let title = meta.name ? String(meta.name) : null;
			if (title && hasEpisode) title = `${title} S${String(seriesInfo.season).padStart(2, "0")}E${String(seriesInfo.episode).padStart(2, "0")}`;
			return {
				episodeId,
				title
			};
		}

		async waitForPlayerState() {
			// Some Stremio Enhanced builds do not expose window.services.
			// Without it the player state never arrives, and waiting for it
			// would hold every check before the episode id from the address
			// is used, so segments would show up late.
			const hasPlayerState = await this.evalInPage("typeof (window.services && window.services.core && window.services.core.transport && window.services.core.transport.getState) === 'function'");
			if (!hasPlayerState) return null;
			for (let i = 0; i < 40; i++) {
				const state = await this.evalInPage("window.services && window.services.core && window.services.core.transport && window.services.core.transport.getState('player')");
				if (state && state.metaItem && state.metaItem.content) return state;
				await new Promise((resolve) => setTimeout(resolve, 300));
			}
			return null;
		}

		// Plugins can run in an isolated context where window.services is not
		// directly visible, so page-side expressions are evaluated by
		// injecting a script tag and listening for the result event — the
		// bridge the reference plugin uses.
		evalInPage(js) {
			return new Promise((resolve) => {
				const event = "stremio-enhanced-" + Math.random().toString(36).slice(2);
				const script = document.createElement("script");

				window.addEventListener(event, (browserEvent) => {
					script.remove();
					resolve(browserEvent.detail);
				}, {
					once: true
				});

				script.textContent = `(async()=>{try{const out=await (${js});window.dispatchEvent(new CustomEvent("${event}",{detail:out}));}catch(err){console.error(err);window.dispatchEvent(new CustomEvent("${event}",{detail:null}));}})();`;

				document.head.appendChild(script);
			});
		}

		async fetchData() {
			const video = this.video;
			const episodeId = this.episodeId;
			if (!video || !episodeId) {
				return null;
			}

			const target = parseEpisodeTarget(episodeId);
			const imdbId = target ? imdbIdFrom(target.metaId) : null;
			if (!imdbId) {
				console.warn(`[IntroHater] No IMDb id for episode ${episodeId}; the IntroHater API is IMDb-keyed`);
				this.segments = emptySegments();
				return null;
			}

			const url = buildSegmentsUrl(imdbId, target.season, target.episode);

			for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
				try {
					// Keyless on purpose: IntroHater reads need no API key, so
					// no Authorization or x-api-key header is ever sent.
					const res = await fetch(url, {
						headers: { "Accept": "application/json" }
					});

					if (res.status === 429) {
						const waitMs = rateLimitDelayMs(res);
						console.warn(`[IntroHater] Rate limited for ${episodeId}`);
						if (waitMs > 0 && attempt < MAX_RETRIES) {
							await new Promise((resolve) => setTimeout(resolve, waitMs));
							continue;
						}
						return null;
					}

					if (res.status === 404) {
						console.log(`[IntroHater] No skip data for ${episodeId} (404)`);
						this.applySegmentsResponse([], episodeId);
						return null;
					}

					if (res.status >= 500) {
						console.warn(`[IntroHater] Server error for ${episodeId}: ${res.status}`);
						if (attempt < MAX_RETRIES) {
							await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY));
							continue;
						}
						return null;
					}

					if (!res.ok) {
						console.warn(`[IntroHater] Unexpected response for ${episodeId}: ${res.status}`);
						return null;
					}

					this.applySegmentsResponse(await res.json(), episodeId);
					return null;
				} catch (err) {
					console.error(`[IntroHater] Error fetching segments for ${episodeId}:`, err);

					if (attempt < MAX_RETRIES) {
						await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY));
					}
				}
			}

			return null;
		}

		applySegmentsResponse(json, episodeId) {
			this.segments = parseSegmentsResponse(json);

			const total = SEGMENT_TYPES.reduce((acc, type) => acc + this.segments[type].length, 0);
			if (total === 0) {
				console.log(`[IntroHater] No segment data found for episode ${episodeId}`);
			} else {
				for (const type of SEGMENT_TYPES) {
					if (this.segments[type].length > 0) {
						console.log(`[IntroHater] Loaded ${this.segments[type].length} ${type} segments`);
					}
				}
			}

			this.waitAndHighlight();
			this.attachTimeUpdate();
			if (this.onTimeUpdate) {
				this.onTimeUpdate();
				setTimeout(() => this.onTimeUpdate && this.onTimeUpdate(), 200);
			}
		}

		waitAndHighlight() {
			let tries = 20;
			const attempt = () => (!this.video || !this.video.duration) ? (tries-- > 0 ? setTimeout(attempt, 500) : null) : this.highlightRangeOnBar();
			attempt();
		}

		highlightRangeOnBar() {
			const slider = document.querySelector(".slider-container-nJz5F") || document.querySelector('[class*="slider-container"]');
			if (!slider || !this.video || !this.video.duration) return;
			slider.querySelectorAll(".segment-highlight").forEach((highlight) => highlight.remove());

			const trackEl = slider.querySelector(".track-gItfW") || slider.querySelector('[class*="track-"]');
			if (!trackEl) return;

			const thumbEl = slider.querySelector(".thumb-PiTF5") || slider.querySelector('[class*="thumb-"]');
			const thumbLayer = thumbEl && thumbEl.parentNode;
			const duration = this.video.duration;
			const placeOnTrack = (highlight) => Object.assign(highlight.style, {
				top: `${trackEl.offsetTop}px`,
				height: `${trackEl.clientHeight}px`,
				left: `${trackEl.offsetLeft + highlight.dataset.start * trackEl.clientWidth}px`,
				width: `${highlight.dataset.length * trackEl.clientWidth}px`
			});

			for (const [segmentType, segmentList] of Object.entries(this.segments)) {
				for (const segment of segmentList) {
					const highlight = document.createElement("div");
					const segmentEnd = segment.end == null ? duration : segment.end;
					highlight.dataset.start = segment.start / duration;
					highlight.dataset.length = (segmentEnd - segment.start) / duration;

					highlight.className = `segment-highlight segment-${segmentType}`;
					Object.assign(highlight.style, {
						position: "absolute",
						borderRadius: "4px",
						background: SEGMENT_COLORS[segmentType],
						pointerEvents: "none",
						zIndex: "0"
					});

					placeOnTrack(highlight);
					slider.insertBefore(highlight, thumbLayer && slider.contains(thumbLayer) ? thumbLayer : slider.firstChild);
				}
			}

			// The track moves and resizes with the window, so the highlights are placed again whenever it does.
			if (this.trackObserver) this.trackObserver.disconnect();
			this.trackObserver = new ResizeObserver(() => slider.querySelectorAll(".segment-highlight").forEach(placeOnTrack));
			this.trackObserver.observe(trackEl);
			this.trackObserver.observe(slider);
		}

		ensureHighlightsPresent() {
			const slider = document.querySelector(".slider-container-nJz5F") || document.querySelector('[class*="slider-container"]');
			if (!slider || !this.video || !this.video.duration) return;
			if (slider.querySelector(".segment-highlight")) return;
			if (SEGMENT_TYPES.every((type) => this.segments[type].length === 0)) return;
			this.highlightRangeOnBar();
		}

		attachTimeUpdate() {
			if (!this.video) return;
			if (this.onTimeUpdate) this.video.removeEventListener("timeupdate", this.onTimeUpdate);
			if (this.onSeekedHandler) this.video.removeEventListener("seeked", this.onSeekedHandler);

			this.onTimeUpdate = () => {
				if (!this.video) return;
				const seg = computeActiveSegment(this.segments, this.video.currentTime, this.video.duration);

				this.activeSegment = seg;
				const nextType = seg && this.isSegmentButtonEnabled(seg.type) ? seg.type : null;
				if (nextType === this.displayedSegmentType) return;

				this.removeActiveButton();
				if (seg) this.showSkipButton(seg);
				this.displayedSegmentType = nextType;
			};

			this.onSeekedHandler = () => this.onTimeUpdate();
			this.onMouseMoveHandler = () => document.getElementById(ACTIVE_BTN_ID) ? (clearTimeout(this.skipButtonTimeout), this.skipButtonTimeout = setTimeout(() => this.hideSkipButton(), HIDE_TIMEOUT)) : null;
			this.video.addEventListener("timeupdate", this.onTimeUpdate);
			this.video.addEventListener("seeked", this.onSeekedHandler);
			this.onTimeUpdate();
			requestAnimationFrame(() => this.onTimeUpdate && this.onTimeUpdate());
			setTimeout(() => this.onTimeUpdate && this.onTimeUpdate(), 200);

			const playerContainer = this.video.closest('[class*="player-container"]');
			if (!playerContainer) return;
			playerContainer.removeEventListener("mousemove", this.onMouseMoveHandler);
			playerContainer.addEventListener("mousemove", this.onMouseMoveHandler);
			if (this.overlayObserver) this.overlayObserver.disconnect();
			this.overlayObserver = new MutationObserver(() => {
				const isOverlayHidden = Array.from(playerContainer.classList).some((className) => className.includes("overlayHidden"));
				if (!isOverlayHidden) {
					if (this.activeSegment && this.isSegmentButtonEnabled(this.activeSegment.type) && !document.getElementById(ACTIVE_BTN_ID)) this.showSkipButton(this.activeSegment);
					this.ensureHighlightsPresent();
				}
			});
			this.overlayObserver.observe(playerContainer, {
				attributes: true,
				attributeFilter: ["class"]
			});

			if (this.nextCardObserver) this.nextCardObserver.disconnect();
			this.nextCardObserver = new MutationObserver(() => this.watchNextCard(playerContainer));
			this.nextCardObserver.observe(playerContainer, {
				childList: true,
				subtree: true
			});
			if (!this.onWindowResize) {
				this.onWindowResize = () => {
					const button = document.getElementById(ACTIVE_BTN_ID);
					if (button) this.placeSkipButton(button);
				};
				window.addEventListener("resize", this.onWindowResize);
			}
		}

		// Stremio's next-episode card shows up in the same corner as the skip
		// button. While it is there, the button moves above it so neither
		// covers the other.
		watchNextCard(playerContainer) {
			const card = playerContainer.querySelector('[class*="next-video-popup-container"]');
			if (card === this.nextCard) return;
			this.nextCard = card;
			// The card slides in. The button fades out as it starts and comes back above it once it has landed.
			const sliding = card && card.getAnimations().some((animation) => animation.playState === "running");
			if (!sliding) {
				this.moveSkipButton();
				return;
			}
			const button = document.getElementById(ACTIVE_BTN_ID);
			if (button && button.style.opacity === "1") {
				button.animate([{ opacity: 1 }, { opacity: 0 }], {
					duration: SKIP_BUTTON_FADE_OUT_FOR_CARD,
					easing: "ease-in-out",
					fill: "forwards"
				});
			}
			card.addEventListener("animationend", () => this.moveSkipButton(), { once: true });
		}

		placeSkipButton(button) {
			if (!this.nextCard || !this.nextCard.isConnected) {
				Object.assign(button.style, SKIP_BUTTON_POSITION);
				return;
			}
			const rect = this.nextCard.getBoundingClientRect();
			Object.assign(button.style, {
				bottom: `${window.innerHeight - rect.top + NEXT_CARD_GAP}px`,
				right: `${window.innerWidth - rect.right}px`
			});
		}

		// A visible button fades in again at its new place, the same way it first appears.
		moveSkipButton() {
			const button = document.getElementById(ACTIVE_BTN_ID);
			if (!button) return;
			this.placeSkipButton(button);
			button.getAnimations().forEach((animation) => animation.cancel());
			if (button.style.opacity === "1") {
				button.animate([{ opacity: 0 }, { opacity: 1 }], {
					duration: SKIP_BUTTON_FADE,
					easing: "ease-in-out"
				});
			}
		}

		removeActiveButton() {
			const existingButton = document.getElementById(ACTIVE_BTN_ID);
			if (existingButton) existingButton.remove();
		}

		hideSkipButton() {
			const playerContainer = document.querySelector('[class*="player-container"]');
			const isOverlayHidden = playerContainer && Array.from(playerContainer.classList).some((className) => className.includes("overlayHidden"));
			const button = document.getElementById(ACTIVE_BTN_ID);

			if (isOverlayHidden) {
				if (!button) return;
				button.style.opacity = "0";
				setTimeout(() => (button && button.style.opacity === "0") ? button.remove() : null, SKIP_BUTTON_FADE);
				return;
			}

			if (button) button.style.opacity = "1";
			clearTimeout(this.skipButtonTimeout);
			this.skipButtonTimeout = setTimeout(() => this.hideSkipButton(), HIDE_TIMEOUT);
		}

		showSkipButton(segment) {
			const segmentType = segment.type;

			if (document.getElementById(ACTIVE_BTN_ID) || !this.isSegmentButtonEnabled(segmentType)) return;

			const skipBtn = document.createElement("button");

			skipBtn.id = ACTIVE_BTN_ID;
			skipBtn.setAttribute("data-segment-type", segmentType);
			skipBtn.textContent = SEGMENT_LABELS[segmentType] || "Skip Segment";

			Object.assign(skipBtn.style, {
				position: "fixed",
				...SKIP_BUTTON_POSITION,
				padding: "16px",
				background: "#0f0d20",
				color: "#fff",
				border: "none",
				borderRadius: "6px",
				cursor: "pointer",
				fontSize: "24px",
				zIndex: 0,
				display: "flex",
				alignItems: "center",
				gap: "8px",
				opacity: "0",
				transition: `opacity ${SKIP_BUTTON_FADE}ms ease-in-out, background 0.15s`
			});

			skipBtn.onmouseover = () => {
				skipBtn.style.backgroundColor = "#1b192b";
			};
			skipBtn.onmouseout = () => {
				skipBtn.style.backgroundColor = "#0f0d20";
			};
			skipBtn.onclick = (event) => {
				event.preventDefault();
				clearTimeout(this.skipButtonTimeout);
				if (this.video) {
					// For credits the segment end is the end of the file, so
					// seeking there hands over to Stremio's own end-of-playback
					// (next episode) flow — the same thing the reference plugin
					// does with its Skip Credits button.
					this.video.currentTime = segment.end;
					console.log(`[IntroHater] Skipping ${segmentType}: targetTime=${segment.end}`);
				}
				skipBtn.remove();
				this.displayedSegmentType = null;
			};

			const playerContainer = this.video && typeof this.video.closest === "function" ? this.video.closest('[class*="player-container"]') : null;
			const mountPoint = playerContainer || document.body;
			// Stremio's player layers stack in page order, so going in before
			// the control bar puts the button over the video but under the
			// controls, their menus and Stremio Enhanced's seekbar preview.
			const controlBar = playerContainer ? playerContainer.querySelector(':scope > [class*="control-bar-layer"]') : null;
			mountPoint.insertBefore(skipBtn, controlBar);
			this.placeSkipButton(skipBtn);

			setTimeout(() => {
				skipBtn.style.opacity = "1";
			}, 50);

			this.skipButtonTimeout = setTimeout(() => this.hideSkipButton(), HIDE_TIMEOUT);
		}

		cleanup() {
			console.log("[IntroHater] Cleaning up previous media...");

			if (this.video) {
				if (this.onTimeUpdate) this.video.removeEventListener("timeupdate", this.onTimeUpdate);
				if (this.onSeekedHandler) this.video.removeEventListener("seeked", this.onSeekedHandler);
				if (this.onLoadedMetadataHandler) this.video.removeEventListener("loadedmetadata", this.onLoadedMetadataHandler);
				const playerContainer = this.video.closest('[class*="player-container"]');
				if (playerContainer && this.onMouseMoveHandler) playerContainer.removeEventListener("mousemove", this.onMouseMoveHandler);
			}

			if (this.overlayObserver) {
				this.overlayObserver.disconnect();
				this.overlayObserver = null;
			}
			if (this.trackObserver) {
				this.trackObserver.disconnect();
				this.trackObserver = null;
			}
			if (this.nextCardObserver) {
				this.nextCardObserver.disconnect();
				this.nextCardObserver = null;
			}
			if (this.onWindowResize) {
				window.removeEventListener("resize", this.onWindowResize);
				this.onWindowResize = null;
			}
			this.nextCard = null;
			clearTimeout(this.skipButtonTimeout);
			this.removeActiveButton();
			Object.assign(this, {
				video: null,
				episodeId: null,
				title: null,
				segments: emptySegments(),
				activeSegment: null,
				displayedSegmentType: null,
				onTimeUpdate: null,
				onSeekedHandler: null,
				onMouseMoveHandler: null,
				_lastStateContext: null
			});
		}

		destroy() {
			this.cleanup();
			if (this._observer) {
				this._observer.disconnect();
				this._observer = null;
			}
			if (this._checkTimer) {
				clearInterval(this._checkTimer);
				this._checkTimer = null;
			}
		}
	}

	if (window.introhaterPlugin && typeof window.introhaterPlugin.destroy === "function") {
		window.introhaterPlugin.destroy();
	}

	window.introhaterPlugin = new IntroHaterPlugin();

	// Exposed for the local test harness (test-harness.js in this project);
	// the pure helpers the plugin itself is built from, so the harness can
	// verify URL building, response parsing, and skip-window math against
	// the real plugin code instead of a copy of it.
	window.IntroHaterCore = {
		PLUGIN_VERSION,
		SERVER_URL,
		SEGMENT_TYPES,
		LABEL_TO_TYPE,
		buildSegmentsUrl,
		parseSegmentsResponse,
		computeActiveSegment,
		parseEpisodeTarget,
		imdbIdFrom,
		emptySegments
	};
})();
