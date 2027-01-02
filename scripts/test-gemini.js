const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = name => readFileSync(join(__dirname, '../src', name), 'utf8');

class FakeClassList {
    constructor(el) { this.el = el; }
    _set() { return new Set((this.el.attrs.class || '').split(/\s+/).filter(Boolean)); }
    _save(set) { this.el.attrs.class = [...set].join(' '); }
    contains(name) { return this._set().has(name); }
    add(...names) { const s = this._set(); names.forEach(n => s.add(n)); this._save(s); }
    remove(...names) { const s = this._set(); names.forEach(n => s.delete(n)); this._save(s); }
    toggle(name, force) {
        const s = this._set();
        const on = force === undefined ? !s.has(name) : !!force;
        if (on) s.add(name); else s.delete(name);
        this._save(s);
        return on;
    }
}

class FakeNode {
    constructor(nodeType, nodeValue = '') {
        this.nodeType = nodeType;
        this.nodeValue = nodeValue;
        this.parentElement = null;
        this.parentNode = null;
    }
    get previousSibling() {
        if (!this.parentElement) return null;
        const i = this.parentElement.childNodes.indexOf(this);
        return i > 0 ? this.parentElement.childNodes[i - 1] : null;
    }
}

function matchSimple(el, sel) {
    if (!el || el.nodeType !== 1) return false;
    sel = sel.trim();
    if (!sel) return false;
    let rest = sel;
    // Attribute selectors
    const attrs = [];
    rest = rest.replace(/\[([^\]]+)\]/g, (_, body) => {
        const m = body.match(/^([a-zA-Z0-9_-]+)(?:(\^=|\$=|\*=|=)(['"]?)(.*?)\3)?$/);
        if (m) attrs.push(m);
        return '';
    });
    // IDs
    const ids = [];
    rest = rest.replace(/#([a-zA-Z0-9_-]+)/g, (_, id) => { ids.push(id); return ''; });
    // Classes
    const classes = [];
    rest = rest.replace(/\.([a-zA-Z0-9_-]+)/g, (_, cls) => { classes.push(cls); return ''; });
    const tag = rest.trim().toLowerCase();
    if (tag && tag !== '*' && el.tagName.toLowerCase() !== tag) return false;
    for (const id of ids) if (el.id !== id) return false;
    for (const cls of classes) if (!el.classList.contains(cls)) return false;
    for (const [, name, op, , rawVal] of attrs) {
        if (!Object.hasOwn(el.attrs, name)) return false;
        const actual = String(el.attrs[name]);
        if (op === '=' && actual !== rawVal) return false;
        if (op === '^=' && !actual.startsWith(rawVal)) return false;
        if (op === '$=' && !actual.endsWith(rawVal)) return false;
        if (op === '*=' && !actual.includes(rawVal)) return false;
    }
    return true;
}

function splitTopLevel(str, delim) {
    const out = [];
    let buf = '';
    let bracket = 0;
    let quote = '';
    for (const ch of str) {
        if (quote) {
            buf += ch;
            if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            buf += ch;
        } else if (ch === '[') {
            bracket++;
            buf += ch;
        } else if (ch === ']') {
            bracket--;
            buf += ch;
        } else if (ch === delim && bracket === 0) {
            out.push(buf.trim());
            buf = '';
        } else {
            buf += ch;
        }
    }
    if (buf.trim()) out.push(buf.trim());
    return out;
}

function matchesSelector(el, selector) {
    if (!el || el.nodeType !== 1 || !selector) return false;
    return splitTopLevel(selector, ',').some(group => {
        const parts = splitTopLevel(group, ' ').filter(Boolean);
        if (!parts.length) return false;
        if (!matchSimple(el, parts[parts.length - 1])) return false;
        let cur = el.parentElement;
        for (let i = parts.length - 2; i >= 0; i--) {
            while (cur && !matchSimple(cur, parts[i])) cur = cur.parentElement;
            if (!cur) return false;
            cur = cur.parentElement;
        }
        return true;
    });
}

class FakeElement extends FakeNode {
    constructor(tagName, attrs = {}, children = []) {
        super(1);
        this.tagName = tagName.toUpperCase();
        this.nodeName = this.tagName;
        this.attrs = {};
        for (const [k, v] of Object.entries(attrs)) {
            if (v !== undefined && v !== null) this.attrs[k] = String(v);
        }
        this.childNodes = [];
        this.classList = new FakeClassList(this);
        this.style = {
            _props: new Map(),
            setProperty(k, v) { this._props.set(k, v); },
            getPropertyValue(k) { return this._props.get(k) || ''; },
            removeProperty(k) { this._props.delete(k); },
        };
        this.offsetTop = 0;
        this.offsetHeight = 100;
        this.offsetParent = {};
        this.clientHeight = 500;
        this.scrollHeight = 500;
        this.scrollTop = 0;
        this._overflowY = 'visible';
        this.scrolledTo = [];
        this.scrolledIntoView = [];
        this.listeners = new Map();
        this.isConnected = true;
        for (const child of children) this.appendChild(child);
    }
    get id() { return this.attrs.id || ''; }
    set id(v) { if (v) this.attrs.id = String(v); else delete this.attrs.id; }
    get className() { return this.attrs.class || ''; }
    set className(v) { this.attrs.class = String(v); }
    get children() { return this.childNodes.filter(n => n.nodeType === 1); }
    get nextElementSibling() {
        if (!this.parentElement) return null;
        const siblings = this.parentElement.children;
        const i = siblings.indexOf(this);
        return i >= 0 && i + 1 < siblings.length ? siblings[i + 1] : null;
    }
    get textContent() {
        return this.childNodes.map(n => n.nodeType === 3 ? n.nodeValue : n.textContent).join('');
    }
    set textContent(v) {
        this.childNodes = [];
        if (v !== '' && v !== null && v !== undefined) this.appendChild(text(String(v)));
    }
    getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    removeAttribute(k) { delete this.attrs[k]; }
    appendChild(child) {
        if (child.parentElement) {
            const idx = child.parentElement.childNodes.indexOf(child);
            if (idx >= 0) child.parentElement.childNodes.splice(idx, 1);
        }
        child.parentElement = this;
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
    }
    insertBefore(child, ref) {
        if (!ref) return this.appendChild(child);
        if (child.parentElement) {
            const idx = child.parentElement.childNodes.indexOf(child);
            if (idx >= 0) child.parentElement.childNodes.splice(idx, 1);
        }
        child.parentElement = this;
        child.parentNode = this;
        const pos = this.childNodes.indexOf(ref);
        this.childNodes.splice(pos >= 0 ? pos : this.childNodes.length, 0, child);
        return child;
    }
    removeChild(child) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
            this.childNodes.splice(idx, 1);
            child.parentElement = null;
            child.parentNode = null;
        }
        return child;
    }
    remove() { if (this.parentElement) this.parentElement.removeChild(this); }
    replaceChildren(...nodes) { this.childNodes = []; nodes.forEach(n => this.appendChild(n)); }
    replaceWith(node) {
        if (!this.parentElement) return;
        const p = this.parentElement;
        const idx = p.childNodes.indexOf(this);
        if (idx >= 0) {
            node.parentElement = p;
            node.parentNode = p;
            p.childNodes.splice(idx, 1, node);
            this.parentElement = null;
            this.parentNode = null;
        }
    }
    contains(other) {
        let cur = other;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentElement;
        }
        return false;
    }
    matches(sel) { return matchesSelector(this, sel); }
    closest(sel) {
        let cur = this;
        while (cur && cur.nodeType === 1) {
            if (matchesSelector(cur, sel)) return cur;
            cur = cur.parentElement;
        }
        return null;
    }
    querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
            for (const c of node.children) {
                if (matchesSelector(c, sel)) out.push(c);
                walk(c);
            }
        };
        walk(this);
        return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
        if (!this.listeners.has(type)) return;
        this.listeners.set(type, this.listeners.get(type).filter(f => f !== fn));
    }
    getBoundingClientRect() { return { top: this.offsetTop, bottom: this.offsetTop + this.offsetHeight, left: 0, width: 300, height: this.offsetHeight }; }
    scrollTo(opts) {
        const top = typeof opts === 'number' ? opts : (opts?.top ?? 0);
        this.scrollTop = top;
        this.scrolledTo.push(top);
    }
    scrollIntoView(opts) { this.scrolledIntoView.push(opts); }
}

