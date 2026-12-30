/* extracted from docs/admin.html script 1 */
// Session auth: the password is sent ONCE to /api/admin/login,
        // which sets a signed httpOnly session cookie. The password is
        // never stored in JS or sent again; every other admin call
        // below relies on the cookie (same-origin fetch sends it
        // automatically). On 401 anywhere, the session is gone or
        // expired — fall back to the login panel.
        let pendingItemsRef = []; // Keep track of rendered items to map checkboxes back to data
        let rawPending = [];
        let rawReported = [];
        let currentFilter = 'all';
        let currentSort = 'signal';
        let currentSearch = '';

        function showLogin() {
            document.getElementById('mod-panel').classList.add('d-none');
            document.getElementById('mod-panel').style.display = 'none';
            document.getElementById('login-panel').style.display = 'block';
        }

        function showPanel() {
            document.getElementById('login-panel').style.display = 'none';
            document.getElementById('mod-panel').classList.remove('d-none');
            document.getElementById('mod-panel').style.display = 'block';
        }

        document.getElementById('loginBtn').addEventListener('click', async function () {
            const input = document.getElementById('adminPass');
            const password = input.value.trim();
            if (!password) return;
            try {
                const res = await fetch('/api/admin/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password })
                });
                if (res.ok) {
                    input.value = ''; // password leaves the DOM immediately
                    showPanel();
                    loadQueue();
                } else if (res.status === 429) {
                    alert('Too many login attempts. Wait a few minutes and try again.');
                } else {
                    alert('Wrong password!');
                }
            } catch (e) {
                console.error(e);
                alert('Login failed — network error.');
            }
        });

        document.getElementById('logoutBtn').addEventListener('click', async function () {
            try {
                await fetch('/api/admin/logout', { method: 'POST' });
            } catch (e) {
                console.error(e);
            }
            showLogin();
        });

        // Returning admins with a live session skip the login form.
        (async function restoreSession() {
            try {
                const res = await fetch('/api/admin/session');
                if (res.ok) {
                    const data = await res.json();
                    if (data.authenticated) {
                        showPanel();
                        loadQueue();
                    }
                }
            } catch (e) {
                console.error(e);
            }
        })();

        // Bulk Actions Event Listeners
        document.getElementById('selectAllBtn').addEventListener('click', () => toggleSelectAll('pending-list'));
        document.getElementById('bulkApproveBtn').addEventListener('click', () => bulkResolve('approve'));
        document.getElementById('bulkDeleteBtn').addEventListener('click', () => bulkResolve('delete'));

        document.getElementById('refreshBtn').addEventListener('click', loadQueue);

        // Search & Filter Listeners
        document.getElementById('modSearch').addEventListener('input', (e) => {
            currentSearch = e.target.value.toLowerCase();
            applyFilters();
        });

        document.getElementById('modSort').addEventListener('change', (e) => {
            currentSort = e.target.value;
            applyFilters();
        });

        document.querySelectorAll('#filterChips button').forEach(btn => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('#filterChips button').forEach(b => b.classList.remove('active-filter', 'btn-primary'));
                document.querySelectorAll('#filterChips button').forEach(b => b.classList.add('btn-secondary'));

                btn.classList.add('active-filter', 'btn-primary');
                btn.classList.remove('btn-secondary');

                currentFilter = btn.dataset.filter;
                applyFilters();
            });
        });

        async function loadQueue() {
            const btn = document.getElementById('refreshBtn');
            btn.textContent = '...';

            try {
                const res = await fetch('/api/admin/pending', { method: 'POST' });

                if (res.ok) {
                    const data = await res.json();
                    showPanel();

                    rawPending = data.pending;
                    rawReported = data.reported;

                    document.getElementById('pending-count').textContent = rawPending.length;
                    document.getElementById('reported-count').textContent = rawReported.length;

                    renderAbsences(data.absences || []);
                    applyFilters();
                    loadExceptions();
                } else if (res.status === 401) {
                    showLogin();
                }
            } catch (e) {
                console.error(e);
            } finally {
                btn.textContent = 'Refresh';
            }
        }

        function applyFilters() {
            let filteredPending = [...rawPending];
            let filteredReported = [...rawReported];

            const filterFn = (item) => {
                const matchSearch = !currentSearch ||
                    (item.displayTitle && item.displayTitle.toLowerCase().includes(currentSearch)) ||
                    (item.fullId && item.fullId.toLowerCase().includes(currentSearch));

                const matchType = currentFilter === 'all' ||
                    (item.label && item.label.toLowerCase().includes(currentFilter));

                return matchSearch && matchType;
            };

            filteredPending = filteredPending.filter(filterFn);
            filteredReported = filteredReported.filter(filterFn);

            const sortFn = (a, b) => {
                if (currentSort === 'signal') {
                    // Community signal (server-computed triage):
                    // score desc, newest first within a tie — the
                    // same order the server sent, re-applied after
                    // filtering.
                    const byScore = ((b.triage && b.triage.score) || 0) - ((a.triage && a.triage.score) || 0);
                    if (byScore !== 0) return byScore;
                    return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
                }
                if (currentSort === 'newest') return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
                if (currentSort === 'oldest') return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
                if (currentSort === 'reported') return (b.reportCount || 0) - (a.reportCount || 0);
                return 0;
            };

            filteredPending.sort(sortFn);
            filteredReported.sort(sortFn);

            pendingItemsRef = filteredPending;
            renderList('pending-list', filteredPending, true);
            renderList('report-list', filteredReported, false);
        }

        // Moderation items carry contributor-controlled fields (fullId,
        // source, contributors) and third-party metadata (displayTitle).
        // Interpolating them into innerHTML unescaped was a stored-XSS
        // path into the admin's browser. (The session cookie is httpOnly
        // and cannot be read from JS, but a hijacked page could still
        // issue same-origin admin calls — so escaping stays mandatory.)
        // Escape every interpolated value.
        function esc(value) {
            return String(value ?? '').replace(/[&<>"']/g, (c) => ({
                '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
            }[c]));
        }

        // One-line explanation of the server-computed community
        // signal (consensus.triageForSegment): why this item sits
        // where it sits in the signal sort. The components are
        // numbers from the server; the composed line still goes
        // through esc() where it is interpolated, like every other
        // value in these cards.
        function formatSignal(t) {
            const signed = (n) => (n > 0 ? `+${n}` : `${n}`);
            return `Signal ${signed(t.score)}: ${t.ballots} ballots net ${signed(t.ballotNet)}, ${t.agreeing} agreeing (${t.verifiedAgreeing} verified), source rep ${signed(t.reputation)}, ${t.reports} reports`;
        }

        function renderList(targetId, items, isPending) {
            const cont = document.getElementById(targetId);
            cont.innerHTML = '';

            if (items.length === 0) {
                cont.innerHTML = '<p style="color:var(--text-muted); font-size:0.9rem;">No items found.</p>';
                return;
            }

            items.forEach((item, i) => {
                const row = document.createElement('div');
                row.className = 'glass-panel';
                row.style.padding = '15px';
                row.style.display = 'flex';
                row.style.gap = '15px';
                row.style.alignItems = 'start';

                // Checkbox for pending items
                const checkboxHtml = isPending ? `<input type="checkbox" class="bulk-check" data-idx="${i}" style="margin-top: 5px; transform: scale(1.2);">` : '';

                row.innerHTML = `
                    ${checkboxHtml}
                    <div style="flex: 1;">
                        <div style="margin-bottom: 10px;">
                            <strong style="color:var(--primary); font-size: 1.1rem;">${esc(item.displayTitle || item.fullId)}</strong>
                             <div style="font-size: 0.75rem; color: #6f6a61; margin-top: 4px;">ID: ${esc(item.fullId)}</div>
                            ${item.seriesSkip ? '<span style="background:#f59e0b; color:black; font-size:0.65rem; padding:2px 6px; border-radius:4px; font-weight:700; margin-left:8px; vertical-align:middle;">GLOBAL SERIES SKIP</span>' : ''}
                            ${item.heldSeries ? '<span style="background:#dc2626; color:white; font-size:0.65rem; padding:2px 6px; border-radius:4px; font-weight:700; margin-left:8px; vertical-align:middle;">HELD — NOT SERVED UNTIL APPROVED</span>' : ''}
                            <div style="font-size: 0.9rem; margin-top: 8px;">${esc(item.start)}s - ${esc(item.end)}s <span style="opacity:0.7">(${esc(item.label)})</span></div>
                             <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 4px;">
                                 Source: <span style="color: #6f6a61;">${esc(item.source || 'User')}</span> 
                                 ${item.contributors ? `| Contributors: ${esc(item.contributors.join(', '))}` : ''}
                            </div>
                            ${item.triage ? `<div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 4px;">${esc(formatSignal(item.triage))}</div>` : ''}
                            ${!isPending ? `<div style="color:#ef4444; font-size:0.75rem;">Reports: ${esc(item.reportCount)}</div>` : ''}
                        </div>
                        <div class="mod-item-actions" style="display: flex; gap: 10px;">
                            <button class="btn btn-primary mod-approve" style="flex:1; font-size:0.75rem;" data-fullid="${esc(item.fullId)}" data-index="${esc(item.index)}">${isPending ? 'Approve' : 'Dismiss Reports'}</button>
                            <button class="btn btn-secondary mod-delete" style="flex:1; font-size:0.75rem; background:#ef4444; border-color:#ef4444;" data-fullid="${esc(item.fullId)}" data-index="${esc(item.index)}">${isPending ? 'Delete' : 'Remove Skip'}</button>
                        </div>
                    </div>
                `;

                // Use simple closure or event delegation? Closure is easier here since we create elements.
                // BUT inline onclick is banned. So we must addEventListener.
                row.querySelector('.mod-approve').addEventListener('click', () => resolve(item.fullId, item.index, 'approve'));
                row.querySelector('.mod-delete').addEventListener('click', () => resolve(item.fullId, item.index, 'delete'));

                cont.appendChild(row);
            });
        }

        async function resolve(fullId, index, action) {
            // P-3: delete is irreversible — always confirm it (approve stays one-click).
            if (action === 'delete' && !confirm(`Delete this segment (${fullId})? This cannot be undone.`)) return;

            try {
                const res = await fetch('/api/admin/resolve', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ fullId, index, action })
                });

                if (res.ok) {
                    loadQueue();
                }
            } catch (e) {
                console.error(e);
            }
        }

        // ---- Absence assertions (arm109) ----------------------------
        // "This episode has no intro" claims from the same queue
        // payload. Approve publishes the confirmed-none flag;
        // delete rejects the claim. Resolution runs through
        // /api/admin/absences/resolve with the assertion's own id
        // (these are not segments and have no array index).
        function renderAbsences(items) {
            const cont = document.getElementById('absence-list');
            const count = document.getElementById('absence-count');
            if (!cont) return;
            if (count) count.textContent = items.length;
            cont.innerHTML = '';
            if (items.length === 0) {
                cont.innerHTML = '<p style="color:var(--text-muted); font-size:0.9rem;">No absence assertions waiting.</p>';
                return;
            }
            items.forEach((item) => {
                const row = document.createElement('div');
                row.className = 'glass-panel';
                row.style.padding = '15px';
                row.innerHTML = `
                    <div style="margin-bottom: 10px;">
                        <strong style="color:var(--primary); font-size: 1.1rem;">${esc(item.displayTitle || item.fullId)}</strong>
                        <div style="font-size: 0.75rem; color: #6f6a61; margin-top: 4px;">ID: ${esc(item.fullId)}</div>
                        <div style="font-size: 0.9rem; margin-top: 8px;">No <span style="opacity:0.7">(${esc(item.label)})</span> in this episode</div>
                        <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 4px;">
                            Source: <span style="color: #6f6a61;">${esc(item.source || 'User')}</span>
                            ${item.contributors ? `| Contributors: ${esc(item.contributors.join(', '))}` : ''}
                        </div>
                    </div>
                    <div style="display: flex; gap: 10px;">
                        <button class="btn btn-primary absence-approve" style="flex:1; font-size:0.75rem;">Approve</button>
                        <button class="btn btn-secondary absence-delete" style="flex:1; font-size:0.75rem; background:#ef4444; border-color:#ef4444;">Delete</button>
                    </div>
                `;
                row.querySelector('.absence-approve').addEventListener('click', () => resolveAbsence(item.absenceId, 'approve'));
                row.querySelector('.absence-delete').addEventListener('click', () => resolveAbsence(item.absenceId, 'delete'));
                cont.appendChild(row);
            });
        }

        async function resolveAbsence(id, action) {
            if (action === 'delete' && !confirm('Reject this absence assertion? This cannot be undone.')) return;
            try {
                const res = await fetch('/api/admin/absences/resolve', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id, action })
                });
                if (res.ok) {
                    loadQueue();
                }
            } catch (e) {
                console.error(e);
            }
        }

        // ---- Moderation V2 exceptions queue -------------------------
        // Held segments resolve through the same /api/admin/resolve
        // flow as the pending queue (approve releases the hold;
        // delete tombstones). Conflicts resolve by picking the
        // winning cluster; the losers are held automatically.
        document.getElementById('exceptionsRefreshBtn').addEventListener('click', loadExceptions);

        async function loadExceptions() {
            try {
                const res = await fetch('/api/admin/exceptions', { method: 'POST' });
                if (!res.ok) return;
                const data = await res.json();
                document.getElementById('held-count').textContent = (data.held || []).length;
                document.getElementById('conflict-count').textContent = (data.conflicts || []).length;
                document.getElementById('exceptions-disabled-note').classList.toggle('d-none', !!data.enabled);
                renderHeld(data.held || []);
                renderConflicts(data.conflicts || []);
            } catch (e) {
                console.error(e);
            }
        }

        function renderHeld(items) {
            const cont = document.getElementById('exceptions-held-list');
            cont.innerHTML = '';
            if (!items.length) {
                cont.innerHTML = '<p style="color:var(--text-muted); font-size:0.9rem;">No held segments.</p>';
                return;
            }
            items.forEach((item) => {
                const row = document.createElement('div');
                row.className = 'glass-panel';
                row.style.padding = '15px';
                row.innerHTML = `
                    <div style="margin-bottom: 10px;">
                        <strong style="color:var(--primary); font-size: 1.05rem;">${esc(item.fullId)}</strong>
                        <span style="background:#f59e0b; color:black; font-size:0.65rem; padding:2px 6px; border-radius:4px; font-weight:700; margin-left:8px; vertical-align:middle;">HELD — ${esc(item.heldReason || 'manual')}</span>
                        <div style="font-size: 0.9rem; margin-top: 8px;">${esc(item.start)}s - ${esc(item.end)}s <span style="opacity:0.7">(${esc(item.label)})</span></div>
                        <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 4px;">
                            Source: <span style="color: #6f6a61;">${esc(item.source || 'User')}</span> |
                            Votes: ${esc(item.votes ?? 0)} | Held by: ${esc(item.heldBy || '')} ${item.heldAt ? `(${esc(item.heldAt)})` : ''}
                        </div>
                    </div>
                    <div style="display: flex; gap: 10px;">
                        <button class="btn btn-primary exc-approve" style="flex:1; font-size:0.75rem;">Approve (release hold)</button>
                        <button class="btn btn-secondary exc-delete" style="flex:1; font-size:0.75rem; background:#ef4444; border-color:#ef4444;">Delete</button>
                    </div>
                `;
                row.querySelector('.exc-approve').addEventListener('click', async () => { await resolve(item.fullId, item.index, 'approve'); loadExceptions(); });
                row.querySelector('.exc-delete').addEventListener('click', async () => { await resolve(item.fullId, item.index, 'delete'); loadExceptions(); });
                cont.appendChild(row);
            });
        }

        function renderConflicts(items) {
            const cont = document.getElementById('exceptions-conflict-list');
            cont.innerHTML = '';
            if (!items.length) {
                cont.innerHTML = '<p style="color:var(--text-muted); font-size:0.9rem;">No open conflicts.</p>';
                return;
            }
            items.forEach((item) => {
                const card = document.createElement('div');
                card.className = 'glass-panel';
                card.style.padding = '15px';
                const clustersHtml = (item.clusters || []).map((c, ci) => `
                    <div style="flex: 1; min-width: 220px; border: 1px solid var(--border); border-radius: 8px; padding: 12px;">
                        <div style="font-weight: 700; color: var(--primary);">${esc(Math.round(c.medianStart))}s - ${esc(Math.round(c.medianEnd))}s</div>
                        <div style="font-size: 0.75rem; color: var(--text-muted); margin: 6px 0;">
                            Sources: ${esc((c.sources || []).join(', '))} | Votes: ${esc(c.votes)} | Support: ${esc(c.support)}
                            ${c.verified ? ' | <span style="color:#22c55e; font-weight:700;">VERIFIED</span>' : ''}
                        </div>
                        <div style="font-size: 0.75rem; color: #6f6a61; margin-bottom: 10px;">
                            ${(c.segments || []).map(s => `<div>${esc(Math.round(s.start))}s - ${esc(Math.round(s.end))}s · ${esc(s.source)} · ${esc(s.votes)} votes</div>`).join('')}
                        </div>
                        <button class="btn btn-primary exc-keep" data-cluster="${ci}" style="width: 100%; font-size: 0.75rem;">Keep this cluster</button>
                    </div>
                `).join('');
                card.innerHTML = `
                    <div style="margin-bottom: 10px;">
                        <strong style="color:var(--primary); font-size: 1.05rem;">${esc(item.fullId)}</strong>
                        <span style="font-size: 0.8rem; opacity: 0.7;">(${esc(item.label)})</span>
                    </div>
                    <div style="display: flex; gap: 15px; flex-wrap: wrap;">${clustersHtml}</div>
                `;
                card.querySelectorAll('.exc-keep').forEach(btn => {
                    btn.addEventListener('click', async () => {
                        const c = item.clusters[parseInt(btn.dataset.cluster)];
                        if (!confirm(`Keep the ${Math.round(c.medianStart)}s - ${Math.round(c.medianEnd)}s cluster for ${item.fullId}? The other segments are held.`)) return;
                        try {
                            const res = await fetch('/api/admin/exceptions/resolve-conflict', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ fullId: item.fullId, label: item.label, keep: { medianStart: c.medianStart, medianEnd: c.medianEnd } })
                            });
                            if (res.ok) { loadExceptions(); loadQueue(); }
                            else { const d = await res.json().catch(() => ({})); alert(d.error || 'Failed to resolve conflict'); }
                        } catch (e) { console.error(e); }
                    });
                });
                cont.appendChild(card);
            });
        }

        function toggleSelectAll(listId) {
            const checks = document.querySelectorAll(`#${listId} .bulk-check`);
            const firstState = checks.length > 0 ? checks[0].checked : false;
            checks.forEach(c => c.checked = !firstState);
        }

        async function bulkResolve(action) {
            const checks = document.querySelectorAll('#pending-list .bulk-check:checked');
            if (checks.length === 0) return alert("No items selected");

            if (!confirm(`Bulk ${action} ${checks.length} items?`)) return;

            const items = [];
            checks.forEach(c => {
                const idx = parseInt(c.dataset.idx);
                const item = pendingItemsRef[idx];
                if (item) {
                    items.push({ fullId: item.fullId, index: item.index });
                }
            });

            try {
                const res = await fetch('/api/admin/resolve-bulk', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ items, action })
                });

                if (res.ok) {
                    const data = await res.json();
                    alert(`Successfully processed ${data.count} items.`);
                    loadQueue();
                } else {
                    alert("Bulk action failed.");
                }
            } catch (e) {
                console.error(e);
                alert("Error during bulk action");
            }
        }

        // ========== IntroLookup Indexer Functions ==========

        document.getElementById('indexerStatusBtn').addEventListener('click', loadIndexerStatus);
        document.getElementById('triggerIndexerBtn').addEventListener('click', triggerIndexer);
        document.getElementById('resetIndexerBtn').addEventListener('click', resetIndexer);

        async function loadIndexerStatus() {
            const btn = document.getElementById('indexerStatusBtn');
            btn.textContent = '...';

            try {
                const res = await fetch('/api/admin/indexer/status', { method: 'POST' });

                if (res.ok) {
                    const data = await res.json();

                    // Update stats
                    document.getElementById('stat-segments').textContent = (data.stats?.totalSegmentsImported || 0).toLocaleString();
                    document.getElementById('stat-episodes').textContent = (data.stats?.totalEpisodesChecked || 0).toLocaleString();
                    document.getElementById('stat-shows').textContent = (data.checkedShowsCount || 0).toLocaleString();
                    document.getElementById('stat-with-data').textContent = (data.stats?.showsWithData || 0).toLocaleString();
                    document.getElementById('stat-cycle').textContent = data.stats?.lastCycleSegments || 0;

                    // Update status
                    const statusEl = document.getElementById('indexer-status');
                    if (data.isRunning) {
                        statusEl.textContent = 'Running...';
                        statusEl.style.color = '#f59e0b';
                    } else {
                        statusEl.textContent = 'Idle';
                        statusEl.style.color = '#22c55e';
                    }

                    // Update last run
                    if (data.lastRun) {
                        const date = new Date(data.lastRun);
                        document.getElementById('stat-lastrun').textContent = date.toLocaleString();
                    }

                    // Update recent shows
                    const recentContainer = document.getElementById('recent-shows');
                    recentContainer.innerHTML = '';
                    if (data.recentlyChecked && data.recentlyChecked.length > 0) {
                        data.recentlyChecked.forEach(id => {
                            const chip = document.createElement('span');
                            chip.style.cssText = 'background: #efe9dd; padding: 4px 8px; border-radius: 4px; color: #6f6a61;';
                            chip.textContent = id;
                            recentContainer.appendChild(chip);
                        });
                    } else {
                        recentContainer.innerHTML = '<span style="color: #666;">No shows checked yet</span>';
                    }
                }
            } catch (e) {
                console.error('Failed to load indexer status:', e);
            } finally {
                btn.textContent = 'Refresh Status';
            }
        }

        async function triggerIndexer() {
            if (!confirm('Start IntroLookup indexer? This will process 50 shows in the background.')) return;

            const btn = document.getElementById('triggerIndexerBtn');
            btn.textContent = 'Starting...';
            btn.disabled = true;

            try {
                const res = await fetch('/api/admin/indexer/trigger', { method: 'POST' });

                if (res.ok) {
                    const data = await res.json();
                    alert(data.message);
                    loadIndexerStatus();
                } else {
                    const err = await res.json();
                    alert('Failed: ' + (err.message || err.error));
                }
            } catch (e) {
                console.error('Failed to trigger indexer:', e);
                alert('Error triggering indexer');
            } finally {
                btn.textContent = 'Run Indexer';
                btn.disabled = false;
            }
        }

        async function resetIndexer() {
            if (!confirm('Reset indexer progress? This will clear all checked shows and start over from scratch.')) return;

            try {
                const res = await fetch('/api/admin/indexer/reset', { method: 'POST' });

                if (res.ok) {
                    const data = await res.json();
                    alert(data.message);
                    loadIndexerStatus();
                } else {
                    alert('Failed to reset indexer');
                }
            } catch (e) {
                console.error('Failed to reset indexer:', e);
                alert('Error resetting indexer');
            }
        }

        // Load indexer status after login
        const originalLoadQueue = loadQueue;
        loadQueue = async function () {
            await originalLoadQueue.call(this);
            loadIndexerStatus();
            loadBannerConfig();
        };

        // ========== Banner Functions ==========

        document.getElementById('saveBannerBtn').addEventListener('click', saveBannerConfig);

        async function loadBannerConfig() {
            try {
                const res = await fetch('/api/banner');
                if (res.ok) {
                    const config = await res.json();
                    document.getElementById('bannerMessage').value = config.message || '';
                    document.getElementById('bannerLevel').value = config.level || 'info';
                    document.getElementById('bannerEnabled').checked = config.enabled || false;
                    if (config.updatedAt) {
                        document.getElementById('banner-status').textContent =
                            `Last updated: ${new Date(config.updatedAt).toLocaleString()}`;
                    }
                }
            } catch (e) {
                console.error('Failed to load banner config:', e);
            }
        }

        async function saveBannerConfig() {
            const btn = document.getElementById('saveBannerBtn');
            btn.textContent = 'Saving...';
            btn.disabled = true;

            try {
                const res = await fetch('/api/admin/banner/update', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        message: document.getElementById('bannerMessage').value,
                        level: document.getElementById('bannerLevel').value,
                        enabled: document.getElementById('bannerEnabled').checked
                    })
                });

                if (res.ok) {
                    const data = await res.json();
                    document.getElementById('banner-status').textContent =
                        `✅ Saved! Last updated: ${new Date(data.config.updatedAt).toLocaleString()}`;
                } else {
                    alert('Failed to save banner config');
                }
            } catch (e) {
                console.error('Failed to save banner config:', e);
                alert('Error saving banner config');
            } finally {
                btn.textContent = 'Save Banner';
                btn.disabled = false;
            }
        }
