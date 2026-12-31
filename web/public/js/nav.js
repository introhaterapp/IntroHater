(function () {
    var btn = document.getElementById('menuToggle');
    var drawer = document.getElementById('siteDrawer');
    if (!btn || !drawer) return;
    var closeBtn = document.getElementById('drawerClose');
    var backdrop = drawer.querySelector('.drawer-backdrop');
    var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var savedY = 0;
    var closeTimer = null;

    /* The drawer is an overlay panel now (arm126, design audit
       section 3). While it is open the page behind it locks with
       the same body-fix pattern the dialogs use (arm123): iOS
       Safari ignores overflow hidden on the body for touch
       scrolling, so the body is fixed at the current offset and
       the offset is restored on close. */
    function lockPage() {
        savedY = window.scrollY || document.documentElement.scrollTop || 0;
        document.body.style.top = (-savedY) + 'px';
        document.body.classList.add('scroll-locked');
    }
    function unlockPage() {
        document.body.classList.remove('scroll-locked');
        document.body.style.top = '';
        window.scrollTo(0, savedY);
    }

    function setOpen(open) {
        if (open) {
            if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
            drawer.classList.remove('closing');
            drawer.classList.add('open');
            drawer.hidden = false;
            lockPage();
        } else {
            if (drawer.hidden) return;
            unlockPage();
            if (reduced) {
                drawer.classList.remove('open');
                drawer.hidden = true;
            } else {
                // Exit recipe: the panel and backdrop animate out
                // on the house duration, then the drawer hides.
                drawer.classList.add('closing');
                closeTimer = setTimeout(function () {
                    drawer.classList.remove('open');
                    drawer.classList.remove('closing');
                    drawer.hidden = true;
                    closeTimer = null;
                }, 180);
            }
        }
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        btn.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
        btn.textContent = open ? 'Close' : 'Menu';
    }
    btn.addEventListener('click', function () {
        setOpen(!drawer.classList.contains('open'));
    });
    if (closeBtn) closeBtn.addEventListener('click', function () { setOpen(false); });
    if (backdrop) backdrop.addEventListener('click', function () { setOpen(false); });
    drawer.querySelectorAll('a').forEach(function (link) {
        link.addEventListener('click', function () { setOpen(false); });
    });
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') setOpen(false);
    });
})();