const h = (tag, attrs = {}, children = []) => new FakeElement(tag, attrs, children);
const text = value => new FakeNode(3, value);

function createFakeDocument(bodyChildren = []) {
    const body = h('body', {}, bodyChildren);
    const head = h('head', {});
    const documentElement = h('html', {}, [head, body]);
    const doc = {
        body,
        head,
        documentElement,
        hidden: false,
        activeElement: body,
        createElement: tag => h(tag),
        createDocumentFragment: () => h('fragment'),
        querySelector: sel => documentElement.querySelector(sel),
        querySelectorAll: sel => documentElement.querySelectorAll(sel),
        getElementById: id => documentElement.querySelector(`#${id}`),
        addEventListener() {},
        removeEventListener() {},
        createTreeWalker(root, whatToShow, filter) {
            const list = [];
            const walk = node => {
                for (const c of node.childNodes || []) {
                    if (c.nodeType === 3 && (whatToShow & 4)) {
                        const verdict = filter && typeof filter.acceptNode === 'function' ? filter.acceptNode(c) : 1;
                        if (verdict === 1) list.push(c);
                    }
                    if (c.nodeType === 1) walk(c);
                }
            };
            walk(root);
            let idx = 0;
            return { nextNode: () => idx < list.length ? list[idx++] : null };
        },
    };
    return doc;
}

