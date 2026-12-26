(function () {
    var btn = document.getElementById('menuToggle');
    var drawer = document.getElementById('siteDrawer');
    if (!btn || !drawer) return;
    function setOpen(open) {
        drawer.classList.toggle('open', open);
        drawer.hidden = !open;
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        btn.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
        document.body.style.overflow = open ? 'hidden' : '';
    }
    btn.addEventListener('click', function () {
        setOpen(!drawer.classList.contains('open'));
    });
    drawer.querySelectorAll('a').forEach(function (link) {
        link.addEventListener('click', function () { setOpen(false); });
    });
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') setOpen(false);
    });
})();
