/* extracted from docs/api-keys.html script 1 */
const UI = {
            authCheck: document.getElementById('auth-check'),
            dashboard: document.getElementById('dashboard-content'),
            keysList: document.getElementById('keys-list'),
            usageContainer: document.getElementById('usage-container'),
            userInfo: document.getElementById('user-info'),
            loginActions: document.getElementById('login-actions'),
            userName: document.getElementById('user-name')
        };

        async function init() {
            let status = null;
            try {
                const statusRes = await fetch('/api/auth/status');
                status = await statusRes.json();
            } catch (e) {
                showConnectionError();
                return;
            }
            if (status && status.configured === false) {
                showNotConfigured();
                return;
            }
            try {
                const res = await fetch('/api/me');
                if (res.ok) {
                    const user = await res.json();
                    UI.userName.textContent = user.name || user.email;
                    showDashboard();
                } else {
                    showLogin();
                }
            } catch (e) {
                showConnectionError();
            }
        }

        function showNotConfigured() {
            UI.authCheck.innerHTML = `
                <div class="glass-panel p-40">
                    <h2 class="mb-20">Developer Access Only</h2>
                    <p class="mb-32">Developer login isn't set up on this server yet, so this page can't be used right now.</p>
                </div>
            `;
            UI.loginActions.classList.add('hidden');
            UI.userInfo.classList.add('hidden');
        }

        function showConnectionError() {
            UI.authCheck.innerHTML = `
                <div class="glass-panel p-40">
                    <h2 class="mb-20">Developer Access Only</h2>
                    <p class="mb-32">We couldn't check whether you're logged in. Check your connection and reload the page.</p>
                    <button class="btn btn-primary" onclick="location.reload()">Reload</button>
                </div>
            `;
        }

        function showLogin() {
            UI.authCheck.innerHTML = `
                <div class="glass-panel p-40">
                    <h2 class="mb-20">Developer Access Only</h2>
                    <p class="mb-32">This page is for developers building on the IntroHater API. Sign in with the same IntroHater account you use everywhere else on this site, your Profile included. (It is not your debrid key; debrid keys live in the player, not here.)</p>
                    <a href="/login" class="btn btn-primary">Login with Google / GitHub</a>
                    <p class="mt-20">Just want to watch or add skips? You don't need this page — go to <a href="/configure.html">Install</a> or <a href="/contribute.html">Contribute</a> instead.</p>
                </div>
            `;
            // The card above carries its own sign-in button; the
            // header row's separate Sign in used to float alone at
            // the top right, disconnected from it (arm118). The
            // header row stays for the signed-in state (the account
            // name) only; sign-out lives in the header account menu
            // since arm120, and this page's own Logout button went
            // away in arm122 so the account has one sign-out.
            UI.loginActions.classList.add('hidden');
        }

        function showKeysMessage(msg, isError = false) {
            const el = document.getElementById('keys-message');
            if (!el) return;
            el.textContent = msg;
            el.className = isError ? 'text-danger' : 'form-hint';
        }

        function showDashboard() {
            UI.authCheck.classList.add('hidden');
            UI.dashboard.classList.remove('hidden');
            UI.userInfo.classList.remove('hidden');
            loadKeys();
            loadUsage();
        }

        // Key names are user-chosen at creation; escape before innerHTML.
        const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));

        async function loadKeys() {
            try {
                const res = await fetch('/api/keys');
                const data = await res.json();
                UI.keysList.innerHTML = '';

                if (!data.keys || data.keys.length === 0) {
                    UI.keysList.innerHTML = '<p class="text-center p-20 text-dim">No active API keys found.</p>';
                    return;
                }

                const PERMISSION_LABELS = { 'read:segments': 'Read skips', 'write:segments': 'Add skips', 'read:stats': 'Read stats' };
                data.keys.forEach(key => {
                    const el = document.createElement('div');
                    el.className = 'api-key-item';
                    const permissionsText = Array.isArray(key.permissions) && key.permissions.length
                        ? key.permissions.map(p => PERMISSION_LABELS[p] || p).join(' · ')
                        : '';
                    const canSubmit = Array.isArray(key.permissions) && key.permissions.includes('write:segments');
                    // Metadata stacks as labeled rows (arm127,
                    // design audit section 2, API console): one
                    // fact per cell under its own label, instead
                    // of a single running line of text.
                    el.innerHTML = `
                        <div class="key-info">
                            <span class="key-name">${esc(key.name)}</span>
                            <dl class="key-meta">
                                <div><dt>Created</dt><dd>${new Date(key.createdAt).toLocaleDateString()}</dd></div>
                                ${permissionsText ? `<div><dt>Can</dt><dd>${esc(permissionsText)}</dd></div>` : ''}
                                <div><dt>Last used</dt><dd>${key.lastUsed ? new Date(key.lastUsed).toLocaleDateString() : 'Never'}</dd></div>
                            </dl>
                            <span class="key-string">${esc(key.partialKey)}</span>
                        </div>
                        <div class="flex gap-12">
                            ${!canSubmit ? `<button class="btn btn-secondary btn-enable-write" data-id="${esc(key.id)}">Enable submissions</button>` : ''}
                            <button class="btn btn-danger-outline btn-revoke" data-id="${esc(key.id)}">Revoke</button>
                        </div>
                    `;
                    UI.keysList.appendChild(el);
                });

                document.querySelectorAll('.btn-revoke').forEach(btn => {
                    btn.onclick = () => revokeKey(btn.dataset.id);
                });
                document.querySelectorAll('.btn-enable-write').forEach(btn => {
                    btn.onclick = () => enableSubmissions(btn.dataset.id);
                });
            } catch (e) {
                console.error('Failed to load keys', e);
            }
        }

        // A 30-point sparkline as inline SVG (arm127): a filled
        // area under a stroked line, scaled to the busiest day in
        // the series. An all-quiet series draws a flat baseline.
        function sparklineSvg(daily) {
            const w = 300, h = 44, pad = 2;
            const max = Math.max(1, ...daily.map(d => d.count || 0));
            const step = (w - pad * 2) / Math.max(1, daily.length - 1);
            const pts = daily.map((d, i) => {
                const x = pad + i * step;
                const y = h - pad - ((d.count || 0) / max) * (h - pad * 2);
                return [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
            });
            const line = pts.map(p => p.join(',')).join(' ');
            const area = `${pad},${h - pad} ${line} ${w - pad},${h - pad}`;
            return `<svg class="usage-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><polygon class="spark-area" points="${area}"></polygon><polyline class="spark-line" points="${line}"></polyline></svg>`;
        }

        async function loadUsage() {
            try {
                const res = await fetch('/api/keys/usage');
                const data = await res.json();
                UI.usageContainer.innerHTML = '';

                if (!data.usage || data.usage.length === 0) {
                    UI.usageContainer.innerHTML = '<p class="text-center p-20 text-dim">No usage data found.</p>';
                    return;
                }

                // The card's copy promises the last 30 days, and
                // since arm127 the API returns a per-day series
                // per key (item.daily): the totals and the
                // sparkline both come from it, so the card finally
                // shows the window it names. Older responses
                // without the series fall back to the all-time
                // endpoint totals, labeled as what they are.
                data.usage.forEach((item) => {
                    const el = document.createElement('div');
                    if (Array.isArray(item.daily) && item.daily.length) {
                        const total30 = item.daily.reduce((sum, d) => sum + (d.count || 0), 0);
                        el.innerHTML = `
                        <div class="flex justify-between items-center text-sm mb-4">
                            <span>${esc(item.keyName)}</span>
                            <span class="text-dim">${total30.toLocaleString('en-US')} calls in the last 30 days</span>
                        </div>
                        ${sparklineSvg(item.daily)}
                    `;
                    } else {
                        const totalCalls = (item.stats || []).reduce((sum, s) => sum + s.count, 0);
                        el.innerHTML = `
                        <div class="flex justify-between items-center text-sm mb-4">
                            <span>${esc(item.keyName)}</span>
                            <span class="text-dim">${totalCalls.toLocaleString('en-US')} calls all time</span>
                        </div>
                    `;
                    }
                    UI.usageContainer.appendChild(el);
                });
            } catch (e) {
                console.error('Failed to load usage', e);
            }
        }

        async function createKey() {
            const name = document.getElementById('input-key-name').value.trim();
            if (!name) return showKeysMessage('Please enter a key name', true);

            const permissions = ['read:segments', 'read:stats'];
            const writeBox = document.getElementById('input-key-write');
            if (writeBox && writeBox.checked) permissions.push('write:segments');

            const btn = document.getElementById('btn-create-key');
            btn.disabled = true;
            btn.textContent = 'Generating...';

            try {
                const res = await fetch('/api/keys', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name, permissions })
                });

                if (res.ok) {
                    const data = await res.json();
                    document.getElementById('modal-container').classList.add('hidden');
                    document.getElementById('output-key-string').value = data.apiKey.key;
                    document.getElementById('success-modal').classList.remove('hidden');
                    loadKeys();
                } else {
                    const err = await res.json();
                    showKeysMessage(err.error || 'Failed to generate key', true);
                }
            } catch (e) {
                showKeysMessage('Server error', true);
            } finally {
                btn.disabled = false;
                btn.textContent = 'Create Key';
            }
        }

        async function enableSubmissions(id) {
            try {
                const res = await fetch(`/api/keys/${id}/permissions`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ permissions: ['write:segments'] })
                });
                if (res.ok) {
                    showKeysMessage('Submissions enabled on this key. The key itself did not change.');
                    loadKeys();
                } else {
                    const err = await res.json().catch(() => ({}));
                    showKeysMessage(err.error || 'Failed to enable submissions', true);
                }
            } catch (e) {
                showKeysMessage('Server error', true);
            }
        }

        async function revokeKey(id) {
            if (!confirm('Are you sure you want to revoke this API key? This action cannot be undone.')) return;

            try {
                const res = await fetch(`/api/keys/${id}`, { method: 'DELETE' });
                if (res.ok) {
                    showKeysMessage('Key revoked.');
                    loadKeys();
                    loadUsage();
                } else {
                    showKeysMessage('Failed to revoke key', true);
                }
            } catch (e) {
                showKeysMessage('Server error', true);
            }
        }

        // Event Listeners
        document.getElementById('btn-new-key').onclick = () => {
            document.getElementById('modal-container').classList.remove('hidden');
            document.getElementById('input-key-name').focus();
        };

        document.getElementById('btn-cancel-modal').onclick = () => {
            document.getElementById('modal-container').classList.add('hidden');
        };

        document.getElementById('btn-create-key').onclick = createKey;

        document.getElementById('btn-copy-key').onclick = () => {
            const input = document.getElementById('output-key-string');
            input.select();
            document.execCommand('copy');
            document.getElementById('btn-copy-key').textContent = 'Copied!';
            setTimeout(() => {
                document.getElementById('btn-copy-key').textContent = 'Copy';
            }, 2000);
        };

        document.getElementById('btn-close-success').onclick = () => {
            document.getElementById('success-modal').classList.add('hidden');
        };

        init();

