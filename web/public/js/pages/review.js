/* extracted from docs/review.html script 1 */
(function () {
        var list = document.getElementById('rqList');
        var voted = {};
        try { voted = JSON.parse(localStorage.getItem('ih-review-votes') || '{}'); } catch (e) { voted = {}; }

        function fmt(sec) {
            sec = Math.max(0, Math.round(sec || 0));
            var m = Math.floor(sec / 60), s = sec % 60;
            return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
        }
        function esc(t) {
            return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) {
                return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
            });
        }
        function epLabel(videoId) {
            var parts = String(videoId || '').split(':');
            if (parts.length === 3) return 'S' + parts[1] + ' E' + parts[2];
            return 'Movie';
        }
        function keyOf(videoId, label, c) { return videoId + '|' + label + '|' + c.start + '|' + c.end; }
        function letterOf(i) { return String.fromCharCode(65 + i); }

        function render(groups) {
            if (!groups.length) {
                list.innerHTML = '<p class="rq-note">Nothing is waiting for review right now. New community submissions land here first.</p>';
                return;
            }
            list.innerHTML = '';
            groups.forEach(function (g) {
                var card = document.createElement('div');
                card.className = 'rq-card';
                var title = g.title || g.videoId.split(':')[0];
                var html = '<div class="rq-title">' + esc(title) + ' &middot; ' + esc(epLabel(g.videoId)) + ' &middot; ' + esc(g.label) + '</div>';

                // Plain-language summary of the slot
                var say = g.current
                    ? 'Now serving is ' + fmt(g.current.start) + ' to ' + fmt(g.current.end) + '.'
                    : 'Nothing is serving for this slot yet.';
                if (g.candidates.length > 1) say += ' ' + g.candidates.length + ' timestamps disagree.';
                say += ' Vote on whether each submission matches the episode.';
                html += '<p class="rq-say">' + esc(say) + '</p>';

                // One shared timeline: the live bar plus one lettered row per candidate
                html += '<div class="tl-shared">';
                if (g.current) {
                    html += '<div class="tl-row"><span class="tl-letter"><span class="tl-tag">live</span></span>' +
                        '<div class="tl-track"><div class="tl-bar current" style="left:' + (g.current.start / g.scaleEnd * 100).toFixed(1) + '%;width:' + Math.max(1.2, ((g.current.end - g.current.start) / g.scaleEnd * 100)).toFixed(1) + '%"></div></div></div>';
                }
                g.candidates.forEach(function (c, i) {
                    var left = Math.min(100, (c.start / g.scaleEnd) * 100);
                    var width = Math.max(1.2, ((c.end - c.start) / g.scaleEnd) * 100);
                    html += '<div class="tl-row"><span class="tl-letter">' + letterOf(i) + '</span>' +
                        '<div class="tl-track"><div class="tl-bar" style="left:' + left.toFixed(1) + '%;width:' + width.toFixed(1) + '%"></div></div></div>';
                });
                html += '</div>';
                html += '<div class="tl-axis tl-indent"><span>00:00</span><span>' + fmt(g.scaleEnd) + '</span></div>';

                // One row per candidate, buttons on the same row as its letter and range
                g.candidates.forEach(function (c, i) {
                    html += '<div class="rq-cand">' +
                        '<span class="rq-badge">' + letterOf(i) + '</span>' +
                        '<span class="rq-range">' + fmt(c.start) + ' to ' + fmt(c.end) + '</span>' +
                        '<span class="rq-cvotes">&middot; ' + (c.votes || 0) + ((c.votes || 0) === 1 ? ' vote' : ' votes') + '</span>' +
                        '<span class="rq-cbtns">' +
                        '<button class="rq-btn" data-i="' + i + '" data-vote="-1">Looks off</button>' +
                        '<button class="rq-btn confirm" data-i="' + i + '" data-vote="1">Looks right</button>' +
                        '</span></div>';
                });
                html += '<div class="rq-own"><a href="/contribute.html">Neither is right? Submit your own</a></div>';
                card.innerHTML = html;
                card.querySelectorAll('button[data-vote]').forEach(function (btn) {
                    btn.addEventListener('click', function () {
                        var c = g.candidates[parseInt(btn.getAttribute('data-i'), 10)];
                        var value = parseInt(btn.getAttribute('data-vote'), 10);
                        card.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
                        fetch('/api/v1/segments/' + encodeURIComponent(g.videoId) + '/vote', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ start: c.start, end: c.end, label: g.label, vote: value })
                        }).then(function (r) { return r.ok ? r.json() : null; }).then(function (res) {
                            card.querySelectorAll('button').forEach(function (b) { b.disabled = false; });
                            if (res && typeof res.votes === 'number') {
                                var row = btn.closest('.rq-cand');
                                if (row) row.querySelector('.rq-cvotes').innerHTML = '&middot; ' + res.votes + (res.votes === 1 ? ' vote' : ' votes');
                                voted[keyOf(g.videoId, g.label, c)] = value;
                                try { localStorage.setItem('ih-review-votes', JSON.stringify(voted)); } catch (e) {}
                            }
                        }).catch(function () {
                            card.querySelectorAll('button').forEach(function (b) { b.disabled = false; });
                        });
                    });
                });
                list.appendChild(card);
            });
        }

        fetch('/api/v1/review/groups?limit=30')
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (data) { render((data && data.groups) || []); })
            .catch(function () { list.innerHTML = '<p class="rq-note">The queue could not be loaded. Try again in a moment.</p>'; });
    })();
