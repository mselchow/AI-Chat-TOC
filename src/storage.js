/**
 * Shared storage boundary for UI preferences. Firefox uses the Promise API
 * and Chromium uses callbacks. Legacy cache cleanup runs in the background.
 */
window.TOC = window.TOC || {};

window.TOC.safeStorage = (function () {
    const promiseApi = globalThis.browser;
    const extension = promiseApi?.storage?.local ? promiseApi : globalThis.chrome;

    async function callLocal(method, arg) {
        const local = extension?.storage?.local;
        if (!local) throw new Error('Extension storage unavailable');
        if (extension === promiseApi) {
            return arg === undefined ? local[method]() : local[method](arg);
        }
        return new Promise((resolve, reject) => {
            local[method](arg, result => {
                const error = extension.runtime?.lastError;
                if (error) reject(new Error(error.message));
                else resolve(result);
            });
        });
    }

    function sanitizeThemes(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
        const themes = {};
        for (const platform of Object.keys(DEFAULT_THEMES)) {
            const theme = value[platform];
            if (typeof theme !== 'string') continue;
            if (Object.hasOwn(THEMES, theme)) themes[platform] = theme;
            else {
                const hex = normalizeThemeHex(theme);
                if (hex) themes[platform] = hex;
            }
        }
        return Object.keys(themes).length ? themes : undefined;
    }

    function sanitizeSettings(items) {
        const settings = {};
        if (!items || typeof items !== 'object') return settings;
        for (const key of SETTINGS_KEYS) {
            if (!Object.hasOwn(items, key)) continue;
            const value = items[key];
            switch (key) {
                case 'themeMode':
                    if (['light', 'dark', 'system'].includes(value)) settings[key] = value;
                    break;
                case 'showAnswers':
                case 'stickyEnabled':
                case 'domOnlyMode':
                    if (typeof value === 'boolean') settings[key] = value;
                    break;
                case 'dockedSide':
                    if (value === '') {
                        settings[key] = value;
                        break;
                    }
                    // Both dock preferences accept either edge.
                case 'preferredDockSide':
                    if (value === 'left' || value === 'right') settings[key] = value;
                    break;
                case 'themes': {
                    const themes = sanitizeThemes(value);
                    if (themes) settings[key] = themes;
                    break;
                }
            }
        }
        return settings;
    }

    async function read() {
        try {
            return { ok: true, settings: sanitizeSettings(await callLocal('get', SETTINGS_KEYS)) };
        } catch (e) {
            return { ok: false, settings: {} };
        }
    }

    async function get() {
        return (await read()).settings;
    }

    async function set(items) {
        const settings = sanitizeSettings(items);
        if (!Object.keys(settings).length) return false;
        try {
            await callLocal('set', settings);
            return true;
        } catch (e) {
            return false;
        }
    }

    function onChanged(listener) {
        extension?.storage?.onChanged?.addListener((changes, area) => {
            if (area !== 'local') return;
            const updates = {};
            for (const key of SETTINGS_KEYS) {
                if (Object.hasOwn(changes, key)) updates[key] = changes[key].newValue;
            }
            const settings = sanitizeSettings(updates);
            if (Object.keys(settings).length) listener(settings);
        });
    }

    async function removeLegacyConversationCache() {
        try {
            const local = extension?.storage?.local;
            // Use key enumeration on Firefox versions that support it. Older
            // versions read the storage object here, in the background only.
            const keys = extension === promiseApi && typeof local?.getKeys === 'function'
                ? await callLocal('getKeys')
                : Object.keys(await callLocal('get', null));
            const legacyKeys = keys.filter(key =>
                key === 'toc_chat_index' ||
                key === 'toc_cache_last_cleared_at' ||
                key === 'cacheEnabled' ||
                /^toc_chat_[a-f0-9-]+$/.test(key) ||
                /^toc_chat_https:\/\/chatgpt\.com(?=\/).*\/(?:c|share)\//.test(key)
            );
            if (legacyKeys.length) await callLocal('remove', legacyKeys);
        } catch (e) {
            console.warn('[TOC] Legacy cache cleanup failed. It will retry on startup.');
        }
    }

    return { read, get, set, onChanged, removeLegacyConversationCache };
})();