function loadGeminiEnv(url, bodyChildren, { fetchImpl } = {}) {
    const document = createFakeDocument(bodyChildren);
    const calls = [];
    const location = new URL(url);
    const context = vm.createContext({
        URL, URLSearchParams, AbortController, performance,
        location,
        document,
        history: {},
        NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 3 },
        MutationObserver: class { observe() {} disconnect() {} },
        getComputedStyle: el => ({ overflowY: el?._overflowY || 'visible', flexDirection: 'column', getPropertyValue: () => '' }),
        requestAnimationFrame: cb => setTimeout(cb, 0),
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        addEventListener() {},
        removeEventListener() {},
        matchMedia: () => ({ matches: false }),
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        fetch: fetchImpl || (async reqUrl => { calls.push(reqUrl); throw new Error('Unexpected fetch: ' + reqUrl); }),
        chrome: {
            runtime: {
                id: 'synthetic-addon',
                getManifest: () => ({ manifest_version: 2, version: '0.1.0' }),
                getURL: file => `moz-extension://synthetic/${file}`,
                onMessage: { addListener() {} },
            },
        },
        console: { log() {}, debug() {}, warn() {}, error() {} },
    });
    context.window = context;
    for (const file of ['themes.js', 'storage.js', 'store.js', 'chatgpt-api.js', 'virtual.js', 'ui.js']) {
        vm.runInContext(source(file), context, { filename: file });
    }
    return { context, document, calls, TOC: context.TOC };
}

test('extractGeminiQueries pairs React UI turns, strips chrome noise, and handles image-only fallback', () => {
    const turn1 = h('div', { id: 'abcdef0123456789' }, [
        h('section', { 'data-test-id': 'user-query' }, [
            h('h5', { class: 'cdk-visually-hidden' }, [text('You said')]),
            h('div', { 'data-testid': 'user-prompt-content' }, [
                text('Explain Orchard'),
                h('button', {}, [text('Edit')]),
                h('span', { 'aria-hidden': 'true' }, [text('ICON')]),
            ]),
        ]),
        h('section', { 'data-test-id': 'model-response' }, [
            h('h6', { class: 'cdk-visually-hidden' }, [text('Gemini said')]),
            h('div', { 'data-inline-copy-host': 'true' }, [
                h('p', {}, [text('Forty-seven apples.')]),
                h('div', { role: 'toolbar' }, [text('Copy Share')]),
                h('div', { 'data-testid': 'chat-response-action-bar' }, [text('Like Dislike')]),
                h('div', { 'data-testid': 'image-media-container' }, [text('IMG CAPTION NOISE')]),
                h('span', { 'data-testid': 'response-language-live-region' }, [text('English')]),
                h('button', { 'data-testid': 'table-more-options-button' }, [text('More')]),
                h('button', { 'data-testid': 'response-regenerate-button' }, [text('Regenerate')]),
            ]),
        ]),
    ]);
    const turn2 = h('div', { id: 'fedcba9876543210' }, [
        h('section', { 'data-test-id': 'user-query' }, [
            h('div', { 'data-testid': 'user-prompt-content' }, [text('Draw a harbor')]),
        ]),
        h('section', { 'data-test-id': 'model-response' }, [
            h('img', { src: 'synthetic.png' }),
            h('div', { 'data-testid': 'chat-response-action-bar' }, [text('Download')]),
        ]),
    ]);
    const scroller = h('div', { class: 'base-ui-disable-scrollbar' }, [turn1, turn2]);
    scroller._overflowY = 'auto';
    scroller.clientHeight = 500;
    scroller.scrollHeight = 1400;
    const chatRoot = h('div', { 'data-test-id': 'chat-container' }, [scroller]);

    const { TOC } = loadGeminiEnv('https://gemini.google.com/app/1234567890abcdef', [chatRoot]);
    const rows = TOC.dom.extractGeminiQueries();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].turnId, 'abcdef0123456789');
    assert.equal(rows[0].text, 'Explain Orchard');
    assert.equal(rows[0].answer, 'Forty-seven apples.');
    assert.equal(rows[1].turnId, 'fedcba9876543210');
    assert.equal(rows[1].text, 'Draw a harbor');
    assert.equal(rows[1].answer, '[Generated image]');
    assert.equal(TOC.Virtual.findScrollContainer('gemini'), scroller);
    assert.equal(TOC.Virtual.isVirtualized(scroller, 'gemini'), true);
});

