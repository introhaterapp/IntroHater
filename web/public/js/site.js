(function () {
    'use strict';

    window.API_BASE_URL = '';

    window.esc = function (value) {
        return String(value ?? '').replace(/[&<>"']/g, function (c) {
            return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
        });
    };

    window.createSkeleton = function (type, count) {
        var html = '';
        for (var i = 0; i < (count || 1); i++) {
            html += '<div class="skeleton skeleton-' + (type || 'text') + '"></div>';
        }
        return html;
    };

    var DEBRID_PROVIDERS = {
        realdebrid: { name: 'Real-Debrid', shortName: 'RD', keyUrl: 'https://real-debrid.com/apitoken' },
        torbox: { name: 'TorBox', shortName: 'TB', keyUrl: 'https://torbox.app/settings' },
        premiumize: { name: 'Premiumize', shortName: 'PM', keyUrl: 'https://www.premiumize.me/account' },
        alldebrid: { name: 'AllDebrid', shortName: 'AD', keyUrl: 'https://alldebrid.com/apikeys/' }
    };

    function getDebridConfig() {
        var provider = localStorage.getItem('introhater_provider');
        var debridKey = localStorage.getItem('introhater_debridkey');
        var externalScraper = localStorage.getItem('introhater_external_scraper');
        var proxyUrl = localStorage.getItem('introhater_proxy_url');
        var proxyPassword = sessionStorage.getItem('introhater_proxy_password');
        if (!proxyPassword) {
            proxyPassword = localStorage.getItem('introhater_proxy_password');
            if (proxyPassword) {
                sessionStorage.setItem('introhater_proxy_password', proxyPassword);
                localStorage.removeItem('introhater_proxy_password');
            }
        }
        var secondaryProviders = [];
        try {
            var stored = localStorage.getItem('introhater_secondary_providers');
            if (stored) secondaryProviders = JSON.parse(stored);
        } catch (e) { }
        if (!debridKey) {
            var oldKey = localStorage.getItem('introhater_rdkey');
            if (oldKey) {
                provider = 'realdebrid';
                debridKey = oldKey;
                localStorage.setItem('introhater_provider', 'realdebrid');
                localStorage.setItem('introhater_debridkey', oldKey);
            }
        }
        return { provider: provider, debridKey: debridKey, secondaryProviders: secondaryProviders, externalScraper: externalScraper, proxyUrl: proxyUrl, proxyPassword: proxyPassword };
    }

    function setDebridConfig(provider, debridKey, options) {
        options = options || {};
        localStorage.setItem('introhater_provider', provider);
        localStorage.setItem('introhater_debridkey', debridKey);
        if (options.externalScraper) localStorage.setItem('introhater_external_scraper', options.externalScraper);
        else localStorage.removeItem('introhater_external_scraper');
        if (options.proxyUrl) localStorage.setItem('introhater_proxy_url', options.proxyUrl);
        else localStorage.removeItem('introhater_proxy_url');
        if (options.proxyPassword) sessionStorage.setItem('introhater_proxy_password', options.proxyPassword);
        else sessionStorage.removeItem('introhater_proxy_password');
        localStorage.removeItem('introhater_proxy_password');
        if (options.secondaryProviders && options.secondaryProviders.length > 0) {
            localStorage.setItem('introhater_secondary_providers', JSON.stringify(options.secondaryProviders));
        } else {
            localStorage.removeItem('introhater_secondary_providers');
        }
    }

    function clearDebridConfig() {
        localStorage.removeItem('introhater_provider');
        localStorage.removeItem('introhater_debridkey');
        localStorage.removeItem('introhater_external_scraper');
        localStorage.removeItem('introhater_proxy_url');
        localStorage.removeItem('introhater_proxy_password');
        sessionStorage.removeItem('introhater_proxy_password');
        localStorage.removeItem('introhater_secondary_providers');
        localStorage.removeItem('introhater_rdkey');
    }

    window.DEBRID_PROVIDERS = DEBRID_PROVIDERS;
    window.getDebridConfig = getDebridConfig;
    window.setDebridConfig = setDebridConfig;
    window.clearDebridConfig = clearDebridConfig;
})();
