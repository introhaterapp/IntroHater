/* extracted from docs/review.html script 1 */
(function () {
        var list = document.getElementById('rqList');
        var voted = {};
        try { voted = JSON.parse(localStorage.getItem('ih-review-votes') || '{}'); } catch (e) { voted = {}; }

        // Voting needs a signed-in session (the server answers 401
        // without one). Probe the session once; signed-out visitors
        // keep the whole queue to browse, with the vote buttons
        // disabled and a sign-in note, never silent no-op clicks.
        var authed = true;
        var signinNote = document.createElement('p');
        signinNote.className = 'rq-note';
        signinNote.innerHTML = 'You are browsing the queue signed out. <a href="/login">Sign in</a> to vote on the timings.';
        signinNote.style.display = 'none';
        if (list && list.parentNode) list.parentNode.insertBefore(signinNote, list);

        function applyAuthState() {
            signinNote.style.display = authed ? 'none' : '';
            document.querySelectorAll('button[data-vote]').forEach(function (b) {
                b.disabled = !authed;
                if (authed) { b.removeAttribute('title'); } else { b.setAttribute('title', 'Sign in to vote'); }
            });
        }

        fetch('/api/auth/session')
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (s) {
                if (s && s.authenticated === false) { authed = false; applyAuthState(); }
            })
            .catch(function () { /* probe failed; the server still gates */ });

        function fmt(sec) {
            sec = Math.max(0, Math.round(sec || 0));
            var m = Math.floor(sec / 60), s = sec % 60;
            return m + ':' + (s < 10 ? '0' : '') + s;
        }
        function esc(t) {
            return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) {
                return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
            });
        }
        // [display-title:start]
        // Junk titles (a test submission like "12 12 12") make the
        // public queue read as broken. Display-only fallback: a junk
        // or missing title renders under a neutral label; the stored
        // submission is never touched. The pattern stays narrow: a
        // title that merely contains numbers ("Apollo 13", "24",
        // "The 100", "1917") is a real title and never trips it.
        function isJunkTitle(t) {
            if (t == null) return true;
            var s = String(t).trim();
            if (!s) return true;
            var tokens = s.split(/\s+/);
            if (tokens.length < 2) return false;
            var first = tokens[0].toLowerCase();
            return tokens.every(function (tok) { return tok.toLowerCase() === first; });
        }
        function displayTitle(g) {
            var t = g && g.title != null ? String(g.title) : '';
            if (t.trim() && !isJunkTitle(t)) return t;
            return 'Untitled submission';
        }
        // [display-title:end]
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
            groups.forEach(function (g, gi) {
                var card = document.createElement('div');
                card.className = 'rq-card';
                var title = displayTitle(g);
                // The one-line legend lives on the first card
                // (arm127, design audit section 2, Review): the
                // hero no longer carries two paragraphs of
                // explanation before the work starts.
                var html = gi === 0
                    ? '<p class="rq-card-legend">On each timeline: the grey bar is what is live now, the gold bar is the leading candidate, and the letters match the rows under it.</p>'
                    : '';
                html += '<div class="rq-title">' + esc(title) + ' &middot; ' + esc(epLabel(g.videoId)) + ' &middot; ' + esc(g.label) + '</div>';

                // One muted status line: disagreement count plus the live reference
                var sayParts = [];
                if (g.candidates.length > 1) sayParts.push(g.candidates.length + ' timestamps disagree');
                if (g.current) {
                    sayParts.push('The live ' + String(g.label || '').toLowerCase() + ' is ' + fmt(g.current.start) + ' &#8211; ' + fmt(g.current.end));
                } else {
                    sayParts.push('Nothing serving yet');
                }
                html += '<p class="rq-say">' + sayParts.join(' &middot; ') + '</p>';

                // The leading candidate is the one with the most votes
                var leadIdx = 0;
                g.candidates.forEach(function (c, i) {
                    if ((c.votes || 0) > (g.candidates[leadIdx].votes || 0)) leadIdx = i;
                });

                // One shared timeline panel: live bar first, then one row per candidate
                html += '<div class="tl-panel">';
                if (g.current) {
                    html += '<div class="tl-row"><span class="tl-gutter live">Live</span>' +
                        '<div class="tl-lane"><div class="tl-bar live" style="left:' + (g.current.start / g.scaleEnd * 100).toFixed(1) + '%;width:' + Math.max(1.2, ((g.current.end - g.current.start) / g.scaleEnd * 100)).toFixed(1) + '%"></div></div></div>';
                }
                g.candidates.forEach(function (c, i) {
                    var left = Math.min(100, (c.start / g.scaleEnd) * 100);
                    var width = Math.max(1.2, ((c.end - c.start) / g.scaleEnd) * 100);
                    html += '<div class="tl-row"><span class="tl-gutter">' + letterOf(i) + '</span>' +
                        '<div class="tl-lane"><div class="tl-bar' + (i === leadIdx ? ' lead' : ' dim') + '" style="left:' + left.toFixed(1) + '%;width:' + width.toFixed(1) + '%"></div></div></div>';
                });
                html += '<div class="tl-ticks">';
                for (var t = 0; t <= 4; t++) {
                    var tickSec = g.scaleEnd * t / 4;
                    var pos = (t * 25);
                    var style = t === 0 ? 'left:0' : (t === 4 ? 'right:0' : 'left:' + pos + '%;transform:translateX(-50%)');
                    html += '<span style="' + style + '">' + fmt(tickSec) + '</span>';
                }
                html += '</div></div>';

                // One flat row per candidate, buttons on the same row
                g.candidates.forEach(function (c, i) {
                    var isLead = i === leadIdx;
                    html += '<div class="rq-cand' + (isLead ? ' lead' : '') + '">' +
                        '<span class="rq-letter">' + letterOf(i) + '</span>' +
                        '<span class="rq-range">' + fmt(c.start) + ' &#8211; ' + fmt(c.end) + '</span>' +
                        '<span class="rq-cvotes">&middot; ' + (c.votes || 0) + ((c.votes || 0) === 1 ? ' vote' : ' votes') + '</span>' +
                        '<span class="rq-cbtns">' +
                        '<button class="rq-btn" data-i="' + i + '" data-vote="-1">Looks off</button>' +
                        '<button class="rq-btn ' + (isLead ? 'confirm' : 'outline') + '" data-i="' + i + '" data-vote="1">Looks right</button>' +
                        '</span></div>';
                });
                html += '<div class="rq-own">Neither is right? <a href="/contribute.html">Submit your own</a>' +
                    ' &middot; <button type="button" class="rq-skip">Skip for now</button></div>';
                card.innerHTML = html;
                var skipBtn = card.querySelector('.rq-skip');
                if (skipBtn) skipBtn.addEventListener('click', function () { card.style.display = 'none'; });
                card.querySelectorAll('button[data-vote]').forEach(function (btn) {
                    btn.addEventListener('click', function () {
                        var c = g.candidates[parseInt(btn.getAttribute('data-i'), 10)];
                        var value = parseInt(btn.getAttribute('data-vote'), 10);
                        var row = btn.closest('.rq-cand');
                        var cv = row ? row.querySelector('.rq-cvotes') : null;
                        var oldCount = c.votes || 0;
                        card.querySelectorAll('button').forEach(function (b) { b.disabled = true; b.classList.remove('is-confirmed'); });
                        // Instant feedback (arm134): the vote
                        // lands on screen before the server
                        // answers. The clicked button takes the
                        // arm126 confirmed fill right away and
                        // the count moves by the ballot, ticking
                        // as it changes. If the server refuses
                        // the ballot, both roll back to exactly
                        // what they showed before the click and
                        // an error toast says so. The request
                        // itself, and the arm114 sign-in gate,
                        // are unchanged.
                        btn.disabled = false;
                        btn.classList.add('is-pending', 'is-confirmed');
                        btn.setAttribute('aria-busy', 'true');
                        function paintCount(n) {
                            if (!cv) return;
                            cv.innerHTML = '&middot; ' + n + (n === 1 ? ' vote' : ' votes');
                            cv.classList.remove('tick');
                            void cv.offsetWidth;
                            cv.classList.add('tick');
                        }
                        paintCount(Math.max(0, oldCount + value));
                        function rollback() {
                            btn.classList.remove('is-confirmed');
                            paintCount(oldCount);
                        }
                        var authFailed = false;
                        fetch('/api/v1/segments/' + encodeURIComponent(g.videoId) + '/vote', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ start: c.start, end: c.end, label: g.label, vote: value })
                        }).then(function (r) {
                            if (r.status === 401) { authFailed = true; authed = false; return null; }
                            if (!r.ok) throw new Error('vote ' + r.status);
                            return r.json();
                        }).then(function (res) {
                            btn.classList.remove('is-pending');
                            btn.removeAttribute('aria-busy');
                            if (authFailed) {
                                // The gate answered, not the
                                // ballot box: undo the optimistic
                                // paint and let the signed-out
                                // state (note, disabled buttons)
                                // take over, exactly as arm114
                                // left it.
                                rollback();
                                card.querySelectorAll('button').forEach(function (b) { b.disabled = false; });
                                applyAuthState();
                                return;
                            }
                            card.querySelectorAll('button').forEach(function (b) { b.disabled = false; });
                            applyAuthState();
                            if (res && typeof res.votes === 'number') {
                                c.votes = res.votes;
                                btn.classList.add('is-confirmed');
                                paintCount(res.votes);
                                voted[keyOf(g.videoId, g.label, c)] = value;
                                try { localStorage.setItem('ih-review-votes', JSON.stringify(voted)); } catch (e) {}
                                if (typeof Toast !== 'undefined') Toast.success('Vote counted.');
                            } else {
                                rollback();
                                if (typeof Toast !== 'undefined') Toast.error('That vote did not go through. Please try again.');
                            }
                        }).catch(function () {
                            btn.classList.remove('is-pending');
                            btn.removeAttribute('aria-busy');
                            rollback();
                            card.querySelectorAll('button').forEach(function (b) { b.disabled = false; });
                            applyAuthState();
                            if (typeof Toast !== 'undefined') Toast.error('That vote did not go through. Please try again.');
                        });
                    });
                });
                list.appendChild(card);
            });
            applyAuthState();
        }

        fetch('/api/v1/review/groups?limit=30')
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (data) { render((data && data.groups) || []); })
            .catch(function () { list.innerHTML = '<p class="rq-note">The queue could not be loaded. Try again in a moment.</p>'; });
    })();
