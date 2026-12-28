const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = name => readFileSync(join(__dirname, '../src', name), 'utf8');
const origin = 'https://chatgpt.com';
const convId = '00000000-0000-4000-8000-000000000001';
const convId2 = '00000000-0000-4000-8000-000000000002';
const token = 'synthetic.token';

function createEnv({
    href = `${origin}/c/${convId}`,
    storageRead = async () => ({}),
    fetchImpl = async (url) => ({ url, ok: true, status: 200, json: async () => ({}) }),
    mountedTurns = [],
    newUi = true,
    geminiTurns = [],
} = {}) {
    const location = new URL(href);
    const storageListeners = [];
    const fetchCalls = [];
    const scrollCalls = [];
    const toasts = [];
    const timers = new Map();
    let nextTimer = 0;
    let pollLocation;
    let observerCount = 0;
    let activeObservers = 0;
    const thread = {
        tagName: 'DIV',
        className: 'thread-scroll-container',
        clientHeight: 400,
        scrollHeight: 4000,
        scrollTop: 0,
        contains: el => mountedTurns.includes(el),
        getBoundingClientRect: () => ({ top: 0, bottom: 400, height: 400, width: 600 }),
        querySelector: sel => {
            if (sel.startsWith('[data-turn-key="')) {
                const id = sel.slice('[data-turn-key="'.length, -2);
                return mountedTurns.find(t => t.getAttribute('data-turn-key') === id) || null;
            }
            return null;
        },
        querySelectorAll: sel => sel === '[data-turn-key]' ? (newUi ? mountedTurns : []) : [],
        addEventListener() {},
        removeEventListener() {},
        scrollTo: opts => scrollCalls.push({ target: 'thread', opts }),
    };
    const gemScroller = {
        tagName: 'INFINITE-SCROLLER',
        className: 'chat-history',
        clientHeight: 400,
        scrollHeight: 3000,
        scrollTop: 0,
        offsetParent: {},
        getBoundingClientRect: () => ({ top: 0, bottom: 400, height: 400, width: 600 }),
        querySelectorAll: () => geminiTurns,
        addEventListener() {},
        removeEventListener() {},
        scrollTo: opts => scrollCalls.push({ target: 'gemini', opts }),
    };
    const panelList = {
        children: [],
        replaceChildren() { this.children = []; },
    };
    const countEl = { textContent: '', title: '', classList: { remove() {}, add() {} } };
    const scanBtn = { title: '', classList: { remove() {}, add() {}, contains: () => false } };
    const panel = {
        querySelector: sel => {
            if (sel === 'ul') return panelList;
            if (sel === '.toc-count') return countEl;
            if (sel === '#toc-scan-btn') return scanBtn;
            return null;
        },
    };
    const historyCalls = [];
    const context = vm.createContext({
        URL, URLSearchParams, AbortController, Event, PopStateEvent: class extends Event { constructor(t) { super(t); } },
        performance,
        location,
        atob,
        history: { replaceState: (...args) => historyCalls.push(args) },
        addEventListener() {},
        removeEventListener() {},
        setInterval: fn => { pollLocation = fn; return 0; },
        setTimeout: (fn, delay = 0) => {
            const id = ++nextTimer;
            timers.set(id, { fn, delay });
            return id;
        },
        clearTimeout: id => timers.delete(id),
        requestAnimationFrame: fn => setTimeout(fn, 0),
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ overflowY: 'auto', flexDirection: 'column', getPropertyValue: () => '' }),
        MutationObserver: class {
            constructor() { observerCount++; activeObservers++; }
            observe() {}
            disconnect() { activeObservers = Math.max(0, activeObservers - 1); }
        },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        console: { log() {}, debug() {}, warn() {}, error() {} },
        browser: {
            storage: {
                local: { get: keys => storageRead(keys), set: async () => {} },
                onChanged: { addListener: fn => storageListeners.push(fn) },
            },
            runtime: {
                id: 'synthetic-addon',
                getManifest: () => ({ manifest_version: 2, version: '0.1.0' }),
                getURL: f => `moz-extension://synthetic/${f}`,
                onMessage: { addListener() {} },
            },
        },
        document: {
            body: { appendChild() {}, tagName: 'BODY', className: '' },
            head: {},
            documentElement: {},
            hidden: false,
            addEventListener() {},
            removeEventListener() {},
            createElement: () => ({
                className: '', textContent: '', style: { setProperty() {}, removeProperty() {} },
                setAttribute() {}, appendChild() {}, remove() {}, classList: { add() {}, remove() {}, toggle() {} },
            }),
            getElementById: id => id === 'toc-extension' ? panel : null,
            querySelector: sel => {
                if (sel === '[data-turn-key]') return newUi ? (mountedTurns[0] || null) : null;
                if (sel === '#toc-extension #toc-scan-btn') return scanBtn;
                if (sel === '#toc-extension .toc-count') return countEl;
                if (sel === '[data-message-id="legacy-mounted"]') {
                    return mountedTurns.find(t => t.getAttribute('data-message-id') === 'legacy-mounted') || null;
                }
                if (sel.startsWith('[data-toc-item-index=')) {
                    scrollCalls.push({ target: 'bar-click', sel });
                    return { click() { scrollCalls.push({ target: 'bar-clicked', sel }); } };
                }
                return null;
            },
            querySelectorAll: sel => {
                if (sel === '.thread-scroll-container') return [thread];
                if (sel === 'infinite-scroller.chat-history') return [gemScroller];
                if (sel === '[data-turn-key]') return newUi ? mountedTurns : [];
                return [];
            },
        },
        fetch: async (url, opts) => {
            fetchCalls.push({ url, opts });
            return fetchImpl(url, opts);
        },
    });
    context.window = context;
    for (const file of ['themes.js', 'storage.js', 'store.js', 'chatgpt-api.js', 'virtual.js', 'ui.js']) {
        vm.runInContext(source(file), context, { filename: file });
    }
    const emitStorageChange = (changes, area = 'local') => {
        for (const fn of storageListeners) fn(changes, area);
    };
    const flushDelayTimers = async (targetDelay) => {
        const due = [...timers.entries()].filter(([, t]) => t.delay === targetDelay);
        for (const [id, t] of due) {
            timers.delete(id);
            await t.fn();
        }
    };
    const navigate = (path) => {
        location.href = origin + path;
        pollLocation();
    };
    return {
        context, TOC: context.TOC, fetchCalls, scrollCalls, historyCalls, toasts,
        emitStorageChange, flushDelayTimers, navigate, panelList, countEl, scanBtn,
        getStorageListenerCount: () => storageListeners.length,
        getObserverStats: () => ({ observerCount, activeObservers }),
        thread, gemScroller,
    };
}

