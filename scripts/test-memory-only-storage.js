const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = name => readFileSync(join(__dirname, '../src', name), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const conversationId = '00000000-0000-4000-8000-000000000001';
const legacyKey = 'toc_chat_' + conversationId;
const legacyUrlKey = 'toc_chat_https://chatgpt.com/c/synthetic';
const chat = {
    conversationId,
    messageId: 'synthetic-message',
    accountId: 'synthetic-account',
    workspaceId: 'synthetic-workspace',
    accessToken: 'synthetic-token',
    text: 'Synthetic prompt',
    answerText: 'Synthetic answer',
};

function load(initial = {}, { callback = false, getKeys = false } = {}) {
    const data = { ...initial };
    const page = new Map();
    const reads = [];
    const writes = [];
    const removed = [];
    const changes = [];
    const storage = {
        local: {
            get: keys => {
                reads.push(keys && [...keys]);
                return Object.fromEntries((keys ?? Object.keys(data))
                    .filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
            },
            set: updates => {
                writes.push(plain(updates));
                Object.assign(data, updates);
            },
            remove: keys => {
                removed.push(...keys);
                for (const key of keys) delete data[key];
            },
        },
        onChanged: { addListener: listener => changes.push(listener) },
    };
    if (getKeys) storage.local.getKeys = () => Object.keys(data);
    for (const [name, operation] of Object.entries(storage.local)) {
        storage.local[name] = callback
            ? (arg, done) => done(operation(arg))
            : async arg => operation(arg);
    }

    const context = vm.createContext({
        [callback ? 'chrome' : 'browser']: { storage, runtime: {} },
        localStorage: {
            getItem: key => page.get(key) ?? null,
            setItem: (key, value) => page.set(key, value),
            removeItem: key => page.delete(key),
        },
    });
    context.window = context;
    for (const file of ['themes.js', 'storage.js', 'ui.js']) {
        vm.runInContext(source(file), context, { filename: file });
    }
    return { ...context.TOC, context, data, page, reads, writes, removed, changes };
}

for (const callback of [false, true]) {
    test(`allowlisted preferences round-trip through ${callback ? 'callback' : 'Promise'} storage`, async () => {
        const { safeStorage, writes } = load({}, { callback });
        const preferences = {
            themeMode: 'dark',
            themes: { chatgpt: '#aabbcc', gemini: 'slate' },
            showAnswers: true,
            domOnlyMode: true,
            stickyEnabled: true,
            preferredDockSide: 'left',
            dockedSide: 'left',
        };
        assert.equal(await safeStorage.set(preferences), true);
        assert.deepEqual(writes, [preferences]);
        const saved = plain(await safeStorage.get());
        assert.deepEqual(saved, preferences);
        assert.deepEqual(plain(await safeStorage.read()), { ok: true, settings: preferences });
    });
}

test('rejects conversation data as settings keys, nested fields and setting values', async () => {
    const { safeStorage, reads, writes, changes } = load({
        [legacyKey]: chat, ...chat, themeMode: chat.text,
        themes: { chatgpt: chat.accessToken, gemini: 'slate', ...chat },
    });
    assert.deepEqual(plain(await safeStorage.get()), { themes: { gemini: 'slate' } });
    assert.deepEqual(reads, [['themeMode', 'themes', 'showAnswers', 'domOnlyMode', 'stickyEnabled', 'preferredDockSide', 'dockedSide']]);
    const seen = [];
    safeStorage.onChanged(update => seen.push(plain(update)));
    changes[0]({
        [legacyKey]: { newValue: chat },
        themes: { newValue: { chatgpt: 'emerald', ...chat } },
        themeMode: { newValue: chat },
    }, 'local');
    assert.deepEqual(seen, [{ themes: { chatgpt: 'emerald' } }]);
    await safeStorage.set({
        ...chat, [legacyKey]: chat, cacheEnabled: true,
        themeMode: chat.text, dockedSide: chat.workspaceId, showAnswers: chat, domOnlyMode: 'yes',
        themes: { claude: chat.answerText, chatgpt: 'rose', ...chat },
    });
    assert.deepEqual(writes, [{ themes: { chatgpt: 'rose' } }]);
    assert.equal(await safeStorage.set(chat), false);
    assert.equal(writes.length, 1);
});

test('restores and resets only allowlisted numeric layout and boolean collapse state', () => {
    const { PositionManager, page } = load();
    const key = 'chatgpt-toc-position';
    const position = new PositionManager(key);
    page.set(key, JSON.stringify({ x: 2, y: 50, ...chat }));
    assert.deepEqual(plain(position.getSavedPosition()), { x: 2, y: 50 });
    position.savePosition(20, 30);
    position.saveSize(360, 420);
    position.saveCollapsedState(true);
    const restored = new PositionManager(key);
    assert.deepEqual(plain(restored.getSavedPosition()), { x: 20, y: 30 });
    assert.deepEqual(plain(restored.getSavedSize()), { width: 360, height: 420 });
    assert.equal(restored.getCollapsedState(), true);
    restored.saveSize(chat.text, 250);
    restored.saveCollapsedState(chat);
    new PositionManager(legacyKey).savePosition(20, 30);
    assert.deepEqual([...page], [
        [key, '{"x":20,"y":30}'],
        [key + '-size', '{"width":360,"height":420}'],
        [key + '-collapsed', 'true'],
    ]);
    page.set('unrelated', 'keep');
    restored.clearSavedLayout();
    assert.deepEqual([...page], [['unrelated', 'keep']]);
});

for (const getKeys of [false, true]) {
    test(`Firefox legacy cleanup is scoped and repeatable (${getKeys ? 'key enumeration' : 'storage fallback'})`, async () => {
        await checkCleanup(getKeys);
    });
}

async function checkCleanup(getKeys) {
    const manifest = JSON.parse(readFileSync(join(__dirname, '../manifests/firefox_manifest.json'), 'utf8'));
    const unrelated = { themeMode: 'system', 'toc_chat_unrelated_setting': 8, compactMode: true };
    const legacy = {
        [legacyKey]: chat, [legacyUrlKey]: chat, toc_chat_index: { [conversationId]: 1 },
        toc_cache_last_cleared_at: 123, cacheEnabled: false,
    };
    const { context, data, page, reads, removed, writes } = load({ ...unrelated, ...legacy }, { getKeys });
    page.set('unrelated', 'keep');
    const runtime = {
        getManifest: () => manifest,
        onInstalled: { addListener: fn => { runtime.installed = fn; } },
        onStartup: { addListener: fn => { runtime.startup = fn; } },
    };
    context.chrome = { runtime, commands: { onCommand: { addListener() {} } } };
    for (const file of manifest.background.scripts) {
        vm.runInContext(source(file), context, { filename: file });
    }
    await runtime.installed?.({ reason: 'update' });
    assert.deepEqual(data, unrelated);
    assert.deepEqual(new Set(removed), new Set(Object.keys(legacy)));
    await runtime.startup();
    await runtime.installed({ reason: 'install' });
    assert.equal(removed.length, Object.keys(legacy).length);
    assert.deepEqual(reads, getKeys ? [] : [null, null, null]);
    assert.deepEqual(writes, []);
    assert.deepEqual([...page], [['unrelated', 'keep']]);
}

test('API indexing, context switches and mounted-message fallback work without storage access', async () => {
    const { context, page, reads, writes } = load({ [legacyKey]: chat });
    const turn = { getBoundingClientRect: () => ({ top: 380, height: 40 }) };
    const thread = {
        tagName: 'DIV',
        className: 'thread-scroll-container',
        clientHeight: 400,
        scrollHeight: 1500,
        scrollTop: 0,
        contains: el => el === turn,
        getBoundingClientRect: () => ({ top: 0, height: 400 }),
        querySelector: selector => selector === '[data-turn-key="synthetic-message"]' ? turn : null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
    };
    const message = (id, role, text) => ({
        id, author: { role }, content: { content_type: 'text', parts: [text] },
    });
    const mapping = {
        prompt: { message: message(chat.messageId, 'user', chat.text) },
        answer: { parent: 'prompt', message: message('synthetic-reply', 'assistant', chat.answerText) },
    };
    const url = `https://chatgpt.com/c/${conversationId}`;
    let pollLocation;
    let mergeFromApi;
    let denyApi = false;
    Object.assign(context, {
        location: new URL(url),
        URL, URLSearchParams, AbortController,
        history: {},
        addEventListener() {},
        removeEventListener() {},
        setInterval: fn => { pollLocation = fn; },
        clearTimeout,
        setTimeout: (fn, delay) => {
            if (delay === 1000) mergeFromApi = fn;
            else return setTimeout(fn, delay).unref();
        },
        MutationObserver: class {
            observe() {}
            disconnect() {}
        },
        performance,
        document: {
            querySelector: selector => selector === '[data-turn-key]' ? turn : null,
            querySelectorAll: selector => {
                if (selector === '.thread-scroll-container') return [thread];
                return [];
            },
            getElementById: () => null,
        },
        fetch: async (requestUrl, options) => {
            if (requestUrl === 'https://chatgpt.com/api/auth/session') {
                return { url: requestUrl, ok: true, status: 200, json: async () => ({ accessToken: chat.accessToken }) };
            }
            if (denyApi) return { url: requestUrl, ok: false, status: 403, json: async () => ({}) };
            assert.equal(requestUrl, `https://chatgpt.com/backend-api/conversation/${conversationId}`);
            assert.equal(options.headers.Authorization, `Bearer ${chat.accessToken}`);
            return { url: requestUrl, ok: true, status: 200, json: async () => ({ mapping, current_node: 'answer' }) };
        },
    });
    for (const file of ['store.js', 'chatgpt-api.js', 'virtual.js']) {
        vm.runInContext(source(file), context, { filename: file });
    }
    const { Virtual, StoreManager, SearchManager } = context.TOC;
    const updateSizes = [];
    await Virtual.init('chatgpt', () => updateSizes.push(StoreManager.getStore().size()));
    assert.equal(StoreManager.getStore().size(), 0);
    await mergeFromApi();
    assert.deepEqual(updateSizes, [0, 2]);
    const store = StoreManager.getStore();
    assert.equal(store.apiTotal, 2);
    assert.equal(store.getById(chat.messageId).apiIndex, 0);
    const [row] = store.toLegacyQueries();
    assert.equal(row.text, chat.text);
    assert.equal(row.answer, chat.answerText);
    const searchInput = { value: 'answer', addEventListener() {} };
    const search = new SearchManager(searchInput, { addEventListener() {} });
    const item = {
        style: {},
        querySelector: () => ({ textContent: row.text }),
        getAttribute: () => row.answer,
    };
    search.setListItems([item]);
    search.updateSearchResults();
    assert.equal(item.style.display, '');
    searchInput.value = 'no match';
    search.updateSearchResults();
    assert.equal(item.style.display, 'none');
    assert.equal(await Virtual.Navigator.navigateTo(row._storeId, 'chatgpt'), true);
    assert.equal(thread.scrollTop, 200);
    context.location = new URL(url + '?unrelated=1');
    pollLocation();
    assert.equal(StoreManager.getStore(), store);
    context.location = new URL(`https://chatgpt.com/w/synthetic-workspace/c/${conversationId}`);
    pollLocation();
    assert.equal(StoreManager.getStore().size(), 0);
    assert.equal(Virtual.C6.scanCurrent('chatgpt'), 0);
    assert.equal(await Virtual.Navigator.navigateTo(row._storeId, 'chatgpt'), false);
    context.location = new URL('https://chatgpt.com/c/00000000-0000-4000-8000-000000000002');
    pollLocation();
    assert.equal(StoreManager.getStore().size(), 0);
    assert.equal(store.size(), 0);

    // A denied API request in the current context leaves mounted prompts usable.
    denyApi = true;
    turn.getAttribute = name => name === 'data-turn-key' ? chat.messageId : null;
    turn.querySelector = selector => selector === '[data-user-message-bubble]' ? { textContent: 'Mounted prompt' } : null;
    thread.querySelectorAll = selector => selector === '[data-turn-key]' ? [turn] : [];
    let unavailable = false;
    await Virtual.init('chatgpt', () => {}, () => { unavailable = true; });
    await mergeFromApi();
    assert.equal(unavailable, true);
    assert.equal(StoreManager.getStore().apiTotal, null);
    const [mounted] = StoreManager.getStore().toLegacyQueries();
    assert.equal(mounted.text, 'Mounted prompt');
    assert.equal(await Virtual.Navigator.navigateTo(mounted._storeId, 'chatgpt'), true);
    const settingsKeys = plain(vm.runInContext('SETTINGS_KEYS', context));
    assert.ok(reads.length >= 1);
    assert.ok(reads.every(keys => Array.isArray(keys) && JSON.stringify(keys) === JSON.stringify(settingsKeys)));
    assert.deepEqual(writes, []);
    assert.equal(page.size, 0);
});