test('extractGeminiQueries pairs legacy Angular UI turns and finds infinite-scroller', () => {
    const turn1 = h('div', { class: 'conversation-container', id: 'turn-ang-1' }, [
        h('user-query', {}, [
            h('h5', { class: 'cdk-visually-hidden' }, [text('You said')]),
            h('p', { class: 'query-text-line' }, [text('First line')]),
            h('p', { class: 'query-text-line' }, [text('second line')]),
        ]),
        h('model-response', {}, [
            h('h6', { class: 'cdk-visually-hidden' }, [text('Gemini said')]),
            h('thinking-overlay', {}, [text('Internal thoughts')]),
            h('div', { class: 'model-response-text' }, [
                h('p', {}, [text('Harbor eighty-six.')]),
                h('message-actions', {}, [text('Copy')]),
                h('sources-list', {}, [text('Source 1')]),
            ]),
        ]),
    ]);
    const turn2 = h('div', { class: 'conversation-container' }, [
        h('user-query', {}, [h('p', { class: 'query-text-line' }, [text('Second prompt')])]),
        h('model-response', {}, [
            h('div', { 'data-model-response-turn-id': 'r_resp999' }, [
                h('div', { class: 'model-response-text' }, [text('Second answer.')]),
            ]),
        ]),
    ]);
    const scroller = h('infinite-scroller', { class: 'chat-history' }, [turn1, turn2]);
    scroller.clientHeight = 400;
    scroller.scrollHeight = 1200;

    const { TOC } = loadGeminiEnv('https://gemini.google.com/app/abcdef123456', [scroller]);
    const rows = TOC.dom.extractGeminiQueries();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].text, 'First line second line');
    assert.equal(rows[0].answer, 'Harbor eighty-six.');
    assert.equal(rows[1].turnId, 'resp999');
    assert.equal(rows[1].text, 'Second prompt');
    assert.equal(rows[1].answer, 'Second answer.');
    assert.equal(TOC.Virtual.findScrollContainer('gemini'), scroller);
});

test('Gemini conversation ID extraction uses URL.pathname only', () => {
    const { TOC } = loadGeminiEnv('https://gemini.google.com/app', []);
    const extract = TOC.ConversationIdentity.extractConversationId;
    assert.equal(extract('https://gemini.google.com/app/1234abcd5678'), '1234abcd5678');
    assert.equal(extract('https://gemini.google.com/u/0/app/deadbeef99'), 'deadbeef99');
    assert.equal(extract('https://gemini.google.com/app'), null);
    assert.equal(extract('https://gemini.google.com/app/short'), null);
    assert.equal(extract('https://gemini.google.com/app?next=/app/1234abcd5678'), null);
    assert.equal(extract('https://gemini.google.com/share?chat=/app/1234abcd5678'), null);
});

