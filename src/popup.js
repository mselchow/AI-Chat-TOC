/**
 * AI Chat TOC – Popup Logic
 */
document.addEventListener('DOMContentLoaded', async () => {
    const firefoxBuild = globalThis.chrome?.runtime?.getManifest?.().manifest_version === 2;

    // ── Update version from manifest (Single Source of Truth) ──────
    const versionSpan = document.querySelector('.header-version');
    if (versionSpan) {
        try {
            const manifest = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest)
                ? chrome.runtime.getManifest()
                : (typeof browser !== 'undefined' && browser.runtime && browser.runtime.getManifest)
                    ? browser.runtime.getManifest()
                    : null;
            if (manifest && manifest.version) {
                versionSpan.textContent = `v${manifest.version}`;
            }
        } catch (e) { /* ignore */ }
    }

    // Open the static sponsor link in a tab on a user click.
    document.querySelector('.header-sponsor-btn')?.addEventListener('click', (e) => {
        e.preventDefault();
        if (!e.isTrusted) return;
        const url = 'https://github.com/sponsors/harshmann10';
        const api = globalThis.chrome?.tabs ? chrome : globalThis.browser;
        if (api?.tabs?.create) {
            api.tabs.create({ url });
        } else {
            window.open(url, '_blank', 'noopener,noreferrer');
        }
    });

    // ── Tab switching ────────────────────────────────────────────
    const tabs = document.querySelectorAll('.tab');
    const panels = document.querySelectorAll('.panel');
    const indicator = document.querySelector('.tab-indicator');

    function updateTabIndicator(activeTab) {
        if (!indicator || !activeTab) return;
        const index = Array.from(tabs).indexOf(activeTab);
        const gap = 4;
        const x = index * (activeTab.offsetWidth + gap);
        indicator.style.transform = `translateX(${x}px)`;
    }

    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            tabs.forEach(t => t.classList.remove('active'));
            panels.forEach(p => p.classList.remove('active'));
            tab.classList.add('active');
            document.getElementById(tab.dataset.tab).classList.add('active');
            updateTabIndicator(tab);
        });
    });

    // Run initially for default active tab
    setTimeout(() => updateTabIndicator(document.querySelector('.tab.active')), 10);

    // ── Load settings (cross-browser via shared safeStorage adapter) ──
    let settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));

    // ── Saved Toast Indicator ────────────────────────────────────
    const savedToast = document.getElementById('saved-toast');
    const headerRight = document.querySelector('.header-right');
    let savedToastTimer = null;

    function showSavedToast(text = 'Saved') {
        if (!savedToast) return;
        const span = savedToast.querySelector('span');
        if (span) span.textContent = text;
        savedToast.classList.add('visible');
        if (headerRight) headerRight.classList.add('toast-active');
        if (savedToastTimer) clearTimeout(savedToastTimer);
        savedToastTimer = setTimeout(() => {
            savedToast.classList.remove('visible');
            if (headerRight) headerRight.classList.remove('toast-active');
        }, 1200);
    }

    async function saveKeys(updates, message = 'Saved') {
        const saved = await window.TOC.safeStorage.set(updates);
        showSavedToast(saved ? message : 'Save failed');
    }

    function saveKey(key, value) {
        saveKeys({ [key]: value });
    }

    settings = { ...settings, ...await window.TOC.safeStorage.get() };

    // ── Sticky / Docked Mode (v2.0.0) ────────────────────────────
    // Master toggle (stickyEnabled, OFF by default) reveals Left/Right side
    // selector in popup AND shows #toc-dock-btn in the TOC header. Toggling ON
    // immediately pins to preferredDockSide; unpinning from the page header
    // clears dockedSide while keeping stickyEnabled true for 1-click re-pin.
    const stickyToggle = document.getElementById('toggle-sticky-enabled');
    const dockSideRow = document.getElementById('dock-side-row');
    const dockBtns = document.querySelectorAll('.dock-option');

    function refreshDockUI() {
        const enabled = !!settings.stickyEnabled;
        const activeSide = settings.preferredDockSide === 'left' ? 'left' : 'right';
        if (stickyToggle) stickyToggle.checked = enabled;
        if (dockSideRow) dockSideRow.classList.toggle('visible', enabled);
        dockBtns.forEach(btn =>
            btn.classList.toggle('active', btn.dataset.dock === activeSide)
        );
    }

    if (stickyToggle) {
        stickyToggle.addEventListener('change', () => {
            const enabled = stickyToggle.checked;
            settings.stickyEnabled = enabled;
            if (enabled) {
                const side = settings.preferredDockSide === 'left' ? 'left' : 'right';
                settings.preferredDockSide = side;
                settings.dockedSide = side;
                saveKeys({ stickyEnabled: true, preferredDockSide: side, dockedSide: side });
            } else {
                settings.dockedSide = '';
                saveKeys({ stickyEnabled: false, dockedSide: '' });
            }
            refreshDockUI();
        });
    }

    dockBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            const side = btn.dataset.dock === 'left' ? 'left' : 'right';
            settings.stickyEnabled = true;
            settings.preferredDockSide = side;
            settings.dockedSide = side;
            saveKeys({ stickyEnabled: true, preferredDockSide: side, dockedSide: side });
            refreshDockUI();
        });
    });

    // ── Mode toggle ──────────────────────────────────────────────
    const modeBtns = document.querySelectorAll('.mode-option');

    function applyDarkMode() {
        let isDark = false;
        if (settings.themeMode === "dark") {
            isDark = true;
        } else if (settings.themeMode === "light") {
            isDark = false;
        } else {
            isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
        }

        if (isDark) {
            document.body.classList.add('dark-mode');
        } else {
            document.body.classList.remove('dark-mode');
        }
    }

    function refreshModeUI() {
        modeBtns.forEach(btn =>
            btn.classList.toggle('active', btn.dataset.mode === settings.themeMode)
        );
        applyDarkMode();
    }

    modeBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            settings.themeMode = btn.dataset.mode;
            saveKey('themeMode', settings.themeMode);
            refreshModeUI();
            renderThemePicker();
        });
    });

    // ── Show Answers toggle ──────────────────────────────────────
    const showAnswersToggle = document.getElementById('toggle-show-answers');

    function refreshShowAnswersUI() {
        if (showAnswersToggle) {
            showAnswersToggle.checked = !!settings.showAnswers;
        }
    }

    if (showAnswersToggle) {
        showAnswersToggle.addEventListener('change', () => {
            settings.showAnswers = showAnswersToggle.checked;
            saveKey('showAnswers', settings.showAnswers);
        });
    }

    // ── DOM-only Mode toggle ─────────────────────────────────────
    const domOnlyToggle = document.getElementById('toggle-dom-only-mode');

    function refreshDomOnlyUI() {
        if (domOnlyToggle) {
            domOnlyToggle.checked = !!settings.domOnlyMode;
        }
    }

    if (domOnlyToggle) {
        domOnlyToggle.addEventListener('change', () => {
            settings.domOnlyMode = domOnlyToggle.checked;
            saveKey('domOnlyMode', settings.domOnlyMode);
        });
    }

    // ── Platform pills, palette & custom hex picker (v2.0.0) ────
    const platformPillsEl = document.getElementById('platform-pills');
    const paletteSwatchesEl = document.getElementById('palette-swatches');
    const activeThemeNameEl = document.getElementById('active-theme-name');
    const activeThemeHexEl = document.getElementById('active-theme-hex');
    const miniPreviewEl = document.getElementById('theme-mini-preview');
    const applyAllBtn = document.getElementById('apply-theme-all');
    const customColorRow = document.getElementById('custom-color-row');
    const customHueSlider = document.getElementById('custom-hue-slider');
    const customHexInput = document.getElementById('custom-hex-input');

    const PLATFORMS = [
        { key: 'chatgpt', name: 'ChatGPT', host: 'chatgpt.com', origin: 'https://chatgpt.com' },
        { key: 'gemini', name: 'Gemini', host: 'gemini.google.com', origin: 'https://gemini.google.com' },
    ];
    if (!firefoxBuild) PLATFORMS.push(
        { key: 'claude', name: 'Claude', host: 'claude.ai', origin: 'https://claude.ai' },
        { key: 'perplexity', name: 'Perplexity', host: 'perplexity.ai', origin: 'https://perplexity.ai' },
        { key: 'grok', name: 'Grok', host: 'grok.com', origin: 'https://grok.com' }
    );

    const FIREFOX_ALLOWED_ORIGINS = new Set(['https://chatgpt.com', 'https://gemini.google.com']);

    function getExactOrigin(url) {
        if (!url || typeof url !== 'string') return null;
        try {
            const parsed = new URL(url);
            return parsed.origin !== 'null' ? parsed.origin : null;
        } catch (e) {
            return null;
        }
    }

    let selectedPlatform = 'chatgpt';
    let customSaveTimer = null;
    let customPickerOpen = false;

    async function detectActivePlatform() {
        try {
            const api = (typeof browser !== 'undefined' && browser.tabs) ? browser
                : (typeof chrome !== 'undefined' && chrome.tabs) ? chrome : null;
            if (!api || !api.tabs || !api.tabs.query) return 'chatgpt';
            let tabs = null;
            try {
                const res = api.tabs.query({ active: true, currentWindow: true });
                tabs = (res && typeof res.then === 'function')
                    ? await res
                    : await new Promise(r => api.tabs.query({ active: true, currentWindow: true }, r));
            } catch (e) { tabs = null; }
            const url = tabs && tabs[0] && tabs[0].url;
            const origin = getExactOrigin(url);
            if (origin) {
                const match = PLATFORMS.find(p => origin === p.origin);
                if (match) return match.key;
            }
        } catch (e) { /* default to chatgpt */ }
        return 'chatgpt';
    }

    function getEffectiveDark() {
        if (settings.themeMode === 'dark') return true;
        if (settings.themeMode === 'light') return false;
        return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }

    function getPlatformThemeId(platformKey) {
        return (settings.themes && settings.themes[platformKey]) || DEFAULT_THEMES[platformKey] || 'emerald';
    }

    function syncDynamicAccent() {
        const isDark = getEffectiveDark();
        const themeId = getPlatformThemeId(selectedPlatform);
        const colors = resolveThemeColors(themeId, isDark);
        const normCustom = normalizeThemeHex(themeId);
        const label = (THEMES[themeId] && THEMES[themeId].name) || (normCustom ? 'Custom' : 'Emerald');

        document.body.style.setProperty('--p-accent', colors.accent);
        document.body.style.setProperty('--p-accent-bg', colors.accentLight);

        if (activeThemeNameEl) activeThemeNameEl.textContent = label;
        if (activeThemeHexEl) activeThemeHexEl.textContent = colors.accent.toUpperCase();
        if (miniPreviewEl) {
            miniPreviewEl.style.setProperty('--preview-accent', colors.accent);
            miniPreviewEl.style.setProperty('--preview-accent-light', colors.accentLight);
            const numEl = miniPreviewEl.querySelector('.preview-num');
            if (numEl) {
                numEl.style.color = isLightColor(colors.accent) ? '#0f172a' : '#ffffff';
            }
        }
    }

    function renderPlatformPills() {
        if (!platformPillsEl) return;
        const isDark = getEffectiveDark();
        platformPillsEl.textContent = '';
        PLATFORMS.forEach(p => {
            const themeId = getPlatformThemeId(p.key);
            const colors = resolveThemeColors(themeId, isDark);

            const pill = document.createElement('button');
            pill.type = 'button';
            pill.className = 'platform-pill' + (selectedPlatform === p.key ? ' active' : '');

            const dot = document.createElement('span');
            dot.className = 'platform-pill-dot';
            dot.style.backgroundColor = colors.accent;

            const text = document.createElement('span');
            text.textContent = p.name;

            pill.appendChild(dot);
            pill.appendChild(text);
            pill.addEventListener('click', () => {
                selectedPlatform = p.key;
                customPickerOpen = false;
                renderThemePicker();
            });
            platformPillsEl.appendChild(pill);
        });
    }

    function renderPaletteSwatches() {
        if (!paletteSwatchesEl) return;
        const isDark = getEffectiveDark();
        const current = getPlatformThemeId(selectedPlatform);
        const customHex = normalizeThemeHex(current);
        paletteSwatchesEl.textContent = '';

        Object.entries(THEMES).forEach(([id, theme]) => {
            const c = resolveThemeColors(id, isDark).accent;
            const dot = document.createElement('button');
            dot.type = 'button';
            dot.className = 'swatch'
                + (current === id ? ' active' : '')
                + (isLightColor(c) ? ' light-swatch' : '');
            dot.style.backgroundColor = c;
            dot.title = theme.name;
            dot.addEventListener('click', () => {
                customPickerOpen = false;
                settings.themes[selectedPlatform] = id;
                saveKey('themes', settings.themes);
                renderThemePicker();
            });
            paletteSwatchesEl.appendChild(dot);
        });

        // Custom hex color swatch (opens inline hue + hex controls — never OS dialog)
        const resolvedCurrent = resolveThemeColors(current, isDark).accent;
        const customBtn = document.createElement('button');
        customBtn.type = 'button';
        customBtn.className = 'swatch swatch-custom'
            + (customHex ? ' has-custom active' : '')
            + (customHex && isLightColor(resolvedCurrent) ? ' light-swatch' : '');
        customBtn.title = customHex ? `Custom (${customHex.toUpperCase()})` : 'Custom color';
        if (customHex) {
            customBtn.style.setProperty('--custom-swatch-color', resolvedCurrent);
        }

        const iconSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        iconSvg.setAttribute('class', 'swatch-custom-icon');
        iconSvg.setAttribute('viewBox', '0 0 24 24');
        iconSvg.setAttribute('fill', 'none');
        iconSvg.setAttribute('stroke', 'currentColor');
        iconSvg.setAttribute('stroke-width', '2.8');
        iconSvg.setAttribute('stroke-linecap', 'round');
        const p1 = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        p1.setAttribute('x1', '12'); p1.setAttribute('y1', '5'); p1.setAttribute('x2', '12'); p1.setAttribute('y2', '19');
        const p2 = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        p2.setAttribute('x1', '5'); p2.setAttribute('y1', '12'); p2.setAttribute('x2', '19'); p2.setAttribute('y2', '12');
        iconSvg.appendChild(p1);
        iconSvg.appendChild(p2);

        customBtn.appendChild(iconSvg);
        customBtn.addEventListener('click', () => {
            customPickerOpen = !customPickerOpen;
            if (customColorRow) customColorRow.classList.toggle('visible', customPickerOpen);
            if (customPickerOpen) syncCustomRowInputs(customHex || resolvedCurrent);
        });
        paletteSwatchesEl.appendChild(customBtn);

        if (customColorRow) {
            customColorRow.classList.toggle('visible', customPickerOpen);
            if (customPickerOpen) syncCustomRowInputs(customHex || resolvedCurrent);
        }
    }

    function syncCustomRowInputs(hex) {
        const norm = normalizeThemeHex(hex);
        if (!norm) return;
        if (customHexInput && document.activeElement !== customHexInput) {
            customHexInput.value = norm.toUpperCase();
        }
        if (customHueSlider && document.activeElement !== customHueSlider) {
            const { r, g, b } = hexToRgb(norm);
            const { h } = rgbToHsl(r, g, b);
            customHueSlider.value = String(Math.round(h * 360));
        }
    }

    function applyCustomHex(hex, immediate) {
        const norm = normalizeThemeHex(hex);
        if (!norm) return;
        const isDark = getEffectiveDark();
        settings.themes[selectedPlatform] = norm;
        syncDynamicAccent();
        const resolved = resolveThemeColors(norm, isDark).accent;
        const activeDot = platformPillsEl && platformPillsEl.querySelector('.platform-pill.active .platform-pill-dot');
        if (activeDot) activeDot.style.backgroundColor = resolved;
        const customSwatch = paletteSwatchesEl && paletteSwatchesEl.querySelector('.swatch-custom');
        if (customSwatch) {
            customSwatch.classList.add('has-custom', 'active');
            customSwatch.classList.toggle('light-swatch', isLightColor(resolved));
            customSwatch.style.setProperty('--custom-swatch-color', resolved);
            paletteSwatchesEl.querySelectorAll('.swatch:not(.swatch-custom)').forEach(s => s.classList.remove('active'));
        }
        if (customSaveTimer) clearTimeout(customSaveTimer);
        if (immediate) {
            saveKey('themes', settings.themes);
        } else {
            customSaveTimer = setTimeout(() => {
                saveKey('themes', settings.themes);
            }, 120);
        }
    }

    if (customHueSlider) {
        const onHue = (immediate) => {
            const deg = parseFloat(customHueSlider.value) || 0;
            const rgb = hslToRgb(deg / 360, 0.76, 0.48);
            const hex = rgbToHex(rgb.r, rgb.g, rgb.b);
            if (customHexInput) customHexInput.value = hex.toUpperCase();
            applyCustomHex(hex, immediate);
        };
        customHueSlider.addEventListener('input', () => onHue(false));
        customHueSlider.addEventListener('change', () => onHue(true));
    }

    if (customHexInput) {
        customHexInput.addEventListener('input', () => {
            const raw = customHexInput.value.trim();
            const withHash = raw.startsWith('#') ? raw : `#${raw}`;
            const norm = normalizeThemeHex(withHash);
            if (norm) {
                const { r, g, b } = hexToRgb(norm);
                if (customHueSlider) customHueSlider.value = String(Math.round(rgbToHsl(r, g, b).h * 360));
                applyCustomHex(norm, false);
            }
        });
        customHexInput.addEventListener('change', () => {
            const raw = customHexInput.value.trim();
            const withHash = raw.startsWith('#') ? raw : `#${raw}`;
            const norm = normalizeThemeHex(withHash);
            if (norm) {
                customHexInput.value = norm.toUpperCase();
                applyCustomHex(norm, true);
            }
        });
    }

    function renderThemePicker() {
        renderPlatformPills();
        renderPaletteSwatches();
        syncDynamicAccent();
    }

    if (applyAllBtn) {
        if (firefoxBuild) {
            applyAllBtn.title = 'Apply this accent color to ChatGPT and Gemini';
        }
        applyAllBtn.addEventListener('click', () => {
            const activeThemeId = getPlatformThemeId(selectedPlatform);
            PLATFORMS.forEach(p => {
                settings.themes[p.key] = activeThemeId;
            });
            saveKeys({ themes: settings.themes }, 'Applied');
            renderThemePicker();
        });
    }

    // ── Reset ────────────────────────────────────────────────────
    document.getElementById('reset-defaults').addEventListener('click', async () => {
        customPickerOpen = false;
        settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
        const saved = await window.TOC.safeStorage.set(DEFAULT_SETTINGS);
        showSavedToast(saved ? 'Defaults reset' : 'Save failed');
        refreshModeUI();
        refreshShowAnswersUI();
        refreshDomOnlyUI();
        refreshDockUI();
        renderThemePicker();

        // Reset layouts in tabs served by this build.
        const api = (typeof chrome !== 'undefined') ? chrome : (typeof browser !== 'undefined') ? browser : null;
        if (api && api.tabs) {
            const query = firefoxBuild
                ? { url: ['https://chatgpt.com/*', 'https://gemini.google.com/*'] }
                : {};
            api.tabs.query(query, (tabs) => {
                tabs.forEach(tab => {
                    if (firefoxBuild) {
                        const origin = getExactOrigin(tab.url);
                        if (!origin || !FIREFOX_ALLOWED_ORIGINS.has(origin)) return;
                    }
                    api.tabs.sendMessage(tab.id, { action: "reset-toc-layout" }, () => {
                        void api.runtime.lastError;
                    });
                });
            });
        }
    });

    // ── Init ─────────────────────────────────────────────────────
    selectedPlatform = await detectActivePlatform();
    refreshModeUI();
    refreshShowAnswersUI();
    refreshDomOnlyUI();
    refreshDockUI();
    renderThemePicker();
});
