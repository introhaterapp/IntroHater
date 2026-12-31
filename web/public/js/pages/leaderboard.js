/* extracted from docs/leaderboard.html script 1 */
// Skeleton rows shown while the board loads (arm118): the same
// markup the page ships in leaderboard.html, reused on retry so
// no state of this page is a bare "Loading data..." line.
const LEADERBOARD_SKELETON = `
    <tr><td colspan="4" style="padding: 6px 18px;">
        <div class="skeleton-rows" role="status" aria-label="Loading the leaderboard">
            <div class="skeleton-row"><div class="skl" style="width: 44px; height: 14px;"></div><div class="skl" style="width: 34%; height: 14px;"></div><div class="skl" style="width: 52px; height: 14px; margin-left: auto;"></div><div class="skl" style="width: 40px; height: 14px;"></div></div>
            <div class="skeleton-row"><div class="skl" style="width: 44px; height: 14px;"></div><div class="skl" style="width: 28%; height: 14px;"></div><div class="skl" style="width: 52px; height: 14px; margin-left: auto;"></div><div class="skl" style="width: 40px; height: 14px;"></div></div>
            <div class="skeleton-row"><div class="skl" style="width: 44px; height: 14px;"></div><div class="skl" style="width: 31%; height: 14px;"></div><div class="skl" style="width: 52px; height: 14px; margin-left: auto;"></div><div class="skl" style="width: 40px; height: 14px;"></div></div>
        </div>
    </td></tr>
`;
let currentTab = 'segments';
        let leaderboardData = null;
        // The signed-in contributor's userId: the first 32 hex chars of
        // the SHA-256 of their saved debrid key. Computed once so their
        // own row can be marked "You". Null when no key is saved or when
        // crypto.subtle is unavailable (non-secure context) — in that
        // case highlighting is skipped silently.
        let myUserId = null;

        // The signed-in account's own board position (arm128,
        // design audit roadmap item 10): probed from the site
        // session plus the same personal stats the profile page
        // reads, and pinned above the board by renderYourPin.
        // Null signed out or on any failure; the board stands
        // exactly as it did without it.
        let mySession = null;

        // The server's contributor ID shortening, mirrored so a
        // session account can be matched to its board row: the
        // rows carry formatContributorId(fullId), never the raw
        // account ID.
        function formatContributorId(userId) {
            const id = String(userId || '');
            if (!id) return 'anonymous';
            const bar = id.lastIndexOf('|');
            if (bar > -1) return id.slice(bar + 1, bar + 9) + '...';
            const colon = id.indexOf(':');
            if (colon > -1 && colon < 10) return id.slice(0, colon + 1) + id.slice(colon + 1, colon + 9) + '...';
            return id.slice(0, 8) + '...';
        }

        async function probeSessionRank() {
            try {
                const sres = await fetch('/api/auth/session');
                const session = await sres.json();
                if (!session || !session.authenticated) return;
                const pres = await fetch('/api/stats/personal', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({})
                });
                if (!pres.ok) return;
                const data = await pres.json();
                mySession = {
                    userId: data.userId || (session.user && session.user.sub) || null,
                    name: (session.user && session.user.name) || null,
                    email: (session.user && session.user.email) || null,
                    rank: data.rank,
                    segments: data.segments || 0,
                    votes: data.votes || 0
                };
                renderYourPin();
                if (leaderboardData) displayLeaderboard(currentTab);
            } catch (e) {
                // The pin is a nicety only; never break the page for it.
                mySession = null;
            }
        }

        function renderYourPin() {
            const pin = document.getElementById('yourRankPin');
            if (!pin) return;
            if (!mySession) {
                pin.hidden = true;
                pin.innerHTML = '';
                return;
            }
            const initials = typeof window.ihInitials === 'function'
                ? window.ihInitials(mySession.name, mySession.email)
                : '?';
            // Strict derivation, the homepage strip's rule
            // (arm131): a rank is a positive finite number or it
            // is no rank at all. The endpoint sends null for
            // unranked accounts; anything unranked lands on the
            // honest pin below, never NaN.
            const rankRaw = Number(mySession.rank);
            const rank = Number.isFinite(rankRaw) && rankRaw > 0 ? rankRaw : 0;
            const segs = Number(mySession.segments) || 0;
            const votes = Number(mySession.votes) || 0;
            const name = mySession.name || 'You';
            pin.innerHTML = rank > 0
                ? `<span class="lb-contributor"><span class="lb-avatar" aria-hidden="true">${esc(initials)}</span><span><strong>${esc(name)}</strong> · your rank <strong>#${rank.toLocaleString()}</strong><br><span class="lb-pin-meta">${segs.toLocaleString()} segments · ${votes.toLocaleString()} votes</span></span></span><a class="lb-pin-link" href="/profile.html">Your profile</a>`
                : `<span class="lb-contributor"><span class="lb-avatar" aria-hidden="true">${esc(initials)}</span><span><strong>${esc(name)}</strong> · not ranked yet<br><span class="lb-pin-meta">Add a timing and your name joins the board.</span></span></span><a class="lb-pin-link" href="/contribute.html">Add a timing</a>`;
            pin.hidden = false;
        }

        async function computeMyUserId() {
            try {
                if (!window.isSecureContext || !window.crypto || !crypto.subtle) return;
                if (typeof getDebridConfig !== 'function') return;
                const { debridKey } = getDebridConfig();
                if (!debridKey) return;
                const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(debridKey));
                myUserId = Array.from(new Uint8Array(digest))
                    .map(b => b.toString(16).padStart(2, '0'))
                    .join('')
                    .substring(0, 32);
                if (leaderboardData) displayLeaderboard(currentTab);
            } catch (e) {
                // Highlighting is a nicety only; never break the page for it.
                myUserId = null;
            }
        }

        async function fetchLeaderboardData() {
            try {
                // The server ranks by the active tab's metric: the
                // old flow fetched a votes-ranked list and re-sorted
                // it here, so "Most Segments" ranked voters.
                const response = await fetch(`${API_BASE_URL}/api/leaderboard?sort=${encodeURIComponent(currentTab)}`);
                if (!response.ok) throw new Error('Failed to fetch');
                const data = await response.json();
                leaderboardData = data;
                updateLastUpdated(data.lastUpdated);
                displayLeaderboard(currentTab);
            } catch (error) {
                console.error('Error:', error);
                const tbody = document.getElementById('leaderboard-body');
                tbody.innerHTML = `
                    <tr><td colspan="4" style="text-align: center; padding: 40px;">
                        Failed to load data. Check your connection and try again.
                        <button id="leaderboardRetryBtn" class="btn btn-primary" style="margin-left: 12px;">Try again</button>
                    </td></tr>
                `;
                document.getElementById('leaderboardRetryBtn')?.addEventListener('click', () => {
                    tbody.innerHTML = LEADERBOARD_SKELETON;
                    fetchLeaderboardData();
                });
            }
        }

        function updateLastUpdated(timestamp) {
            const date = timestamp ? new Date(timestamp) : new Date();
            document.getElementById('update-time').textContent = date.toLocaleString();
        }

        function displayLeaderboard(type) {
            const tbody = document.getElementById('leaderboard-body');
            if (!leaderboardData?.users?.length) {
                tbody.innerHTML = `
                    <tr><td colspan="4" style="text-align: center; padding: 40px; color: var(--text-muted);">
                        No contributors yet. Be the first on the <a href="/contribute.html" style="color: var(--primary);">Contribute</a> page!
                    </td></tr>`;
                return;
            }

            // Server order is authoritative (ranked by the tab's
            // metric); re-sorting here would reintroduce the bias
            // the sort parameter removed.
            const users = [...leaderboardData.users];

            tbody.innerHTML = users.slice(0, 50).map((user, index) => {
                let rankDisplay = '';
                if (index === 0) {
                    rankDisplay = '<span class="rank-badge rank-badge-1">#1</span>';
                } else if (index === 1) {
                    rankDisplay = '<span class="rank-badge rank-badge-2">#2</span>';
                } else if (index === 2) {
                    rankDisplay = '<span class="rank-badge rank-badge-3">#3</span>';
                } else {
                    rankDisplay = `<span style="font-weight: 600; color: var(--text-muted);">#${index + 1}</span>`;
                }

                // The server sends the display ID already shortened
                // (and a name when the account has one). The "You"
                // match compares the first 8 characters on both
                // sides: the server's short ID against the locally
                // computed debrid identity. The old code compared the
                // short ID to the full 32-char identity, which could
                // never match.
                const isYou = (!!myUserId && !!user.userId && user.userId.substring(0, 8) === myUserId.substring(0, 8))
                    || (!!mySession && !!mySession.userId && !!user.userId && user.userId === formatContributorId(mySession.userId));
                const displayName = user.name ? esc(user.name) : esc(user.userId || 'Unknown');

                // Initials avatar (arm127, design audit section 2,
                // Leaderboard): the same initials the header chip
                // and the profile use, from the shared helper when
                // it is loaded, with the same rule inlined when it
                // is not. The name a row shows is the name the
                // initials come from: the account's display name,
                // else the pseudonym the server sent.
                const rawName = user.name ? String(user.name) : String(user.userId || '');
                const initials = typeof window.ihInitials === 'function'
                    ? window.ihInitials(rawName)
                    : (rawName.trim().split(/\s+/).filter(Boolean).slice(0, 2).map(w => w.charAt(0).toUpperCase()).join('') || '?');
                const podiumClass = index < 3 ? ` class="podium-row podium-${index + 1}"` : '';

                // The metric this tab is not ranked by is dimmed:
                // on Most Segments the Votes column is nearly all
                // zeros, and at full weight it read as data instead
                // of context (arm118).
                const segAttrs = type === 'segments'
                    ? 'style="text-align: right; font-weight: 600;"'
                    : 'class="metric-dim" style="text-align: right;"';
                const voteAttrs = type === 'votes'
                    ? 'style="text-align: right; font-weight: 600;"'
                    : 'class="metric-dim" style="text-align: right;"';

                return `
                <tr${podiumClass}>
                    <td style="text-align: center;">${rankDisplay}</td>
                    <td><span class="lb-contributor"><span class="lb-avatar" aria-hidden="true">${esc(initials)}</span><span class="user-cell" title="${esc(user.userId || '')}">${displayName}</span></span>${isYou ? '<span class="text-link"> · You</span>' : ''}</td>
                    <td ${segAttrs} data-count="${Number(user.segments) || 0}" data-count-kind="int">${(Number(user.segments) || 0).toLocaleString()}</td>
                    <td ${voteAttrs} data-count="${Number(user.votes) || 0}" data-count-kind="int">${(Number(user.votes) || 0).toLocaleString()}</td>
                </tr>
                `;
            }).join('');
            // Count-up plays on the first display only. Tab switches
            // re-render instantly with final values — re-running the
            // animation on every pill tap made the selectors feel laggy.
            if (!window.__ihCountsAnimated) {
                window.__ihCountsAnimated = true;
                animateCounts(tbody);
            }
        }

        // Count-up for the metric values (Plasma count-up pattern):
        // values tick up once per render; reduced motion sets them
        // instantly. The final text always equals the plain render.
        function animateCounts(scope) {
            const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            const jobs = [];
            scope.querySelectorAll('td[data-count]').forEach((cell, i) => {
                const target = parseFloat(cell.getAttribute('data-count')) || 0;
                const kind = cell.getAttribute('data-count-kind');
                const render = v => {
                    cell.textContent = Math.round(v).toLocaleString();
                };
                if (reduce || target === 0) { render(target); return; }
                jobs.push({ render, target, delay: Math.min(i * 25, 250) });
            });
            if (!jobs.length) return;
            // One shared rAF loop drives every cell — the first version
            // spawned a loop per cell (150 concurrent loops per render),
            // which churned the main thread and made tab taps feel stuck.
            const dur = 550;
            const start = performance.now();
            function frame(now) {
                let pending = false;
                for (const job of jobs) {
                    const t = Math.min(Math.max((now - start - job.delay) / dur, 0), 1);
                    if (t < 1) pending = true;
                    job.render(job.target * (1 - Math.pow(1 - t, 3)));
                }
                if (pending) requestAnimationFrame(frame);
            }
            requestAnimationFrame(frame);
        }

        function updateTabIndicator() {
            const activeBtn = document.querySelector('.tab-btn-premium.active');
            const indicator = document.getElementById('tab-indicator');
            if (activeBtn && indicator) {
                indicator.style.width = `${activeBtn.offsetWidth}px`;
                indicator.style.left = `${activeBtn.offsetLeft}px`;
            }
        }

        document.querySelectorAll('.tab-btn-premium').forEach(btn => {
            btn.addEventListener('click', (e) => {
                document.querySelectorAll('.tab-btn-premium').forEach(b => b.classList.remove('active'));
                e.target.classList.add('active');
                currentTab = e.target.dataset.tab;
                fetchLeaderboardData();
                updateTabIndicator();
            });
        });

        window.addEventListener('resize', updateTabIndicator);
        setTimeout(updateTabIndicator, 100);

        // Initialize
        document.addEventListener('DOMContentLoaded', fetchLeaderboardData);
        document.addEventListener('DOMContentLoaded', computeMyUserId);
        document.addEventListener('DOMContentLoaded', probeSessionRank);