test('Gemini init and scan perform zero fetch calls and chatgptApi refuses requests on Gemini', async () => {
    const turn = h('div', { class: 'conversation-container', id: 'g1' }, [
        h('user-query', {}, [h('p', { class: 'query-text-line' }, [text('Hello Gemini')])]),
        h('model-response', {}, [h('div', { class: 'model-response-text' }, [text('Hi there')])]),
    ]);
    const scroller = h('infinite-scroller', { class: 'chat-history' }, [turn]);
    scroller.clientHeight = 500;
    scroller.scrollHeight = 1000;
    const { TOC, calls } = loadGeminiEnv('https://gemini.google.com/app/1234abcd5678', [scroller]);
    await TOC.Virtual.init('gemini', () => {});
    await new Promise((resolve, reject) => {
        TOC.Virtual.C7.scan('gemini', () => {}, () => resolve()).catch(reject);
    });
    assert.equal(calls.length, 0);
    assert.equal(TOC.chatgptApi.conversationRef(), null);
    assert.equal((await TOC.chatgptApi.session()).ok, false);
    assert.equal((await TOC.chatgptApi.share('00000000-0000-4000-8000-000000000001')).ok, false);
    assert.equal((await TOC.chatgptApi.conversation('00000000-0000-4000-8000-000000000001', 'synthetic.token')).ok, false);
    assert.equal((await TOC.chatgptApi.messages('00000000-0000-4000-8000-000000000001', 'synthetic.token')).ok, false);
    assert.equal(calls.length, 0);
});

test('Gemini batch-prepend preserves native element IDs and updates data-toc-q anchors cleanly', async () => {
    const olderTurn = h('div', { class: 'conversation-container' }, [
        h('user-query', { id: 'native-old-q' }, [h('p', { class: 'query-text-line' }, [text('Old prepended prompt')])]),
        h('model-response', {}, [h('div', { id: 'native-old-a', class: 'model-response-text' }, [text('Old answer')])]),
    ]);
    const newerTurn = h('div', { class: 'conversation-container' }, [
        h('user-query', { id: 'native-new-q' }, [h('p', { class: 'query-text-line' }, [text('Newer prompt')])]),
        h('model-response', {}, [h('div', { id: 'native-new-a', class: 'model-response-text' }, [text('Newer answer')])]),
    ]);
    const scroller = h('infinite-scroller', { class: 'chat-history' }, [newerTurn]);
    const { TOC, document } = loadGeminiEnv('https://gemini.google.com/app/1234abcd5678', [scroller]);
    const ui = new TOC.UI({
        name: 'Gemini',
        platformKey: 'gemini',
        storageKey: 'gemini-toc-position',
        selectors: { sendButton: '', promptInput: '', chatContainer: 'infinite-scroller.chat-history' },
        delays: { pageLoad: 0 },
        getQueries: () => TOC.dom.extractGeminiQueries(),
    });
    const list = h('ul');
    const panel = h('div', { id: 'toc-extension' }, [list]);
    document.body.appendChild(panel);
    ui.populateTOCList(list, TOC.dom.extractGeminiQueries());
    assert.equal(newerTurn.querySelector('user-query').id, 'native-new-q');
    assert.equal(newerTurn.querySelector('user-query').getAttribute('data-toc-q'), 'toc-question-0');
    assert.equal(newerTurn.querySelector('.model-response-text').id, 'native-new-a');
    assert.equal(newerTurn.querySelector('.model-response-text').getAttribute('data-toc-a'), 'toc-answer-0');

    // Simulate prepending an older batch
    scroller.insertBefore(olderTurn, newerTurn);
    ui.createTOC(true);
    assert.equal(olderTurn.querySelector('user-query').id, 'native-old-q');
    assert.equal(olderTurn.querySelector('user-query').getAttribute('data-toc-q'), 'toc-question-0');
    assert.equal(newerTurn.querySelector('user-query').id, 'native-new-q');
    assert.equal(newerTurn.querySelector('user-query').getAttribute('data-toc-q'), 'toc-question-1');

    await ui._navigateRow(list.children[0], 'msg-gemini-0', 'toc-question-0', list);
    assert.equal(olderTurn.querySelector('user-query').scrolledIntoView.length >= 1, true);
    assert.equal(newerTurn.querySelector('user-query').scrolledIntoView.length, 0);
});

