

(function () {
    'use strict';

    
    function getContainer() {
        let container = document.getElementById('toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'toast-container';
            document.body.appendChild(container);
        }
        return container;
    }


    // Drawn icons from the site set (arm126, design audit 1.6):
    // the toast types used to be text glyphs in whatever font the
    // device fell back to. They are the set's own glyphs now.
    const ICONS = {
        success: 'i-check',
        error: 'i-close',
        warning: 'i-alert',
        info: 'i-info'
    };

    function iconSvg(id) {
        return '<svg class="icon" aria-hidden="true"><use href="/icons.svg#' + id + '"></use></svg>';
    }

    
    function showToast(message, type = 'info', duration = 3000) {
        const container = getContainer();

        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;

        const icon = document.createElement('span');
        icon.className = 'toast-icon';
        icon.innerHTML = iconSvg(ICONS[type] || ICONS.info);

        const text = document.createElement('span');
        text.className = 'toast-message';
        text.textContent = message;

        const closeBtn = document.createElement('button');
        closeBtn.className = 'toast-close';
        closeBtn.setAttribute('aria-label', 'Dismiss');
        closeBtn.innerHTML = iconSvg('i-close');
        closeBtn.onclick = () => removeToast(toast);

        toast.appendChild(icon);
        toast.appendChild(text);
        toast.appendChild(closeBtn);
        container.appendChild(toast);

        
        requestAnimationFrame(() => {
            toast.classList.add('toast-visible');
        });

        
        if (duration > 0) {
            setTimeout(() => removeToast(toast), duration);
        }

        return toast;
    }

    function removeToast(toast) {
        toast.classList.remove('toast-visible');
        toast.classList.add('toast-hiding');
        setTimeout(() => {
            if (toast.parentNode) {
                toast.parentNode.removeChild(toast);
            }
        }, 300);
    }

    
    window.Toast = {
        success: (msg, dur) => showToast(msg, 'success', dur),
        error: (msg, dur) => showToast(msg, 'error', dur),
        warning: (msg, dur) => showToast(msg, 'warning', dur),
        info: (msg, dur) => showToast(msg, 'info', dur),
        show: showToast
    };
})();
