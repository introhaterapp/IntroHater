/* extracted from docs/admin-keys.html script 1 */
// P-1: this page replaces the old dead "dashboard disabled" stub and
        // wires up the existing /api/keys/admin/* endpoints. All values from
        // the API are user-controlled (key names, user names), so everything
        // interpolated into innerHTML goes through esc().
        const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));

        const container = document.getElementById('keys-container');
        const usageSummary = document.getElementById('usage-summary');

        function fmtDate(value) {
            if (!value) return '—';
            const d = new Date(value);
            return isNaN(d) ? '—' : d.toLocaleString();
        }

        async function loadKeys() {
            try {
                const res = await fetch('/api/keys/admin/all');
                if (res.status === 403) {
                    container.innerHTML = '<p class="text-center text-danger">Admin access required. Log in with an admin account first.</p>';
                    return;
                }
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const data = await res.json();
                const keys = data.keys || [];

                if (keys.length === 0) {
                    container.innerHTML = '<p class="text-center text-muted">No API keys have been created yet.</p>';
                    return;
                }

                const rows = keys.map(key => `
                    <tr>
                        <td>${esc(key.userName || key.userId || '')}</td>
                        <td>${esc(key.name || '')}</td>
                        <td><code>${esc(key.key || '')}</code></td>
                        <td>${esc((key.permissions || []).join(', '))}</td>
                        <td>${fmtDate(key.createdAt)}</td>
                        <td>${fmtDate(key.lastUsed)}</td>
                        <td>${key.isActive === false ? 'Revoked' : 'Active'}</td>
                        <td>${key.isActive === false ? '' : `<button class="btn btn-sm btn-danger-ghost" data-revoke="${esc(key._id)}">Revoke</button>`}</td>
                    </tr>
                `).join('');

                container.innerHTML = `
                    <table class="table" style="width: 100%;">
                        <thead>
                            <tr><th>User</th><th>Name</th><th>Key</th><th>Permissions</th><th>Created</th><th>Last used</th><th>Status</th><th></th></tr>
                        </thead>
                        <tbody>${rows}</tbody>
                    </table>
                `;

                container.querySelectorAll('[data-revoke]').forEach(btn => {
                    btn.addEventListener('click', () => revokeKey(btn.getAttribute('data-revoke')));
                });
            } catch (e) {
                console.error(e);
                container.innerHTML = '<p class="text-center text-danger">Failed to load API keys.</p>';
            }
        }

        async function loadUsage() {
            try {
                const res = await fetch('/api/keys/admin/usage');
                if (!res.ok) return;
                const data = await res.json();
                const stats = data.stats || {};
                const total = Object.values(stats).reduce((sum, v) => {
                    if (typeof v === 'number') return sum + v;
                    if (v && typeof v.total === 'number') return sum + v.total;
                    if (v && typeof v.count === 'number') return sum + v.count;
                    return sum;
                }, 0);
                if (total > 0) usageSummary.textContent = `Total recorded API calls: ${total.toLocaleString()}`;
            } catch (e) {
                console.error(e);
            }
        }

        async function revokeKey(id) {
            if (!id) return;
            if (!confirm('Revoke this API key? The owner will no longer be able to use it.')) return;
            try {
                const res = await fetch(`/api/keys/admin/${encodeURIComponent(id)}`, { method: 'DELETE' });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                loadKeys();
            } catch (e) {
                console.error(e);
                alert('Failed to revoke the key.');
            }
        }

        loadKeys();
        loadUsage();