function makeTurn(key, text, msgId = key) {
    return {
        isConnected: true,
        offsetTop: 10,
        getAttribute: name => {
            if (name === 'data-turn-key') return key;
            if (name === 'data-message-id') return msgId;
            return null;
        },
        getBoundingClientRect: () => ({ top: 100, bottom: 200, left: 0, width: 300, height: 100 }),
        querySelector: sel => {
            if (sel === '[data-user-message-bubble]') return { textContent: text };
            return null;
        },
        scrollIntoView: () => {},
    };
}

const sessionRes = url => ({ url, ok: true, status: 200, json: async () => ({ accessToken: token }) });
const mappingRes = (url, msgText = 'API Prompt') => ({
    url, ok: true, status: 200,
    json: async () => ({
        current_node: convId,
        mapping: {
            [convId]: { message: { id: convId, author: { role: 'user' }, content: { parts: [msgText] } } },
        },
    }),
});

test('startup fails closed while settings read is delayed >1000ms and resolves cleanly', async () => {
    let resolveRead;
    const readPromise = new Promise(r => { resolveRead = r; });
    const env = createEnv({
        storageRead: () => readPromise,
        fetchImpl: async url => url.includes('/session') ? sessionRes(url) : mappingRes(url),
    });
    assert.equal(env.TOC.Virtual.getMode(), 'unresolved');
    const initPromise = env.TOC.Virtual.init('chatgpt', () => {});
    await env.flushDelayTimers(1000);
    assert.equal(env.fetchCalls.length, 0);
    assert.equal(await env.TOC.Virtual.C3.fetchAndMerge(), 0);
    assert.equal(env.fetchCalls.length, 0);

    resolveRead({ domOnlyMode: false });
    await initPromise;
    assert.equal(env.TOC.Virtual.getMode(), 'assisted');
    await env.flushDelayTimers(1000);
    await new Promise(r => setImmediate(r));
    assert.ok(env.fetchCalls.length >= 1);
});