test('Firefox origin guards in background.js, ui.js, main.js, and popup.js allow only exact ChatGPT and Gemini origins', async () => {
    const allowed = ['https://chatgpt.com', 'https://gemini.google.com'];
    const denied = [
        'https://chatgpt.com.evil.test',
        'https://gemini.google.com.evil.test',
        'http://gemini.google.com',
        'https://claude.ai',
    ];

    // background.js
    for (const origin of [...allowed, ...denied]) {
        let onCommand;
        const sent = [];
        const ctx = vm.createContext({
            URL, Set,
            TOC: { safeStorage: { removeLegacyConversationCache() {} } },
            chrome: {
                runtime: {
                    getManifest: () => ({ manifest_version: 2 }),
                    onInstalled: { addListener() {} },
                    onStartup: { addListener() {} },
                    lastError: null,
                },
                commands: { onCommand: { addListener: fn => { onCommand = fn; } } },
                tabs: {
                    query: (_q, cb) => cb([{ id: 7, url: origin + '/path' }]),
                    sendMessage: (id, msg) => sent.push({ id, msg }),
                },
            },
        });
        ctx.window = ctx;
        vm.runInContext(source('background.js'), ctx, { filename: 'background.js' });
        onCommand('toggle-toc');
        assert.equal(sent.length, allowed.includes(origin) ? 1 : 0, `background.js ${origin}`);
    }

    // ui.js message guard
    for (const origin of [...allowed, ...denied]) {
        let receive;
        const actions = [];
        const extGetURL = file => `moz-extension://synthetic/${file}`;
        const ctx = vm.createContext({
            URL,
            location: new URL(origin + '/app'),
            addEventListener() {},
            document: { addEventListener() {} },
            chrome: {
                runtime: {
                    id: 'synthetic-addon',
                    getURL: extGetURL,
                    getManifest: () => ({ manifest_version: 2 }),
                    onMessage: { addListener: fn => { receive = fn; } },
                },
            },
        });
        ctx.window = ctx;
        vm.runInContext(source('ui.js'), ctx, { filename: 'ui.js' });
        ctx.TOC.UI.prototype.setupEventListeners.call({
            toggleTOC: () => actions.push('toggle'),
            resetLayout: () => actions.push('reset'),
            themeManager: { onSettingsChanged() {} },
        });
        receive({ action: 'toggle-toc' }, { id: 'synthetic-addon', url: extGetURL('_generated_background_page.html') });
        receive({ action: 'reset-toc-layout' }, { id: 'synthetic-addon', url: extGetURL('popup.html') });
        assert.deepEqual(actions, allowed.includes(origin) ? ['toggle', 'reset'] : [], `ui.js ${origin}`);
    }

    // main.js router guard
    for (const origin of [...allowed, ...denied]) {
        let started = false;
        const ctx = vm.createContext({
            URL, Set,
            location: new URL(origin + '/app'),
            chrome: { runtime: { getManifest: () => ({ manifest_version: 2 }) } },
            document: { hidden: false, querySelectorAll: () => [], getElementById: () => null },
            setTimeout: () => 0,
            setInterval: () => 0,
            TOC: {
                UI: class { start() { started = true; return Promise.resolve(); } },
                Virtual: { C6: { scanCurrent: () => 0 }, destroy() {}, init: () => Promise.resolve() },
                StoreManager: { getStore: () => ({ size: () => 0 }) },
                ConversationIdentity: { onContextChange() {}, canReadChatDom: () => true },
            },
            console: { log() {}, debug() {}, warn() {} },
        });
        ctx.window = ctx;
        vm.runInContext(source('main.js'), ctx, { filename: 'main.js' });
        assert.equal(started, allowed.includes(origin), `main.js ${origin}`);
    }

    // popup.js reset-defaults origin filtering + applyAllBtn preserved
    const makeEl = () => ({
        textContent: '', title: '', value: '', checked: false,
        classList: { add() {}, remove() {}, toggle() {} },
        style: { setProperty() {}, removeProperty() {}, backgroundColor: '' },
        dataset: {},
        querySelector: () => makeEl(),
        querySelectorAll: () => [],
        appendChild() {},
        addEventListener(type, fn) { this['_on_' + type] = fn; },
        setAttribute() {},
        remove() { this._removed = true; },
    });
    const els = new Map();
    const getEl = id => { if (!els.has(id)) els.set(id, makeEl()); return els.get(id); };
    const sentTabs = [];
    let domLoaded;
    const popupCtx = vm.createContext({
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
        window: null,
        matchMedia: () => ({ matches: false }),
        setTimeout: () => 0,
        clearTimeout() {},
        chrome: {
            runtime: { getManifest: () => ({ manifest_version: 2, version: '0.1.0' }), lastError: null },
            tabs: {
                query: (q, cb) => {
                    const tabs = [
                        { id: 1, url: 'https://chatgpt.com/c/1' },
                        { id: 2, url: 'https://gemini.google.com/app/abcdef1234' },
                        { id: 3, url: 'https://gemini.google.com.evil.test/app' },
                        { id: 4, url: 'https://chatgpt.com.evil.test/c/1' },
                    ];
                    if (cb) cb(tabs);
                    return Promise.resolve([{ id: 2, url: 'https://gemini.google.com/app/abcdef1234' }]);
                },
                sendMessage: (id, msg) => sentTabs.push({ id, msg }),
            },
        },
    });
    popupCtx.window = popupCtx;
    vm.runInContext(source('themes.js'), popupCtx, { filename: 'themes.js' });
    popupCtx.TOC = { safeStorage: { get: async () => ({}), set: async () => true } };
    vm.runInContext(source('popup.js'), popupCtx, { filename: 'popup.js' });
    await domLoaded();
    assert.equal(getEl('apply-theme-all')._removed, undefined);
    assert.match(getEl('apply-theme-all').title, /ChatGPT and Gemini/);
    await getEl('reset-defaults')._on_click();
    assert.deepEqual(sentTabs.map(t => t.id), [1, 2]);
});

