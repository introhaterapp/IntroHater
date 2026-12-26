/* extracted from docs/admin-analytics.html script 1 */
const $ = id => document.getElementById(id);
        const fmt = n => (n == null ? '—' : Number(n).toLocaleString('en-US'));
        const hours = s => (s == null ? '—' : (Number(s) / 3600).toLocaleString('en-US', { maximumFractionDigits: 1 }) + ' h');
        const day = t => (t ? new Date(t).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
        const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

        function showLogin() { $('panel').style.display = 'none'; $('login-panel').style.display = 'block'; }
        function showPanel() { $('login-panel').style.display = 'none'; $('panel').style.display = 'block'; }

        function tiles(el, items) {
            el.innerHTML = items.map(i =>
                '<div class="an-tile' + (i.hot ? ' hot' : '') + '"><div class="num">' + i.num + '</div><div class="lbl">' + i.lbl + '</div></div>'
            ).join('');
        }

        function table(headers, rows) {
            if (!rows.length) return '<p class="an-note">No data yet.</p>';
            return '<table class="an-table"><thead><tr>' + headers.join('') + '</tr></thead><tbody>' + rows.join('') + '</tbody></table>';
        }

        function miniBars(values, labels) {
            const max = Math.max(1, ...values);
            return '<div class="an-bars">' + values.map((v, i) =>
                '<div class="' + (v === max && v > 0 ? 'peak' : '') + '" style="height:' + Math.max(4, Math.round(v / max * 100)) + '%" title="' + (labels ? labels[i] + ': ' : '') + fmt(v) + '"></div>'
            ).join('') + '</div>';
        }

        function keyCard(k) {
            const statusLine = Object.entries(k.statuses || {}).map(([c, n]) => c + ' × ' + fmt(n)).join(' · ');
            return '<div class="an-key">' +
                '<div class="an-key-head"><span class="name">' + k.name + '</span>' +
                '<span class="calls">' + fmt(k.calls) + ' calls</span>' +
                '<span class="meta">key created ' + (k.keyCreated || '—') + ' · scopes: ' + (k.scopes.join(', ') || '—') + '</span></div>' +
                '<div class="an-facts">' +
                '<div><b>' + fmt(k.activeDays) + '</b><span>active days</span></div>' +
                '<div><b>' + fmt(k.distinctPaths) + '</b><span>distinct shows/paths</span></div>' +
                '<div><b>' + fmt(k.exportCalls) + '</b><span>bulk export calls</span></div>' +
                '<div><b>' + (k.avgResponseMs == null ? '—' : k.avgResponseMs + ' ms') + '</b><span>avg response</span></div>' +
                '<div><b>' + day(k.firstSeen) + '</b><span>first call</span></div>' +
                '<div><b>' + day(k.lastSeen) + '</b><span>last call</span></div>' +
                '</div>' +
                '<div class="an-mini"><div class="cap">Calls per day, last 14 days</div>' + miniBars(k.perDay14.map(d => d.calls), k.perDay14.map(d => d.date)) + '</div>' +
                '<div class="an-mini"><div class="cap">Calls by hour (UTC)</div>' + miniBars(k.hourHistogramUTC, k.hourHistogramUTC.map((_, h) => h + ':00')) + '</div>' +
                '<p class="an-note" style="margin-top:10px">Responses: ' + statusLine + '</p>' +
                '<p class="an-read">' + k.read + '</p>' +
                (k.harvest && k.harvest.blocked
                    ? '<p class="an-read" style="border-left-color:#c0392b;background:#fdecea"><b>Harvest guard: this key is BLOCKED.</b> ' + (k.harvest.reason || '') + '<br><button class="an-btn" style="margin-top:8px" onclick="unblockKey(\'' + k.id + '\')">Unblock key</button></p>'
                    : '') +
                '</div>';
        }

        // The events block is rendered generically from the
        // /api/admin/analytics payload: known fields get their own
        // tables, and any NEW per-day split the server adds later
        // (a plain object of numbers, the way bySource arrived) is
        // picked up by the sweep at the bottom with no page change.
        const EV_SCALARS = ['lookups', 'lookupHits', 'lookupMisses', 'skips', 'skipSeconds', 'plays', 'submits', 'votes', 'configures', 'searches', 'accounts', 'errors'];
        const EV_KNOWN = new Set(['date', 'hitRate', 'byClient', 'bySource', 'errorsByEndpoint', 'topMisses', ...EV_SCALARS]);

        function mergeCounts(days, field) {
            const out = {};
            for (const d of days) {
                const map = d[field];
                if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
                for (const [k, v] of Object.entries(map)) {
                    if (typeof v === 'number') out[k] = (out[k] || 0) + v;
                }
            }
            return Object.entries(out).sort((a, b) => b[1] - a[1]);
        }

        function renderEvents(ev) {
            const days = ev.days || [];
            const sum = f => days.reduce((a, d) => a + (d[f] || 0), 0);
            const lookups = sum('lookups'), hits = sum('lookupHits');
            const pct = (h, l) => (l ? (100 * h / l).toFixed(1) + '%' : '—');

            tiles($('eventTiles'), [
                { num: fmt(lookups), lbl: 'Lookups, ' + days.length + ' days', hot: true },
                { num: pct(hits, lookups), lbl: 'Lookup hit rate' },
                { num: fmt(sum('lookupMisses')), lbl: 'Misses (nothing to serve)' },
                { num: fmt(sum('skips')), lbl: 'Skips' },
                { num: hours(sum('skipSeconds')), lbl: 'Skip time in events' },
                { num: fmt(sum('plays')), lbl: 'Plays' },
                { num: fmt(sum('submits')), lbl: 'Submissions' },
                { num: fmt(sum('votes')), lbl: 'Votes' },
                { num: fmt(sum('searches')), lbl: 'Site searches' },
                { num: fmt(sum('errors')), lbl: 'API errors' }
            ]);

            $('eventDaily').innerHTML = table(
                ['<th>Date</th>', '<th class="n">Lookups</th>', '<th class="n">Hit rate</th>', '<th class="n">Misses</th>', '<th class="n">Skips</th>', '<th class="n">Plays</th>', '<th class="n">Submits</th>', '<th class="n">Votes</th>', '<th class="n">Configures</th>', '<th class="n">Searches</th>', '<th class="n">Errors</th>'],
                days.map(d => '<tr><td>' + d.date + '</td><td class="n">' + fmt(d.lookups) + '</td><td class="n">' + pct(d.lookupHits || 0, d.lookups || 0) +
                    '</td><td class="n">' + fmt(d.lookupMisses) + '</td><td class="n">' + fmt(d.skips) + '</td><td class="n">' + fmt(d.plays) +
                    '</td><td class="n">' + fmt(d.submits) + '</td><td class="n">' + fmt(d.votes) + '</td><td class="n">' + fmt(d.configures) +
                    '</td><td class="n">' + fmt(d.searches) + '</td><td class="n">' + fmt(d.errors) + '</td></tr>')
            );

            const clientRows = {};
            for (const d of days) {
                for (const [client, b] of Object.entries(d.byClient || {})) {
                    const r = clientRows[client] || (clientRows[client] = { lookups: 0, hits: 0, misses: 0, skips: 0, plays: 0 });
                    r.lookups += b.lookups || 0; r.hits += b.hits || 0; r.misses += b.misses || 0; r.skips += b.skips || 0; r.plays += b.plays || 0;
                }
            }
            $('clientTable').innerHTML = table(
                ['<th>Client</th>', '<th class="n">Lookups</th>', '<th class="n">Hits</th>', '<th class="n">Misses</th>', '<th class="n">Skips</th>', '<th class="n">Plays</th>'],
                Object.entries(clientRows).sort((a, b) => b[1].lookups - a[1].lookups)
                    .map(([c, r]) => '<tr><td>' + esc(c) + '</td><td class="n">' + fmt(r.lookups) + '</td><td class="n">' + fmt(r.hits) + '</td><td class="n">' + fmt(r.misses) + '</td><td class="n">' + fmt(r.skips) + '</td><td class="n">' + fmt(r.plays) + '</td></tr>')
            );

            $('missTable').innerHTML = table(
                ['<th>Video ID</th>', '<th class="n">Misses</th>'],
                (ev.topMisses7d || []).map(m => '<tr><td>' + esc(m.videoId) + '</td><td class="n">' + fmt(m.misses) + '</td></tr>')
            );

            const errRows = {};
            for (const d of days) {
                for (const e of d.errorsByEndpoint || []) {
                    const key = (e.endpoint || 'unknown') + '|' + (e.status || 0);
                    errRows[key] = (errRows[key] || 0) + (e.count || 0);
                }
            }
            $('errorTable').innerHTML = table(
                ['<th>Endpoint</th>', '<th class="n">Status</th>', '<th class="n">Errors</th>'],
                Object.entries(errRows).sort((a, b) => b[1] - a[1]).slice(0, 15)
                    .map(([key, n]) => { const [ep, st] = key.split('|'); return '<tr><td>' + esc(ep) + '</td><td class="n">' + esc(st) + '</td><td class="n">' + fmt(n) + '</td></tr>'; })
            );

            $('sourceTable').innerHTML = table(
                ['<th>Source</th>', '<th class="n">Lookups served</th>'],
                mergeCounts(days, 'bySource').map(([s, n]) => '<tr><td>' + esc(s) + '</td><td class="n">' + fmt(n) + '</td></tr>')
            );

            // Generic sweep: any other numeric-map split the server
            // adds to a day gets a table of its own, no page edit.
            const extraFields = new Set();
            for (const d of days) for (const k of Object.keys(d)) if (!EV_KNOWN.has(k)) extraFields.add(k);
            $('extraSplits').innerHTML = [...extraFields].map(f => {
                const rows = mergeCounts(days, f);
                if (!rows.length) return '';
                const title = f.replace(/^by/, '').replace(/([a-z])([A-Z])/g, '$1 $2');
                return '<div class="an-section"><h2>Events by ' + esc(title.toLowerCase()) + '</h2>' +
                    table(['<th>' + esc(title) + '</th>', '<th class="n">Count</th>'],
                        rows.map(([k, n]) => '<tr><td>' + esc(k) + '</td><td class="n">' + fmt(n) + '</td></tr>')) + '</div>';
            }).join('');
        }

        async function load() {
            const [statsRes, anRes] = await Promise.all([fetch('/api/stats'), fetch('/api/admin/analytics')]);
            if (anRes.status === 401 || anRes.status === 403) { showLogin(); return; }
            const stats = await statsRes.json();
            const an = await anRes.json();
            showPanel();
            $('updatedAt').textContent = 'Updated ' + new Date(an.generatedAt).toLocaleString();

            const live = an.live || {};
            tiles($('liveTiles'), [
                { num: fmt(live.wsConnections), lbl: 'Live connections now', hot: true },
                { num: fmt(live.requests5m), lbl: 'Requests, last 5 min' },
                { num: fmt(live.segmentServes5m), lbl: 'Segment serves, 5 min' },
                { num: fmt(live.activeAddonUsers15m), lbl: 'Addon users active, 15 min' },
                { num: fmt(live.activeApiClients15m), lbl: 'API clients active, 15 min' },
                { num: fmt(live.activeVisitors15m), lbl: 'Site visitors active, 15 min' }
            ]);

            tiles($('dbTiles'), [
                { num: fmt(stats.segments), lbl: 'Segments' },
                { num: fmt(stats.episodeCount), lbl: 'Episodes' },
                { num: fmt(stats.showCount), lbl: 'Shows' },
                { num: fmt(stats.users), lbl: 'Registered users' },
                { num: fmt((an.connectedUsers || {}).total), lbl: 'Connected user tokens' },
                { num: fmt(an.keylessVisitorsThisMonth), lbl: 'Distinct keyless visitors this month' },
                { num: hours(stats.savedTime), lbl: 'Viewer time saved' }
            ]);

            const maxDaily = Math.max(1, ...an.daily.map(d => d.pageViews + d.apiRequests + d.addonRequests));
            $('dailyTable').innerHTML = table(
                ['<th>Date</th>', '<th class="n">Page views</th>', '<th class="n">API requests</th>', '<th class="n">API keyed</th>', '<th class="n">API keyless</th>', '<th class="n">Addon requests</th>', '<th class="n">Addon keyed</th>', '<th class="n">Addon keyless</th>', '<th class="n">Segment serves</th>', '<th class="n">Visitors</th>', '<th>Total</th>'],
                an.daily.map(d => {
                    const total = d.pageViews + d.apiRequests + d.addonRequests;
                    return '<tr><td>' + d.date + '</td><td class="n">' + fmt(d.pageViews) + '</td><td class="n">' + fmt(d.apiRequests) +
                        '</td><td class="n">' + fmt(d.apiRequestsKeyed) + '</td><td class="n">' + fmt(d.apiRequestsKeyless) +
                        '</td><td class="n">' + fmt(d.addonRequests) + '</td><td class="n">' + fmt(d.addonRequestsKeyed) +
                        '</td><td class="n">' + fmt(d.addonRequestsKeyless) + '</td><td class="n">' + fmt(d.segmentServes) +
                        '</td><td class="n">' + fmt(d.uniqueVisitors) +
                        '</td><td style="width:14%"><div class="an-bar" style="width:' + Math.round(total / maxDaily * 100) + '%"></div></td></tr>';
                })
            );

            const apiUse = an.apiUsage;
            if (apiUse) {
                tiles($('apiTiles'), [
                    { num: fmt(apiUse.total), lbl: 'Keyed calls, all time', hot: true },
                    { num: fmt(apiUse.last24h), lbl: 'Last 24 hours' },
                    { num: fmt(apiUse.last7d), lbl: 'Last 7 days' },
                    { num: fmt(apiUse.last30d), lbl: 'Last 30 days' },
                    { num: fmt(apiUse.activeKeys7d), lbl: 'Active keys, 7 days' },
                    { num: fmt(apiUse.activeKeys30d), lbl: 'Active keys, 30 days' }
                ]);
                $('topKeysTable').innerHTML = table(
                    ['<th>Key</th>', '<th class="n">Calls</th>', '<th>Last call</th>'],
                    (apiUse.topKeys || []).map(k => '<tr><td>' + esc(k.name) + '</td><td class="n">' + fmt(k.calls) + '</td><td>' + day(k.lastCall) + '</td></tr>')
                );
            } else {
                $('apiTiles').innerHTML = '';
                $('topKeysTable').innerHTML = '<p class="an-note">No API usage data.</p>';
            }

            renderEvents(an.events || { days: [], topMisses7d: [] });

            const inst = an.installs || { total: 0, weeklyActive: 0, byClient: [] };
            tiles($('installTiles'), [
                { num: fmt(inst.total), lbl: 'Installs, all time', hot: true },
                { num: fmt(inst.weeklyActive), lbl: 'Active installs, last 7 days' }
            ]);
            $('installTable').innerHTML = table(
                ['<th>Client</th>', '<th class="n">Installs</th>', '<th class="n">Active, 7 days</th>'],
                (inst.byClient || []).map(r => '<tr><td>' + esc(r.client) + '</td><td class="n">' + fmt(r.installs) + '</td><td class="n">' + fmt(r.weeklyActive) + '</td></tr>')
            );

            $('keyDives').innerHTML = (an.keyDeepDive || []).map(keyCard).join('') || '<p class="an-note">No API key usage recorded.</p>';

            const au = an.apiUsage || { topEndpoints: [] };
            $('pathTable').innerHTML = table(
                ['<th>Path</th>', '<th class="n">Calls</th>'],
                au.topEndpoints.map(e => '<tr><td>' + e.endpoint + '</td><td class="n">' + fmt(e.calls) + '</td></tr>')
            );
            $('leaderTable').innerHTML = table(
                ['<th>#</th>', '<th>User</th>', '<th class="n">Votes</th>', '<th class="n">Time saved</th>'],
                an.leaderboard.map(u => '<tr><td>' + u.rank + '</td><td>' + u.userId + '</td><td class="n">' + fmt(u.votes) + '</td><td class="n">' + hours(u.savedTimeSeconds) + '</td></tr>')
            );
        }

        async function unblockKey(id) {
            if (!id) return;
            const res = await fetch('/api/admin/keys/' + encodeURIComponent(id) + '/harvest-reset', { method: 'POST' });
            if (res.ok) load();
            else alert('Unblock failed (' + res.status + ')');
        }

        $('loginBtn').addEventListener('click', async () => {
            const input = $('adminPass');
            const password = input.value.trim();
            if (!password) return;
            const res = await fetch('/api/admin/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password })
            });
            if (res.ok) { input.value = ''; load(); }
            else if (res.status === 429) alert('Too many login attempts. Wait a few minutes and try again.');
            else alert('Wrong password!');
        });
        $('adminPass').addEventListener('keydown', e => { if (e.key === 'Enter') $('loginBtn').click(); });
        $('logoutBtn').addEventListener('click', async () => { await fetch('/api/admin/logout', { method: 'POST' }); showLogin(); });
        $('refreshBtn').addEventListener('click', load);
        setInterval(() => { if ($('panel').style.display !== 'none') load(); }, 30000);

        (async function restoreSession() {
            try {
                const res = await fetch('/api/admin/session');
                if (res.ok) {
                    const data = await res.json();
                    if (data.authenticated) { load(); return; }
                }
            } catch (e) { console.error(e); }
            showLogin();
        })();
