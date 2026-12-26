/* extracted from docs/faq.html script 1 */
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
