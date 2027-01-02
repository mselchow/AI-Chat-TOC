/**
 * AI Chat TOC - Virtual Module (v1.9.2)
 * C3 (conversation API) + C6 (DOM accumulator) + C7 (scroll scan) + Navigator
 *
 * C1 (prompt bars) was DELETED in v1.9.2 — ChatGPT's 2026-10 redesign removed its
 * own prompt-navigation UI, so the scanner could never match anything again.
 *
 * Live-verified 2026-10-11 on the new UI (264-message chat):
 * - C3: plain /backend-api/conversation/<id> first (the include_full_conversation
 *   variant 403s), 264-node mapping -> apiIndex stamped on every record
 * - C6: scoped to the ACTIVE thread (two containers coexist during a swap)
 * - C7: event-driven waits + adaptive step, ~8-15s on a 16k px thread
 * - Nav: mounted/nearby targets resolve in 0-1500ms; far targets in a huge chat may
 *   exhaust the 12s budget (documented limitation, FINDINGS.md PART 6)
 */
window.TOC = window.TOC || {};

window.TOC.Virtual = (function () {
    const SELECTORS = window.TOC.SELECTORS;
    const StoreManager = window.TOC.StoreManager;
    const Identity = window.TOC.ConversationIdentity;
    const chatgptApi = window.TOC.chatgptApi;
    const safeCall = window.TOC.safeChromeCall || ((fn) => { try { return fn(); } catch (e) { return null; } });

    // -------------------------------------------------------------------------
    // SPA navigation generation (race safety) — one monotonic counter.
    // Every async flow captures the route context and generation and validates
    // via isCurrentSession() before applying C3/C6/C7 results or rendering.
    // -------------------------------------------------------------------------
    let currentNavGen = 0;
    const contextKey = () => Identity?.getContextKey() || location.href;
    const canReadChatDom = () => Identity?.canReadChatDom() !== false;

    // Explicit mode state machine (fail-closed): no direct extension network
    // request may run until storage confirms domOnlyMode === false.
    let modeState = 'unresolved'; // 'unresolved' | 'assisted' | 'dom-only'
    let modeResolutionPromise = null;
    let activeSiteKey = null;
    let activeOnUpdate = null;
    let activeOnUnavailable = null;

    function ensureModeResolved() {
        if (modeState !== 'unresolved') return Promise.resolve(modeState);
        if (modeResolutionPromise) return modeResolutionPromise;
        const reader = window.TOC.safeStorage?.read;
        if (typeof reader !== 'function') return Promise.resolve('unresolved');
        modeResolutionPromise = Promise.resolve()
            .then(() => reader())
            .then((result) => {
                if (modeState === 'unresolved' && result && result.ok === true) {
                    modeState = result.settings?.domOnlyMode === true ? 'dom-only' : 'assisted';
                }
                return modeState;
            })
            .catch(() => modeState)
            .finally(() => {
                if (modeState === 'unresolved') modeResolutionPromise = null;
            });
        return modeResolutionPromise;
    }

    function captureSession() {
        return { context: contextKey(), navGen: currentNavGen };
    }

    function isCurrentSession(session) {
        return session?.navGen === currentNavGen && session.context === contextKey();
    }

    // -------------------------------------------------------------------------
    // Utils
    // -------------------------------------------------------------------------
    const RIC = (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function')
        ? window.requestIdleCallback.bind(window)
        : ((cb) => setTimeout(cb, 1));
    const debounce = (fn, delay) => {
        let t;
        const wrapped = (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), delay); };
        wrapped.cancel = () => { clearTimeout(t); t = null; };
        return wrapped;
    };
    const waitForElement = async (selector, timeout = 600) => {
        const start = performance.now();
        while (performance.now() - start < timeout) {
            const el = document.querySelector(selector);
            if (el) return el;
            await new Promise(r => requestAnimationFrame(r));
        }
        return document.querySelector(selector);
    };
    const findScrollContainer = (siteKey) => {
        if (siteKey === 'chatgpt') {
            if (!canReadChatDom()) return null;
            const sel = SELECTORS.chatgpt;
            const scroll = window.TOC.scroll;
            // NEW UI (2026-10): .thread-scroll-container is the thread scroller
            // (column-reverse). Accept it at any size — the legacy >5000px
            // heuristic below would reject a short thread and fall back to `main`,
            // which is not scrollable.
            // Resolve through TOC.dom, which skips the OUTGOING (hidden) thread
            // that stays mounted next to the incoming one during a chat swap.
            let el = (window.TOC.dom && window.TOC.dom.threadContainer)
                ? window.TOC.dom.threadContainer()
                : document.querySelector(sel.scrollContainerNew);
            if (el && scroll && scroll.maxTop(el) > 0) return el;
            if (el && el.scrollHeight >= el.clientHeight) return el;
            // LEGACY UI
            el = document.querySelector(sel.scrollContainer);
            if (el && getComputedStyle(el).overflowY === 'auto' && el.scrollHeight > 5000) return el;
            // Try alt selector
            el = document.querySelector(sel.scrollContainerAlt);
            if (el && el.scrollHeight > 5000) return el;
            // Fallback: find by dimensions
            el = Array.from(document.querySelectorAll('div')).find(d =>
                d.scrollHeight > 5000 && d.clientHeight < 2000 && getComputedStyle(d).overflowY === 'auto'
            );
            if (el) return el;
            return document.querySelector(sel.scrollContainerFallback) || document.querySelector('main') || document.body;
        }
        if (siteKey === 'gemini') {
            // New React Gemini UI (2026-12): the chat scroller is a
            // `div.base-ui-disable-scrollbar` inside [data-test-id="chat-container"].
            // The old Angular UI uses <infinite-scroller class="chat-history">.
            try {
                const chatRoot = document.querySelector('[data-test-id="chat-container"]');
                if (chatRoot) {
                    const candidates = [chatRoot, ...chatRoot.querySelectorAll('*')];
                    const scrollables = candidates.filter((el) => {
                        try {
                            const oy = getComputedStyle(el).overflowY;
                            if (oy !== 'auto' && oy !== 'scroll') return false;
                            if (el.clientHeight <= 0) return false;
                            return el.scrollHeight > el.clientHeight + 20;
                        } catch (e) { return false; }
                    });
                    if (scrollables.length > 0) {
                        const turnSel = '[data-test-id="user-query"], [data-testid="user-query"], [data-test-id="model-response"], [data-testid="model-response"], user-query';
                        const withTurns = scrollables.filter((el) => {
                            try { return !!el.querySelector(turnSel); } catch (e) { return false; }
                        });
                        const pool = withTurns.length > 0 ? withTurns : scrollables;
                        pool.sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight));
                        return pool[0];
                    }
                }
            } catch (e) { /* fall through to configured selectors */ }
        }
        const siteSel = SELECTORS[siteKey];
        if (siteSel && siteSel.scrollContainer) {
            const candidates = siteSel.scrollContainer.split(',').map(s => s.trim()).filter(Boolean);
            let firstVisible = null;
            let firstExisting = null;
            let firstScrollable = null;
            for (const s of candidates) {
                try {
                    const matches = Array.from(document.querySelectorAll(s));
                    for (const el of matches) {
                        if (!firstExisting) firstExisting = el;
                        const visible = el.clientHeight > 0 || el.offsetParent !== null;
                        if (visible && !firstVisible) firstVisible = el;
                        const scrollable = el.scrollHeight > el.clientHeight + 20;
                        if (visible && scrollable) return el;
                        if (scrollable && !firstScrollable) firstScrollable = el;
                    }
                } catch (e) { /* ignore invalid selector */ }
            }
            if (firstScrollable) return firstScrollable;
            if (firstVisible) return firstVisible;
            if (firstExisting) return firstExisting;
        }
        return document.querySelector('main, [role="main"]') || document.body;
    };
    const isVirtualized = (container, siteKey) => {
        if (!container) return false;
        const ratio = siteKey === 'gemini' ? 1.5 : 5;
        return container.scrollHeight / Math.max(1, container.clientHeight) > ratio;
    };
    const flashTargetOverlay = (el, contextGuard) => {
        // Fixed-position OVERLAY avoids mutating host DOM (immune to React/plane re-renders).
        try {
            if (!el) return;
            const DURATION_MS = 1600;
            const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
            let accent = '#10a37f';
            try {
                const panel = document.getElementById('toc-extension');
                if (panel) {
                    accent = getComputedStyle(panel).getPropertyValue('--toc-accent').trim() || accent;
                }
            } catch (e) { /* default accent */ }
            document.querySelectorAll('.toc-nav-flash-overlay').forEach(o => o.remove());
            const overlay = document.createElement('div');
            overlay.className = 'toc-nav-flash-overlay';
            overlay.style.setProperty('--toc-nav-flash-color', accent, 'important');
            document.body.appendChild(overlay);
            const start = performance.now();
            const tick = () => {
                try {
                    if ((contextGuard && !contextGuard()) || !el.isConnected) { overlay.remove(); return; }
                    const r = el.getBoundingClientRect();
                    const vh = window.innerHeight || 900;
                    const top = Math.max(-16, r.top - 4);
                    const bottom = Math.min(vh + 16, r.bottom + 4);
                    overlay.style.left = `${r.left - 4}px`;
                    overlay.style.top = `${top}px`;
                    overlay.style.width = `${r.width + 8}px`;
                    overlay.style.height = `${Math.max(0, bottom - top)}px`;
                    const t = (performance.now() - start) / DURATION_MS;
                    overlay.style.opacity = String(reduceMotion ? 1 : Math.max(0, 1 - t));
                    if (performance.now() - start >= DURATION_MS) { overlay.remove(); return; }
                    requestAnimationFrame(tick);
                } catch (e) {
                    try { overlay.remove(); } catch (e2) { /* ignore */ }
                }
            };
            requestAnimationFrame(tick);
        } catch (e) { /* ignore */ }
    };

    // -------------------------------------------------------------------------
    // C1: Prompt Bar Scanner (ChatGPT only, conditional)
    // Fix: Handle both "Prompt N" and truncated text in aria-label
    // -------------------------------------------------------------------------
    // C1 (prompt-bar scanner) — REMOVED in v1.9.2.
    //
    // ChatGPT's 2026-10 redesign deleted its own prompt-navigation UI entirely:
    // live probes for [data-toc-item-index], `aria-label="Prompt N"` and the
    // hover popover all return 0 matches, so this scanner could never find
    // anything. C3 (API) + C6 (DOM) are the outline sources now. The module is
    // gone rather than left inert so no future update re-enables dead work.
    // -------------------------------------------------------------------------

    // -------------------------------------------------------------------------
    // C6: DOM Accumulator (All platforms, always-on)
    // -------------------------------------------------------------------------
    const C6 = (function () {
        let observer = null;
        let debounceTimer = null;
        let debouncedScanFn = null;
        let scrollDebounce = null;
        let onUpdateCallback = null;
        let siteKey = null;
        let lastUuidSet = new Set();
        let lastTextMap = new Map();

        function captureTextMap(store) {
            const m = new Map();
            try {
                for (const msg of store.getAll()) {
                    m.set(msg.id, `${msg.text || ''}\0${msg.answerText || ''}`);
                }
            } catch (e) { /* ignore */ }
            return m;
        }

        function hasTextUpgraded(prevMap, store) {
            try {
                for (const msg of store.getAll()) {
                    const prev = prevMap.get(msg.id);
                    const cur = `${msg.text || ''}\0${msg.answerText || ''}`;
                    if (prev !== undefined && prev !== cur) return true;
                }
            } catch (e) { /* ignore */ }
            return false;
        }

        function guardedFire(session, store) {
            // Session guard for observer callbacks + delayed UI rendering
            if (session && !isCurrentSession(session)) return;
            try {
                const newSet = store.getUuidSet();
                const uuidChanged = store.hasChanged(lastUuidSet);
                const textUpgraded = hasTextUpgraded(lastTextMap, store);
                if (uuidChanged || textUpgraded) {
                    lastUuidSet = newSet;
                    lastTextMap = captureTextMap(store);
                    if (onUpdateCallback) onUpdateCallback();
                }
            } catch (e) { /* ignore */ }
        }

        const scanCurrent = (site, session) => {
            if (session && !isCurrentSession(session)) return 0;
            const key = site || siteKey || 'chatgpt';
            if (key === 'chatgpt' && !canReadChatDom()) return 0;
            const store = StoreManager.getStore();
            const sel = SELECTORS[key] || SELECTORS.chatgpt;
            let found = 0;

            if (key === 'chatgpt') {
                // -----------------------------------------------------------------
                // NEW UI (LIVE-VERIFIED 2026-10-10)
                // Turns are [data-turn-key] wrappers holding a [data-user-message-bubble]
                // and/or a [data-markdown-text-style="assistant-message"] body. Message
                // IDs come from the per-unit search registry when present; otherwise the
                // turn UUID is used, which is stable across virtualization.
                // Legacy prompt bars/index mapping do not exist here.
                // -----------------------------------------------------------------
                // Scoped to the ACTIVE conversation (never document-wide) so a
                // still-mounted outgoing thread cannot leak into this store.
                const newTurns = (window.TOC.dom && window.TOC.dom.activeTurns)
                    ? window.TOC.dom.activeTurns()
                    : document.querySelectorAll(sel.turnContainerNew);
                if (newTurns.length > 0) {
                    const firstIdOf = (unit) => {
                        if (!unit) return null;
                        const raw = unit.getAttribute(sel.unitMsgIdsAttr);
                        return raw ? (raw.trim().split(/\s+/)[0] || null) : null;
                    };
                    const rekeyRecord = (oldId, newId) => {
                        if (!oldId || !newId || oldId === newId || !store.has(oldId) || store.has(newId)) return;
                        const existing = store.getById(oldId);
                        if (!existing) return;
                        store.messages.delete(oldId);
                        store.messages.set(newId, { ...existing, id: newId, messageId: newId });
                        store.order = store.order.map(x => x === oldId ? newId : x);
                        store.uuidSet.delete(oldId);
                        store.uuidSet.add(newId);
                        if (existing.promptBarIndex !== null && existing.promptBarIndex !== undefined) {
                            store.promptBarIndexMap.set(existing.promptBarIndex, newId);
                        }
                    };
                    newTurns.forEach(turn => {
                        const turnKey = turn.getAttribute(sel.turnKeyAttr);
                        if (!turnKey) return;
                        const offsetTop = turn.offsetTop;
                        const userUnit = turn.querySelector(`[${sel.unitKeyAttr}$=":user"]`);
                        const assistantUnit = turn.querySelector(`[${sel.unitKeyAttr}$=":assistant"]`);
                        const userEl = turn.querySelector(sel.userMessageNew) || userUnit;
                        const assistantEl = turn.querySelector(sel.assistantMessageNew) || assistantUnit || turn.querySelector(sel.assistantMessage);

                        if (userEl) {
                            const userMsgId = firstIdOf(userUnit);
                            const text = userEl.textContent.trim() || '[Attachment]';
                            const fallbackId = `${turnKey}:user`;
                            if (userMsgId) rekeyRecord(fallbackId, userMsgId);
                            const id = userMsgId || fallbackId;
                            if (!store.has(id)) {
                                store.add({
                                    id,
                                    role: 'user',
                                    text,
                                    isTruncated: false,
                                    promptBarIndex: null,
                                    turnId: turnKey,
                                    messageId: userMsgId,
                                    offsetTop,
                                    // DOM turn index (fallback-turn-N): always present and
                                    // an ordering signal the Navigator can trust even when
                                    // no store record resolves for a mounted turn.
                                    turnNumber: turnNumberFromEl(turn),
                                    source: 'c6',
                                });
                                found++;
                            } else {
                                const existing = store.getById(id);
                                if (existing) {
                                    // Backfill ids/geometry the first time this record is seen,
                                    // and upgrade the text whenever the DOM now holds more of
                                    // it (the record may have been added from a stub/API merge).
                                    const patch = {
                                        turnId: turnKey,
                                        messageId: userMsgId,
                                        offsetTop,
                                        turnNumber: turnNumberFromEl(turn),
                                    };
                                    if (text.length > (existing.text || '').length) patch.text = text;
                                    const geometryMissing = existing.turnNumber === null || existing.turnNumber === undefined
                                        || existing.offsetTop === null || existing.offsetTop === undefined;
                                    if (geometryMissing || patch.text !== undefined) {
                                        store.update(id, patch);
                                    }
                                }
                            }
                        }
                        if (assistantEl) {
                            const assistantMsgId = firstIdOf(assistantUnit);
                            const text = assistantEl.textContent.trim();
                            if (text) {
                                const fallbackId = `${turnKey}:assistant`;
                                if (assistantMsgId) rekeyRecord(fallbackId, assistantMsgId);
                                const id = assistantMsgId || fallbackId;
                                if (!store.has(id)) {
                                    store.add({
                                        id,
                                        role: 'assistant',
                                        text,
                                        isTruncated: false,
                                        promptBarIndex: null,
                                        turnId: turnKey,
                                        messageId: assistantMsgId,
                                        offsetTop,
                                        turnNumber: turnNumberFromEl(turn),
                                        source: 'c6',
                                    });
                                    found++;
                                } else {
                                    const existing = store.getById(id);
                                    if (existing && (text.length > (existing.text || '').length || (existing.source === 'c6' && text !== existing.text))) {
                                        store.update(id, { text, offsetTop, turnId: turnKey, messageId: assistantMsgId });
                                    }
                                }
                            }
                        }
                    });
                    if (found > 0) console.log(`[TOC C6] (new UI) Scanned ${found} new messages, total: ${store.size()}`);
                    return found;
                }

                // -----------------------------------------------------------------
                // LEGACY UI
                // -----------------------------------------------------------------
                // ChatGPT: use turn containers with data-testid
                const turns = document.querySelectorAll(sel.turnContainer);
                turns.forEach(turn => {
                    const turnId = turn.getAttribute(sel.turnIdAttr) || turn.getAttribute('data-testid');
                    const turnNum = turn.getAttribute('data-testid')?.match(/(\d+)/)?.[1];
                    const userEl = turn.querySelector(sel.userMessage);
                    const assistantEl = turn.querySelector(sel.assistantMessage);
                    const userMsgId = userEl?.getAttribute(sel.messageIdAttr);
                    const assistantMsgId = assistantEl?.getAttribute(sel.messageIdAttr);

                    if (userEl) {
                        const text = userEl.textContent.trim() || '[Attachment]';
                        const id = userMsgId || turnId || `turn-${turnNum}-user`;
                        // Fix: Use turnNum to compute promptBarIndex for correct matching
                        // ChatGPT: user turns are odd numbers 1,3,5... -> idx (n-1)/2
                        let matchedC1 = null;
                        let targetIdx = null;
                        if (turnNum) {
                            const n = parseInt(turnNum, 10);
                            // Check if this is a user turn (odd) and compute idx
                            const turnRole = turn.getAttribute('data-turn');
                            if (turnRole === 'user' && n % 2 === 1) {
                                targetIdx = (n - 1) / 2;
                            } else if (!turnRole && n % 2 === 1) {
                                // Fallback: assume odd is user
                                targetIdx = (n - 1) / 2;
                            }
                            if (targetIdx !== null && targetIdx >= 0 && targetIdx < 100) {
                                const candidate = store.getByPromptBarIndex(targetIdx);
                                if (candidate && candidate.id.startsWith('c1-') && candidate.text.startsWith('Prompt ')) {
                                    matchedC1 = candidate;
                                } else if (candidate && candidate.text && candidate.text.slice(0, 30).toLowerCase() === text.slice(0, 30).toLowerCase()) {
                                    // Already upgraded but same text, update
                                    matchedC1 = candidate;
                                }
                            }
                        }
                        // Fallback: if no turnNum mapping, try text prefix or first un-upgraded
                        if (!matchedC1) {
                            const textPrefix = text.slice(0, 30).toLowerCase();
                            let alreadyExists = false;
                            for (const m of store.getAll()) {
                                if (m.role === 'user' && m.text && !m.text.startsWith('Prompt ') && m.text.slice(0, 30).toLowerCase() === textPrefix) {
                                    alreadyExists = true;
                                    break;
                                }
                            }
                            if (!alreadyExists) {
                                for (const m of store.getAll()) {
                                    if (m.promptBarIndex !== null && m.id.startsWith('c1-') && m.text && m.text.startsWith('Prompt ')) {
                                        matchedC1 = m;
                                        break;
                                    }
                                }
                            }
                        }
                        if (matchedC1) {
                            const oldId = matchedC1.id;
                            const oldIdx = matchedC1.promptBarIndex;
                            store.update(oldId, {
                                text,
                                isTruncated: false,
                                turnId,
                                messageId: userMsgId,
                                offsetTop: turn.offsetTop,
                                turnNumber: turnNum ? parseInt(turnNum, 10) : null,
                                source: 'c6',
                            });
                            if (id !== oldId && userMsgId) {
                                const updated = store.getById(oldId);
                                if (updated) {
                                    store.messages.delete(oldId);
                                    store.messages.set(id, { ...updated, id });
                                    store.order = store.order.map(x => x === oldId ? id : x);
                                    store.uuidSet.delete(oldId);
                                    store.uuidSet.add(id);
                                    if (oldIdx !== null) {
                                        store.promptBarIndexMap.set(oldIdx, id);
                                    }
                                }
                            }
                            found++;
                        } else if (!store.has(id)) {
                            const textPrefix = text.slice(0, 30).toLowerCase();
                            let isDuplicate = false;
                            for (const m of store.getAll()) {
                                if (m.role === 'user' && m.text && !m.text.startsWith('Prompt ') && m.text.slice(0, 30).toLowerCase() === textPrefix && textPrefix.length > 10) {
                                    isDuplicate = true;
                                    break;
                                }
                            }
                            if (!isDuplicate) {
                                store.add({
                                    id,
                                    role: 'user',
                                    text,
                                    isTruncated: false,
                                    // Persist computed targetIdx so bar navigation + index map work.
                                    promptBarIndex: (targetIdx !== null && targetIdx !== undefined) ? targetIdx : null,
                                    turnId,
                                    messageId: userMsgId,
                                    offsetTop: turn.offsetTop,
                                    turnNumber: turnNum ? parseInt(turnNum, 10) : null,
                                    source: 'c6',
                                });
                                found++;
                            }
                        } else {
                            const existing = store.getById(id);
                            // Always update turnNumber if missing or different
                            const newTurnNum = turnNum ? parseInt(turnNum, 10) : null;
                            // Self-heal records poisoned by earlier scans (null promptBarIndex,
                            // stale tiny offsetTop captured during scroll-to-top recycling).
                            const needsBarIdx = existing && (existing.promptBarIndex === null || existing.promptBarIndex === undefined) && targetIdx !== null && targetIdx !== undefined;
                            const existingTop = existing ? existing.offsetTop : null;
                            const observedTop = turn.offsetTop;
                            const needsTopFix = existing && typeof observedTop === 'number' && observedTop > 200 && (existingTop === null || existingTop === undefined || (typeof existingTop === 'number' && existingTop < 200));
                            if (existing && (existing.turnNumber === null || existing.turnNumber === undefined) && newTurnNum !== null) {
                                const updates = { turnNumber: newTurnNum, offsetTop: turn.offsetTop };
                                if (needsBarIdx) updates.promptBarIndex = targetIdx;
                                store.update(id, updates);
                                if (needsBarIdx) {
                                    try { store.promptBarIndexMap.set(targetIdx, id); } catch (e) { /* ignore */ }
                                }
                            } else if (existing && existing.text !== text && text.length > existing.text.length) {
                                const updates = { text, offsetTop: turn.offsetTop, turnNumber: newTurnNum };
                                if (needsBarIdx) updates.promptBarIndex = targetIdx;
                                store.update(id, updates);
                                if (needsBarIdx) {
                                    try { store.promptBarIndexMap.set(targetIdx, id); } catch (e) { /* ignore */ }
                                }
                            } else if (existing && newTurnNum !== null && existing.turnNumber !== newTurnNum) {
                                store.update(id, { turnNumber: newTurnNum });
                            } else if (existing && (needsBarIdx || needsTopFix)) {
                                const updates = {};
                                if (needsBarIdx) updates.promptBarIndex = targetIdx;
                                if (needsTopFix) updates.offsetTop = observedTop;
                                store.update(id, updates);
                                if (needsBarIdx) {
                                    try { store.promptBarIndexMap.set(targetIdx, id); } catch (e) { /* ignore */ }
                                }
                            }
                        }
                    }
                    if (assistantEl) {
                        const text = assistantEl.textContent.trim();
                        if (!text) return;
                        const id = assistantMsgId || `${turnId}-assistant` || `turn-${turnNum}-assistant`;
                        if (!store.has(id)) {
                            store.add({
                                id,
                                role: 'assistant',
                                text,
                                isTruncated: false,
                                promptBarIndex: null,
                                turnId,
                                messageId: assistantMsgId,
                                offsetTop: turn.offsetTop,
                                turnNumber: turnNum ? parseInt(turnNum, 10) : null,
                                source: 'c6',
                            });
                            found++;
                        } else {
                            const existing = store.getById(id);
                            const newTurnNum2 = turnNum ? parseInt(turnNum, 10) : null;
                            if (existing && (text.length > existing.text.length || (existing.source === 'c6' && text !== existing.text))) {
                                store.update(id, { text, offsetTop: turn.offsetTop, turnNumber: newTurnNum2 });
                            } else if (existing && (existing.turnNumber === null || existing.turnNumber === undefined) && newTurnNum2 !== null) {
                                store.update(id, { turnNumber: newTurnNum2 });
                            }
                        }
                    }
                });
                // Also handle case where turns are not in containers (fallback)
                if (turns.length === 0) {
                    const userMsgs = document.querySelectorAll(sel.userMessage);
                    userMsgs.forEach((el, idx) => {
                        const msgId = el.getAttribute(sel.messageIdAttr) || `user-${idx}`;
                        if (!store.has(msgId)) {
                            const text = el.textContent.trim() || '[Attachment]';
                            store.add({
                                id: msgId,
                                role: 'user',
                                text,
                                isTruncated: false,
                                promptBarIndex: null,
                                turnId: null,
                                messageId: msgId,
                                offsetTop: el.offsetTop,
                                source: 'c6',
                            });
                            found++;
                        }
                    });
                }
            } else if (key === 'gemini' && window.TOC.dom && typeof window.TOC.dom.extractGeminiQueries === 'function') {
                const geminiItems = window.TOC.dom.extractGeminiQueries();
                const textCounts = new Map();
                let dirtiedSort = false;
                for (const q of geminiItems) {
                    let uid;
                    if (q.turnId) {
                        uid = `msg-gemini-${q.turnId}`;
                    } else {
                        const slug = (q.text || '').slice(0, 28).replace(/\W/g, '');
                        const occ = (textCounts.get(slug) || 0) + 1;
                        textCounts.set(slug, occ);
                        uid = `msg-gemini-${slug}-${occ}`;
                    }
                    if (!store.has(uid)) {
                        store.add({
                            id: uid,
                            role: 'user',
                            text: q.text,
                            isTruncated: false,
                            promptBarIndex: null,
                            turnId: q.turnId || null,
                            messageId: uid,
                            offsetTop: q.offsetTop,
                            answerText: q.answer || '',
                            source: 'c6',
                        });
                        found++;
                    } else {
                        const existing = store.getById(uid);
                        if (existing) {
                            const patch = {};
                            if (q.text && q.text !== '[Attachment]' && q.text !== existing.text) {
                                if (!existing.text || existing.text === '[Attachment]' || q.text.length >= existing.text.length) {
                                    patch.text = q.text;
                                }
                            }
                            if (q.answer && q.answer !== existing.answerText) {
                                if (!existing.answerText || q.answer.length >= existing.answerText.length) {
                                    patch.answerText = q.answer;
                                }
                            }
                            if (typeof q.offsetTop === 'number' && !isNaN(q.offsetTop) && existing.offsetTop !== q.offsetTop) {
                                patch.offsetTop = q.offsetTop;
                                dirtiedSort = true;
                            }
                            if (Object.keys(patch).length > 0) store.update(uid, patch);
                        }
                    }
                }
                if (dirtiedSort) store.sort();
            } else {
                // Other platforms: generic scan
                const userMsgs = document.querySelectorAll(sel.userMessage);
                userMsgs.forEach((el, idx) => {
                    const text = el.textContent.trim() || '[Attachment]';
                    // Use text hash as id for dedup
                    const id = el.getAttribute('data-message-id') || el.getAttribute('data-testid') || `msg-${key}-${idx}-${text.slice(0, 20).replace(/\W/g, '')}`;
                    if (!store.has(id)) {
                        store.add({
                            id,
                            role: 'user',
                            text,
                            isTruncated: false,
                            promptBarIndex: null,
                            turnId: null,
                            messageId: id,
                            offsetTop: el.offsetTop,
                            source: 'c6',
                        });
                        found++;
                    }
                });
                // Try assistant
                if (sel.assistantMessage) {
                    const assistantMsgs = document.querySelectorAll(sel.assistantMessage);
                    assistantMsgs.forEach((el, idx) => {
                        const text = el.textContent.trim();
                        if (!text) return;
                        const id = el.getAttribute('data-message-id') || `assistant-${key}-${idx}`;
                        if (!store.has(id)) {
                            store.add({
                                id,
                                role: 'assistant',
                                text,
                                isTruncated: false,
                                promptBarIndex: null,
                                turnId: null,
                                messageId: id,
                                offsetTop: el.offsetTop,
                                source: 'c6',
                            });
                            found++;
                        }
                    });
                }
            }
            if (found > 0) console.log(`[TOC C6] Scanned ${found} new messages, total: ${store.size()}`);
            return found;
        };

        const start = (site, onUpdate, session = captureSession()) => {
            siteKey = site || 'chatgpt';
            if (!isCurrentSession(session) || (siteKey === 'chatgpt' && !canReadChatDom())) return;
            onUpdateCallback = onUpdate;
            const store = StoreManager.getStore();
            lastUuidSet = store.getUuidSet();
            lastTextMap = captureTextMap(store);

            // Initial scan (session-guarded)
            if (isCurrentSession(session)) {
                scanCurrent(siteKey, session);
                // Refresh fingerprint after initial scan so upgrades are detected next time
                try {
                    lastUuidSet = store.getUuidSet();
                    lastTextMap = captureTextMap(store);
                } catch (e) { /* ignore */ }
            }
            if (onUpdateCallback && isCurrentSession(session)) {
                try { onUpdateCallback(); } catch (e) { /* ignore */ }
            }

            // Find scroll container (LIVE: div[class*="scrollbar-gutter"] for ChatGPT)
            const container = findScrollContainer(siteKey);
            if (!container) {
                console.warn('[TOC C6] No scroll container found, observing body');
            }
            const target = container || document.body;
            console.log(`[TOC C6] Observing ${target.tagName}.${target.className.slice(0, 60)} for ${siteKey}`);

            // Disconnect old observer (Trap 16)
            if (observer) {
                observer.disconnect();
                observer = null;
            }
            if (debounceTimer) clearTimeout(debounceTimer);

            const debouncedScan = debounce(() => {
                RIC(() => {
                    if (!isCurrentSession(session)) return;
                    scanCurrent(site, session);
                    guardedFire(session, store);
                });
            }, 200);
            debouncedScanFn = debouncedScan;

            observer = new MutationObserver(debouncedScan);
            observer.observe(target, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-is-intersecting', 'aria-hidden'] });

            // Also observe scroll to catch virtualization that doesn't trigger childList
            let lastScrollTop = target ? target.scrollTop : 0;
            const scrollHandler = () => {
                const currentTop = target ? target.scrollTop : 0;
                if (Math.abs(currentTop - lastScrollTop) < 150) return;
                lastScrollTop = currentTop;
                clearTimeout(scrollDebounce);
                scrollDebounce = setTimeout(() => {
                    RIC(() => {
                        if (!isCurrentSession(session)) return;
                        scanCurrent(site, session);
                        guardedFire(session, store);
                    });
                }, 500);
            };
            if (target && target !== document.body) {
                target.addEventListener('scroll', scrollHandler, { passive: true });
                observer._scrollHandler = scrollHandler;
                observer._scrollTarget = target;
            }

            // If we fell back to body or an unscrollable wrapper, retry re-targeting across slow SPA boots
            let observedTarget = target;
            if (observedTarget === document.body || observedTarget.scrollHeight <= observedTarget.clientHeight + 20) {
                const tryRetarget = () => {
                    if (!isCurrentSession(session)) return;
                    if (!observer) return;
                    const actual = findScrollContainer(siteKey);
                    const betterScrollable = actual && actual !== observedTarget && actual !== document.body
                        && (actual.scrollHeight > actual.clientHeight + 20 || observedTarget === document.body);
                    if (betterScrollable) {
                        console.log('[TOC C6] Re-targeting observer to', (actual.className || actual.tagName || '').slice(0, 60));
                        observer.disconnect();
                        if (observer._scrollTarget) observer._scrollTarget.removeEventListener('scroll', observer._scrollHandler);
                        observer.observe(actual, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-is-intersecting', 'aria-hidden'] });
                        actual.addEventListener('scroll', scrollHandler, { passive: true });
                        observer._scrollHandler = scrollHandler;
                        observer._scrollTarget = actual;
                        observedTarget = actual;
                        scanCurrent(siteKey, session);
                        guardedFire(session, store);
                    }
                };
                for (const delay of [1000, 2500, 5000]) {
                    setTimeout(tryRetarget, delay);
                }
            }
        };

        const stop = () => {
            if (observer) {
                if (observer._scrollTarget && observer._scrollHandler) {
                    observer._scrollTarget.removeEventListener('scroll', observer._scrollHandler);
                }
                observer.disconnect();
                observer = null;
            }
            if (debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = null;
            }
            // Cancel pending C6 debounce + scroll callbacks so stale work can't
            // fire into the next chat's store after SPA navigation.
            try {
                if (debouncedScanFn && typeof debouncedScanFn.cancel === 'function') debouncedScanFn.cancel();
            } catch (e) { /* ignore */ }
            debouncedScanFn = null;
            try {
                if (scrollDebounce) clearTimeout(scrollDebounce);
            } catch (e) { /* ignore */ }
            scrollDebounce = null;
            onUpdateCallback = null;
            lastUuidSet.clear();
            lastTextMap.clear();
            console.log('[TOC C6] Observer stopped');
        };

        return { scanCurrent, start, stop, getObserver: () => observer };
    })();

    // -------------------------------------------------------------------------
    // Window helpers (v1.9.2) — shared by the C7 scan and the virtual-jump engine.
    // `turnNumberFromEl` / `windowSignature` are defined with the jump engine
    // below; these helpers are only invoked at runtime, long after evaluation.
    // -------------------------------------------------------------------------
    // rAF with timeout fallback: rAF never fires in hidden tabs, which wedged
    // isScanning=true forever once the 30s backstop was removed. Module-scope so
    // C7 AND the window helpers below can use it.
    const nextFrame = () => new Promise((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        try {
            requestAnimationFrame(() => requestAnimationFrame(done));
        } catch (e) { done(); }
        setTimeout(done, 500);
    });

    /** Min/max turn number mounted in the ACTIVE thread; null when unavailable. */
    const mountedTurnRange = () => {
        const turns = (window.TOC.dom && window.TOC.dom.activeTurns) ? window.TOC.dom.activeTurns() : [];
        let min = null;
        let max = null;
        for (const t of turns) {
            const n = turnNumberFromEl(t);
            if (n === null) continue;
            if (min === null || n < min) min = n;
            if (max === null || n > max) max = n;
        }
        return (min === null) ? null : { min, max };
    };

    /** Resolve as soon as the mounted window changes (or after timeoutMs). */
    const waitForWindowChange = async (prevSig, timeoutMs) => {
        // No window signal (legacy UI or a non-ChatGPT platform): fall back to the
        // previous short rAF + sleep so other sites keep their original timing.
        if (!prevSig) {
            await nextFrame();
            await nextFrame();
            await new Promise(r => setTimeout(r, 50));
            return false;
        }
        const deadline = performance.now() + (timeoutMs || 260);
        while (performance.now() < deadline) {
            await nextFrame();
            if (windowSignature() !== prevSig) return true;
            await new Promise(r => setTimeout(r, 20));
        }
        return false;
    };

    // -------------------------------------------------------------------------
    // C7: Scroll Scanner (All platforms, replaces Refresh)
    // -------------------------------------------------------------------------
    // Drop C1 placeholder stubs ("Prompt N") that a full C7 scroll never
    // upgraded to real text (deleted/regenerated turns), then rebuild the
    // store authoritatively via replaceAll. Only placeholders are pruned —
    // real uuids missed by virtualization gaps are kept and corrected by C3.
    function pruneStalePlaceholders(store) {
        try {
            if (!store || typeof store.getAll !== 'function') return 0;
            const all = store.getAll();
            const stale = all.filter((m) =>
                m && typeof m.id === 'string' && m.id.indexOf('c1-') === 0 &&
                typeof m.text === 'string' && m.text.indexOf('Prompt ') === 0
            );
            if (stale.length === 0) return 0;
            const staleIds = new Set(stale.map((m) => m.id));
            const kept = all.filter((m) => !staleIds.has(m.id));
            store.replaceAll(kept);
            console.log(`[TOC C7] Pruned ${stale.length} stale placeholders`);
            return stale.length;
        } catch (e) {
            return 0;
        }
    }

    const C7 = (function () {
        let isScanning = false;
        let isPaused = false;
        let scanAbort = false;
        let scanGen = 0; // generation token: stale/hung scans exit when superseded
        let scanStartWall = 0;
        let ceilingTimer = null;
        const STALL_TIMEOUT_MS = 25000;
        const MAX_SCAN_TIME_MS = 300000;

        // nextFrame() is defined at module scope (shared with the window helpers).

        const scan = async (site, onProgress, onComplete, session) => {
            if (isScanning) {
                console.log('[TOC C7] Already scanning, ignoring');
                return;
            }
            const myGen = ++scanGen;
            const scanSession = session || captureSession();
            isScanning = true;
            isPaused = false;
            scanAbort = false;
            // Activity watchdog: abort only if no scroll movement AND no new
            // messages for STALL_TIMEOUT_MS. Frozen while tab hidden (isPaused).
            // Absolute ceiling MAX_SCAN_TIME_MS (5min) as final safety net.
            let lastScrollPosition = -1;
            let lastProgressTime = performance.now();
            scanStartWall = performance.now();
            const touchProgress = (scrollPos, addedCount) => {
                if (scrollPos !== lastScrollPosition || (addedCount && addedCount > 0)) {
                    lastScrollPosition = scrollPos;
                    lastProgressTime = performance.now();
                }
            };
            // Ceiling timer: guarantees isScanning is released even if the scan
            // promise wedges (hidden tab, throttled timers, hung rAF).
            if (ceilingTimer) clearTimeout(ceilingTimer);
            ceilingTimer = setTimeout(() => {
                if (scanGen === myGen && isScanning) {
                    console.warn('[TOC C7] Max scan time 5min reached (ceiling)');
                    scanAbort = true;
                    isScanning = false;
                    isPaused = false;
                }
            }, MAX_SCAN_TIME_MS);
            const siteKey = site || 'chatgpt';
            const store = StoreManager.getStore();
            const container = findScrollContainer(siteKey);
            if (!container) {
                console.warn('[TOC C7] No scroll container');
                isScanning = false;
                if (onComplete) onComplete(0);
                return;
            }

            if (modeState === 'unresolved') {
                await ensureModeResolved();
                if (scanGen !== myGen || scanAbort || !isCurrentSession(scanSession)) {
                    if (ceilingTimer && scanGen === myGen) { clearTimeout(ceilingTimer); ceilingTimer = null; }
                    if (scanGen === myGen) { isScanning = false; isPaused = false; scanAbort = false; }
                    return;
                }
            }
            if (modeState === 'dom-only') {
                const added = C6.scanCurrent(siteKey, scanSession);
                if (ceilingTimer && scanGen === myGen) { clearTimeout(ceilingTimer); ceilingTimer = null; }
                if (scanGen === myGen && isCurrentSession(scanSession)) {
                    isScanning = false;
                    isPaused = false;
                    scanAbort = false;
                    if (onComplete) onComplete(added, { domOnly: true });
                }
                return;
            }

            const gemSel = SELECTORS.gemini || {};
            const S = window.TOC.scroll;
            let totalFound = 0;
            const startTime = performance.now();
            let savedTop = 0;
            try { savedTop = S ? S.getLogical(container) : container.scrollTop; } catch (e) { /* ignore */ }
            if (siteKey === 'gemini') {
                const turnSel = gemSel.turnContainer || '.conversation-container, .conversation-turn';
                const userSel = gemSel.userMessage || "[data-test-id='user-query'], [data-testid='user-query'], user-query, .user-message, .query";
                const countOuterUsers = () => {
                    const raw = Array.from(document.querySelectorAll(userSel));
                    if (raw.length <= 1) return raw.length;
                    return raw.filter((el) => !raw.some((other) => other !== el && other.contains(el))).length;
                };
                const countTurns = () => {
                    const legacy = document.querySelectorAll(turnSel).length;
                    if (legacy > 0) return legacy;
                    return countOuterUsers();
                };

                // Save a turn-wrapper anchor so prepended 10-turn batches shifting scrollTop restore accurately
                let savedTurnEl = null;
                try {
                    const cr = container.getBoundingClientRect();
                    const midY = cr.top + cr.height / 2;
                    const allUsers = Array.from(document.querySelectorAll(userSel));
                    let bestDist = Infinity;
                    for (const u of allUsers) {
                        const r = u.getBoundingClientRect();
                        const d = Math.abs((r.top + r.height / 2) - midY);
                        if (d < bestDist) { bestDist = d; savedTurnEl = u; }
                    }
                } catch (e) { /* ignore */ }

                const handleVisibilityGem = () => {
                    if (document.hidden && isScanning) {
                        isPaused = true;
                        if (onProgress) onProgress({ paused: true });
                    } else if (!document.hidden && isPaused) {
                        isPaused = false;
                        if (onProgress) onProgress({ paused: false });
                    }
                };
                document.addEventListener('visibilitychange', handleVisibilityGem);

                try {
                    totalFound += C6.scanCurrent(siteKey, scanSession);
                    if (onProgress) onProgress({ step: 0, total: 40, found: store.getUserMessages().length, scrollTop: 0 });

                    const maxBatches = 40;
                    let prevContainers = countTurns();

                    for (let batch = 0; batch < maxBatches; batch++) {
                        if (scanAbort || scanGen !== myGen) break;
                        if (scanSession && !isCurrentSession(scanSession)) break;
                        while (isPaused && !scanAbort && scanGen === myGen) {
                            await new Promise(r => setTimeout(r, 500));
                        }
                        if (scanAbort || scanGen !== myGen) break;

                        // Pulse away from 0 then back to 0 so <infinite-scroller> always sees a threshold crossing
                        container.scrollTo({ top: 80, behavior: 'instant' });
                        await nextFrame();
                        container.scrollTo({ top: 0, behavior: 'instant' });
                        const roundDeadline = performance.now() + 3500;
                        let batchArrived = false;

                        while (!scanAbort && scanGen === myGen && performance.now() < roundDeadline) {
                            await nextFrame();
                            await new Promise(r => setTimeout(r, 90));
                            if (scanAbort || scanGen !== myGen) break;
                            if (scanSession && !isCurrentSession(scanSession)) break;

                            // Count newly-mounted turn batches rather than content-visibility height expansion
                            const curContainers = countTurns();
                            if (curContainers > prevContainers) {
                                await new Promise(r => setTimeout(r, 150));
                                batchArrived = true;
                                break;
                            }
                        }

                        const batchAdded = C6.scanCurrent(siteKey, scanSession);
                        totalFound += batchAdded;
                        const liveCount = Math.max(store.getUserMessages().length, countOuterUsers());
                        if (onProgress) {
                            onProgress({
                                step: batch + 1,
                                total: maxBatches,
                                found: liveCount,
                                scrollTop: 0,
                                batchArrived,
                            });
                        }

                        prevContainers = countTurns();
                        if (!batchArrived) break;
                    }

                    if (scanGen === myGen && !scanAbort && (!scanSession || isCurrentSession(scanSession))) {
                        store.sort();
                        store.isFullyScanned = true;
                    }
                } finally {
                    document.removeEventListener('visibilitychange', handleVisibilityGem);
                    if (scanGen === myGen && !scanAbort && (!scanSession || isCurrentSession(scanSession))) {
                        try {
                            if (savedTurnEl && savedTurnEl.isConnected) {
                                savedTurnEl.scrollIntoView({ behavior: 'instant', block: 'center' });
                            } else {
                                container.scrollTo({ top: savedTop, behavior: 'instant' });
                            }
                        } catch (e) { /* ignore */ }
                    }
                    await nextFrame();
                    if (scanGen === myGen && (!scanSession || isCurrentSession(scanSession))) {
                        if (ceilingTimer) { clearTimeout(ceilingTimer); ceilingTimer = null; }
                        isScanning = false;
                        isPaused = false;
                        scanAbort = false;
                        if (onComplete) onComplete(totalFound);
                    }
                }
                return;
            }

            const virtualized = isVirtualized(container, siteKey);
            console.log(`[TOC C7] Starting scan for ${siteKey}, virtualized: ${virtualized}, height: ${container.scrollHeight}, viewport: ${container.clientHeight}`);

            // UUID-anchor save (Trap 8)
            let savedAnchorId = null;
            let savedAnchorIndex = null;
            try {
                const viewportCenter = savedTop + container.clientHeight / 2;
                const turnSel = document.querySelector(SELECTORS.chatgpt.turnContainerNew)
                    ? SELECTORS.chatgpt.turnContainerNew
                    : SELECTORS.chatgpt.turnContainer;
                // New UI: scope to the active conversation's turns (never document-wide)
                const turns = (turnSel === SELECTORS.chatgpt.turnContainerNew && window.TOC.dom && window.TOC.dom.activeTurns)
                    ? window.TOC.dom.activeTurns()
                    : document.querySelectorAll(turnSel);
                let closest = null;
                let closestDist = Infinity;
                turns.forEach(turn => {
                    const center = turn.offsetTop + turn.offsetHeight / 2;
                    const dist = Math.abs(center - viewportCenter);
                    if (dist < closestDist) {
                        closestDist = dist;
                        closest = turn;
                    }
                });
                if (closest) {
                    savedAnchorId = closest.getAttribute(SELECTORS.chatgpt.turnKeyAttr)
                        || closest.getAttribute(SELECTORS.chatgpt.turnIdAttr)
                        || closest.getAttribute('data-testid');
                    const idxAttr = closest.getAttribute('data-testid')?.match(/(\d+)/)?.[1];
                    if (idxAttr) savedAnchorIndex = parseInt(idxAttr, 10) - 1;
                    console.log(`[TOC C7] Saved anchor: ${savedAnchorId} at index ${savedAnchorIndex}`);
                }
            } catch (e) { console.debug('[TOC C7] Anchor save failed', e); }

            const seenIds = new Set(store.getUuidSet());

            // Small chat path: single capture, no scroll (instant)
            if (!virtualized) {
                console.log('[TOC C7] Small chat — single capture, no scroll');
                const added = C6.scanCurrent(siteKey, scanSession);
                totalFound += added;
                if (scanSession && !isCurrentSession(scanSession)) return;
                if (onProgress) onProgress({ step: 0, total: 1, found: totalFound, isSmall: true });
                // Restore anchor (no scroll needed, but ensure visible)
                if (savedAnchorId) {
                    const el = document.querySelector(`[data-turn-key="${savedAnchorId}"]`)
                        || document.querySelector(`[data-turn-id="${savedAnchorId}"]`);
                    if (el && S) S.scrollByElement(container, el, 'center');
                    else if (el) el.scrollIntoView({ behavior: 'instant', block: 'center' });
                }
                isScanning = false;
                isPaused = false;
                scanAbort = false;
                // Full C7 completion: prune stale placeholders from the in-memory index.
                // Stale real-uuid deletions are corrected by the next full C3 refresh.
                try {
                    if (scanGen === myGen && !scanAbort && (!scanSession || isCurrentSession(scanSession))) {
                        pruneStalePlaceholders(store);
                    }
                } catch (e) { /* never break TOC */ }
                if (scanGen === myGen && (!scanSession || isCurrentSession(scanSession))) {
                    if (onComplete) onComplete(totalFound);
                }
                console.log(`[TOC C7] Small chat scan done in ${(performance.now() - startTime).toFixed(0)}ms, found ${totalFound}`);
                return;
            }

            // Large chat path: incremental scroll
            // v1.9.2: adaptive step — starts at 0.85 viewport, grows while the mounted
            // windows overlap, and backs off (rewind + rescan) the moment a coverage
            // gap appears. Falls back to a fixed step when turn numbers are unknown.
            let stepRatio = 0.85;
            const MIN_STEP_RATIO = 0.5;
            const MAX_STEP_RATIO = 1.5;
            let stepGapUndos = 0;
            let lastMaxTurn = null;
            const maxSteps = 500;
            let staleCount = 0;
            const MAX_STALE = 15;
            let prevHeight = container.scrollHeight;
            let steps = 0;
            let noNewCount = 0;

            // Visibility handling (Trap 17)
            const handleVisibility = () => {
                if (document.hidden && isScanning) {
                    isPaused = true;
                    console.log('[TOC C7] Paused — tab hidden');
                    if (onProgress) onProgress({ paused: true });
                } else if (!document.hidden && isPaused) {
                    isPaused = false;
                    console.log('[TOC C7] Resumed — tab visible');
                    if (onProgress) onProgress({ paused: false });
                }
            };
            document.addEventListener('visibilitychange', handleVisibility);

            try {
                // Scroll to top (oldest) — logical 0, not native 0 (new UI is
                // column-reverse where native 0 is the NEWEST message).
                if (S) S.setLogical(container, 0);
                else container.scrollTo({ top: 0, behavior: 'instant' });
                await nextFrame();
                await nextFrame();
                await new Promise(r => setTimeout(r, 300));
                if (scanGen !== myGen || scanAbort) return;
                if (scanSession && !isCurrentSession(scanSession)) return;

                // Materialize the lazy-loaded oldest pages first (2026-11-09):
                // ChatGPT fetches older messages in ~10-turn pages only while
                // the viewport dwells at the oldest boundary, so a plain 300 ms
                // wait starts the scan above a wall of unmaterialized spacer
                // (a 265-node chat had its oldest ~190 nodes unmounted). Pin,
                // wait for prepends, re-pin, capture as pages arrive.
                //
                // FAST EXIT (v1.9.3): when C3 already stamped positions, the
                // earliest mounted apiIndex tells us whether older pages can
                // exist at all. `<= 1` ⇒ the true oldest message is mounted ⇒
                // skip the dwell entirely — small/medium chats must not pay a
                // ~5 s idle tax per scan.
                const earliestMountedIndex = () => {
                    try {
                        const positions = mountedRecords(store)
                            .map(r => (typeof r.domPosition === 'number') ? r.domPosition
                                : (r.rec && typeof r.rec.apiIndex === 'number') ? r.rec.apiIndex : null)
                            .filter(v => v !== null && v !== undefined);
                        return positions.length ? Math.min(...positions) : null;
                    } catch (e) { return null; }
                };
                const materializeAtOldest = async (maxHoldMs) => {
                    const deadline = performance.now() + (maxHoldMs || 45000);
                    let idleRounds = 0;
                    while (!scanAbort && scanGen === myGen && performance.now() < deadline) {
                        if (scanAbort || scanGen !== myGen) return;
                        const earliest = earliestMountedIndex();
                        if (earliest !== null && earliest <= 1) break; // true top already mounted
                        if (S) S.setLogical(container, 0);
                        else container.scrollTo({ top: 0, behavior: 'instant' });
                        const h0 = container.scrollHeight;
                        const sig0 = windowSignature();
                        const roundDeadline = performance.now() + JUMP.holdPageMs;
                        let grew = false;
                        while (!scanAbort && scanGen === myGen && performance.now() < roundDeadline) {
                            await nextFrame();
                            await new Promise(r => setTimeout(r, 100));
                            if (scanAbort || scanGen !== myGen) return;
                            if (container.scrollHeight !== h0 || windowSignature() !== sig0) grew = true;
                        }
                        const pageAdded = C6.scanCurrent(siteKey, scanSession);
                        totalFound += pageAdded;
                        if (onProgress) onProgress({ step: steps, total: maxSteps, found: store.getUserMessages().length, scrollTop: 0 });
                        if (!grew) {
                            idleRounds++;
                            if (idleRounds >= 2) break; // boundary refuses to move
                        } else {
                            idleRounds = 0;
                        }
                    }
                };
                await materializeAtOldest(45000);
                if (scanGen !== myGen || scanAbort) return;
                if (scanSession && !isCurrentSession(scanSession)) return;
                let added = C6.scanCurrent(siteKey, scanSession);
                totalFound += added;
                if (onProgress) onProgress({ step: 0, total: maxSteps, found: store.getUserMessages().length });

                // Incremental scroll
                for (let i = 0; i < maxSteps; i++) {
                    if (scanAbort || scanGen !== myGen) break;
                    if (scanSession && !isCurrentSession(scanSession)) break;
                    // Pause if hidden
                    while (isPaused && !scanAbort && scanGen === myGen) {
                        await new Promise(r => setTimeout(r, 500));
                    }
                    if (scanAbort || scanGen !== myGen) break;

                    const beforeTop = container.scrollTop;
                    const beforeHeight = container.scrollHeight;
                    const beforeCount = store.size();

                    const scrollStep = Math.floor(container.clientHeight * stepRatio);
                    const sigBefore = windowSignature();
                    S.setLogical(container, S.getLogical(container) + scrollStep);
                    // Event-driven wait: proceed as soon as the virtualizer swaps the
                    // mounted window (typically 1–3 frames) instead of a fixed sleep.
                    await waitForWindowChange(sigBefore, 260);
                    if (scanGen !== myGen || scanAbort) break;
                    if (scanSession && !isCurrentSession(scanSession)) break;

                    const afterTop = container.scrollTop;
                    const afterHeight = container.scrollHeight;
                    added = C6.scanCurrent(siteKey, scanSession);
                    totalFound += added;
                    steps++;
                    touchProgress(afterTop, added);

                    // Fix: Progress counts user only, not total (avoid 484 double count)
                    const userFound = store.getUserMessages().length;
                    if (onProgress) onProgress({ step: steps, total: maxSteps, found: userFound, scrollTop: afterTop });

                    // Coverage validation (v1.9.2): consecutive windows must overlap.
                    // When a gap is detected, rewind one step, shrink the step and let
                    // the next iteration rescan that span. Bounded by stepGapUndos.
                    const range = mountedTurnRange();
                    if (range) {
                        if (lastMaxTurn !== null && range.min > lastMaxTurn && stepGapUndos < 6) {
                            console.log(`[TOC C7] Coverage gap (min ${range.min} > last max ${lastMaxTurn}) — rewinding`);
                            S.setLogical(container, S.getLogical(container) - scrollStep);
                            stepRatio = Math.max(MIN_STEP_RATIO, stepRatio * 0.6);
                            stepGapUndos++;
                            lastMaxTurn = null; // re-establish after the rescan
                            continue;
                        }
                        if (lastMaxTurn !== null) {
                            stepRatio = Math.min(MAX_STEP_RATIO, stepRatio * 1.08);
                        }
                        lastMaxTurn = range.max;
                    }

                    // Stall watchdog: abort only if neither scroll position nor store
                    // advanced for STALL_TIMEOUT_MS. Frozen while tab hidden.
                    if (!isPaused && performance.now() - lastProgressTime > STALL_TIMEOUT_MS) {
                        console.warn('[TOC C7] Scan stalled for 25s at position', afterTop);
                        break;
                    }

                    // Reverse illusion handling (Trap 5) — LIVE: height -16 at step 3
                    if (afterHeight < prevHeight) {
                        staleCount++;
                        console.log(`[TOC C7] Reverse illusion: height ${beforeHeight} -> ${afterHeight}, stale ${staleCount}`);
                        if (staleCount > MAX_STALE) {
                            console.log('[TOC C7] Max stale reached, stopping');
                            break;
                        }
                    } else {
                        staleCount = 0;
                    }
                    prevHeight = afterHeight;

                    // Idle detection: only abort if no new messages across a large span
                    if (added === 0) {
                        noNewCount++;
                        if (noNewCount >= 60 && i > 50) {
                            console.log('[TOC C7] No new for 60 steps, stopping early');
                            break;
                        }
                    } else {
                        noNewCount = 0;
                    }

                    // Check if at bottom — settle first: React virtualizer uses
                    // estimated placeholder heights, so scrollHeight can expand
                    // after measuring real content (36k -> 66k observed live).
                    if (S.getLogical(container) >= S.maxTop(container) - 10) {
                        await new Promise(r => setTimeout(r, 250));
                        if (scanGen !== myGen || scanAbort) break;
                        if (scanSession && !isCurrentSession(scanSession)) break;
                        if (container.scrollHeight > afterHeight + 50) {
                            console.log(`[TOC C7] ScrollHeight expanded ${afterHeight} -> ${container.scrollHeight}, continuing scan`);
                            prevHeight = container.scrollHeight;
                            touchProgress(container.scrollTop, 1);
                            continue;
                        }
                        console.log('[TOC C7] Reached bottom');
                        break;
                    }
                    // Absolute ceiling: 5min safety (wall clock, not paused-adjusted)
                    if (performance.now() - scanStartWall > MAX_SCAN_TIME_MS) {
                        console.log('[TOC C7] Max scan time 5min reached');
                        break;
                    }
                }

                // Final capture at bottom — also re-scan top to catch any missed first turns
                if (scanGen === myGen && !scanAbort && (!scanSession || isCurrentSession(scanSession))) {
                    S.setLogical(container, S.maxTop(container));
                    await new Promise(r => setTimeout(r, 200));
                    if (scanGen !== myGen || scanAbort) return;
                    if (scanSession && !isCurrentSession(scanSession)) return;
                    added = C6.scanCurrent(siteKey, scanSession);
                    totalFound += added;
                }
                // Re-scan top: virtualization may have hidden first turns during bottom scroll
                if (scanGen === myGen && !scanAbort && (!scanSession || isCurrentSession(scanSession))) {
                    if (S) S.setLogical(container, 0);
                    else container.scrollTo({ top: 0, behavior: 'instant' });
                    await nextFrame();
                    await new Promise(r => setTimeout(r, 300));
                    if (scanGen !== myGen || scanAbort) return;
                    if (scanSession && !isCurrentSession(scanSession)) return;
                    added = C6.scanCurrent(siteKey, scanSession);
                    totalFound += added;
                }

                // Sort by offsetTop (Trap 5, Bug 2) — LIVE: isOffsetSorted true
                store.sort();

                // Full C7 completion: prune stale placeholders, rebuild authoritatively
                // via replaceAll (drops placeholders for deleted turns).
                // Stale real-uuid deletions are corrected by the next full C3 refresh.
                try {
                    if (scanGen === myGen && !scanAbort && (!scanSession || isCurrentSession(scanSession))) {
                        pruneStalePlaceholders(store);
                    }
                } catch (e) { /* never break TOC */ }

                console.log(`[TOC C7] Scan complete in ${(performance.now() - startTime).toFixed(0)}ms, steps: ${steps}, found: ${totalFound}, total store: ${store.size()}`);

            } finally {
                document.removeEventListener('visibilitychange', handleVisibility);
                // Restore by UUID only when scan wasn't aborted or superseded in another context.
                const sameContext = scanGen === myGen && !scanAbort && isCurrentSession(scanSession);
                if (sameContext && savedAnchorId) {
                    const anchorEl = document.querySelector(`[data-turn-key="${savedAnchorId}"]`)
                        || document.querySelector(`[data-turn-id="${savedAnchorId}"]`);
                    if (anchorEl && S) {
                        console.log(`[TOC C7] Restoring anchor ${savedAnchorId}`);
                        S.scrollByElement(container, anchorEl, 'center');
                    } else if (anchorEl) {
                        anchorEl.scrollIntoView({ behavior: 'instant', block: 'center' });
                    } else if (savedAnchorIndex !== null) {
                        // Fallback to prompt bar (legacy UI only)
                        const bar = document.querySelector(`[data-toc-item-index="${savedAnchorIndex}"]`);
                        if (bar) {
                            console.log(`[TOC C7] Anchor not in DOM, clicking bar ${savedAnchorIndex}`);
                            bar.click();
                        } else if (S) {
                            S.setLogical(container, savedTop);
                        } else {
                            container.scrollTo({ top: savedTop, behavior: 'instant' });
                        }
                    } else if (S) {
                        S.setLogical(container, savedTop);
                    } else {
                        container.scrollTo({ top: savedTop, behavior: 'instant' });
                    }
                } else if (sameContext && S) {
                    S.setLogical(container, savedTop);
                } else if (sameContext) {
                    container.scrollTo({ top: savedTop, behavior: 'instant' });
                }
                await nextFrame();
                if (scanGen === myGen && (!scanSession || isCurrentSession(scanSession))) {
                    isScanning = false;
                    isPaused = false;
                    scanAbort = false;
                    if (onComplete) onComplete(totalFound);
                }
            }
        };

        const abort = () => {
            scanGen++; // invalidate any in-flight scan so it exits at next gate
            scanAbort = true;
            isScanning = false;
            isPaused = false;
            if (ceilingTimer) { clearTimeout(ceilingTimer); ceilingTimer = null; }
        };

        const forceReset = () => {
            scanGen++; // invalidate any in-flight scan so it exits at next gate
            isScanning = false;
            isPaused = false;
            scanAbort = false;
            if (ceilingTimer) { clearTimeout(ceilingTimer); ceilingTimer = null; }
        };

        return { scan, abort, forceReset, isScanning: () => isScanning, isPaused: () => isPaused };
    })();

    // -------------------------------------------------------------------------
    // Virtual-jump engine (new UI) — v1.9.2
    //
    // Shaped after GPT-Conversation-Toolkit's `virtualized-jump` flow, reduced to
    // what the DOM actually exposes here:
    //   1. fast path          — target already mounted → centre + flash
    //   2. ratio jump         — exact API branch position (apiIndex/apiTotal)
    //   3. directional search — uses the MOUNTED window's api indices to pick the
    //                           direction, overshoots when the window is stuck,
    //                           refines with smaller steps late
    //   3.5 pagination hold   — target OLDER than the materialized boundary:
    //                           pin logical 0 and let ChatGPT lazy-load pages of
    //                           ~10 turns (it only fetches while the viewport
    //                           dwells at the boundary); re-pin as pages prepend
    //   4. verify             — by turn key / message id (never by offset guess)
    // Cancels the moment the user scrolls or types, so it never fights input.
    // -------------------------------------------------------------------------
    let activeJumpToken = 0;

    const JUMP = {
        maxAttempts: 60,
        largeStep: 0.85,   // × viewport, matches the C7 scan step
        smallStep: 0.25,   // × viewport, late refinement
        overshoot: 1.4,    // × step when the mounted window refuses to change
        pollMs: 60,
        verifyMs: 1200,
        stepWaitMs: 260,
        deadlineMs: 12000, // hard wall-clock budget for one navigation
        // Pagination hold (2026-11-09): ChatGPT lazy-loads older messages in
        // pages of ~10 turns and only fetches them while the viewport dwells
        // at the oldest materialized boundary. These bound that wait.
        holdPageMs: 2500,  // per-pin wait for a page to materialize
        holdMaxMs: 60000,  // hard cap (≈19 sequential pages observed live)
        holdPollMs: 100,
    };

    /** Turn index embedded in the unit key: "fallback-turn-7:0:user" → 7. */
    const turnNumberFromEl = (turnEl) => {
        try {
            const sel = SELECTORS.chatgpt.unitKeyAttr;
            const unit = turnEl.querySelector(`[${sel}]`);
            const key = unit && unit.getAttribute(sel);
            const m = key && key.match(/turn-(\d+)/i);
            return m ? parseInt(m[1], 10) : null;
        } catch (e) {
            return null;
        }
    };

    /** Cheap fingerprint of the mounted turn window (change detection). */
    const windowSignature = () => {
        const turns = (window.TOC.dom && window.TOC.dom.activeTurns) ? window.TOC.dom.activeTurns() : [];
        if (turns.length === 0) return '';
        const first = turns[0].getAttribute(SELECTORS.chatgpt.turnKeyAttr) || '';
        const last = turns[turns.length - 1].getAttribute(SELECTORS.chatgpt.turnKeyAttr) || '';
        let minTurn = null;
        let maxTurn = null;
        for (const t of turns) {
            const n = turnNumberFromEl(t);
            if (n === null) continue;
            if (minTurn === null || n < minTurn) minTurn = n;
            if (maxTurn === null || n > maxTurn) maxTurn = n;
        }
        return `${turns.length}|${first}|${last}|${minTurn === null ? '' : minTurn}:${maxTurn === null ? '' : maxTurn}`;
    };

    /** Store records for the currently mounted turns (apiIndex + ordinal). */
    const mountedRecords = (store) => {
        const out = [];
        const turns = (window.TOC.dom && window.TOC.dom.activeTurns) ? window.TOC.dom.activeTurns() : [];
        if (turns.length === 0) return out;
        let all = [];
        try { all = store.getAll(); } catch (e) { all = []; }
        for (const t of turns) {
            const key = t.getAttribute(SELECTORS.chatgpt.turnKeyAttr);
            if (!key) continue;
            // PRIMARY (no store record required): resolve the turn's API position
            // straight from its DOM ids via C3's published table. Mounted turns are
            // often absent from the store (C6 only adds what it scanned), and the
            // DOM's own turn numbers are local to the render window — they restart
            // at 0 — so ids are the only globally-ordered signal available.
            let domPosition = null;
            try {
                const ids = [key];
                const unit = t.querySelector(`[${SELECTORS.chatgpt.unitKeyAttr}$=":user"]`);
                const raw = unit && unit.getAttribute(SELECTORS.chatgpt.unitMsgIdsAttr);
                if (raw) raw.trim().split(/\s+/).forEach(x => { if (x) ids.push(x); });
                for (const id of ids) {
                    const p = (typeof store.positionOfId === 'function') ? store.positionOfId(id) : null;
                    if (typeof p === 'number') { domPosition = p; break; }
                }
            } catch (e) { /* ignore */ }
            // Prefer a candidate that actually carries an apiIndex — the same turn can
            // have more than one record if a previous merge failed to de-duplicate.
            const byTurn = all.filter(m => m.turnId === key);
            let rec = byTurn.find(m => typeof m.apiIndex === 'number') || byTurn[0] || null;
            if (!rec) {
                try {
                    const unit2 = t.querySelector(`[${SELECTORS.chatgpt.unitKeyAttr}$=":user"]`);
                    const raw2 = unit2 && unit2.getAttribute(SELECTORS.chatgpt.unitMsgIdsAttr);
                    const id = raw2 ? raw2.trim().split(/\s+/)[0] : null;
                    if (id) {
                        const cand = [store.getById(id)]
                            .concat(all.filter(m => m.messageId === id))
                            .filter(Boolean);
                        rec = cand.find(m => typeof m.apiIndex === 'number') || cand[0] || null;
                    }
                } catch (e) { /* ignore */ }
            }
            out.push({
                key,
                rec,
                domPosition,
                ordinal: rec ? all.indexOf(rec) : -1,
                turnNumber: turnNumberFromEl(t),
            });
        }
        return out;
    };

    /**
     * Resolve + scroll + flash. Returns true only when a mounted element was
     * verified — never when a scroll merely happened.
     */
    const performVirtualJump = async (msg, container, store, onProgress) => {
        const S = window.TOC.scroll;
        if (!S || !container || !msg) return false;
        const myToken = ++activeJumpToken;
        const jumpContext = contextKey();
        const stillActive = () => myToken === activeJumpToken && jumpContext === contextKey();
        const t0 = performance.now();
        // Aborts are logged so a silent "not reachable" can always be told apart
        // from a real search failure.
        const abort = (why) => {
            console.warn(`[TOC Nav] Aborted (${why}) after ${(performance.now() - t0).toFixed(0)}ms`);
            Navigator.lastAbortReason = why;
            return false;
        };

        // User intent cancels the jump instantly (never fight manual scrolling).
        let cancelled = false;
        const cancel = () => { cancelled = true; };
        const cancelEvents = ['wheel', 'touchstart', 'pointerdown'];
        const cancelOpts = { passive: true, capture: true };
        const cancelKeys = () => { cancelled = true; };
        cancelEvents.forEach(ev => window.addEventListener(ev, cancel, cancelOpts));
        window.addEventListener('keydown', cancelKeys, true);
        const cleanup = () => {
            cancelEvents.forEach(ev => window.removeEventListener(ev, cancel, cancelOpts));
            window.removeEventListener('keydown', cancelKeys, true);
        };

        // Scope lookups to the ACTIVE thread: the outgoing chat's turns stay
        // mounted for a while during a swap and must never be matched.
        //
        // Matching order: DOM turn key → message id (legacy attrs) → the per-unit
        // search registry → TEXT fingerprint. The last fallback exists because a
        // record's ids can disagree with the live DOM (id scheme changes, records
        // merged from the API before the turn ever mounted). Live evidence: a middle
        // row could sit inside the mounted window yet never match by id.
        const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const needle = norm(msg.text).slice(0, 48);
        const byText = () => {
            if (needle.length < 12) return null;
            const turns = (window.TOC.dom && window.TOC.dom.activeTurns) ? window.TOC.dom.activeTurns() : [];
            const sel = (msg.role === 'assistant')
                ? SELECTORS.chatgpt.assistantMessageNew
                : SELECTORS.chatgpt.userMessageNew;
            for (const t of turns) {
                const node = t.querySelector(sel);
                if (!node) continue;
                const text = norm(node.textContent);
                if (text.slice(0, needle.length) === needle) return t;
            }
            return null;
        };
        const findEl = (m, root) => {
            const c = root || container;
            try {
                if (m.turnId) {
                    const el = c.querySelector(`[data-turn-key="${m.turnId}"]`);
                    if (el) return el;
                }
                if (m.messageId) {
                    const el = c.querySelector(`[data-message-id="${m.messageId}"]`);
                    if (el) return el;
                    const unit = c.querySelector(`[${SELECTORS.chatgpt.unitMsgIdsAttr}*="${m.messageId}"]`);
                    if (unit) return unit.closest('[data-turn-key]') || unit;
                }
            } catch (e) { /* malformed id — fall through to text */ }
            return byText();
        };

        const waitFor = async (m, timeoutMs) => {
            const deadline = performance.now() + (timeoutMs || JUMP.verifyMs);
            while (!cancelled && stillActive() && performance.now() < deadline) {
                const el = findEl(m);
                if (el) return el;
                await new Promise(r => setTimeout(r, JUMP.pollMs));
            }
            return findEl(m);
        };

        // Native permalink stability window (luna-toc's success criterion,
        // v1.9.4): the turn must stay connected AND stationary for
        // NATIVE.checks consecutive checks — while the router lazy-loads pages
        // the virtualizer keeps re-measuring and moving nodes, so a one-frame
        // match would report success before the router finished. On expiry the
        // caller falls through to the ratio jump / pagination hold.
        //
        // Router-boot guard (live 2026-11-30): a permalink dispatched within
        // the first ~2s after a SPA load can land BEFORE ChatGPT's router is
        // ready and be swallowed entirely (URL keeps ?message=, the thread
        // never remounts toward the target). Detect that dead phase via the
        // window signature (static since dispatch) → re-dispatch ONCE at
        // ~3s (router is booted by then) and give the native phase up early
        // at ~8s if literally nothing ever changed, instead of burning the
        // full 15s budget before the (by-then C3-armed) fallback runs.
        const NATIVE = {
            checks: 3,             // consecutive stable sightings
            checkMs: 140,          // between sightings
            maxDriftPx: 4,         // position drift tolerance between sightings
            budgetMs: 15000,       // total wait for the router to materialize the turn
            redispatchAfterMs: 3000,   // static window before one re-dispatch
            staticExitMs: 8000,    // static window before giving the router up
        };
        const nativeStability = async (m, dispatchFn) => {
            const tStart = performance.now();
            const deadline = tStart + NATIVE.budgetMs;
            const sigAtDispatch = windowSignature();
            let lastSig = sigAtDispatch;
            let lastChangeAt = tStart;
            let redispatched = false;
            let stable = 0;
            let prevTop = null;
            while (!cancelled && stillActive() && performance.now() < deadline) {
                const now = performance.now();
                const sig = windowSignature();
                if (sig !== lastSig) { lastSig = sig; lastChangeAt = now; }
                // Swallowed-dispatch recovery (see block comment above).
                if (!redispatched && (now - tStart) >= NATIVE.redispatchAfterMs && sig === sigAtDispatch) {
                    redispatched = true;
                    console.warn('[TOC Nav] Native dispatch swallowed (static window) — re-dispatching once');
                    try { dispatchFn(); } catch (e) { /* fall through to scroll strategies */ }
                }
                if ((now - tStart) >= NATIVE.staticExitMs && lastChangeAt === tStart) {
                    console.warn('[TOC Nav] Router never reacted to the permalink — falling through early');
                    return null;
                }
                // Re-resolve the container each poll: the router may remount
                // the scroller mid-navigation (see finish()).
                let root = container;
                try {
                    const live = (window.TOC.dom && window.TOC.dom.threadContainer) ? window.TOC.dom.threadContainer() : null;
                    if (live) root = live;
                } catch (e) { /* keep captured container */ }
                const found = findEl(m, root);
                if (found) {
                    const top = found.getBoundingClientRect().top;
                    if (prevTop !== null && Math.abs(top - prevTop) <= NATIVE.maxDriftPx) {
                        stable++;
                        if (stable >= NATIVE.checks) return found;
                    } else {
                        stable = 1; // first sighting counts as one stable check
                    }
                    prevTop = top;
                } else {
                    stable = 0;
                    prevTop = null;
                }
                await new Promise(r => setTimeout(r, NATIVE.checkMs));
            }
            return null;
        };

        const flash = (el) => flashTargetOverlay(el, () => jumpContext === contextKey());

        const finish = (el) => {
            if (!el || !stillActive()) return false;
            // Re-resolve the thread container: the native permalink routing can
            // make the page's router remount the scroller, and a stale captured
            // container would scroll a detached node (no-op on screen).
            let root = container;
            try {
                const live = (window.TOC.dom && window.TOC.dom.threadContainer) ? window.TOC.dom.threadContainer() : null;
                if (live && live.contains(el)) root = live;
            } catch (e) { /* keep captured container */ }
            try {
                // A turn taller than ~1.5 viewports must align its START, not
                // its center: a 25k-char message renders as a ~45k px turn and
                // centering leaves its beginning 20k px above the viewport
                // (live 2026-11-09) — the user sees the middle of the message.
                const tall = el.getBoundingClientRect().height > root.clientHeight * 1.5;
                S.scrollByElement(root, el, tall ? 'start' : 'center');
            } catch (e) { /* ignore */ }
            flash(el);
            console.log(`[TOC Nav] Resolved ${msg.id} in ${(performance.now() - t0).toFixed(0)}ms`);
            return true;
        };

        try {
            // 1. Fast path — already mounted.
            let el = findEl(msg);
            if (el) return finish(el);
            if (modeState === 'dom-only') return abort('dom-only-unmounted');

            const vh = container.clientHeight || 600;
            const total = (typeof store.apiTotal === 'number' && store.apiTotal > 1) ? store.apiTotal : null;
            const hasApi = (typeof msg.apiIndex === 'number') && !!total;

            // 1.5 Native permalink routing (v1.9.4). ChatGPT's own router
            // materializes the CONTAINING TURN for any node id when the URL
            // carries ?message=<uuid> and a popstate is dispatched — and it
            // lazy-loads every page en route itself (live 2026-11-30: all ~26
            // pages of a 265-node chat mounted in seconds, vs ~25s under our
            // pagination hold). We write the param with replaceState (no
            // back-button pollution), dispatch popstate, then verify with a
            // stability window. Guards: same-conversation /c/<id> pages only
            // (never /share/, never the bare home route) and a usable turn id.
            // If the router refuses, the ratio jump / pagination hold below
            // remain the safety net — that fallback is what luna-toc lacks.
            const nativeTarget = msg.turnId || msg.messageId;
            const nativeRoute = chatgptApi.conversationRef();
            const stillSameChat = () => {
                const current = chatgptApi.conversationRef();
                return jumpContext === contextKey() && current?.kind === 'c' && current.id === nativeRoute?.id;
            };
            const nativeDispatch = () => {
                const u = new URL(location.href);
                u.searchParams.set('message', nativeTarget);
                history.replaceState(null, '', u.pathname + u.search);
                window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
            };
            const nativeCleanup = () => {
                // The router consumed the param — clean it defensively WITHOUT
                // dispatching popstate (a second event would restart routing
                // mid-read), guarded to the same chat.
                try {
                    if (!stillSameChat()) return;
                    const u2 = new URL(location.href);
                    if (u2.searchParams.has('message')) {
                        u2.searchParams.delete('message');
                        history.replaceState(null, '', u2.pathname + u2.search);
                    }
                } catch (e) { /* ignore */ }
            };
            if (chatgptApi.isId(nativeTarget) && nativeRoute?.kind === 'c') {
                if (typeof onProgress === 'function') {
                    onProgress({ phase: 'native', text: 'Navigating to message...' });
                }
                try {
                    nativeDispatch();
                    console.log('[TOC Nav] Native permalink jump dispatched');
                } catch (e) {
                    console.warn('[TOC Nav] Native routing dispatch failed');
                }
                el = await nativeStability(msg, nativeDispatch);
                if (el) {
                    nativeCleanup();
                    return finish(el);
                }
                // Native phase gave up: scrub the param so a later reload
                // doesn't deep-link to THIS target (no popstate — see above).
                nativeCleanup();
                console.warn('[TOC Nav] Native routing did not settle in time — falling through to scroll strategies');
            }
            if (cancelled) return abort('user-scroll');
            if (!stillActive()) return abort(Navigator.lastAbortReason || 'superseded');

            // 2. Exact ratio jump from the API branch position.
            if (hasApi) {
                const ratio = Math.min(1, Math.max(0, msg.apiIndex / (total - 1)));
                console.log(`[TOC Nav] Ratio jump ${(ratio * 100).toFixed(1)}% (apiIndex ${msg.apiIndex}/${total})`);
                if (typeof onProgress === 'function') {
                    onProgress({ phase: 'ratio', text: 'Navigating to message...' });
                }
                S.setLogical(container, S.maxTop(container) * ratio);
                el = await waitFor(msg, JUMP.verifyMs);
                if (el) return finish(el);
            }
            if (cancelled) return abort('user-scroll');
            if (!stillActive()) return abort(Navigator.lastAbortReason || 'superseded');

            // 3. Coarse jump from cached geometry (a previous scan).
            if (typeof msg.offsetTop === 'number' && msg.offsetTop > 0) {
                S.setLogical(container, msg.offsetTop);
                el = await waitFor(msg, JUMP.verifyMs);
                if (el) return finish(el);
            }
            if (cancelled) return abort('user-scroll');
            if (!stillActive()) return abort(Navigator.lastAbortReason || 'superseded');

            // 3.5 Pagination hold — targets OLDER than the materialized boundary.
            //
            // ChatGPT lazy-loads older messages in pages of ~10 turns
            // (GET /backend-api/conversations/<id>/messages?before=<uuid>) and
            // fires those fetches ONLY while the viewport dwells at the oldest
            // materialized boundary (live 2026-11-09: boundary at linear
            // position ~191 of 265, target at 1). Sweeping near the boundary
            // suppresses the dwell, the pages never load, and the search burns
            // its budget oscillating — the reported "goes up, down somewhat
            // and just stop".
            //
            // So: pin the viewport at the oldest end (logical 0 works on both
            // layouts), wait for the virtualizer to prepend a page (its scroll
            // anchoring moves scrollTop as content is inserted above), re-pin,
            // and repeat until the target mounts or progress stops. Direction
            // NEVER reverses while pinned.
            const mountedRecs = mountedRecords(store);
            const earliest = (() => {
                const positions = mountedRecs
                    .map(r => (typeof r.domPosition === 'number') ? r.domPosition
                        : (r.rec && typeof r.rec.apiIndex === 'number') ? r.rec.apiIndex : null)
                    .filter(v => v !== null && v !== undefined);
                return positions.length ? Math.min(...positions) : null;
            })();
            const mountedOrds = mountedRecs.map(r => r.ordinal).filter(o => o >= 0);
            const targetOrdinal = store.getAll().findIndex(m => m.id === msg.id);
            const olderThanBoundary = (hasApi && earliest !== null && msg.apiIndex < earliest - 1)
                || (!hasApi && mountedOrds.length > 0 && targetOrdinal >= 0 && targetOrdinal < Math.min(...mountedOrds));
            if (olderThanBoundary) {
                const pages = (hasApi && earliest !== null)
                    ? Math.ceil((earliest - msg.apiIndex) / 10) + 1
                    : null;
                const budget = pages
                    ? Math.min(JUMP.holdMaxMs, pages * JUMP.holdPageMs + 8000)
                    : 45000;
                const holdDeadline = performance.now() + budget;
                console.log(`[TOC Nav] Pagination hold: target ${hasApi ? msg.apiIndex : '?'} is older than earliest mounted ${earliest} (≈${pages || '?'} pages, budget ${(budget / 1000).toFixed(0)}s)`);
                let boundaryStuck = 0;
                let pageLoaded = 0;
                while (!cancelled && stillActive() && performance.now() < holdDeadline) {
                    if (typeof onProgress === 'function') {
                        const pageText = pages
                            ? `Loading earlier messages (${Math.min(pages, pageLoaded + 1)}/${pages})...`
                            : 'Loading earlier messages...';
                        onProgress({ phase: 'hold', page: pageLoaded, totalPages: pages, text: pageText });
                    }
                    S.setLogical(container, 0);
                    const h0 = container.scrollHeight;
                    const sig0 = windowSignature();
                    const roundDeadline = performance.now() + JUMP.holdPageMs;
                    let grew = false;
                    while (!cancelled && stillActive() && performance.now() < roundDeadline) {
                        const found = findEl(msg);
                        if (found) return finish(found);
                        await new Promise(r => setTimeout(r, JUMP.holdPollMs));
                        if (container.scrollHeight !== h0 || windowSignature() !== sig0) grew = true;
                    }
                    if (cancelled || !stillActive()) return abort(cancelled ? 'user-scroll' : (Navigator.lastAbortReason || 'superseded'));
                    // Zero materialization this round ⇒ the boundary refuses
                    // to move. A zero-delta write at a clamped boundary emits
                    // NO scroll event and no IntersectionObserver
                    // recalculation in Chromium — one ONE-SHOT pulse
                    // (displace ~32px toward newer, wait a frame, re-pin to
                    // 0) forces the recalculation that triggers the next page
                    // fetch (luna-toc pattern). Once per stuck round, never
                    // per poll-tick.
                    if (!grew) {
                        try {
                            S.setLogical(container, 32);
                            await new Promise(r => requestAnimationFrame(() => r()));
                            S.setLogical(container, 0);
                            await new Promise(r => requestAnimationFrame(() => r()));
                        } catch (e) { /* ignore */ }
                        boundaryStuck++;
                        if (boundaryStuck >= 2) break;
                    } else {
                        boundaryStuck = 0;
                        pageLoaded++;
                    }
                }
                el = findEl(msg);
                if (el) return finish(el);
                console.warn('[TOC Nav] Pagination hold exhausted — falling back to sweep');
            }
            if (cancelled) return abort('user-scroll');
            if (!stillActive()) return abort(Navigator.lastAbortReason || 'superseded');

            // 4. Directional search with window feedback.
            // Anti-oscillation caps (v1.9.4, luna-toc pattern): a sweep that
            // keeps producing the same window or keeps reversing direction is
            // circling, not converging — stop early and surface the give-up
            // diagnostics instead of burning every remaining attempt.
            const MAX_UNPRODUCTIVE_STEPS = 8; // consecutive rounds with no window change
            const MAX_DIRECTION_FLIPS = 4;    // direction reversals
            let lastSig = '';
            let stuck = 0;
            let momentum = -1; // no API signal → sweep older first
            let unproductive = 0;
            let flips = 0;
            let lastDirection = 0;
            for (let attempt = 1; attempt <= JUMP.maxAttempts; attempt++) {
                if (cancelled) return abort('user-scroll');
                if (!stillActive()) return abort(Navigator.lastAbortReason || 'superseded');

                if (typeof onProgress === 'function' && attempt > 2) {
                    onProgress({
                        phase: 'sweep',
                        attempt,
                        maxAttempts: JUMP.maxAttempts,
                        text: `Locating message (${attempt}/${JUMP.maxAttempts})...`
                    });
                }

                const sig = windowSignature();
                if (sig && sig === lastSig) stuck++;
                else { stuck = 0; lastSig = sig; }

                // Direction: prefer exact API indices; fall back to STORE ORDINALS,
                // which work even when C6-only records carry no apiIndex (live
                // evidence: the give-up diagnostic showed window=[?,?], i.e. the
                // search had no signal at all and simply drifted).
                let all = [];
                try { all = store.getAll(); } catch (e) { all = []; }
                const recs = mountedRecords(store);
                let direction = 0;
                let windowRange = null;
                // Window position: DOM-resolved position first (works without a store
                // record), then a record's apiIndex as a fallback.
                const positions = recs
                    .map(r => (typeof r.domPosition === 'number') ? r.domPosition
                        : (r.rec && typeof r.rec.apiIndex === 'number') ? r.rec.apiIndex : null)
                    .filter(v => v !== null && v !== undefined);
                if (hasApi && positions.length > 0) {
                    const min = Math.min(...positions);
                    const max = Math.max(...positions);
                    windowRange = { min, max };
                    if (msg.apiIndex < min) direction = -1;       // target is older
                    else if (msg.apiIndex > max) direction = 1;   // target is newer
                }
                if (direction === 0) {
                    const ords = recs.map(r => r.ordinal).filter(o => o >= 0);
                    const targetOrd = all.findIndex(m => m.id === msg.id);
                    if (ords.length > 0 && targetOrd >= 0) {
                        const minO = Math.min(...ords);
                        const maxO = Math.max(...ords);
                        if (targetOrd < minO) direction = -1;
                        else if (targetOrd > maxO) direction = 1;
                    }
                }
                if (direction === 0 && typeof msg.turnNumber === 'number') {
                    // Last resort: DOM turn numbers, which are always present on the
                    // mounted turns and ordered — no store resolution required.
                    const range = mountedTurnRange();
                    if (range) {
                        if (msg.turnNumber < range.min) direction = -1;
                        else if (msg.turnNumber > range.max) direction = 1;
                    }
                }
                if (direction === 0) {
                    // Inside the mounted window but not matched, or no API signal:
                    // keep sweeping the SAME way first, and only reverse once the
                    // window has refused to change twice (prevents oscillation).
                    direction = (stuck >= 2) ? -momentum : momentum;
                }
                momentum = direction;

                // Distance-aware stride: big steps while the target is far in API
                // index space, small steps once it is within ~1 window. Without a
                // known index, keep the large step (the old behaviour).
                let distance = null;
                if (windowRange) {
                    distance = (msg.apiIndex < windowRange.min)
                        ? (windowRange.min - msg.apiIndex)
                        : (msg.apiIndex > windowRange.max ? (msg.apiIndex - windowRange.max) : 0);
                }
                let baseStep = JUMP.largeStep;
                if (distance !== null && distance <= 12) baseStep = JUMP.smallStep;
                else if (distance !== null && distance > 24) baseStep = JUMP.largeStep * JUMP.overshoot;
                const step = (stuck > 1 ? baseStep * JUMP.overshoot : baseStep) * vh;

                const sigBefore = windowSignature();
                // Travel with a RELATIVE DOM operation: scroll the window's leading
                // edge element to the opposite side, which moves the viewport one full
                // step in the wanted direction. Absolute scroll math was cancelled by
                // the virtualizer's growing height estimate (scrollHeight grew
                // 15k → 27k mid-navigation) — setLogical() steps produced no net
                // movement, which is why the search stalled at the same window.
                let travelled = false;
                // Far target with a known API position: re-pin at the target's
                // RATIO of the CURRENT maxTop instead of crawling by viewports.
                // In chats with giant turns (a 25k-char message rendered as a
                // 46k px turn ≈ 25 viewports, live 2026-11-09) viewport-sized
                // steps cannot cross the remaining distance inside the time
                // budget; and the virtualizer keeps refining scrollHeight, so
                // the ratio must be re-aimed with the CURRENT maxTop per round
                // (the first ratio jump landed at 62% because maxTop grew after
                // the pin). Each repin converges geometrically as heights settle.
                if (hasApi && distance !== null && distance > 12) {
                    const ratio = Math.min(1, Math.max(0, msg.apiIndex / (total - 1)));
                    S.setLogical(container, S.maxTop(container) * ratio);
                    travelled = true;
                }
                try {
                    const recsNow = mountedRecords(store).filter(r => typeof r.domPosition === 'number');
                    if (recsNow.length > 0) {
                        const pick = (direction < 0)
                            ? recsNow.reduce((a, b) => (a.domPosition <= b.domPosition ? a : b))
                            : recsNow.reduce((a, b) => (a.domPosition >= b.domPosition ? a : b));
                        const boundaryEl = container.querySelector(`[data-turn-key="${pick.key}"]`);
                        if (boundaryEl) {
                            boundaryEl.scrollIntoView({
                                behavior: 'instant',
                                block: direction < 0 ? 'end' : 'start',
                            });
                            travelled = true;
                        }
                    }
                } catch (e) { /* fall back to offset math */ }
                if (!travelled) {
                    S.setLogical(container, S.getLogical(container) + direction * step);
                }
                // Wait for the virtualizer to actually swap its window (bounded), then
                // look for the target. Absolute scroll math is unreliable on this
                // scroller: scrollHeight is an ESTIMATE that grows as turns get
                // measured (15k → 50k → 101k observed live), so the only dependable
                // strategy is to travel in bounded steps and verify each window.
                await waitForWindowChange(sigBefore, JUMP.stepWaitMs);
                el = await waitFor(msg, 150);
                if (el) return finish(el);
                // Cap bookkeeping: a round whose window signature did not
                // change at all was unproductive; a computed-direction
                // reversal is a flip.
                if (windowSignature() === sigBefore) unproductive++;
                else unproductive = 0;
                if (direction !== 0 && lastDirection !== 0 && direction !== lastDirection) flips++;
                lastDirection = direction;
                if (unproductive >= MAX_UNPRODUCTIVE_STEPS || flips >= MAX_DIRECTION_FLIPS) {
                    console.warn(`[TOC Nav] Sweep capped: unproductive=${unproductive}/${MAX_UNPRODUCTIVE_STEPS}, flips=${flips}/${MAX_DIRECTION_FLIPS}`);
                    break;
                }
                if (performance.now() - t0 > JUMP.deadlineMs) {
                    console.warn('[TOC Nav] Time budget exhausted');
                    break;
                }
            }

            // Diagnostics make a stuck jump debuggable from the console alone
            // (window range vs target index vs scroll position).
            let diag = '';
            try {
                const recs = mountedRecords(store);
                const idx = recs
                    .map(r => (typeof r.domPosition === 'number') ? r.domPosition
                        : (r.rec && typeof r.rec.apiIndex === 'number') ? r.rec.apiIndex : null)
                    .filter(v => v !== null && v !== undefined);
                const ords = recs.map(r => r.ordinal).filter(o => o >= 0);
                const targetOrd = store.getAll().findIndex(m => m.id === msg.id);
                diag = ` window=[${idx.length ? Math.min(...idx) : '?'},${idx.length ? Math.max(...idx) : '?'}]`
                    + ` ordinalWindow=[${ords.length ? Math.min(...ords) : '?'},${ords.length ? Math.max(...ords) : '?'}]`
                    + ` target=${typeof msg.apiIndex === 'number' ? msg.apiIndex : '?'}`
                    + ` targetOrdinal=${targetOrd}`
                    + ` mounted=${recs.length}`
                    + ` logical=${Math.round(S.getLogical(container))}/${Math.round(S.maxTop(container))}`;
            } catch (e) { /* ignore */ }
            console.warn(`[TOC Nav] (new UI) Gave up on ${msg.id} after ${JUMP.maxAttempts} attempts —${diag}`);
            return false;
        } finally {
            cleanup();
        }
    };

    // -------------------------------------------------------------------------
    // Navigator (Trap 2) — 2-step with adaptive wait
    // -------------------------------------------------------------------------
    const Navigator = {
        lastAbortReason: null,
        cancelJump() {
            activeJumpToken++;
            this.lastAbortReason = 'user-cancel';
            console.log('[TOC Nav] Jump cancelled via cancelJump');
        },
        async navigateTo(storeId, siteKey, onProgress) {
            this.lastAbortReason = null;
            if ((!siteKey || siteKey === 'chatgpt') && !canReadChatDom()) return false;
            const session = captureSession();
            const store = StoreManager.getStore();
            let msg = store.getById(storeId);
            // Fix: storeId may be fallback "toc-question-N" — try to resolve via promptBarIndex
            if (!msg && storeId.startsWith('toc-question-')) {
                const idx = parseInt(storeId.replace('toc-question-', ''), 10);
                if (!isNaN(idx)) {
                    msg = store.getByPromptBarIndex(idx) || store.getAll()[idx];
                    if (msg) {
                        console.log(`[TOC Nav] Resolved fallback ${storeId} -> ${msg.id}`);
                        storeId = msg.id;
                    }
                }
            }
            if (!msg) {
                // Fallback: try element scroll directly
                const el = document.getElementById(storeId);
                if (el) {
                    console.log(`[TOC Nav] Fallback element scroll for ${storeId}`);
                    el.scrollIntoView({ behavior: 'instant', block: 'start' });
                    return true;
                }
                console.warn(`[TOC Nav] Message ${storeId} not found`);
                return false;
            }
            const key = siteKey || 'chatgpt';
            const container = findScrollContainer(key);

            // Resolve a mounted element for a store record across both UIs.
            const findMsgElement = (m) => {
                const sels = [];
                if (m.turnId) sels.push(`[data-turn-key="${m.turnId}"]`);
                if (m.messageId) sels.push(`[data-message-id="${m.messageId}"]`);
                if (m.turnId) sels.push(`[data-turn-id="${m.turnId}"]`);
                for (const s of sels) {
                    try { const el = document.querySelector(s); if (el) return el; } catch (e) { /* ignore */ }
                }
                return null;
            };
            const waitForMsgElement = async (m, timeout) => {
                const deadline = performance.now() + (timeout || 800);
                while (performance.now() < deadline) {
                    const el = findMsgElement(m);
                    if (el) return el;
                    await new Promise(r => requestAnimationFrame(r));
                }
                return findMsgElement(m);
            };

            if (key === 'chatgpt') {
                // -----------------------------------------------------------------
                // NEW UI (2026-10): prompt bars are gone and the thread is a
                // column-reverse virtual scroller. Delegate to the virtual-jump
                // engine (ratio jump + directional search + verification).
                // -----------------------------------------------------------------
                const S = window.TOC.scroll;
                const newUI = !!(S && document.querySelector(SELECTORS.chatgpt.turnContainerNew));
                if (newUI) {
                    const ok = await performVirtualJump(msg, container, store, onProgress);
                    if (!ok) console.warn(`[TOC Nav] (new UI) Message ${storeId} not reachable`);
                    return ok;
                }

                // -----------------------------------------------------------------
                // LEGACY UI
                // -----------------------------------------------------------------
                if (modeState === 'dom-only') {
                    const mountedEl = findMsgElement(msg);
                    if (mountedEl) {
                        mountedEl.scrollIntoView({ behavior: 'instant', block: 'start' });
                        flashTargetOverlay(mountedEl);
                        return true;
                    }
                    this.lastAbortReason = 'dom-only-unmounted';
                    return false;
                }
                // ChatGPT: use prompt bars for user, 2-step for assistant.
                // barIdx derivation: stored promptBarIndex first, then turnNumber
                // parity ((n-1)/2 for odd user turns), then sequence position.
                // This keeps bar navigation working when promptBarIndex is absent.
                let barIdx = (msg.promptBarIndex !== null && msg.promptBarIndex !== undefined) ? msg.promptBarIndex : null;
                if ((barIdx === null || barIdx === undefined) && msg.role === 'user') {
                    if (msg.turnNumber !== null && msg.turnNumber !== undefined && msg.turnNumber % 2 === 1) {
                        barIdx = (msg.turnNumber - 1) / 2;
                    } else {
                        try {
                            const userMsgs = store.getUserMessages();
                            const uIdx = userMsgs.findIndex(m => m.id === msg.id);
                            if (uIdx >= 0) barIdx = uIdx;
                        } catch (e) { /* ignore */ }
                    }
                }
                if (msg.role === 'user' && barIdx !== null && barIdx !== undefined) {
                    const bar = document.querySelector(`[data-toc-item-index="${barIdx}"]`);
                    if (bar) {
                        console.log(`[TOC Nav] Clicking bar ${barIdx} for user ${storeId}`);
                        bar.click();
                        return true;
                    }
                    // Fallback: try to find by turnId
                    if (msg.turnId) {
                        const el = document.querySelector(`[data-turn-id="${msg.turnId}"]`);
                        if (el) {
                            el.scrollIntoView({ behavior: 'instant', block: 'start' });
                            return true;
                        }
                    }
                } else if (msg.role === 'assistant') {
                    // 2-step: find preceding user message (tolerates null
                    // promptBarIndex via turnNumber/sequence derivation)
                    const all = store.getAll();
                    const idx = all.findIndex(m => m.id === storeId);
                    let userIdx = -1;
                    for (let i = idx - 1; i >= 0; i--) {
                        if (all[i].role === 'user') {
                            userIdx = (all[i].promptBarIndex !== null && all[i].promptBarIndex !== undefined) ? all[i].promptBarIndex : -1;
                            if ((userIdx === null || userIdx === undefined || userIdx < 0) && all[i].turnNumber !== null && all[i].turnNumber !== undefined && all[i].turnNumber % 2 === 1) {
                                userIdx = (all[i].turnNumber - 1) / 2;
                            }
                            if (userIdx !== null && userIdx !== undefined && userIdx >= 0) break;
                            userIdx = -1;
                        }
                    }
                    if (userIdx >= 0) {
                        const bar = document.querySelector(`[data-toc-item-index="${userIdx}"]`);
                        if (bar) {
                            console.log(`[TOC Nav] 2-step: clicking bar ${userIdx} for assistant ${storeId}`);
                            bar.click();
                            // Adaptive wait (not fixed 300ms) — poll until target appears
                            const targetSel = msg.messageId ? `[data-message-id="${msg.messageId}"]` : `[data-turn-id="${msg.turnId}"]`;
                            const el = await waitForElement(targetSel, 600);
                            if (!isCurrentSession(session)) return false;
                            if (el) {
                                console.log(`[TOC Nav] Target found, scrolling`);
                                el.scrollIntoView({ behavior: 'instant', block: 'start' });
                                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                                return true;
                            } else {
                                console.warn(`[TOC Nav] Target not found after 600ms, trying offset scroll`);
                                // Fallback: try offset scroll
                                if (msg.offsetTop !== null && container) {
                                    container.scrollTo({ top: msg.offsetTop, behavior: 'instant' });
                                    return true;
                                }
                            }
                        }
                    }
                    // Fallback: direct query
                    const sel = msg.messageId ? `[data-message-id="${msg.messageId}"]` : `[data-turn-id="${msg.turnId}"]`;
                    const el = document.querySelector(sel);
                    if (el) {
                        el.scrollIntoView({ behavior: 'instant', block: 'start' });
                        return true;
                    }
                    console.warn(`[TOC Nav] Assistant ${storeId} not in DOM and no bar found`);
                    return false;
                }
                // Generic fallback for chatgpt
                const sel = msg.messageId ? `[data-message-id="${msg.messageId}"]` : `[data-turn-id="${msg.turnId}"]`;
                const el = document.querySelector(sel);
                if (el) {
                    el.scrollIntoView({ behavior: 'instant', block: 'start' });
                    return true;
                }
                if (msg.offsetTop !== null && container) {
                    container.scrollTo({ top: msg.offsetTop, behavior: 'instant' });
                    return true;
                }
            } else {
                // Other platforms: offset-based
                const el = document.querySelector(`[data-message-id="${msg.messageId}"]`) || document.querySelector(`#${storeId}`);
                if (el) {
                    el.scrollIntoView({ behavior: 'instant', block: 'start' });
                    return true;
                }
                if (msg.offsetTop !== null && container) {
                    container.scrollTo({ top: msg.offsetTop, behavior: 'instant' });
                    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    if (!isCurrentSession(session)) return false;
                    // Fine-tune: wait for render, then check if element appeared
                    const el2 = document.querySelector(`[data-message-id="${msg.messageId}"]`);
                    if (el2) el2.scrollIntoView({ behavior: 'instant', block: 'start' });
                    return true;
                }
            }
            console.warn(`[TOC Nav] Failed to navigate to ${storeId}`);
            return false;
        },
        // Legacy: navigate by element (for backward compat)
        navigateToElement(element) {
            if (!element || (chatgptApi.conversationRef() && !canReadChatDom())) return false;
            // Try to find store id from element
            const msgId = element.getAttribute('data-message-id') || element.getAttribute('data-turn-id') || element.id;
            if (msgId) {
                const store = StoreManager.getStore();
                const msg = store.getById(msgId) || store.getAll().find(m => m.turnId === msgId || m.messageId === msgId);
                if (msg) return this.navigateTo(msg.id);
            }
            element.scrollIntoView({ behavior: 'instant', block: 'start' });
            return true;
        }
    };

    // -------------------------------------------------------------------------
    // C3: ChatGPT API outline source
    // -------------------------------------------------------------------------
    const C3 = (function () {
        const TOKEN_TTL_MS = 60_000;
        let auth = null;
        let pageActive = true;
        const isChatGPTConversationPage = () => chatgptApi.conversationRef() !== null;

        const clearToken = state => {
            clearTimeout(state.expiryTimer);
            state.token = null;
        };

        const clearAuth = () => {
            if (auth) {
                clearToken(auth);
                auth.pendingToken = null;
                auth.identity = null;
                auth = null;
            }
        };

        const syncAuthScope = () => {
            if (modeState !== 'assisted') {
                clearAuth();
                return null;
            }
            const ref = chatgptApi.conversationRef();
            const scope = pageActive && ref?.kind === 'c' ? contextKey() : null;
            if (auth && auth.scope !== scope) {
                clearToken(auth);
                auth = null;
            }
            if (!auth && scope !== null) {
                auth = { scope, token: null, identity: null, pendingToken: null, expiryTimer: null };
            }
            return auth;
        };

        window.addEventListener?.('pagehide', () => {
            pageActive = false;
            syncAuthScope();
            Identity?.invalidateContext(false);
        });
        window.addEventListener?.('pageshow', () => { pageActive = true; });

        const isUsable = token => token?.expiresAt > Date.now();

        const makeToken = (value, sessionExpiry) => {
            if (!chatgptApi.isBearerToken(value)) return null;
            let expiresAt = Date.now() + TOKEN_TTL_MS;
            if (Number.isFinite(sessionExpiry)) expiresAt = Math.min(expiresAt, sessionExpiry);
            // An unverified JWT claim can only shorten the cache lifetime.
            const parts = value.split('.');
            if (parts.length === 3) {
                try {
                    const { exp } = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
                    if (Number.isFinite(exp)) expiresAt = Math.min(expiresAt, exp * 1000);
                } catch { /* opaque bearer or unreadable expiry */ }
            }
            const token = { value, expiresAt, refreshStarted: false };
            return isUsable(token) ? token : null;
        };

        const fetchSession = async () => {
            try {
                const res = await chatgptApi.session();
                if (res.status === 401 || res.status === 403) return { token: null, identity: null };
                if (!res.ok) return null;
                const data = await res.json();
                if (!chatgptApi.isBearerToken(data?.accessToken)) return { token: null, identity: null };
                const userId = chatgptApi.isAccountId(data.user?.id) ? data.user.id : '';
                const accountId = chatgptApi.isAccountId(data.account?.id) ? data.account.id : '';
                return {
                    token: makeToken(data.accessToken, Date.parse(data.expires)),
                    identity: { userId, accountId },
                };
            } catch {
                console.debug('[TOC C3] Session fetch failed');
                return null;
            }
        };

        const rememberToken = (state, token) => {
            state.token = token;
            state.expiryTimer = setTimeout(() => clearToken(state), Math.max(0, token.expiresAt - Date.now()));
            return token;
        };

        const resolveToken = async (state, rejected) => {
            if (syncAuthScope() !== state) return null;
            if (isUsable(state.token)) return state.token;
            clearToken(state);
            if (state.pendingToken) return state.pendingToken;
            if (rejected?.refreshStarted) return null;
            if (rejected) rejected.refreshStarted = true;

            state.pendingToken = fetchSession().then(session => {
                if (syncAuthScope() !== state || !session) return null;
                const { identity, token } = session;
                if (state.identity && (state.identity.userId !== identity?.userId
                    || state.identity.accountId !== identity?.accountId)) {
                    // This request started under the old identity. Publish the
                    // new credential only to the new scope and discard its work.
                    Identity.invalidateContext(true);
                    const next = syncAuthScope();
                    if (next) {
                        next.identity = identity;
                        if (isUsable(token)) rememberToken(next, token);
                    }
                    return null;
                }
                state.identity = identity;
                return isUsable(token) ? rememberToken(state, token) : null;
            }).finally(() => { state.pendingToken = null; });
            return state.pendingToken;
        };

        const MAX_PAGES = 5; // bounded pagination for mega-chats

        // 404-as-auth (live 2026-11-30): a conversation the account cannot
        // access returns 404 { detail: { code: "conversation_inaccessible" } }
        // These codes can warrant a token refresh, unlike a plain missing-conversation 404.
        const AUTH_ERROR_CODES = new Set([
            'conversation_inaccessible',
            'account_deactivated',
            'unauthorized',
            'invalid_token',
            'token_expired',
        ]);
        const AUTH_FAIL_MESSAGE_RE = /log ?in|sign ?in|unauthori[sz]ed|not authenticated/i;

        /**
         * Classify a failed response as an auth failure worth retrying:
         * 401/403 always; 404 only when the body carries one of the codes
         * above (or a login-ish message). A plain `conversation_not_found`
         * 404 must NEVER escalate — that is a genuinely absent conversation.
         */
        const isAuthFailure = (status, json) => {
            if (status === 401 || status === 403) return true;
            if (status !== 404) return false;
            if (!json || typeof json !== 'object') return false;
            const detail = (json.detail && typeof json.detail === 'object') ? json.detail
                : (json.error && typeof json.error === 'object') ? json.error : json;
            const code = detail.code || detail.error_code;
            if (typeof code === 'string' && AUTH_ERROR_CODES.has(code)) return true;
            const message = (typeof detail.message === 'string' && detail.message) || '';
            return AUTH_FAIL_MESSAGE_RE.test(message);
        };

        // All Bearer responses, including final retries, can retire the exact
        // cached credential they used. A late failure cannot evict a replacement.
        const fetchAuthorized = async (state, isCurrent, token, send) => {
            if (!isCurrent() || !isUsable(token)) return null;
            const response = await send(token.value);
            if (syncAuthScope() !== state) return null;
            let json = null;
            try { json = await response.json(); } catch { /* status may still classify the failure */ }
            if (syncAuthScope() !== state) return null;
            const rejected = !response.ok && isAuthFailure(response.status, json);
            if (rejected && state.token === token) clearToken(state);
            return isCurrent() ? { ok: response.ok, status: response.status, json, rejected } : null;
        };

        /**
         * A truncated mapping (partial response) looks like a short conversation.
         * Walk current_node → parent to the root: if any hop is missing the
         * response is incomplete and must not replace/seed the outline.
         */
        const isCompleteMapping = (mapping, currentNode) => {
            if (!mapping || typeof mapping !== 'object') return false;
            let id = currentNode || '';
            if (!id) {
                for (const [k, node] of Object.entries(mapping)) {
                    if (node && node.current) { id = k; break; }
                }
            }
            if (!id || !mapping[id]) return false;
            const seen = new Set();
            let steps = 0;
            while (id) {
                if (seen.has(id) || !mapping[id]) return false;
                seen.add(id);
                id = mapping[id].parent || '';
                if (++steps > 10000) return false;
            }
            return true;
        };

        /**
         * Bounded pagination fallback (mega-chats): the paginated endpoint returns
         * newest-first chunks; each older page is fetched with `before=<cursor>`
         * and prepended. Returns oldest→newest, or null when unavailable.
         */
        const fetchPaginatedMessages = async (convId, state, isCurrent, token, refresh) => {
            let all = [];
            let cursor = '';
            for (let page = 0; page < MAX_PAGES; page++) {
                if (!isCurrent()) return null;
                if (!isUsable(token)) token = await resolveToken(state);
                const fetchPage = () => fetchAuthorized(state, isCurrent, token,
                    value => chatgptApi.messages(convId, value, cursor, state.identity.accountId));
                let result = await fetchPage();
                if (result?.rejected) {
                    token = await refresh(token);
                    result = await fetchPage();
                    if (!result || result.rejected) return null;
                }
                if (!isCurrent()) return null;
                if (!result?.ok) break;
                const { json } = result;
                const pageMessages = Array.isArray(json && json.messages) ? json.messages : null;
                if (!pageMessages || pageMessages.length === 0) break;
                const seen = new Set(all.map(m => m && m.id));
                const older = pageMessages.filter(m => m && m.id && !seen.has(m.id));
                all = older.concat(all); // older pages go in front → oldest first
                const info = (json && (json.page_info || json.pageInfo)) || {};
                const hasPrev = info.has_previous_page === true || info.hasPreviousPage === true;
                const nextCursor = info.start_cursor || info.startCursor || '';
                if (!hasPrev || typeof nextCursor !== 'string' || !nextCursor) break;
                cursor = nextCursor;
            }
            if (all.length === 0) return null;
            // Pages are assumed oldest-first per chunk; when every message carries
            // create_time, sort ascending as a normalization safety net.
            if (all.every(m => m && typeof m.create_time === 'number')) {
                all = all.slice().sort((a, b) => a.create_time - b.create_time);
            }
            console.log(`[TOC C3] Paginated fallback produced ${all.length} messages`);
            return all.map((msg) => {
                const parts = (msg.content && Array.isArray(msg.content.parts)) ? msg.content.parts : [];
                const textParts = parts.filter(p => typeof p === 'string');
                return {
                    id: msg.id,
                    role: (msg.author && msg.author.role) || 'unknown',
                    text: textParts.join('\n'),
                    createTime: msg.create_time,
                    turnId: msg.id,
                    messageId: msg.id,
                    isVisible: !(msg.metadata && msg.metadata.is_visually_hidden_from_conversation === true),
                    isUserSystemMessage: !!(msg.metadata && msg.metadata.is_user_system_message === true),
                };
            });
        };

        const parseMapping = (mapping, currentNode) => {
            if (!mapping) return [];
            // Find current node
            let currentId = currentNode;
            if (!currentId) {
                for (const [id, node] of Object.entries(mapping)) {
                    if (node.current) { currentId = id; break; }
                }
            }
            if (!currentId) {
                // Fallback: latest create_time
                let latest = 0;
                for (const [id, node] of Object.entries(mapping)) {
                    if (node.message?.create_time > latest) {
                        latest = node.message.create_time;
                        currentId = id;
                    }
                }
            }
            if (!currentId) return [];

            // Walk parent chain to root, then reverse.
            // Guarded against missing parents and cycles (malformed mapping).
            const chain = [];
            const seen = new Set();
            let cur = mapping[currentId];
            let guard = 0;
            const maxNodes = Object.keys(mapping).length + 1;
            while (cur && guard++ < maxNodes) {
                const nodeKey = cur.id || (cur.message && cur.message.id);
                if (nodeKey) {
                    if (seen.has(nodeKey)) {
                        console.warn('[TOC C3] Cycle detected in mapping tree, stopping walk');
                        break;
                    }
                    seen.add(nodeKey);
                }
                if (cur.message) {
                    const msg = cur.message;
                    // Multimodal-safe (Trap 10): keep string parts only, never
                    // call .join() on arbitrary multimodal objects.
                    const parts = (msg.content && Array.isArray(msg.content.parts)) ? msg.content.parts : [];
                    const textParts = parts.filter(p => typeof p === 'string');
                    const text = textParts.join('\n');
                    chain.unshift({
                        id: msg.id,
                        role: (msg.author && msg.author.role) || 'unknown',
                        text,
                        createTime: msg.create_time,
                        turnId: msg.id,
                        messageId: msg.id,
                        isVisible: !(msg.metadata && msg.metadata.is_visually_hidden_from_conversation === true),
                        isUserSystemMessage: !!(msg.metadata && msg.metadata.is_user_system_message === true),
                        contentType: msg.content && msg.content.content_type,
                    });
                }
                cur = cur.parent ? mapping[cur.parent] : null;
            }
            return chain;
        };

        const fetchConversation = async (session = captureSession()) => {
            if (modeState !== 'assisted' || !pageActive || !isCurrentSession(session)) return null;
            const ref = chatgptApi.conversationRef();
            if (!ref) return null;
            const { id: convId, kind } = ref;

            try {
                let data = null;
                if (kind === 'share') {
                    try {
                        const res = await chatgptApi.share(convId);
                        if (res && res.ok) data = await res.json();
                        else console.warn(`[TOC C3] Share fetch failed: ${res && res.status}`);
                    } catch (e) { console.warn('[TOC C3] Share fetch error'); }
                } else {
                    // Try the plain mapping first, then the full mapping and
                    // bounded pagination. Every request uses the same workspace.
                    const state = syncAuthScope();
                    if (!state) return null;
                    const isCurrent = () => syncAuthScope() === state && isCurrentSession(session);
                    let token = await resolveToken(state);
                    let refreshed = false;
                    const refresh = async rejected => {
                        if (refreshed || !isCurrent()) return null;
                        refreshed = true;
                        return resolveToken(state, rejected);
                    };
                    let hadAuthorizedMapping = false;
                    for (const full of [false, true]) {
                        if (!isCurrent() || !token) return null;
                        if (!isUsable(token)) token = await resolveToken(state);
                        const doFetch = () => fetchAuthorized(state, isCurrent, token,
                            value => chatgptApi.conversation(convId, value, full, state.identity.accountId));
                        let result = await doFetch();
                        if (result?.rejected && !refreshed) {
                            const fresh = await refresh(token);
                            if (!fresh) return null;
                            token = fresh;
                            result = await doFetch();
                        }
                        if (!isCurrent()) return null;
                        if (!result?.ok) {
                            // A partial mapping confirms access. An endpoint-
                            // specific denial on the full mapping can still
                            // fall back to same-workspace pagination.
                            if (result?.rejected && (!hadAuthorizedMapping || result.status === 401)) return null;
                            console.warn(`[TOC C3] Candidate failed: ${result?.status}`);
                            continue;
                        }
                        hadAuthorizedMapping = true;
                        const { json } = result;
                        const mapping = json && (json.mapping || (json.conversation && json.conversation.mapping));
                        const cur = json && (json.current_node || json.current_node_id
                            || (json.conversation && (json.conversation.current_node || json.conversation.current_node_id)));
                        if (mapping && !isCompleteMapping(mapping, cur)) {
                            console.warn('[TOC C3] Incomplete mapping, trying next candidate');
                            continue;
                        }
                        data = json;
                        break;
                    }
                    if (!data) {
                        console.log('[TOC C3] Falling back to paginated messages endpoint');
                        if (!token || !isCurrent()) return null;
                        const paginated = await fetchPaginatedMessages(convId, state, isCurrent, token, refresh);
                        if (paginated && isCurrent()) {
                            paginated.forEach((m, i) => { m.apiIndex = i; });
                            try { paginated.apiTotal = paginated.length; } catch (e) { /* ignore */ }
                            console.log(`[TOC C3] Final ${paginated.length} messages with content (paginated)`);
                            return paginated;
                        }
                        console.warn('[TOC C3] No usable conversation data');
                        return null;
                    }
                }

                if (!data || modeState !== 'assisted' || !pageActive || !isCurrentSession(session)) return null;

                // Parse
                let messages = [];
                if (data.mapping) {
                    messages = parseMapping(data.mapping, data.current_node || data.currentNode);
                    console.log(`[TOC C3] Parsed ${messages.length} from mapping`);
                } else if (data.data?.mapping) {
                    messages = parseMapping(data.data.mapping, data.data.current_node);
                    console.log(`[TOC C3] Parsed ${messages.length} from data.mapping`);
                }
                // Fallback: linear_conversation (preserve response order)
                if (messages.length === 0) {
                    const linear = data.linear_conversation || data.data?.linear_conversation;
                    if (linear) {
                        messages = linear.filter(n => n.message).map(n => {
                            const msg = n.message;
                            const parts = (msg.content && Array.isArray(msg.content.parts)) ? msg.content.parts : [];
                            const textParts = parts.filter(p => typeof p === 'string');
                            return {
                                id: msg.id,
                                role: (msg.author && msg.author.role) || 'unknown',
                                text: textParts.join('\n'),
                                createTime: msg.create_time,
                                turnId: msg.id,
                                messageId: msg.id,
                                isVisible: !(msg.metadata && msg.metadata.is_visually_hidden_from_conversation === true),
                                isUserSystemMessage: !!(msg.metadata && msg.metadata.is_user_system_message === true),
                            };
                        });
                        console.log(`[TOC C3] Parsed ${messages.length} from linear_conversation`);
                    }
                }
                // Fallback: data.messages array
                if (messages.length === 0 && Array.isArray(data.messages)) {
                    messages = data.messages.map(msg => {
                        const parts = (msg.content && Array.isArray(msg.content.parts)) ? msg.content.parts : [];
                        const textParts = parts.filter(p => typeof p === 'string');
                        return {
                            id: msg.id,
                            role: (msg.author && msg.author.role) || 'unknown',
                            text: textParts.join('\n'),
                            createTime: msg.create_time,
                            turnId: msg.id,
                            messageId: msg.id,
                            isVisible: !(msg.metadata && msg.metadata.is_visually_hidden_from_conversation === true),
                            isUserSystemMessage: !!(msg.metadata && msg.metadata.is_user_system_message === true),
                        };
                    });
                    console.log(`[TOC C3] Parsed ${messages.length} from data.messages`);
                }

                // NEW UI (v1.9.2): record each message's position in the API branch.
                // The Navigator's ratio jump depends on it. Indices are assigned
                // BEFORE the empty/system filter so they stay conversation-accurate;
                // the pre-filter count rides along as `apiTotal` so the ratio
                // DENOMINATOR matches that index space. Mixing the filtered count with
                // unfiltered indices made every ratio jump overshoot (live: apiIndex
                // 239 with total 84 → a 100% jump for a mid-conversation message).
                const fullTotal = messages.length;
                // id → position map for the WHOLE chain. Row-creation below skips
                // hidden/system messages, but navigation still needs their position:
                // C6 finds them in the DOM and keys them by these ids, so without the
                // map those records stay position-less and the Navigator drifts
                // (live: window=[?,?] target=142 mounted=5).
                const indexById = new Map();
                messages.forEach((m, i) => {
                    m.apiIndex = i;
                    if (m.id) indexById.set(m.id, i);
                });
                // Filter out empty and system hidden
                messages = messages.filter(m => m.text && m.text.trim().length > 0);
                try { messages.apiTotal = fullTotal; } catch (e) { /* ignore */ }
                try { messages.indexById = indexById; } catch (e) { /* ignore */ }
                console.log(`[TOC C3] Final ${messages.length} of ${fullTotal} messages with content`);
                return messages;

            } catch (e) {
                console.warn('[TOC C3] Fetch error');
                return null;
            }
        };

        const fetchAndMerge = async (session = captureSession(), onUnavailable) => {
            if (modeState !== 'assisted' || !isChatGPTConversationPage() || !isCurrentSession(session)) return 0;
            const store = StoreManager.getStore();
            const messages = await fetchConversation(session);
            if (modeState !== 'assisted' || !isCurrentSession(session) || StoreManager.getStore() !== store) return 0;
            if (!messages) {
                if (modeState === 'assisted' && chatgptApi.conversationRef()?.kind === 'c') onUnavailable?.();
                return 0;
            }
            if (messages.length === 0) return 0;
            // Merge into the existing MessageStore: C3 user messages upgrade C1
            // placeholders by sequential user index (30-char validation), C3
            // assistants are inserted with stable UUIDs. C1 order and C6
            // geometry are preserved; no offsetTop is invented (API has none).
            // One guarded UI update follows a successful merge (see init).
            try {
                const eligible = messages.filter((m) => {
                    if (!m || !m.text || !m.text.trim()) return false;
                    if (m.isVisible === false) return false;
                    if (m.isUserSystemMessage === true) return false;
                    return m.role === 'user' || m.role === 'assistant';
                });
                if (eligible.length === 0) return 0;
                store.mergeC3Data(eligible);
                // Stamp the exact API position on EVERY record that exists in the
                // chain — including records the row-merge deliberately skips
                // (hidden/system user context that C6 still sees in the DOM). Row
                // creation and position stamping are separate concerns: without this,
                // DOM-keyed records carry no apiIndex and both direction signals fail.
                try {
                    const indexById = messages.indexById;
                    if (indexById && typeof indexById.get === 'function') {
                        // Publish so every record added/updated LATER (C6 scan, C7)
                        // is stamped automatically — the reason the list order used to
                        // break after a scan.
                        if (typeof store.setChainIndex === 'function') store.setChainIndex(indexById);
                        for (const rec of store.getAll()) {
                            let idx = null;
                            if (rec.id && indexById.has(rec.id)) idx = indexById.get(rec.id);
                            else if (rec.messageId && indexById.has(rec.messageId)) idx = indexById.get(rec.messageId);
                            if (idx !== null && idx !== undefined && rec.apiIndex !== idx) {
                                store.update(rec.id, { apiIndex: idx });
                            }
                        }
                        // Re-sort: the merge above sorted BEFORE these positions were
                        // known, so freshly stamped records would keep a heuristic slot.
                        try { store.sort(); } catch (e) { /* ignore */ }
                    }
                } catch (e) { /* never break the TOC */ }
                // Ratio-jump denominator: the FULL API branch length (pre-filter), which
                // shares the same index space as each message's apiIndex. Using the
                // filtered count here made every ratio jump overshoot.
                store.apiTotal = (typeof messages.apiTotal === 'number' && messages.apiTotal > 0)
                    ? messages.apiTotal
                    : messages.length;
                console.log(`[TOC C3] Merged ${eligible.length} messages, store now ${store.size()}`);
                return eligible.length;
            } catch (e) {
                console.warn('[TOC C3] Merge failed, keeping C1/C6 data');
                return 0;
            }
        };

        return { fetchConversation, fetchAndMerge, isChatGPTConversationPage, clearAuth, onContextChange: () => { syncAuthScope(); } };
    })();

    const makeGuardedUpdate = (session, onUpdate) => () => {
        if (!isCurrentSession(session)) return;
        try {
            if (typeof onUpdate === 'function') onUpdate();
        } catch (e) { /* ignore */ }
    };

    // Route paths and observed identity changes invalidate every reader.
    // Permalink query changes preserve the current route context.
    Identity?.onContextChange(() => {
        chatgptApi?.abortAll?.();
        C3.onContextChange();
        currentNavGen++;
        activeJumpToken++;
        C6.stop();
        C7.abort();
    });

    // Register ONE module-level storage listener for cross-tab domOnlyMode switches.
    window.TOC.safeStorage?.onChanged?.((updates) => {
        if (!updates || !Object.hasOwn(updates, 'domOnlyMode')) return;
        const nextMode = updates.domOnlyMode === true ? 'dom-only' : 'assisted';
        if (nextMode === modeState) return;
        modeState = nextMode;

        if (nextMode === 'dom-only') {
            chatgptApi?.abortAll?.();
            C3.clearAuth();
            currentNavGen++;
            activeJumpToken++;
            C7.abort();
            C6.stop();
            StoreManager.resetStore();
            try {
                if (window.TOC.uiInstance && typeof window.TOC.uiInstance.clearRenderedRows === 'function') {
                    window.TOC.uiInstance.clearRenderedRows();
                } else {
                    const tocEl = document.getElementById('toc-extension');
                    const list = tocEl && tocEl.querySelector('ul');
                    if (list && typeof list.replaceChildren === 'function') list.replaceChildren();
                }
            } catch (e) { /* ignore */ }
            if (activeSiteKey) {
                const session = captureSession();
                const guardedUpdate = makeGuardedUpdate(session, activeOnUpdate);
                C6.start(activeSiteKey, guardedUpdate, session);
            }
            return;
        }

        // Transition to 'assisted' (from 'dom-only' or 'unresolved')
        currentNavGen++;
        if (activeSiteKey) {
            const session = captureSession();
            const guardedUpdate = makeGuardedUpdate(session, activeOnUpdate);
            C6.stop();
            C6.start(activeSiteKey, guardedUpdate, session);
            if (activeSiteKey === 'chatgpt') {
                C3.fetchAndMerge(session, activeOnUnavailable).then((count) => {
                    if (count > 0 && isCurrentSession(session) && modeState === 'assisted') {
                        guardedUpdate();
                    }
                }).catch(() => { /* ignore */ });
            }
        }
    });

    // -------------------------------------------------------------------------
    // Public API
    // -------------------------------------------------------------------------
    return {
        C6,
        C7,
        Navigator,
        C3,
        findScrollContainer,
        isVirtualized,
        waitForElement,
        getMode: () => modeState,
        isDomOnlyMode: () => modeState === 'dom-only',
        // Start DOM indexing, resolve mode fail-closed, and schedule the ChatGPT API merge.
        async init(siteKey, onUpdate, onUnavailable) {
            currentNavGen++;
            const session = captureSession();
            activeSiteKey = siteKey;
            activeOnUpdate = onUpdate;
            activeOnUnavailable = onUnavailable;
            console.log(`[TOC Virtual] Init for ${siteKey} (gen ${session.navGen})`);
            const guardedUpdate = makeGuardedUpdate(session, onUpdate);

            if (!isCurrentSession(session)) return;

            C6.start(siteKey, guardedUpdate, session);

            const mode = await ensureModeResolved();
            if (!isCurrentSession(session)) return;

            // C3 covers ChatGPT conversations and shared chats in assisted mode only.
            if (siteKey === 'chatgpt' && mode === 'assisted') {
                setTimeout(async () => {
                    try {
                        if (!isCurrentSession(session) || modeState !== 'assisted') return;
                        const count = await C3.fetchAndMerge(session, onUnavailable);
                        if (count > 0 && isCurrentSession(session) && modeState === 'assisted') guardedUpdate();
                    } catch (e) { /* ignore */ }
                }, 1000);
            }
        },
        destroy() {
            // Invalidate current generation + abort active requests + cancel pending C6/C7
            currentNavGen++;
            activeJumpToken++;
            chatgptApi?.abortAll?.();
            C3.clearAuth();
            activeSiteKey = null;
            activeOnUpdate = null;
            activeOnUnavailable = null;
            C6.stop();
            C7.abort();
        },
        // Exposed for router/tests
        flashTarget: flashTargetOverlay,
        _isCurrentSession: isCurrentSession,
        _captureSession: captureSession,
        _getNavGen: () => currentNavGen,
    };
})();

console.log('[TOC] virtual.js loaded');