/* extracted from docs/api-keys.html script 2 */
(function () {
    var btn = document.getElementById('menuOpen');
    var panel = document.getElementById('menuPanel');
    if (!btn || !panel) return;
    var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var open = false;
    function openMenu() {
        open = true;
        panel.classList.add('open');
        btn.setAttribute('aria-expanded', 'true');
        if (!reduceMotion && panel.animate) {
            panel.animate([
                { transform: 'scale(0.9) translateY(-8px)', opacity: 0 },
                { transform: 'scale(1) translateY(0)', opacity: 1 }
            ], { duration: 320, easing: 'cubic-bezier(0.34, 1.45, 0.64, 1)', fill: 'backwards' });
            panel.querySelectorAll('.menu-item').forEach(function (item, i) {
                item.animate([
                    { transform: 'translateY(10px)', opacity: 0 },
                    { transform: 'translateY(0)', opacity: 1 }
                ], { duration: 260, delay: 40 + i * 35, easing: 'ease-out', fill: 'backwards' });
            });
        }
    }
    function closeMenu() {
        open = false;
        panel.classList.remove('open');
        btn.setAttribute('aria-expanded', 'false');
    }
    btn.addEventListener('click', function (e) { e.stopPropagation(); if (open) { closeMenu(); } else { openMenu(); } });
    document.addEventListener('click', function (e) { if (open && !panel.contains(e.target)) closeMenu(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && open) { closeMenu(); btn.focus(); } });
})();
