/* extracted from docs/profile.html script 1 */
document.addEventListener('DOMContentLoaded', () => {
            let { provider, debridKey } = getDebridConfig();

            // Badge definitions - Expanded with 15 badges
            const BADGES = [
                // Contribution Tiers
                { id: 'first_skip', icon: '🌟', name: 'First Skip', desc: 'Submit your first segment', check: s => s.segments >= 1, progress: s => Math.min(100, (s.segments / 1) * 100) },
                { id: 'contributor_10', icon: '🎯', name: 'Contributor', desc: 'Submit 10 segments', check: s => s.segments >= 10, progress: s => Math.min(100, (s.segments / 10) * 100) },
                { id: 'power_user', icon: '⚡', name: 'Power User', desc: 'Submit 50 segments', check: s => s.segments >= 50, progress: s => Math.min(100, (s.segments / 50) * 100) },
                { id: 'legend', icon: '👑', name: 'Legend', desc: 'Submit 100 segments', check: s => s.segments >= 100, progress: s => Math.min(100, (s.segments / 100) * 100) },
                { id: 'diamond', icon: '💎', name: 'Diamond', desc: 'Submit 500 segments', check: s => s.segments >= 500, progress: s => Math.min(100, (s.segments / 500) * 100) },

                // Voting Badges
                { id: 'voter', icon: '🗳️', name: 'Voter', desc: 'Cast 10 votes', check: s => s.votes >= 10, progress: s => Math.min(100, (s.votes / 10) * 100) },
                { id: 'critic', icon: '⭐', name: 'Critic', desc: 'Cast 50 votes', check: s => s.votes >= 50, progress: s => Math.min(100, (s.votes / 50) * 100) },

                // Time Saving Badges
                { id: 'time_saver', icon: '⏰', name: 'Time Saver', desc: 'Save 1 hour', check: s => s.savedTime >= 3600, progress: s => Math.min(100, (s.savedTime / 3600) * 100) },
                { id: 'marathon', icon: '🏃', name: 'Marathon', desc: 'Save 10 hours', check: s => s.savedTime >= 36000, progress: s => Math.min(100, (s.savedTime / 36000) * 100) },
                { id: 'time_lord', icon: '⌛', name: 'Time Lord', desc: 'Save 100 hours', check: s => s.savedTime >= 360000, progress: s => Math.min(100, (s.savedTime / 360000) * 100) },

                // Leaderboard Badges
                { id: 'top_100', icon: '🏅', name: 'Top 100', desc: 'Reach top 100 on leaderboard', check: s => s.rank && s.rank <= 100, progress: s => s.rank ? Math.min(100, ((100 - s.rank) / 100) * 100) : 0 },
                { id: 'top_10', icon: '🥇', name: 'Elite', desc: 'Reach top 10 on leaderboard', check: s => s.rank && s.rank <= 10, progress: s => s.rank ? Math.min(100, ((10 - Math.min(s.rank, 10)) / 10) * 100) : 0 },

                // Engagement Badges
                { id: 'variety', icon: '🎭', name: 'Variety', desc: 'Contribute to 5+ different shows', check: s => s.showsContributed >= 5, progress: s => Math.min(100, ((s.showsContributed || 0) / 5) * 100) },
                { id: 'binge', icon: '📺', name: 'Binge Watcher', desc: 'Watch 20+ shows with skips', check: s => (s.history?.length || 0) >= 20, progress: s => Math.min(100, ((s.history?.length || 0) / 20) * 100) },
                {
                    id: 'early_adopter', icon: '🚀', name: 'Early Adopter', desc: 'Using IntroHater before June 2026', check: s => {
                        if (!s.firstSeen) return false;
                        return new Date(s.firstSeen) < new Date('2026-06-06');
                    }, progress: s => {
                        if (!s.firstSeen) return 0;
                        return new Date(s.firstSeen) < new Date('2026-06-06') ? 100 : 0;
                    }
                },
            ];

            // Plain-text progress ("x of y") derived from the thresholds in BADGES above.
            function badgeProgressText(badge, s) {
                const segments = s.segments || 0;
                const votes = s.votes || 0;
                const saved = s.savedTime || 0;
                switch (badge.id) {
                    case 'first_skip': return `${Math.min(segments, 1)} of 1 segments`;
                    case 'contributor_10': return `${Math.min(segments, 10)} of 10 segments`;
                    case 'power_user': return `${Math.min(segments, 50)} of 50 segments`;
                    case 'legend': return `${Math.min(segments, 100)} of 100 segments`;
                    case 'diamond': return `${Math.min(segments, 500)} of 500 segments`;
                    case 'voter': return `${Math.min(votes, 10)} of 10 votes`;
                    case 'critic': return `${Math.min(votes, 50)} of 50 votes`;
                    case 'time_saver': return `${Math.min(Math.floor(saved / 60), 60)} of 60 minutes saved`;
                    case 'marathon': return `${Math.min(Math.floor(saved / 60), 600)} of 600 minutes saved`;
                    case 'time_lord': return `${Math.min(Math.floor(saved / 60), 6000)} of 6000 minutes saved`;
                    case 'top_100': return s.rank ? `Currently rank #${s.rank} — goal: top 100` : 'Not ranked yet — goal: top 100';
                    case 'top_10': return s.rank ? `Currently rank #${s.rank} — goal: top 10` : 'Not ranked yet — goal: top 10';
                    case 'variety': return `${Math.min(s.showsContributed || 0, 5)} of 5 shows`;
                    case 'binge': return `${Math.min(s.history?.length || 0, 20)} of 20 shows watched`;
                    case 'early_adopter': return s.firstSeen ? `First seen ${new Date(s.firstSeen).toLocaleDateString()} — goal: before June 6, 2026` : 'No first-seen date yet — goal: before June 6, 2026';
                    default: return '';
                }
            }

            // Auth Flow — a signed-in session wins: the account profile
            // opens on its own, no key involved. The debrid key stays as
            // the second route, exactly as before.
            let sessionMode = false;
            let sessionUser = null;
            (async () => {
                try {
                    const res = await fetch('/api/auth/session');
                    const data = await res.json();
                    if (data && data.authenticated) {
                        sessionMode = true;
                        sessionUser = data.user || null;
                        document.getElementById('login-overlay').style.display = 'none';
                        loadProfile();
                        return;
                    }
                } catch { /* probe failed; fall through to the key route */ }
                if (debridKey) {
                    document.getElementById('login-overlay').style.display = 'none';
                    loadProfile();
                }
            })();

            // Provider Change Helper
            document.getElementById('authProvider').onchange = function () {
                const p = this.value;
                document.getElementById('getAuthKeyLink').href = DEBRID_PROVIDERS[p]?.keyUrl || '#';
            };

            document.getElementById('enterBtn').onclick = async () => {
                const key = document.getElementById('authKey').value.trim();
                const prov = document.getElementById('authProvider').value;
                const keyError = document.getElementById('authKeyError');
                const showKeyError = (msg) => { keyError.textContent = msg; keyError.classList.remove('d-none'); };
                keyError.textContent = '';
                keyError.classList.add('d-none');
                if (!key) {
                    showKeyError("Paste your key first — use the 'Get your key here' link below if you don't know where it is.");
                    return;
                }

                const btn = document.getElementById('enterBtn');
                btn.textContent = 'Verifying...';

                try {
                    const res = await fetch('/api/stats/personal', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            provider: prov,
                            debridKey: key,
                            rdKey: key // Compat
                        })
                    });

                    if (res.ok) {
                        debridKey = key;
                        provider = prov;
                        setDebridConfig(prov, key);
                        document.getElementById('login-overlay').style.display = 'none';
                        document.getElementById('show-login-panel')?.classList.add('d-none');
                        loadProfile();
                    } else {
                        const err = await res.json();
                        const errMsg = err.error || "Verification failed. Please check your API Key.";
                        if (/key/i.test(errMsg)) {
                            showKeyError("That key didn't work — check you picked the right provider, then copy the key again.");
                        } else {
                            Toast.error(errMsg);
                        }
                    }
                } catch (e) {
                    Toast.error("Server error. Please try again.");
                } finally {
                    btn.textContent = 'View Profile';
                }
            };

            document.getElementById('logoutBtn').addEventListener('click', () => {
                if (!confirm("Forget your debrid key on this browser? You'll need to paste it again to see your profile or contribute.")) return;
                clearDebridConfig();
                location.reload();
            });

            // Close Overlay Logic
            function closeOverlay() {
                document.getElementById('login-overlay').style.display = 'none';
                if (!debridKey) {
                    document.getElementById('show-login-panel')?.classList.remove('d-none');
                }
            }

            document.getElementById('closeOverlayBtn').onclick = closeOverlay;

            document.getElementById('showLoginBtn')?.addEventListener('click', () => {
                document.getElementById('login-overlay').style.display = '';
                document.getElementById('show-login-panel')?.classList.add('d-none');
            });

            document.getElementById('login-overlay').onclick = (e) => {
                if (e.target.id === 'login-overlay') {
                    closeOverlay();
                }
            };

            async function loadProfile() {
                try {
                    const res = await fetch('/api/stats/personal', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(sessionMode ? {} : {
                            provider,
                            debridKey,
                            rdKey: debridKey // Compat
                        })
                    });
                    const data = await res.json();

                    document.getElementById('profile-content').classList.remove('d-none');

                    // Avatar
                    const initials = (data.userId || 'U').substring(0, 2).toUpperCase();
                    document.getElementById('avatar').textContent = initials;

                    // Profile info
                    document.getElementById('userName').textContent = (sessionMode && sessionUser && (sessionUser.name || sessionUser.email))
                        ? sessionUser.name || sessionUser.email
                        : `Contributor ${(data.userId || '').substring(0, 8)}`;
                    document.getElementById('userRank').textContent = data.rank ? `#${data.rank}` : '#-';
                    if (data.firstSeen) {
                        document.getElementById('joinDate').textContent = new Date(data.firstSeen).toLocaleDateString();
                        document.getElementById('joinDateWrap')?.classList.remove('d-none');
                    } else {
                        document.getElementById('joinDateWrap')?.classList.add('d-none');
                    }

                    // Stats
                    document.getElementById('statSegments').textContent = data.segments || 0;
                    document.getElementById('statVotes').textContent = data.votes || 0;
                    document.getElementById('statWatched').textContent = data.history ? data.history.length : 0;

                    // Format saved time
                    const seconds = data.savedTime || 0;
                    let savedText = "0s";
                    if (seconds > 86400) savedText = (seconds / 86400).toFixed(1) + "d";
                    else if (seconds > 3600) savedText = (seconds / 3600).toFixed(1) + "h";
                    else if (seconds > 60) savedText = (seconds / 60).toFixed(0) + "m";
                    else savedText = seconds.toFixed(0) + "s";
                    document.getElementById('statSaved').textContent = savedText;

                    // Badges
                    const badgeGrid = document.getElementById('badgeGrid');
                    badgeGrid.innerHTML = '';
                    BADGES.forEach(badge => {
                        const earned = badge.check(data);
                        const progress = badge.progress ? badge.progress(data) : (earned ? 100 : 0);

                        const el = document.createElement('div');
                        el.className = `badge badge-card ${earned ? 'earned' : 'locked'}`;

                        el.innerHTML = `
                        <div class="badge-card-header">
                            <span class="badge-card-icon">${badge.icon}</span>
                            <span class="badge-card-name">${badge.name}</span>
                        </div>
                        <div class="text-sm text-muted">${badge.desc}</div>
                        <div class="badge-progress">
                            <div class="badge-progress-bar" style="width: ${progress}%"></div>
                        </div>
                        <div class="hint-line">${badgeProgressText(badge, data)}</div>
                    `;
                        el.title = badge.desc;
                        badgeGrid.appendChild(el);
                    });

                    // Contribution Breakdown — only real server data; never invent numbers.
                    const breakdown = data.breakdown;
                    const byLabel = (breakdown && breakdown.byLabel) || {};
                    const breakdownTotal = breakdown ? (breakdown.total ?? ((byLabel.Intro || 0) + (byLabel.Outro || 0) + (byLabel.Credits || 0))) : 0;
                    if (!breakdown || !breakdownTotal) {
                        document.getElementById('breakdownPanel')?.classList.add('d-none');
                    } else {
                        document.getElementById('breakdownPanel')?.classList.remove('d-none');
                        const intros = byLabel.Intro || 0;
                        const outros = byLabel.Outro || 0;
                        const credits = byLabel.Credits || 0;

                        document.getElementById('valIntro').textContent = intros;
                        document.getElementById('fillIntro').style.width = `${(intros / breakdownTotal) * 100}%`;

                        document.getElementById('valOutro').textContent = outros;
                        document.getElementById('fillOutro').style.width = `${(outros / breakdownTotal) * 100}%`;

                        document.getElementById('valCredits').textContent = credits;
                        document.getElementById('fillCredits').style.width = `${(credits / breakdownTotal) * 100}%`;

                        if (data.approvalRate === null || data.approvalRate === undefined) {
                            document.getElementById('approvalRateRow')?.classList.add('d-none');
                        } else {
                            document.getElementById('approvalRateRow')?.classList.remove('d-none');
                            document.getElementById('approvalRate').textContent = `${data.approvalRate}%`;
                        }
                        document.getElementById('showsContributed').textContent = data.showsContributed || 0;
                    }

                    // History
                    const historyList = document.getElementById('history-list');
                    historyList.innerHTML = '';

                    if (data.history && data.history.length > 0) {
                        data.history.forEach(item => {
                            const el = document.createElement('div');
                            el.className = 'submission-card';

                            // Left side - poster and info
                            const infoDiv = document.createElement('div');
                            infoDiv.className = 'history-item-info';

                            if (item.poster) {
                                const img = document.createElement('img');
                                img.src = item.poster;
                                img.className = 'history-poster';
                                infoDiv.appendChild(img);
                            }

                            const textDiv = document.createElement('div');
                            textDiv.innerHTML = `
                            <div class="history-title">${esc(item.title || item.videoId || '')}</div>
                            <div class="history-meta">${new Date(item.timestamp).toLocaleString()}</div>
                        `;
                            infoDiv.appendChild(textDiv);

                            // Right side - action buttons
                            const actionsDiv = document.createElement('div');
                            actionsDiv.className = 'history-actions';

                            const refineBtn = document.createElement('button');
                            refineBtn.className = 'btn btn-secondary btn-sm';
                            refineBtn.textContent = 'Refine';
                            refineBtn.onclick = () => openRefineModal(item.videoId, item.title || '', item.poster || '', item.skip || null);

                            const reportBtn = document.createElement('button');
                            reportBtn.className = 'btn btn-sm btn-danger-ghost';
                            reportBtn.textContent = 'Report ⚠️';
                            reportBtn.onclick = () => reportIssue(item.videoId, reportBtn);

                            actionsDiv.appendChild(refineBtn);
                            actionsDiv.appendChild(reportBtn);

                            el.appendChild(infoDiv);
                            el.appendChild(actionsDiv);
                            historyList.appendChild(el);
                        });
                    } else {
                        historyList.innerHTML = '<p class="text-center text-muted">Nothing here yet — watch something in Stremio with IntroHater installed and it will show up here.</p>';
                    }

                } catch (e) {
                    console.error(e);
                }
            }

            // Report an issue with a skip
            async function reportIssue(videoId, btn) {
                if (!confirm("Report this skip as wrong? An admin will check it.")) return;

                btn.disabled = true;
                btn.textContent = "Reporting...";

                try {
                    const res = await fetch('/api/report', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            provider,
                            debridKey,
                            rdKey: debridKey, // Compat
                            videoId,
                            reason: "Manual report from profile"
                        })
                    });
                    if (res.ok) {
                        btn.textContent = "Reported ✅";
                        if (typeof Toast !== 'undefined') Toast.success("Thanks — an admin will check this skip.");
                    } else {
                        btn.textContent = "Report ⚠️";
                        btn.disabled = false;
                        if (typeof Toast !== 'undefined') Toast.error("That didn't go through — try again in a moment.");
                    }
                } catch (e) {
                    btn.disabled = false;
                    btn.textContent = "Report ⚠️";
                    if (typeof Toast !== 'undefined') Toast.error("That didn't go through — try again in a moment.");
                }
            }

            // Refine Modal Logic
            let currentRefineItem = null;

            function openRefineModal(videoId, title, poster, skip) {
                currentRefineItem = { videoId, title, poster, skip };

                document.getElementById('refine-name').textContent = title || videoId;
                document.getElementById('refine-vid').textContent = videoId;

                const posterImg = document.getElementById('refine-poster');
                const posterPlaceholder = document.getElementById('refine-poster-placeholder');

                if (poster) {
                    posterImg.src = poster;
                    posterImg.style.display = 'block';
                    posterPlaceholder.style.display = 'none';
                } else {
                    posterImg.style.display = 'none';
                    posterPlaceholder.style.display = 'flex';
                }

                // Prefill from the history item's skip times when available, otherwise clear.
                const formatTime = (secs) => {
                    const total = Math.max(0, Math.floor(Number(secs) || 0));
                    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
                };
                document.getElementById('refineStart').value = skip && skip.start != null ? formatTime(skip.start) : '';
                document.getElementById('refineEnd').value = skip && skip.end != null ? formatTime(skip.end) : '';

                document.getElementById('refine-overlay').classList.add('active');
                document.getElementById('refine-overlay').classList.remove('d-none');
            }

            function closeRefineModal() {
                const overlay = document.getElementById('refine-overlay');
                overlay.classList.remove('active');
                overlay.classList.add('d-none');
                currentRefineItem = null;
            }

            function parseTime(v) {
                const str = String(v).trim();
                if (!str) return NaN;
                if (str.includes(':')) {
                    const parts = str.split(':');
                    if (parts.length !== 2 && parts.length !== 3) return NaN;
                    if (parts.some(p => p === '' || isNaN(Number(p)) || Number(p) < 0)) return NaN;
                    const nums = parts.map(Number);
                    // Seconds (and minutes in H:MM:SS) must be under 60.
                    if (nums[nums.length - 1] >= 60) return NaN;
                    if (nums.length === 3 && nums[1] >= 60) return NaN;
                    if (nums.length === 3) return nums[0] * 3600 + nums[1] * 60 + nums[2];
                    return nums[0] * 60 + nums[1];
                }
                const secs = Number(str);
                return Number.isFinite(secs) && secs >= 0 ? secs : NaN;
            }

            // Event listeners for refine modal
            document.getElementById('closeRefineX')?.addEventListener('click', closeRefineModal);
            document.getElementById('closeRefineBtn')?.addEventListener('click', closeRefineModal);
            document.getElementById('refine-overlay')?.addEventListener('click', (e) => {
                if (e.target.id === 'refine-overlay') closeRefineModal();
            });

            document.getElementById('refineSubmitBtn')?.addEventListener('click', async () => {
                const startStr = document.getElementById('refineStart').value.trim();
                const endStr = document.getElementById('refineEnd').value.trim();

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

                const btn = document.getElementById('refineSubmitBtn');
                btn.disabled = true;
                btn.textContent = 'Submitting...';

                try {
                    // Parse videoId for season/episode
                    const parts = currentRefineItem.videoId.split(':');
                    const imdbID = parts[0];
                    const season = parts[1] || null;
                    const episode = parts[2] || null;

                    const segmentType = document.getElementById('refineSegmentType').value;
                    const res = await fetch('/api/submit', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            provider,
                            debridKey,
                            rdKey: debridKey, // Compat
                            imdbID,
                            season,
                            episode,
                            start,
                            end,
                            label: segmentType
                        })
                    });

                    if (res.ok) {
                        showMessage("Thanks for your contribution! 🎉 An admin will review it shortly.", 'success');
                        closeRefineModal();
                    } else {
                        const err = await res.json();
                        showMessage(err.error || "Submission failed.");
                    }
                } catch (e) {
                    console.error('Submission error:', e);
                    showMessage("Network error. Please try again.");
                } finally {
                    btn.disabled = false;
                    btn.textContent = 'Submit Refinement';
                }
            });
        });