test('failed storage read stays unresolved fail-closed with zero requests until valid onChanged', async () => {
    let unavailable = 0;
    const env = createEnv({
        storageRead: async () => { throw new Error('storage boom'); },
        fetchImpl: async url => url.includes('/session') ? sessionRes(url) : mappingRes(url),
    });
    await env.TOC.Virtual.init('chatgpt', () => {}, () => { unavailable++; });
    assert.equal(env.TOC.Virtual.getMode(), 'unresolved');
    await env.flushDelayTimers(1000);
    assert.equal(await env.TOC.Virtual.C3.fetchConversation(), null);
    assert.equal(await env.TOC.Virtual.C3.fetchAndMerge(undefined, () => { unavailable++; }), 0);
    assert.equal(env.fetchCalls.length, 0);
    assert.equal(unavailable, 0);

    env.emitStorageChange({ domOnlyMode: { newValue: false } });
    await new Promise(r => setImmediate(r));
    assert.equal(env.TOC.Virtual.getMode(), 'assisted');
    assert.ok(env.fetchCalls.length >= 1);
});

test('clean empty storage read defaults to assisted mode', async () => {
    const env = createEnv({
        storageRead: async () => ({}),
        fetchImpl: async url => url.includes('/session') ? sessionRes(url) : mappingRes(url),
    });
    await env.TOC.Virtual.init('chatgpt', () => {});
    assert.equal(env.TOC.Virtual.getMode(), 'assisted');
    await env.flushDelayTimers(1000);
    await new Promise(r => setImmediate(r));
    assert.ok(env.fetchCalls.some(c => c.url.includes('/api/auth/session')));
});

test('persisted domOnlyMode true gates /c/, /share/, session, conversation, and messages silently', async () => {
    for (const href of [`${origin}/c/${convId}`, `${origin}/share/${convId}`]) {
        let unavailable = 0;
        const env = createEnv({
            href,
            storageRead: async () => ({ domOnlyMode: true }),
        });
        await env.TOC.Virtual.init('chatgpt', () => {}, () => { unavailable++; });
        assert.equal(env.TOC.Virtual.getMode(), 'dom-only');
        await env.flushDelayTimers(1000);
        assert.equal(await env.TOC.Virtual.C3.fetchConversation(), null);
        assert.equal(await env.TOC.Virtual.C3.fetchAndMerge(undefined, () => { unavailable++; }), 0);
        assert.equal(env.fetchCalls.length, 0);
        assert.equal(unavailable, 0);
    }
});

