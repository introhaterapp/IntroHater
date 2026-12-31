/* extracted from docs/contribute.html script 1 */
document.addEventListener('DOMContentLoaded', () => {
            let currentItem = null;
            let signedIn = false;
            let sessionKnown = false;
            // --- Event Listeners (Fix for CSP) ---
            document.getElementById('closeSubmitX')?.addEventListener('click', closeSubmit);
            document.getElementById('closeSubmitBtn')?.addEventListener('click', closeSubmit);
            // A signed-in session is the contributor identity: without
            // one, the login banner offers the sign-in route.
            (async () => {
                try {
                    const res = await fetch('/api/auth/session');
                    const data = await res.json();
                    if (data && data.authenticated) {
                        signedIn = true;
                        sessionKnown = true;
                        const nameEl = document.getElementById('signedin-name');
                        if (nameEl && data.user && (data.user.name || data.user.email)) {
                            nameEl.textContent = ` as ${data.user.name || data.user.email}`;
                        }
                        document.getElementById('signedin-banner')?.classList.remove('d-none');
                        return;
                    }
                } catch { /* session probe failed; show the login banner */ }
                sessionKnown = true;
                document.getElementById('login-banner')?.classList.remove('d-none');
            })();
            // --- Search/Submit Logic ---
            let searchTimeout = null;
            document.getElementById('searchInput').addEventListener('input', () => {
                clearTimeout(searchTimeout);
                searchTimeout = setTimeout(performSearch, 500);
            });
            document.getElementById('searchBtn').onclick = performSearch;
            async function performSearch() {
                const q = document.getElementById('searchInput').value.trim();
                // Recent searches (arm136): a settled search is
                // recorded locally (site.js owns the store) so
                // the palette and the catalog can offer it back.
                // Browser-local only; never sent anywhere.
                if (q.length >= 3 && window.ihRecentSearches) window.ihRecentSearches.add(q);
                if (!q) {
                    document.getElementById('search-results').innerHTML = '<p class="text-center text-muted">Type a show name first — for example, Breaking Bad.</p>';
                    return;
                }
                if (q.length < 3) {
                    // One- and two-letter queries only burn a provider
                    // search for noise (Loop 4).
                    document.getElementById('search-results').innerHTML = '<p class="text-center text-muted">Keep typing — three letters or more starts the search.</p>';
                    return;
                }
                const btn = document.getElementById('searchBtn');
                btn.textContent = 'Searching...';
                try {
                    const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
                    const data = await res.json();
                    const cont = document.getElementById('search-results');
                    cont.innerHTML = '';
                    // An empty array is truthy, so the old `if (data.Search)`
                    // check never showed the "No results" branch — the area
                    // just went blank (issue #23). Check length explicitly,
                    // and keep "search unavailable" distinct from "no hits".
                    const results = Array.isArray(data.Search) ? data.Search : [];
                    if (data.providerError && results.length === 0) {
                        cont.innerHTML = '<p class="text-center text-danger">Search is temporarily unavailable. Please try again in a moment.</p>';
                    } else if (results.length > 0) {
                        if (data.providerError) {
                            const note = document.createElement('p');
                            note.className = 'text-center text-muted';
                            note.textContent = 'External search is unavailable right now — showing matches from the IntroHater catalog only.';
                            cont.appendChild(note);
                        }
                        results.forEach(item => {
                            const row = document.createElement('div');
                            row.className = 'glass-panel search-result-row';
                            const imgEl = document.createElement('img');
                            imgEl.src = item.Poster !== 'N/A' ? item.Poster : '/icon.svg';
                            imgEl.className = 'search-result-poster';
                            const infoEl = document.createElement('div');
                            infoEl.className = 'search-result-info';
                            infoEl.innerHTML = `
                            <div class="search-result-title">${esc(item.Title)}</div>
                            <div class="search-result-meta">${esc(item.Year)} • ${esc(item.Type)}</div>
                        `;
                            const contributeBtn = document.createElement('button');
                            contributeBtn.className = 'btn btn-primary text-sm';
                            if (item.imdbID) {
                                contributeBtn.textContent = 'Contribute';
                                contributeBtn.onclick = (e) => { e.stopPropagation(); openSubmit(item); };
                            } else {
                                contributeBtn.textContent = "Can't add skips for this one yet";
                                contributeBtn.disabled = true;
                                contributeBtn.title = "This result can't take skips yet.";
                            }
                            row.appendChild(imgEl);
                            row.appendChild(infoEl);
                            row.appendChild(contributeBtn);
                            cont.appendChild(row);
                        });
                    } else {
                        cont.innerHTML = '<p class="text-center text-muted">No results found. Check the spelling, or try the show\'s exact title.</p><p class="text-center hint-line">Know the IMDb ID? You can search with that instead (for example tt0944947).</p>';
                    }
                } catch (e) {
                    console.error(e);
                    document.getElementById('search-results').innerHTML = '<p class="text-center text-danger">Search failed. Check your connection and try again.</p>';
                }
                finally { btn.textContent = 'Search'; }
            }
            function openSubmit(item) {
                if (!signedIn) {
                    if (typeof Toast !== 'undefined') {
                        Toast.warning("Sign in to add skips. Search still works without signing in.");
                    } else {
                        alert("Sign in to add skips. Search still works without signing in.");
                    }
                    return;
                }
                currentItem = item;
                document.getElementById('submit-name').textContent = item.Title;
                document.getElementById('submit-year').textContent = `${item.Year} • ${item.Type}`;
                const posterImg = document.getElementById('submit-poster');
                const posterPlaceholder = document.getElementById('poster-placeholder');
                if (item.Poster && item.Poster !== 'N/A') {
                    posterImg.src = item.Poster;
                    posterImg.classList.remove('d-none');
                    posterPlaceholder.classList.add('d-none');
                } else {
                    posterImg.src = '';
                    posterImg.classList.add('d-none');
                    posterPlaceholder.classList.remove('d-none');
                }
                const epiSection = document.getElementById('episode-inputs');
                const episodeHint = document.getElementById('episodeHint');
                const episodeError = document.getElementById('episodeError');
                episodeError.classList.add('d-none');
                if (item.Type === 'series' || item.Type === 'episode' || (item.imdbID && item.imdbID.includes(':'))) {
                    epiSection.classList.remove('d-none');
                    episodeHint.classList.remove('d-none');
                    document.getElementById('seriesOptionContainer').classList.remove('d-none');
                    // Pre-fill season/episode if present in ID
                    if (item.imdbID && item.imdbID.includes(':')) {
                        const parts = item.imdbID.split(':');
                        if (parts.length >= 3) {
                            document.getElementById('seasonNum').value = parts[1];
                            document.getElementById('episodeNum').value = parts[2];
                        }
                    }
                } else {
                    epiSection.classList.add('d-none');
                    episodeHint.classList.add('d-none');
                    document.getElementById('seriesOptionContainer').classList.add('d-none');
                }
                // Reset series options
                document.getElementById('applySeries').checked = false;
                document.getElementById('seriesWarning').classList.add('d-none');
                updatePlayerRoute();
                document.getElementById('submit-overlay').classList.add('active');
            }
            // Player route (arm137): the submit dialog's primary
            // route for anyone actually watching the episode. The
            // link carries the show, plus the season and episode
            // once both fields hold numbers, so the player opens
            // on that episode ready to mark. The typed form stays
            // as the fallback below it.
            function updatePlayerRoute() {
                const btn = document.getElementById('playerRouteBtn');
                if (!btn || !currentItem) return;
                const baseId = String(currentItem.imdbID || '').split(':')[0];
                let href = `/play.html?show=${encodeURIComponent(baseId)}`;
                const s = document.getElementById('seasonNum').value.trim();
                const e = document.getElementById('episodeNum').value.trim();
                if (s && e) href += `&s=${encodeURIComponent(s)}&e=${encodeURIComponent(e)}`;
                btn.href = href;
                const title = document.getElementById('playerRouteTitle');
                if (title) {
                    title.textContent = currentItem.Type === 'movie'
                        ? 'Watching this film?'
                        : 'Watching this episode?';
                }
            }
            document.getElementById('seasonNum').addEventListener('input', updatePlayerRoute);
            document.getElementById('episodeNum').addEventListener('input', updatePlayerRoute);
            // Season/episode pair validation on blur: flag it inline as soon
            // as one field is filled and the other is left empty.
            function validateEpisodePair() {
                const seasonVal = document.getElementById('seasonNum').value.trim();
                const episodeVal = document.getElementById('episodeNum').value.trim();
                const episodeError = document.getElementById('episodeError');
                if ((seasonVal && !episodeVal) || (!seasonVal && episodeVal)) {
                    episodeError.classList.remove('d-none');
                } else {
                    episodeError.classList.add('d-none');
                }
            }
            document.getElementById('seasonNum').addEventListener('blur', validateEpisodePair);
            document.getElementById('episodeNum').addEventListener('blur', validateEpisodePair);
            // Toggle warning
            document.getElementById('applySeries').addEventListener('change', (e) => {
                const warn = document.getElementById('seriesWarning');
                if (e.target.checked) warn.classList.remove('d-none');
                else warn.classList.add('d-none');
            });
            function openSubmitFromHistory(vid, title, poster) {
                // Pseudo-item for history
                const parts = vid.split(':');
                const imdbID = parts[0];
                const isSeries = parts.length >= 3;
                openSubmit({
                    Title: title || vid,
                    imdbID: vid,
                    Year: isSeries ? "Series Item" : "Movie",
                    Type: isSeries ? 'series' : 'movie',
                    Poster: poster
                });
            }
            function closeSubmit() {
                // Exit recipe (arm126, design audit section 3):
                // the dialog plays the house fade-and-settle out
                // before it hides, unless reduced motion is on.
                // The arm123 mechanics (scroll region, page lock)
                // are untouched; the lock releases when .active
                // goes, exactly as before.
                const overlay = document.getElementById('submit-overlay');
                if (!overlay.classList.contains('active')) return;
                if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                    overlay.classList.remove('active');
                    return;
                }
                overlay.classList.add('closing');
                setTimeout(() => {
                    overlay.classList.remove('active');
                    overlay.classList.remove('closing');
                }, 180);
            }
            function parseTime(v) {
                // Accepts plain seconds ("85"), MM:SS ("1:25") and
                // H:MM:SS ("1:02:30"). Returns NaN for anything else,
                // including minute/second parts of 60 or more.
                const parts = String(v).split(':').map(x => x.trim());
                if (parts.length > 3) return NaN;
                if (parts.some(p => p === '' || isNaN(Number(p)))) return NaN;
                const nums = parts.map(Number);
                if (nums.some(n => n < 0)) return NaN;
                // Every part after the first is a minutes or seconds
                // component and must stay under 60.
                if (nums.slice(1).some(n => n >= 60)) return NaN;
                if (nums.length === 3) return nums[0] * 3600 + nums[1] * 60 + nums[2];
                if (nums.length === 2) return nums[0] * 60 + nums[1];
                return nums[0];
            }
            document.getElementById('submitBtn').onclick = async () => {
                const startStr = document.getElementById('skipStart').value.trim();
                const endStr = document.getElementById('skipEnd').value.trim();
                const season = document.getElementById('seasonNum').value;
                const episode = document.getElementById('episodeNum').value;
                const applyToSeries = document.getElementById('applySeries').checked;
                // Helper function for showing messages
                function showMessage(msg, type = 'error') {
                    if (typeof Toast !== 'undefined') {
                        Toast[type](msg);
                    } else {
                        alert(msg);
                    }
                }
                if (!startStr || !endStr) {
                    return showMessage("Please enter start and end times.");
                }
                const start = parseTime(startStr);
                const end = parseTime(endStr);
                if (isNaN(start) || isNaN(end)) {
                    return showMessage("That time doesn't look right. Use minutes:seconds like 1:25, or just seconds like 85.");
                }
                if (start >= end) {
                    return showMessage("Start time must be before end time.");
                }
                // Validate season/episode for series content (unless applying to whole series)
                const isSeries = currentItem && (currentItem.Type === 'series' || currentItem.Type === 'episode');
                if (isSeries && !applyToSeries) {
                    if (!season || !episode) {
                        return showMessage("Add both the season and episode numbers (as shown in Stremio).");
                    }
                    if (parseInt(season) < 1 || parseInt(episode) < 1) {
                        return showMessage("Season and episode must be positive numbers.");
                    }
                }
                const btn = document.getElementById('submitBtn');
                btn.disabled = true;
                btn.classList.add('is-pending');
                btn.textContent = 'Sending...';
                let sent = false;
                try {
                    const segmentType = document.getElementById('segmentType').value;
                    const res = await fetch('/api/submit', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            imdbID: currentItem.imdbID,
                            season,
                            episode,
                            start,
                            end,
                            label: segmentType,
                            applyToSeries: applyToSeries
                        })
                    });
                    if (res.ok) {
                        sent = true;
                        // Instant feedback (arm134): the button
                        // itself confirms with the check before
                        // the dialog closes, alongside the toast
                        // below. On any refusal the form simply
                        // stays as typed (nothing below clears a
                        // field on the failure paths), and the
                        // error toast carries the news.
                        btn.classList.remove('is-pending');
                        btn.classList.add('is-confirmed');
                        btn.innerHTML = '<svg class="icon" width="15" height="15" aria-hidden="true"><use href="/icons.svg#i-check"></use></svg> Sent';
                        const data = await res.json().catch(() => ({}));
                        // The player hand-off draft is consumed only
                        // now: an accepted submission. Anything short
                        // of this (closing the form, signing in first)
                        // leaves the draft in place for the next visit.
                        try { localStorage.removeItem('ihContributeDraft'); } catch { /* storage unavailable */ }
                        if (data && data.duplicate) {
                            showMessage("That skip is already in the database — thanks anyway!", 'success');
                        } else {
                            const where = isSeries && season && episode ? ` for S${season} E${episode}` : '';
                            showMessage(`Thanks! Your ${segmentType} timing${where} is in the review queue. It goes live once a moderator checks it.`, 'success');
                        }
                        // A short beat on the confirmed state
                        // before the dialog closes, so the check
                        // registers instead of flashing past.
                        setTimeout(closeSubmit, 500);
                        // Clear form inputs for next submission
                        document.getElementById('skipStart').value = '';
                        document.getElementById('skipEnd').value = '';
                    } else {
                        const errText = await res.text();
                        let serverMsg = errText;
                        try {
                            const parsed = JSON.parse(errText);
                            if (parsed && parsed.error) serverMsg = parsed.error;
                        } catch { /* server sent plain text; use it as-is */ }
                        showMessage(serverMsg || "Submission failed.");
                    }
                } catch (e) {
                    console.error('Submission error:', e);
                    showMessage("Network error. Please try again.");
                }
                finally {
                    if (sent) {
                        // Restore the button once the dialog
                        // has closed on the confirmed state.
                        setTimeout(() => {
                            btn.disabled = false;
                            btn.classList.remove('is-confirmed');
                            btn.textContent = 'Submit for review';
                        }, 650);
                    } else {
                        btn.disabled = false;
                        btn.classList.remove('is-pending');
                        btn.textContent = 'Submit for review';
                    }
                }
            };
            // --- Global Modal Close ---
            window.onclick = function (event) {
                const submitOverlay = document.getElementById('submit-overlay');
                if (event.target == submitOverlay) {
                    closeSubmit();
                }
            }

            // --- Episode worklist (Loop 12): what is missing per episode ---
            const worklistBtn = document.getElementById('worklistBtn');
            const worklistInput = document.getElementById('worklistInput');
            const worklistResults = document.getElementById('worklist-results');
            async function runWorklist() {
                const id = (worklistInput.value || '').trim().toLowerCase();
                if (!/^tt\d+$/.test(id)) {
                    worklistResults.innerHTML = '<p class="text-center text-muted">That does not look like an IMDb ID (they look like tt0903747).</p>';
                    return;
                }
                worklistResults.innerHTML = '<p class="text-center text-muted">Checking...</p>';
                try {
                    const res = await fetch('/api/v1/shows/' + encodeURIComponent(id) + '/episodes');
                    if (res.status === 404) {
                        worklistResults.innerHTML = '<p class="text-center text-muted">That show is not in the catalog yet. Search for it above to add its first skip.</p>';
                        return;
                    }
                    if (!res.ok) throw new Error('worklist failed');
                    const data = await res.json();
                    worklistResults.innerHTML = '';
                    const head = document.createElement('p');
                    head.className = 'text-center';
                    head.innerHTML = '<strong></strong>';
                    head.querySelector('strong').textContent = (data.title || id) + (data.year ? ' (' + data.year + ')' : '');
                    worklistResults.appendChild(head);
                    if (!data.episodes.length) {
                        const none = document.createElement('p');
                        none.className = 'text-center text-muted';
                        none.textContent = 'No episodes are tracked for this show yet.';
                        worklistResults.appendChild(none);
                        return;
                    }
                    data.episodes.forEach((ep) => {
                        const row = document.createElement('div');
                        row.className = 'search-result';
                        const chip = (label, kind) => {
                            const colors = {
                                live: 'background:#ff7a5c;color:#fff;',
                                review: 'background:#fff;color:#b3543f;border:1px solid #ff7a5c;',
                                unverified: 'background:#eef6f9;color:#5b748c;border:1px solid #d6e5ec;',
                                missing: 'background:#fff;color:#9db4c4;border:1px dashed #c8dae4;'
                            };
                            const names = { live: 'Live', review: 'In review', unverified: 'Has data', missing: 'Missing' };
                            return '<span style="display:inline-block;border-radius:999px;padding:1px 9px;font-size:11px;font-weight:700;margin:0 4px 4px 0;' + colors[kind] + '">' + label + ' · ' + names[kind] + '</span>';
                        };
                        // Fixed segment order on every row (Intro,
                        // Recap, Credits, Outro, Preview): the server
                        // arrays arrive in storage order, which made
                        // identical episodes show different chip orders.
                        const ORDER = ['Intro', 'Recap', 'Credits', 'Outro', 'Preview'];
                        const byOrder = (a, b) => {
                            const ia = ORDER.indexOf(a), ib = ORDER.indexOf(b);
                            return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
                        };
                        let chips = '';
                        (ep.live || []).slice().sort(byOrder).forEach(l => { chips += chip(l, 'live'); });
                        (ep.inReview || []).slice().sort(byOrder).forEach(l => { chips += chip(l, 'review'); });
                        (ep.unverified || []).slice().sort(byOrder).forEach(l => { chips += chip(l, 'unverified'); });
                        (ep.missing || []).slice().sort(byOrder).forEach(l => { chips += chip(l, 'missing'); });
                        row.innerHTML = '<div class="search-result-info"><div class="search-result-title"></div>' +
                            '<div class="search-result-meta">' + chips + '</div></div>';
                        row.querySelector('.search-result-title').textContent = 'S' + ep.season + ' E' + ep.episode;
                        if ((ep.missing || []).length || (ep.inReview || []).length) {
                            const btn = document.createElement('button');
                            btn.className = 'btn btn-primary';
                            btn.textContent = (ep.missing || []).length
                                ? 'Add the missing ' + ep.missing.slice().sort(byOrder)[0]
                                : 'Submit a skip';
                            btn.addEventListener('click', () => openSubmit({
                                imdbID: id + ':' + ep.season + ':' + ep.episode,
                                Title: data.title || id,
                                Year: data.year || '',
                                Type: 'series',
                                Poster: 'N/A'
                            }));
                            row.appendChild(btn);
                        }
                        worklistResults.appendChild(row);
                    });
                } catch (e) {
                    worklistResults.innerHTML = '<p class="text-center text-muted">The worklist could not be loaded. Try again in a moment.</p>';
                }
            }
            worklistBtn?.addEventListener('click', runWorklist);
            worklistInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') runWorklist(); });
            // --- Player prefill (open catalog) ---
            // The web player hands the episode and, when the viewer
            // marked them mid-playback, the timing over through
            // localStorage (key ihContributeDraft), never the URL:
            // nothing about the episode lands in history or logs, and
            // the draft survives the sign-in round trip on this
            // device. Older links (and the extension player, which
            // lives on its own origin) still arrive as URL params;
            // those are read once and stripped from the address bar.
            // Resolve the title, open the submit form on it, and
            // fill the fields. Signed out, the form stays shut, the
            // draft stays saved, and the sign-in banner does the
            // talking.
            (async () => {
                let handoff = null;
                try {
                    const raw = localStorage.getItem('ihContributeDraft');
                    if (raw) {
                        const d = JSON.parse(raw);
                        if (d && /^tt\d+$/.test(d.imdb || '')) {
                            if (d.savedAt && Date.now() - d.savedAt > 24 * 60 * 60 * 1000) {
                                localStorage.removeItem('ihContributeDraft');
                            } else {
                                handoff = {
                                    imdb: d.imdb,
                                    season: d.season != null ? String(d.season) : null,
                                    episode: d.episode != null ? String(d.episode) : null,
                                    label: d.label || null,
                                    start: d.start != null ? String(d.start) : null,
                                    end: d.end != null ? String(d.end) : null
                                };
                            }
                        }
                    }
                } catch { /* storage unavailable; fall through to URL params */ }
                if (!handoff) {
                    const params = new URLSearchParams(window.location.search);
                    const imdb = (params.get('imdb') || '').trim();
                    if (/^tt\d+$/.test(imdb)) {
                        handoff = {
                            imdb,
                            season: params.get('season'),
                            episode: params.get('episode'),
                            label: params.get('label'),
                            start: params.get('start'),
                            end: params.get('end')
                        };
                        // The params have been read; take them out of
                        // the address bar so a refresh or a shared
                        // screenshot does not carry them further.
                        try {
                            window.history.replaceState(null, '', window.location.pathname);
                        } catch { /* cosmetic only */ }
                    }
                }
                if (!handoff) return;
                const { imdb, season, episode, label, start, end } = handoff;
                try {
                    const res = await fetch('/api/search?q=' + encodeURIComponent(imdb));
                    const data = await res.json().catch(() => ({}));
                    const item = (data.Search || []).find((x) => x && x.imdbID === imdb) || (data.Search || [])[0];
                    if (!item) return;
                    const full = {
                        ...item,
                        imdbID: season && episode ? `${imdb}:${season}:${episode}` : imdb
                    };
                    // Wait for the session probe so openSubmit's
                    // signed-in gate reads the real state.
                    for (let i = 0; i < 24 && !sessionKnown; i++) {
                        await new Promise((r) => setTimeout(r, 250));
                    }
                    if (!signedIn) {
                        const input = document.getElementById('searchInput');
                        if (input) input.value = item.Title || imdb;
                        if (typeof Toast !== 'undefined') {
                            Toast.warning('Sign in to add skips. Your episode and timing are saved on this device and will be restored right here after you sign in.');
                        }
                        return;
                    }
                    openSubmit(full);
                    if (label) {
                        const sel = document.getElementById('segmentType');
                        if (sel) sel.value = label;
                    }
                    if (start) document.getElementById('skipStart').value = start;
                    if (end) document.getElementById('skipEnd').value = end;
                } catch { /* prefill is a convenience; the page works without it */ }
            })();
        });

/* Contribute card panes (arm127): the search and the
   missing-timings checker share one card now. The tabs only
   switch which pane is visible; both panes keep their own
   state, and every element id the rest of this script uses is
   unchanged. */
document.addEventListener('DOMContentLoaded', () => {
    const tabSearch = document.getElementById('paneTabSearch');
    const tabMissing = document.getElementById('paneTabMissing');
    const paneSearch = document.getElementById('search-section');
    const paneMissing = document.getElementById('worklist-section');
    if (!tabSearch || !tabMissing || !paneSearch || !paneMissing) return;
    function show(which) {
        const searchActive = which === 'search';
        paneSearch.classList.toggle('d-none', !searchActive);
        paneMissing.classList.toggle('d-none', searchActive);
        tabSearch.classList.toggle('active', searchActive);
        tabMissing.classList.toggle('active', !searchActive);
        tabSearch.setAttribute('aria-selected', String(searchActive));
        tabMissing.setAttribute('aria-selected', String(!searchActive));
    }
    tabSearch.addEventListener('click', () => show('search'));
    tabMissing.addEventListener('click', () => show('missing'));
});
