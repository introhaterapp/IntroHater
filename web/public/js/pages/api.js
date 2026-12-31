/* extracted from docs/api.html script 1 */
(function () {
            var fmt = function (n) { return Number(n || 0).toLocaleString('en-US'); };

            fetch('/api/stats')
                .then(function (r) { return r.json(); })
                .then(function (s) {
                    var el = document.getElementById('api-totals');
                    if (el && s && s.segments) {
                        el.textContent = 'Right now it holds ' + fmt(s.segments) + ' segments across '
                            + fmt(s.episodeCount) + ' episodes of ' + fmt(s.showCount) + ' catalogued shows. '
                            + 'Counting titles served on demand, ' + fmt(s.mediaTracked) + ' shows and '
                            + fmt(s.episodesTracked) + ' episodes have been tracked in all.';
                    }
                })
                .catch(function () { /* totals are a bonus; the page reads fine without them */ });

            function renderStatus(data) {
                var wrap = document.getElementById('api-status');
                if (!wrap) return;
                var rows = [];
                var db = data.mongodb;
                if (db) {
                    rows.push({ name: 'Segment database', on: db.status === 'online', off: db.status !== 'online',
                        detail: (db.status === 'online' ? 'Online' : 'Offline') + (db.latency ? ' · ' + Math.round(db.latency) + ' ms' : '') });
                }
                var streamKeys = ['torrentio', 'comet', 'mediafusion'].filter(function (k) { return data[k]; });
                if (streamKeys.length) {
                    var on = streamKeys.filter(function (k) { return data[k].status === 'online'; }).length;
                    rows.push({ name: 'Stream sources', on: on === streamKeys.length, off: on === 0,
                        detail: on + ' of ' + streamKeys.length + ' online' });
                }
                if (!rows.length) throw new Error('empty status');
                wrap.innerHTML = rows.map(function (r) {
                    return '<div class="status-row"><span class="status-dot ' + (r.on ? 'on' : (r.off ? 'off' : '')) + '"></span>'
                        + '<span class="status-name">' + r.name + '</span>'
                        + '<span class="status-detail">' + r.detail + '</span></div>';
                }).join('');
                var latest = Object.keys(data).reduce(function (m, k) {
                    var t = data[k] && data[k].lastCheck ? new Date(data[k].lastCheck).getTime() : 0;
                    return t > m ? t : m;
                }, 0);
                var note = document.getElementById('api-status-note');
                if (note && latest) {
                    var mins = Math.max(0, Math.round((Date.now() - latest) / 60000));
                    note.textContent = mins < 1
                        ? 'Checked just now. Refreshes every minute.'
                        : 'Checked ' + mins + (mins === 1 ? ' minute' : ' minutes') + ' ago. Refreshes every minute.';
                }
            }

            function loadStatus() {
                fetch('/api/status')
                    .then(function (r) { return r.json(); })
                    .then(renderStatus)
                    .catch(function () {
                        var wrap = document.getElementById('api-status');
                        if (wrap) {
                            wrap.innerHTML = '<div class="status-row"><span class="status-dot"></span>'
                                + '<span class="status-name">Status unavailable</span>'
                                + '<span class="status-detail">The status endpoint did not answer.</span></div>';
                        }
                    });
            }
            loadStatus();
            setInterval(loadStatus, 60000);
        })();

