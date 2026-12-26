/* extracted from docs/stremio.html script 1 */
document.addEventListener('DOMContentLoaded', () => {
                let secondaryCount = 0;
                const maxSecondary = 3;
                const container = document.getElementById('secondary-providers-container');
                const addBtn = document.getElementById('addSecondaryBtn');
                // Create secondary provider entry
                function createSecondaryEntry(prov = '', key = '') {
                    if (secondaryCount >= maxSecondary) return;
                    secondaryCount++;
                    const id = secondaryCount;
                    const usedProviders = getUsedProviders();
                    const entry = document.createElement('div');
                    entry.className = 'secondary-provider-entry';
                    entry.dataset.id = id;
                    // Build options excluding already used providers
                    const providerOptions = Object.entries(DEBRID_PROVIDERS)
                        .filter(([k]) => !usedProviders.includes(k) || k === prov)
                        .map(([k, v]) => `<option value="${k}" ${k === prov ? 'selected' : ''}>${v.name}</option>`)
                        .join('');
                    entry.innerHTML = `
                        <div class="flex gap-10 items-center mb-8">
                            <span class="secondary-provider-label">Extra Provider</span>
                            <button type="button" class="remove-secondary-btn" title="Remove">&times;</button>
                        </div>
                        <div class="flex gap-10 mb-8">
                            <select class="form-input provider-select-narrow secondary-provider-select">
                                ${providerOptions}
                            </select>
                            <input type="text" class="form-input secondary-key-input" placeholder="API Key" value="${esc(key)}">
                            <a href="${DEBRID_PROVIDERS[prov || 'realdebrid']?.keyUrl}" target="_blank" class="btn btn-secondary nowrap secondary-get-key">Get Key ↗</a>
                        </div>
                    `;
                    container.appendChild(entry);
                    // Event: update get key link
                    entry.querySelector('.secondary-provider-select').onchange = function () {
                        const keyUrl = DEBRID_PROVIDERS[this.value]?.keyUrl || '#';
                        entry.querySelector('.secondary-get-key').href = keyUrl;
                        updateTorboxNote();
                    };
                    // Event: remove entry
                    entry.querySelector('.remove-secondary-btn').onclick = function () {
                        entry.remove();
                        secondaryCount--;
                        updateAddButton();
                        updateTorboxNote();
                    };
                    updateAddButton();
                }
                function getUsedProviders() {
                    const used = [document.getElementById('provider').value];
                    document.querySelectorAll('.secondary-provider-select').forEach(sel => {
                        used.push(sel.value);
                    });
                    return used;
                }
                function updateAddButton() {
                    if (secondaryCount >= maxSecondary || getUsedProviders().length >= Object.keys(DEBRID_PROVIDERS).length) {
                        addBtn.style.display = 'none';
                    } else {
                        addBtn.style.display = '';
                    }
                }
                function getSecondaryProviders() {
                    const providers = [];
                    document.querySelectorAll('.secondary-provider-entry').forEach(entry => {
                        const prov = entry.querySelector('.secondary-provider-select')?.value;
                        const key = entry.querySelector('.secondary-key-input')?.value?.trim();
                        if (prov && key) {
                            providers.push({ provider: prov, key });
                        }
                    });
                    return providers;
                }
                // TorBox heads-up: show it as soon as TorBox is picked anywhere,
                // not after a failed playback (in-flow warning, not a footnote).
                function updateTorboxNote() {
                    const note = document.getElementById('torbox-note');
                    if (!note) return;
                    const usesTorbox = getUsedProviders().includes('torbox');
                    note.classList.toggle('d-none', !usesTorbox);
                }
                // Update Get Key link when primary provider changes
                document.getElementById('provider').onchange = function () {
                    const provider = this.value;
                    const keyUrl = DEBRID_PROVIDERS[provider]?.keyUrl || DEBRID_PROVIDERS.realdebrid.keyUrl;
                    document.getElementById('getKeyLink').href = keyUrl;
                    updateTorboxNote();
                };
                // Add secondary button
                addBtn.onclick = () => createSecondaryEntry();
                document.getElementById('logoutBtn')?.addEventListener('click', () => {
                    clearDebridConfig();
                    document.getElementById('debridKey').value = '';
                    document.getElementById('externalScraper').value = '';
                    const proxyUrlEl = document.getElementById('proxyUrl');
                    const proxyPasswordEl = document.getElementById('proxyPassword');
                    if (proxyUrlEl) proxyUrlEl.value = '';
                    if (proxyPasswordEl) proxyPasswordEl.value = '';
                    container.innerHTML = '';
                    secondaryCount = 0;
                    updateAddButton();
                    updateTorboxNote();
                    document.getElementById('logoutBtn').classList.add('d-none');
                    document.getElementById('result-section').classList.add('d-none');
                    document.getElementById('validation-checklist').classList.add('d-none');
                    if (typeof Toast !== 'undefined') {
                        Toast.success('Saved details cleared from this browser.');
                    }
                });
                // Persistence Logic - load saved config on page load
                (function () {
                    const config = getDebridConfig();
                    const savedProvider = config.provider || 'realdebrid';
                    const savedKey = config.debridKey;
                    const savedScraper = config.externalScraper;
                    const savedProxy = config.proxyUrl;
                    const savedProxyPassword = config.proxyPassword;
                    const savedSecondary = config.secondaryProviders || [];
                    document.getElementById('provider').value = savedProvider;
                    document.getElementById('getKeyLink').href = DEBRID_PROVIDERS[savedProvider]?.keyUrl || DEBRID_PROVIDERS.realdebrid.keyUrl;
                    if (savedKey) {
                        document.getElementById('debridKey').value = savedKey;
                        document.getElementById('logoutBtn').classList.remove('d-none');
                    }
                    if (savedScraper) {
                        document.getElementById('externalScraper').value = savedScraper;
                    }
                    const proxyUrlEl = document.getElementById('proxyUrl');
                    const proxyPasswordEl = document.getElementById('proxyPassword');
                    if (savedProxy && proxyUrlEl) {
                        proxyUrlEl.value = savedProxy;
                        document.getElementById('advancedSection')?.setAttribute('open', '');
                    }
                    if (savedProxyPassword && proxyPasswordEl) {
                        proxyPasswordEl.value = savedProxyPassword;
                    }
                    // Load secondary providers
                    savedSecondary.forEach(s => {
                        createSecondaryEntry(s.provider, s.key);
                    });
                    updateTorboxNote();
                })();
                function renderValidationChecklist(data) {
                    const el = document.getElementById('validation-checklist');
                    const checks = data.checks || {};
                    const items = [
                        { key: 'debrid', label: 'Debrid API key' },
                        { key: 'scraper', label: 'Stream source' }
                    ];
                    let html = items.map(({ key, label }) => {
                        const check = checks[key] || { ok: false, message: 'Not checked' };
                        const icon = check.ok ? '✅' : '❌';
                        const statusClass = check.ok ? 'validation-item--ok' : 'validation-item--fail';
                        return `<div class="validation-item ${statusClass}"><span>${icon}</span><span><strong>${label}:</strong> ${esc(check.message)}</span></div>`;
                    }).join('');
                    // Warnings don't block the install link — they flag limits
                    // the user should know about before they hit them in Stremio.
                    (data.warnings || []).forEach(w => {
                        html += `<div class="validation-item validation-item--warn"><span>⚠️</span><span>${esc(w.message)}</span></div>`;
                    });
                    el.innerHTML = html;
                    el.classList.remove('d-none');
                }
                function buildConfigValue(provider, key, scraper, proxyUrl, proxyPassword, secondaryProviders) {
                    let configValue = `${provider}:${key}`;
                    secondaryProviders.forEach(s => {
                        configValue += `+${s.provider}:${s.key}`;
                    });
                    function base64urlEncode(str) {
                        return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                    }
                    if (scraper) {
                        const cleanScraper = scraper.replace(/\/manifest\.json$/, '');
                        configValue += `:s=${base64urlEncode(cleanScraper)}`;
                    }
                    if (proxyUrl) {
                        const cleanProxy = proxyUrl.replace(/\/$/, '');
                        configValue += `:p=${base64urlEncode(cleanProxy)}`;
                    }
                    if (proxyPassword) {
                        configValue += `:pp=${base64urlEncode(proxyPassword)}`;
                    }
                    return configValue;
                }
                function buildInstallUrl(provider, key, scraper, proxyUrl, proxyPassword, secondaryProviders) {
                    const configValue = buildConfigValue(provider, key, scraper, proxyUrl, proxyPassword, secondaryProviders);
                    return withInstallBeacon(`stremio://${window.location.host}/${configValue}/manifest.json`);
                }
                // Anonymous install beacon (Analytics Addition 3): a
                // fresh 128-bit random ID rides on the manifest URL as
                // ?it= so the server can count installs and active
                // installs per client. It is not an account or a
                // credential, it is not stored in the link's config,
                // and links without it keep working unchanged.
                function newInstallBeacon() {
                    const buf = new Uint8Array(16);
                    crypto.getRandomValues(buf);
                    return Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
                }
                function withInstallBeacon(url) {
                    return `${url}?it=${newInstallBeacon()}`;
                }
                // Protected (token) install links: the config is registered
                // server-side and the link carries only an opaque token, so
                // a leaked link can be revoked without touching the debrid
                // account. Tokens made on this browser are listed below the
                // form for revocation. If registration is unavailable the
                // legacy key-bearing link is used, and says so.
                const TOKEN_STORE_KEY = 'ihInstallTokens';
                function loadStoredTokens() {
                    try { return JSON.parse(localStorage.getItem(TOKEN_STORE_KEY)) || []; } catch { return []; }
                }
                function saveStoredToken(entry) {
                    const list = loadStoredTokens();
                    list.unshift(entry);
                    localStorage.setItem(TOKEN_STORE_KEY, JSON.stringify(list.slice(0, 20)));
                }
                function removeStoredToken(token) {
                    localStorage.setItem(TOKEN_STORE_KEY, JSON.stringify(loadStoredTokens().filter(t => t.token !== token)));
                }
                async function registerInstallToken(configValue) {
                    const res = await fetch('/api/install-tokens', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ config: configValue })
                    });
                    if (!res.ok) throw new Error('token registration failed');
                    return res.json();
                }
                function renderTokenManager() {
                    const section = document.getElementById('token-manager');
                    if (!section) return;
                    const list = loadStoredTokens();
                    const listEl = document.getElementById('token-manager-list');
                    listEl.innerHTML = list.map(t => {
                        const when = t.createdAt ? new Date(t.createdAt).toLocaleDateString() : '';
                        const provs = (t.providers || []).join(' + ');
                        return `<div class="validation-item"><span>🔗</span><span><strong>${esc(provs)}</strong> — made ${esc(when)}</span><button type="button" class="btn btn-secondary" data-revoke="${esc(t.token)}">Revoke</button></div>`;
                    }).join('');
                    listEl.querySelectorAll('[data-revoke]').forEach(btn => {
                        btn.onclick = async () => {
                            const token = btn.getAttribute('data-revoke');
                            btn.disabled = true;
                            let revoked = false;
                            let alreadyInactive = false;
                            try {
                                const res = await fetch('/api/install-tokens/revoke', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ token })
                                });
                                const data = await res.json().catch(() => null);
                                revoked = !!(res.ok && data && data.revoked === true);
                                alreadyInactive = !!(res.ok && data && data.revoked === false);
                            } catch { revoked = false; }
                            if (revoked || alreadyInactive) {
                                removeStoredToken(token);
                                renderTokenManager();
                                if (typeof Toast !== 'undefined') {
                                    if (revoked) {
                                        Toast.success('Link revoked. It stops working within a few minutes.');
                                    } else {
                                        Toast.success('That link was already inactive.');
                                    }
                                }
                            } else {
                                btn.disabled = false;
                                if (typeof Toast !== 'undefined') {
                                    Toast.error("Couldn't revoke this link. It may still be active. Try again.");
                                }
                            }
                        };
                    });
                    const saved = getDebridConfig();
                    const hasSavedConfig = !!(saved && (saved.debridKey || saved.externalScraper));
                    document.getElementById('legacy-nudge').classList.toggle('d-none', !(hasSavedConfig && list.length === 0));
                    section.classList.toggle('d-none', list.length === 0 && !hasSavedConfig);
                }
                document.getElementById('upgradeLinkBtn')?.addEventListener('click', async () => {
                    const saved = getDebridConfig();
                    if (!saved || (!saved.debridKey && !saved.externalScraper)) return;
                    const btn = document.getElementById('upgradeLinkBtn');
                    btn.disabled = true;
                    try {
                        const configValue = buildConfigValue(saved.provider || 'realdebrid', saved.debridKey || '', saved.externalScraper || '', saved.proxyUrl || '', saved.proxyPassword || '', saved.secondaryProviders || []);
                        const reg = await registerInstallToken(configValue);
                        saveStoredToken({ token: reg.token, providers: reg.providers, createdAt: reg.createdAt });
                        const installUrl = withInstallBeacon(`stremio://${window.location.host}/t/${reg.token}/manifest.json`);
                        document.getElementById('installLink').value = installUrl;
                        document.getElementById('installBtn').href = installUrl;
                        const linkNote = document.getElementById('linkNote');
                        if (linkNote) linkNote.textContent = 'This link is protected: it contains no debrid key, and you can revoke it below if it ever leaks.';
                        document.getElementById('result-section').classList.remove('d-none');
                        renderTokenManager();
                        if (typeof Toast !== 'undefined') {
                            Toast.success('Protected link ready in step 2. Install again with it to replace the old one.');
                        }
                    } catch {
                        if (typeof Toast !== 'undefined') {
                            Toast.error('Protected links are unavailable right now. Your existing install keeps working.');
                        }
                    } finally {
                        btn.disabled = false;
                    }
                });
                renderTokenManager();
                // Tidy up what people actually paste: stray spaces, quotes,
                // or a bare domain with no https:// in front of it.
                function cleanScraperInput(value) {
                    let v = (value || '').trim().replace(/^["']|["']$/g, '');
                    if (v && !v.startsWith('http') && !v.startsWith('stremio://') && v.includes('.')) {
                        v = 'https://' + v;
                    }
                    return v;
                }
                function showFieldError(id, message) {
                    const el = document.getElementById(id);
                    if (!el) return;
                    if (message) {
                        el.textContent = message;
                        el.classList.remove('d-none');
                    } else {
                        el.textContent = '';
                        el.classList.add('d-none');
                    }
                }
                // Generate Install Link Form
                document.getElementById('config-form').onsubmit = async function (e) {
                    e.preventDefault();
                    const provider = document.getElementById('provider').value;
                    const keyInput = document.getElementById('debridKey');
                    const scraperInput = document.getElementById('externalScraper');
                    const key = keyInput.value.trim();
                    const scraper = cleanScraperInput(scraperInput.value);
                    scraperInput.value = scraper;
                    const proxyUrlEl = document.getElementById('proxyUrl');
                    const proxyUrl = proxyUrlEl ? proxyUrlEl.value.trim() : '';
                    const proxyPasswordEl = document.getElementById('proxyPassword');
                    const proxyPassword = proxyPasswordEl ? proxyPasswordEl.value.trim() : '';
                    const secondaryProviders = getSecondaryProviders();
                    const generateBtn = document.getElementById('generateBtn');
                    const resultSection = document.getElementById('result-section');
                    // Inline errors first — say exactly which box and what to do,
                    // instead of one vague toast after a server round-trip.
                    showFieldError('key-error', (key || scraper) ? '' : 'Paste your API key, or add your AIOStreams link under Advanced — one of the two is what fetches your streams.');
                    // The AIOstreams link is optional — an empty box means
                    // "use the built-in stream sources", not an error.
                    showFieldError('scraper-error', '');
                    if (!key && !scraper) {
                        keyInput.focus();
                        return;
                    }
                    resultSection.classList.add('d-none');
                    generateBtn.disabled = true;
                    generateBtn.textContent = 'Checking...';
                    try {
                        const res = await fetch('/api/validate-config', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ provider, debridKey: key, scraperUrl: scraper })
                        });
                        const data = await res.json();
                        renderValidationChecklist(data);
                        document.getElementById('validation-checklist').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                        if (!data.valid) {
                            if (typeof Toast !== 'undefined') {
                                Toast.error('One of the checks above failed — it says what to fix.');
                            }
                            return;
                        }
                        setDebridConfig(provider, key, {
                            externalScraper: scraper,
                            proxyUrl: proxyUrl,
                            proxyPassword: proxyPassword,
                            secondaryProviders: secondaryProviders
                        });
                        document.getElementById('logoutBtn').classList.remove('d-none');
                        const configValue = buildConfigValue(provider, key, scraper, proxyUrl, proxyPassword, secondaryProviders);
                        let installUrl;
                        try {
                            const reg = await registerInstallToken(configValue);
                            installUrl = withInstallBeacon(`stremio://${window.location.host}/t/${reg.token}/manifest.json`);
                            saveStoredToken({ token: reg.token, providers: reg.providers, createdAt: reg.createdAt });
                        } catch {
                            if (typeof Toast !== 'undefined') {
                                Toast.error("We couldn't create a protected install link. Your key hasn't been added to a link. Please try again.");
                            }
                            return;
                        }
                        const linkNote = document.getElementById('linkNote');
                        if (linkNote) {
                            linkNote.textContent = 'This link is protected: it contains no debrid key, and you can revoke it below if it ever leaks.';
                        }
                        renderTokenManager();
                        document.getElementById('installLink').value = installUrl;
                        document.getElementById('installBtn').href = installUrl;
                        resultSection.classList.remove('d-none');
                        resultSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                        setInstallProgress(1);
                        if (typeof Toast !== 'undefined') {
                            Toast.success('Both checks passed. Your install link is ready in step 2.');
                        }
                    } catch {
                        if (typeof Toast !== 'undefined') {
                            Toast.error('We could not run the checks. Check your internet connection and try again.');
                        }
                    } finally {
                        generateBtn.disabled = false;
                        generateBtn.textContent = 'Check my details & make my install link';
                    }
                };
                // Install progress stepper (story-stepper pattern):
                // a segment fills when its step's action completes.
                function setInstallProgress(n) {
                    document.querySelectorAll('.install-stepper-seg').forEach(function (seg, i) {
                        seg.classList.toggle('done', i < n);
                    });
                    const bar = document.querySelector('.install-stepper');
                    if (bar) bar.setAttribute('aria-valuenow', String(n));
                }
                document.getElementById('installBtn').addEventListener('click', function () {
                    setInstallProgress(3);
                });
                // Copy Button
                document.getElementById('copyBtn').onclick = function () {
                    const link = document.getElementById('installLink');
                    link.select();
                    navigator.clipboard.writeText(link.value).then(() => {
                        setInstallProgress(2);
                        if (typeof Toast !== 'undefined') {
                            Toast.success('Install link copied.');
                        }
                        const btn = this;
                        const originalText = btn.textContent;
                        btn.textContent = 'Copied!';
                        setTimeout(() => btn.textContent = originalText, 2000);
                    });
                };
                // Select link on click
                document.getElementById('installLink').onclick = function () {
                    this.select();
                };
            });