/* extracted from docs/leaderboard.html script 2 */
// Dot burst when a leaderboard tab is picked (the navy blob
        // itself slides via the .tab-indicator transition in CSS).
        (function () {
            var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            if (reduce) return;
            var wrap = document.querySelector(".tabs-premium");
            if (!wrap) return;
            var colors = ["#ff7a5c", "#2f4a67", "#ffb59d"];
            var ind = document.getElementById("tab-indicator");
            var lbTable = document.querySelector(".leaderboard-table");
            document.querySelectorAll(".tab-btn-premium").forEach(function (btn) {
                btn.addEventListener("click", function () {
                    if (lbTable) lbTable.dataset.metric = btn.dataset.tab;
                    if (ind && ind.animate) {
                        var fromX = ind.getBoundingClientRect().left;
                        var toX = btn.getBoundingClientRect().left;
                        ind.style.transformOrigin = toX >= fromX ? "left center" : "right center";
                        ind.animate([
                            { transform: "scaleX(1.32) scaleY(0.88)" },
                            { transform: "scaleX(0.97) scaleY(1.03)", offset: 0.7 },
                            { transform: "scaleX(1) scaleY(1)" }
                        ], { duration: 480, easing: "ease-out" });
                    }
                    var wr = wrap.getBoundingClientRect(), br = btn.getBoundingClientRect();
                    var x = br.left - wr.left + br.width / 2, y = br.top - wr.top + br.height / 2;
                    for (var i = 0; i < 9; i++) {
                        var d = document.createElement("span");
                        d.className = "burst-dot";
                        d.style.background = colors[i % colors.length];
                        d.style.left = x + "px";
                        d.style.top = y + "px";
                        wrap.appendChild(d);
                        var ang = Math.random() * Math.PI * 2;
                        var dist = 24 + Math.random() * 30;
                        var dx = Math.cos(ang) * dist, dy = Math.sin(ang) * dist - 6;
                        var anim = d.animate([
                            { transform: "translate(-50%, -50%) scale(1)", opacity: 1 },
                            { transform: "translate(calc(-50% + " + dx + "px), calc(-50% + " + dy + "px)) scale(0.25)", opacity: 0 }
                        ], { duration: 500 + Math.random() * 240, easing: "cubic-bezier(0.17, 0.67, 0.35, 1)" });
                        (function (el, a) { a.onfinish = function () { el.remove(); }; })(d, anim);
                    }
                });
            });
        })();