/* extracted from docs/api.html script 2 */
(function () {
            function esc(t) {
                return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            }
            function fmtTime(sec) {
                sec = Math.max(0, Math.round(sec));
                return Math.floor(sec / 60) + ':' + ('0' + (sec % 60)).slice(-2);
            }
            function ago(ts) {
                var mins = Math.max(1, Math.round((Date.now() - new Date(ts).getTime()) / 60000));
                if (mins < 60) return mins + 'm ago';
                var hrs = Math.round(mins / 60);
                if (hrs < 24) return hrs + 'h ago';
                return Math.round(hrs / 24) + 'd ago';
            }
            var btn = document.getElementById('try-btn');
            var input = document.getElementById('try-id');
            var summary = document.getElementById('try-summary');
            var out = document.getElementById('try-out');
            function lookup() {
                var id = (input.value || '').trim();
                if (!id) { summary.textContent = 'Type an episode ID first.'; return; }
                summary.textContent = 'Looking up ' + id + '...';
                out.style.display = 'none';
                fetch('/api/v1/segments/' + id)
                    .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, body: j }; }); })
                    .then(function (res) {
                        var segs = Array.isArray(res.body) ? res.body : (res.body && res.body.segments) || [];
                        out.textContent = JSON.stringify(res.body, null, 2);
                        delete out.dataset.highlighted;
                        highlightCode(out);
                        out.style.display = 'block';
                        if (!segs.length) {
                            summary.textContent = 'No segments for ' + id + ' yet. That episode has not been timed.';
                            return;
                        }
                        summary.textContent = segs.length + (segs.length === 1 ? ' segment' : ' segments') + ': ' + segs.map(function (sg) {
                            return (sg.label || 'Segment') + ' ' + fmtTime(sg.start) + '-' + fmtTime(sg.end) + (sg.verified ? ' (verified)' : '');
                        }).join(' - ');
                    })
                    .catch(function () {
                        summary.textContent = 'The lookup failed. Check the ID and try again.';
                    });
            }
            if (btn && input) {
                btn.addEventListener('click', lookup);
                input.addEventListener('keydown', function (e) { if (e.key === 'Enter') lookup(); });
            }
            fetch('/api/stats')
                .then(function (r) { return r.json(); })
                .then(function (st) {
                    var el = document.getElementById('ldb-updated');
                    if (el && st) {
                        el.textContent = Number(st.segments || 0).toLocaleString('en-US') + ' segments across '
                            + Number(st.episodeCount || 0).toLocaleString('en-US') + ' episodes, last updated '
                            + (st.lastUpdated ? new Date(st.lastUpdated).toLocaleString() : 'just now') + '.';
                    }
                })
                .catch(function () { /* the block reads fine without it */ });
            fetch('/api/activity?limit=12')
                .then(function (r) { return r.json(); })
                .then(function (items) {
                    var ul = document.getElementById('ldb-recent');
                    if (!ul || !Array.isArray(items)) return;
                    var seen = {}, rows = [];
                    items.forEach(function (it) {
                        if (!it || !it.title || seen[it.title] || rows.length >= 6) return;
                        seen[it.title] = true;
                        rows.push('<li><code>' + esc(it.label || 'Segment') + '</code><span><b>' + esc(it.title) + '</b>'
                            + (it.episode ? ' ' + esc(it.episode) : '') + ' - added ' + ago(it.timestamp) + '</span></li>');
                    });
                    if (rows.length) {
                        ul.innerHTML = '<li><code>Recently added</code><span></span></li>' + rows.join('');
                    }
                })
                .catch(function () { /* recent list is a bonus */ });

            /* Code treatment (arm126, design audit section 2):
               the page's examples used to be plain mono text. This
               tokenizer wraps tokens in spans for the palette in
               global.css (.tok-key, .tok-str, .tok-num, .tok-kw).
               It works from textContent and rebuilds with escaped
               text, so the examples' content is byte-for-byte the
               same, only colored. Two shapes occur on this page:
               JSON answers and curl command lines. */
            function escHtml(s) {
                return s.replace(/[&<>"']/g, function (c) {
                    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
                });
            }
            function highlightJson(text) {
                var re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
                var out = '', last = 0, m;
                while ((m = re.exec(text)) !== null) {
                    out += escHtml(text.slice(last, m.index));
                    if (m[1] !== undefined) {
                        out += m[2]
                            ? '<span class="tok-key">' + escHtml(m[1]) + '</span>' + escHtml(m[2])
                            : '<span class="tok-str">' + escHtml(m[1]) + '</span>';
                    } else if (/^-?\d/.test(m[0])) {
                        out += '<span class="tok-num">' + escHtml(m[0]) + '</span>';
                    } else {
                        out += '<span class="tok-kw">' + escHtml(m[0]) + '</span>';
                    }
                    last = m.index + m[0].length;
                }
                return out + escHtml(text.slice(last));
            }
            function highlightCurl(text) {
                return text.split('\n').map(function (line) {
                    var re = /("(?:\\.|[^"\\])*")/g;
                    var out = '', last = 0, m;
                    while ((m = re.exec(line)) !== null) {
                        out += escHtml(line.slice(last, m.index));
                        out += '<span class="tok-str">' + escHtml(m[1]) + '</span>';
                        last = m.index + m[0].length;
                    }
                    out += escHtml(line.slice(last));
                    return out.replace(/^curl\b/, '<span class="tok-kw">curl</span>');
                }).join('\n');
            }
            function highlightCode(el) {
                if (!el || el.dataset.highlighted) return;
                var text = el.textContent || '';
                var trimmed = text.replace(/^\s+/, '');
                el.innerHTML = (trimmed.charAt(0) === '[' || trimmed.charAt(0) === '{')
                    ? highlightJson(text)
                    : highlightCurl(text);
                el.dataset.highlighted = '1';
            }
            document.querySelectorAll('.api-code').forEach(function (el) {
                if (el.id !== 'try-out') highlightCode(el);
            });
        })();