test('chatgptApi rejects non-AbortSignal argument and abortAll cancels active requests', async () => {
    let seenSignal;
    const env = createEnv({
        fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
            seenSignal = opts.signal;
            opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    assert.equal((await env.TOC.chatgptApi.session({ method: 'POST' })).ok, false);
    assert.equal((await env.TOC.chatgptApi.share(convId, 'not-a-signal')).ok, false);
    assert.equal((await env.TOC.chatgptApi.conversation(convId, token, false, '', {})).ok, false);
    assert.equal((await env.TOC.chatgptApi.messages(convId, token, '', '', 123)).ok, false);
    assert.equal(env.fetchCalls.length, 0);

    const p = env.TOC.chatgptApi.session();
    assert.ok(seenSignal);
    assert.equal(seenSignal.aborted, false);
    env.TOC.chatgptApi.abortAll();
    assert.equal(seenSignal.aborted, true);
    assert.equal((await p).ok, false);
});

test('mid-flight toggle to DOM-only aborts fetch, clears store and search hits, rebuilds mounted turns preserving search, and rejects late response even after toggle back', async () => {
    const mounted = makeTurn('mounted-1', 'Mounted alpha prompt');
    let resolveMapping;
    let firstAborted = false;
    let mapCalls = 0;
    const env = createEnv({
        storageRead: async () => ({ domOnlyMode: false }),
        mountedTurns: [mounted],
        fetchImpl: (url, opts) => {
            if (url.includes('/session')) return Promise.resolve(sessionRes(url));
            mapCalls++;
            if (mapCalls === 1) return Promise.resolve(mappingRes(url, 'Initial API message'));
            if (mapCalls === 2) {
                opts.signal.addEventListener('abort', () => { firstAborted = true; });
                return new Promise(r => { resolveMapping = r; });
            }
            return Promise.resolve(mappingRes(url, 'Recovered API message'));
        },
    });
    const searchInput = { value: 'alpha' };
    let searchRefreshes = 0;
    let lastItems = ['stale'];
    env.TOC.uiInstance = {
        clearRenderedRows() {
            env.panelList.replaceChildren();
            lastItems = [];
            searchRefreshes++;
        },
    };
    const updates = [];
    await env.TOC.Virtual.init('chatgpt', () => updates.push(env.TOC.StoreManager.getStore().size()));
    await env.flushDelayTimers(1000);
    await new Promise(r => setImmediate(r));
    assert.equal(env.TOC.StoreManager.getStore().has(convId), true);

    const staleInFlight = env.TOC.Virtual.C3.fetchAndMerge();
    await new Promise(r => setImmediate(r));
    // Toggle to DOM-only mid-flight
    env.emitStorageChange({ domOnlyMode: { newValue: true } });
    assert.equal(firstAborted, true);
    assert.equal(env.TOC.Virtual.getMode(), 'dom-only');
    assert.deepEqual(lastItems, []);
    assert.equal(searchInput.value, 'alpha');
    assert.equal(searchRefreshes, 1);
    assert.equal(env.TOC.StoreManager.getStore().has(convId), false);
    assert.equal(env.TOC.StoreManager.getStore().has('mounted-1:user'), true);

    // Unrelated setting change does NOT reset store or trigger API
    const callsBeforeTheme = env.fetchCalls.length;
    const storeRef = env.TOC.StoreManager.getStore();
    env.emitStorageChange({ themeMode: { newValue: 'dark' }, dockedSide: { newValue: 'left' } });
    assert.equal(env.TOC.StoreManager.getStore(), storeRef);
    assert.equal(env.fetchCalls.length, callsBeforeTheme);

    // Toggle back to assisted BEFORE stale response resolves
    env.emitStorageChange({ domOnlyMode: { newValue: false } });
    await new Promise(r => setImmediate(r));
    assert.equal(env.TOC.Virtual.getMode(), 'assisted');
    // Now resolve the old stale mapping with a poison message
    resolveMapping(mappingRes(`${origin}/backend-api/conversation/${convId}`, 'STALE POISON'));
    assert.equal(await staleInFlight, 0);
    const texts = env.TOC.StoreManager.getStore().getAll().map(m => m.text);
    assert.ok(!texts.includes('STALE POISON'));
    assert.ok(texts.includes('Recovered API message'));
    assert.equal(env.getStorageListenerCount(), 1);
});

test('DOM-only route switch resets store with zero requests and C7.scan does not scroll on ChatGPT or Gemini', async () => {
    const turn = makeTurn('cg-1', 'ChatGPT mounted');
    const env = createEnv({
        storageRead: async () => ({ domOnlyMode: true }),
        mountedTurns: [turn],
    });
    await env.TOC.Virtual.init('chatgpt', () => {});
    env.navigate(`/c/${convId2}`);
    await env.TOC.Virtual.init('chatgpt', () => {});
    await env.flushDelayTimers(1000);
    assert.equal(env.fetchCalls.length, 0);

    let cgMeta = null;
    await env.TOC.Virtual.C7.scan('chatgpt', () => {}, (_f, meta) => { cgMeta = meta; });
    assert.deepEqual(JSON.parse(JSON.stringify(cgMeta)), { domOnly: true });
    assert.equal(env.scrollCalls.length, 0);

    // Gemini DOM-only scan
    const gemEnv = createEnv({
        href: 'https://gemini.google.com/app/abcdef123456',
        storageRead: async () => ({ domOnlyMode: true }),
    });
    await gemEnv.TOC.Virtual.init('gemini', () => {});
    let gemMeta = null;
    await gemEnv.TOC.Virtual.C7.scan('gemini', () => {}, (_f, meta) => { gemMeta = meta; });
    assert.deepEqual(JSON.parse(JSON.stringify(gemMeta)), { domOnly: true });
    assert.equal(gemEnv.scrollCalls.length, 0);
    assert.equal(gemEnv.fetchCalls.length, 0);
});

test('DOM-only ChatGPT jumps allow mounted turns and refuse unmounted turns in new and legacy UI', async () => {
    const mounted = makeTurn('m1', 'Mounted turn');
    const env = createEnv({
        storageRead: async () => ({ domOnlyMode: true }),
        mountedTurns: [mounted],
        newUi: true,
    });
    await env.TOC.Virtual.init('chatgpt', () => {});
    const store = env.TOC.StoreManager.getStore();
    store.add({ id: 'm1', role: 'user', text: 'Mounted turn', turnId: 'm1' });
    store.add({ id: 'u1', role: 'user', text: 'Unmounted turn', turnId: convId, offsetTop: 500, apiIndex: 0 });
    store.apiTotal = 10;

    assert.equal(await env.TOC.Virtual.Navigator.navigateTo('m1', 'chatgpt'), true);
    assert.equal(await env.TOC.Virtual.Navigator.navigateTo('u1', 'chatgpt'), false);
    assert.equal(env.TOC.Virtual.Navigator.lastAbortReason, 'dom-only-unmounted');
    assert.equal(env.historyCalls.length, 0);
    assert.equal(env.scrollCalls.length, 0);

    // UI _navigateRow skips fallbackId and shows exact DOM-only toast
    const uiToasts = [];
    await env.TOC.UI.prototype._navigateRow.call({
        config: { platformKey: 'chatgpt' },
        isNavigating: false,
        _navSessionId: 0,
        _navOriginalCount: null,
        showToast: msg => uiToasts.push(msg),
    }, null, 'u1', 'toc-question-1', null);
    assert.deepEqual(uiToasts, ['Message not loaded — scroll manually in DOM-only mode']);

    // Legacy UI
    const legacyMounted = makeTurn('legacy-mounted', 'Legacy mounted', 'legacy-mounted');
    const legacyEnv = createEnv({
        storageRead: async () => ({ domOnlyMode: true }),
        mountedTurns: [legacyMounted],
        newUi: false,
    });
    await legacyEnv.TOC.Virtual.init('chatgpt', () => {});
    const lStore = legacyEnv.TOC.StoreManager.getStore();
    lStore.add({ id: 'lm', role: 'user', text: 'Legacy mounted', messageId: 'legacy-mounted' });
    lStore.add({ id: 'lu', role: 'user', text: 'Legacy unmounted', messageId: 'missing', offsetTop: 800, promptBarIndex: 0 });
    assert.equal(await legacyEnv.TOC.Virtual.Navigator.navigateTo('lm', 'chatgpt'), true);
    assert.equal(await legacyEnv.TOC.Virtual.Navigator.navigateTo('lu', 'chatgpt'), false);
    assert.equal(legacyEnv.TOC.Virtual.Navigator.lastAbortReason, 'dom-only-unmounted');
    assert.equal(legacyEnv.scrollCalls.length, 0);
});

test('single-shot recovery on Gemini makes zero API calls and creates no duplicate observers', async () => {
    const env = createEnv({
        href: 'https://gemini.google.com/app/abcdef123456',
        storageRead: async () => ({ domOnlyMode: true }),
    });
    await env.TOC.Virtual.init('gemini', () => {});
    const initialActive = env.getObserverStats().activeObservers;
    assert.equal(initialActive, 2); // <head> route observer + C6 observer
    env.emitStorageChange({ domOnlyMode: { newValue: false } });
    await new Promise(r => setImmediate(r));
    assert.equal(env.TOC.Virtual.getMode(), 'assisted');
    assert.equal(env.getObserverStats().activeObservers, initialActive);
    assert.equal(env.fetchCalls.length, 0);
    assert.equal(env.getStorageListenerCount(), 1);
});

test('popup toggle-dom-only-mode loads, persists, and resets cleanly', async () => {
    const makeEl = () => ({
        textContent: '', title: '', value: '', checked: false,
        classList: { add() {}, remove() {}, toggle() {} },
        style: { setProperty() {}, removeProperty() {}, backgroundColor: '' },
        dataset: {},
        querySelector: () => makeEl(),
        querySelectorAll: () => [],
        appendChild() {},
        setAttribute() {},
        addEventListener(type, fn) { this['_on_' + type] = fn; },
    });
    const els = new Map();
    const getEl = id => { if (!els.has(id)) els.set(id, makeEl()); return els.get(id); };
    const writes = [];
    let domLoaded;
    const ctx = vm.createContext({
        URL, Set, JSON,
        document: {
            addEventListener: (type, fn) => { if (type === 'DOMContentLoaded') domLoaded = fn; },
            getElementById: getEl,
            querySelector: () => makeEl(),
            querySelectorAll: () => [],
            createElement: makeEl,
            createElementNS: makeEl,
            body: makeEl(),
        },
        matchMedia: () => ({ matches: false }),
        setTimeout: () => 0,
        clearTimeout() {},
        chrome: {
            runtime: { getManifest: () => ({ manifest_version: 2, version: '0.1.0' }), lastError: null },
            tabs: { query: (_q, cb) => { if (cb) cb([]); return Promise.resolve([]); }, sendMessage() {} },
        },
    });
    ctx.window = ctx;
    vm.runInContext(source('themes.js'), ctx, { filename: 'themes.js' });
    ctx.TOC = {
        safeStorage: {
            get: async () => ({ domOnlyMode: true }),
            set: async u => { writes.push(JSON.parse(JSON.stringify(u))); return true; },
        },
    };
    vm.runInContext(source('popup.js'), ctx, { filename: 'popup.js' });
    await domLoaded();
    const toggle = getEl('toggle-dom-only-mode');
    assert.equal(toggle.checked, true);
    toggle.checked = false;
    toggle._on_change();
    assert.deepEqual(writes[0], { domOnlyMode: false });
    await getEl('reset-defaults')._on_click();
    assert.equal(toggle.checked, false);
    assert.equal(writes[1].domOnlyMode, false);
});