test('extractGeminiQueries recovers prompts wrapped in button, h5, or outer aria-hidden and keeps [Attachment] for empty turns', () => {
    const wrappedButton = h('div', { id: 'gem-btn-1' }, [
        h('section', { 'data-test-id': 'user-query' }, [
            h('div', { 'data-testid': 'user-prompt-content' }, [
                h('button', {}, [text('Any security concerns with Efkey?')]),
            ]),
        ]),
        h('section', { 'data-test-id': 'model-response' }, [
            h('div', { 'data-inline-copy-host': 'true' }, [text('No known incidents.')]),
        ]),
    ]);
    const wrappedHeading = h('div', { id: 'gem-h5-2' }, [
        h('section', { 'data-test-id': 'user-query' }, [
            h('h5', {}, [text('Compare Orchard and Harbor')]),
        ]),
        h('section', { 'data-test-id': 'model-response' }, [
            h('div', { 'data-inline-copy-host': 'true' }, [text('Comparison reply.')]),
        ]),
    ]);
    const outerAriaHidden = h('div', { id: 'gem-aria-3' }, [
        h('div', { 'aria-hidden': 'true' }, [
            h('section', { 'data-test-id': 'user-query' }, [
                h('div', { 'data-testid': 'user-prompt-content' }, [text('Prompt under outer aria-hidden')]),
            ]),
        ]),
        h('section', { 'data-test-id': 'model-response' }, [
            h('div', { 'data-inline-copy-host': 'true' }, [text('Outer aria answer.')]),
        ]),
    ]);
    const attachmentOnly = h('div', { id: 'gem-att-4' }, [
        h('section', { 'data-test-id': 'user-query' }, [
            h('h5', { class: 'cdk-visually-hidden' }, [text('You said')]),
            h('img', { src: 'upload.png' }),
            h('button', {}, [text('Edit')]),
        ]),
        h('section', { 'data-test-id': 'model-response' }, [
            h('div', { 'data-inline-copy-host': 'true' }, [text('Described the uploaded image.')]),
        ]),
    ]);

    const scroller = h('div', { class: 'base-ui-disable-scrollbar' }, [
        wrappedButton, wrappedHeading, outerAriaHidden, attachmentOnly,
    ]);
    const chatRoot = h('div', { 'data-test-id': 'chat-container' }, [scroller]);
    const { TOC } = loadGeminiEnv('https://gemini.google.com/app/abcdef1234567890', [chatRoot]);
    const rows = TOC.dom.extractGeminiQueries();
    assert.equal(rows.length, 4);
    assert.equal(rows[0].text, 'Any security concerns with Efkey?');
    assert.equal(rows[1].text, 'Compare Orchard and Harbor');
    assert.equal(rows[2].text, 'Prompt under outer aria-hidden');
    assert.equal(rows[3].text, '[Attachment]');
});
