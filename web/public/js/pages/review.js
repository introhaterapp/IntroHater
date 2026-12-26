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

                // Reference lane: what is serving now
                html += '<div class="tl-lane"><div class="tl-head"><span class="tl-name">Now serving</span><span class="tl-times">' +
                    (g.current ? fmt(g.current.start) + ' to ' + fmt(g.current.end) : 'Nothing yet') + '</span></div>' +
                    '<div class="tl-track' + (g.current ? '' : ' empty') + '">' +
                    (g.current ? '<div class="tl-bar current" style="left:' + (g.current.start / g.scaleEnd * 100).toFixed(1) + '%;width:' + Math.max(1.2, ((g.current.end - g.current.start) / g.scaleEnd * 100)).toFixed(1) + '%"></div>' : '') +
                    '</div></div>';

                g.candidates.forEach(function (c, i) {
                    var left = Math.min(100, (c.start / g.scaleEnd) * 100);
                    var width = Math.max(1.2, ((c.end - c.start) / g.scaleEnd) * 100);
                    html += '<div class="tl-lane"><div class="tl-head"><span class="tl-name sub">Submission</span>' +
                        '<span class="tl-times">' + fmt(c.start) + ' to ' + fmt(c.end) + ' &middot; ' + (c.votes || 0) + ((c.votes || 0) === 1 ? ' vote' : ' votes') + '</span></div>' +
                        '<div class="tl-track"><div class="tl-bar" style="left:' + left.toFixed(1) + '%;width:' + width.toFixed(1) + '%"></div></div>' +
                        '<div class="tl-btns">' +
                        '<button class="rq-btn confirm" data-i="' + i + '" data-vote="1">This one</button>' +
                        '<button class="rq-btn" data-i="' + i + '" data-vote="-1">Wrong timing</button>' +
                        '</div></div>';
                });
                html += '<div class="tl-axis"><span>00:00</span><span>' + fmt(g.scaleEnd) + '</span></div>';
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
                                var lane = btn.closest('.tl-lane');
                                if (lane) lane.querySelector('.tl-times').innerHTML = fmt(c.start) + ' to ' + fmt(c.end) + ' &middot; ' + res.votes + (res.votes === 1 ? ' vote' : ' votes');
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
