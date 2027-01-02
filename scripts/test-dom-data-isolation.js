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
    contains(n) { return this._set().has(n); }
    add(...ns) { const s = this._set(); ns.forEach(n => s.add(n)); this._save(s); }
    remove(...ns) { const s = this._set(); ns.forEach(n => s.delete(n)); this._save(s); }
    toggle(n, force) {
        const s = this._set();
        const on = force === undefined ? !s.has(n) : !!force;
        if (on) s.add(n); else s.delete(n);
        this._save(s);
        return on;
    }
}

function matchSimple(el, sel) {
    sel = sel.trim();
    if (!sel) return false;
    let rest = sel;
    const ids = [];
    rest = rest.replace(/#([a-zA-Z0-9_-]+)/g, (_, id) => { ids.push(id); return ''; });
    const classes = [];
    rest = rest.replace(/\.([a-zA-Z0-9_-]+)/g, (_, cls) => { classes.push(cls); return ''; });
    const tag = rest.trim().toLowerCase();
    if (tag && tag !== '*' && el.tagName.toLowerCase() !== tag) return false;
    for (const id of ids) if (el.id !== id) return false;
    for (const cls of classes) if (!el.classList.contains(cls)) return false;
    return true;
}

class FakeEl {
    constructor(tagName) {
        this.tagName = tagName.toUpperCase();
        this.attrs = {};
        this.childNodes = [];
        this.parentNode = null;
        this.parentElement = null;
        this.classList = new FakeClassList(this);
        this.style = {
            display: '',
            _props: new Map(),
            setProperty(k, v) { this._props.set(k, v); },
            removeProperty(k) { this._props.delete(k); },
            getPropertyValue(k) { return this._props.get(k) || ''; },
        };
        this.listeners = new Map();
        this.value = '';
        this.scrollTop = 0;
        this.isConnected = true;
    }
    get id() { return this.attrs.id || ''; }
    set id(v) { if (v) this.attrs.id = String(v); else delete this.attrs.id; }
    get className() { return this.attrs.class || ''; }
    set className(v) { this.attrs.class = String(v); }
    get title() { return this.attrs.title || ''; }
    set title(v) { this.attrs.title = String(v); }
    get href() { return this.attrs.href || ''; }
    set href(v) { this.attrs.href = String(v); }
    get children() { return this.childNodes.filter(n => n instanceof FakeEl); }
    get textContent() { return this.childNodes.map(n => typeof n === 'string' ? n : n.textContent).join(''); }
    set textContent(v) { this.childNodes = v ? [String(v)] : []; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; }
    removeAttribute(k) { delete this.attrs[k]; }
    appendChild(child) {
        if (child.tagName === 'FRAGMENT') {
            for (const sub of [...child.childNodes]) this.appendChild(sub);
            child.childNodes = [];
            return child;
        }
        child.parentNode = this;
        child.parentElement = this;
        this.childNodes.push(child);
        return child;
    }
    removeChild(child) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        child.parentNode = null;
        child.parentElement = null;
        return child;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    replaceChildren(...nodes) { this.childNodes = []; nodes.forEach(n => this.appendChild(n)); }
    replaceWith(node) {
        if (!this.parentNode) return;
        const p = this.parentNode;
        const idx = p.childNodes.indexOf(this);
        node.parentNode = p;
        node.parentElement = p;
        if (idx >= 0) p.childNodes.splice(idx, 1, node);
    }
    closest(sel) {
        let cur = this;
        while (cur instanceof FakeEl) {
            if (matchSimple(cur, sel)) return cur;
            cur = cur.parentElement;
        }
        return null;
    }
    querySelectorAll(sel) {
        if (sel.includes(',')) {
            return sel.split(',').flatMap(s => this.querySelectorAll(s.trim()));
        }
        if (sel.includes(' ')) {
            const parts = sel.trim().split(/\s+/);
            let pool = [this];
            for (const part of parts) {
                const next = [];
                for (const node of pool) {
                    const walk = el => {
                        for (const c of el.children) {
                            if (matchSimple(c, part)) next.push(c);
                            walk(c);
                        }
                    };
                    walk(node);
                }
                pool = next;
            }
            return pool;
        }
        const out = [];
        const walk = el => {
            for (const c of el.children) {
                if (matchSimple(c, sel)) out.push(c);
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
    async dispatchClick(target) {
        const list = this.listeners.get('click') || [];
        for (const fn of list) {
            await fn({ target, preventDefault() {}, stopPropagation() {} });
        }
    }
    focus() {}
    scrollIntoView() {}
}

function walkTree(el, fn) {
    fn(el);
    for (const c of el.children) walkTree(c, fn);
}

function setupUI(initialQueries, showAnswers = false) {
    const body = new FakeEl('body');
    const docEl = new FakeEl('html');
    docEl.appendChild(body);
    let queries = initialQueries;
    const copied = [];
    const doc = {
        body,
        documentElement: docEl,
        createElement: tag => new FakeEl(tag),
        createDocumentFragment: () => new FakeEl('fragment'),
        getElementById: id => docEl.querySelector(`#${id}`),
        querySelector: sel => docEl.querySelector(sel),
        querySelectorAll: sel => docEl.querySelectorAll(sel),
        addEventListener() {},
        removeEventListener() {},
    };
    const ctx = vm.createContext({
        URL, Set, Map, Date,
        document: doc,
        location: new URL('https://chatgpt.com/c/00000000-0000-4000-8000-000000000001'),
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        matchMedia: () => ({ matches: false }),
        navigator: { clipboard: { writeText: async text => { copied.push(text); } } },
        requestAnimationFrame: cb => setTimeout(cb, 0),
        setTimeout: fn => { fn(); return 0; },
        clearTimeout() {},
        addEventListener() {},
        chrome: {
            runtime: {
                id: 'synthetic-addon',
                getManifest: () => ({ manifest_version: 2, version: '0.1.0' }),
                getURL: f => `moz-extension://synthetic/${f}`,
                onMessage: { addListener() {} },
            },
            storage: {
                local: { get: (_k, cb) => cb({ showAnswers }), set: (_u, cb) => cb?.() },
                onChanged: { addListener() {} },
            },
        },
        console: { log() {}, debug() {}, warn() {}, error() {} },
    });
    ctx.window = ctx;
    for (const file of ['themes.js', 'storage.js', 'ui.js']) {
        vm.runInContext(source(file), ctx, { filename: file });
    }
    const ui = new ctx.TOC.UI({
        name: 'ChatGPT',
        platformKey: 'chatgpt',
        storageKey: 'chatgpt-toc-position',
        selectors: { sendButton: '', promptInput: '' },
        delays: { pageLoad: 0 },
        getQueries: () => queries,
    });
    ui.themeManager.settings.showAnswers = showAnswers;
    const render = async () => {
        ui.createTOC(true);
        await new Promise(r => setImmediate(r));
    };
    return {
        ui, doc, copied,
        setQueries: next => { queries = next; },
        render,
        getTOC: () => doc.getElementById('toc-extension'),
    };
}

const forbiddenAttrs = ['data-answer', 'data-text', 'data-store-id', 'data-prompt-idx', 'data-nav-id'];

function assertNoDomLeaks(tocEl, secrets) {
    walkTree(tocEl, el => {
        for (const attr of forbiddenAttrs) {
            assert.equal(el.getAttribute(attr), null, `Found forbidden attribute ${attr}`);
        }
        for (const [k, v] of Object.entries(el.attrs)) {
            for (const secret of secrets) {
                assert.equal(v.includes(secret), false, `Attr ${k} leaked secret ${secret}`);
            }
        }
        assert.equal(el.tagName === 'IMG' || el.tagName === 'SCRIPT', false, `Unexpected interpreted tag ${el.tagName}`);
        for (const secret of secrets) {
            assert.equal(el.textContent.includes(secret), false, `textContent leaked secret ${secret}`);
        }
    });
}

for (const showAnswers of [false, true]) {
    test(`DOM data isolation (showAnswers=${showAnswers}): no leaks, literal HTML, hidden-suffix search, full copy & export`, async () => {
        const qSuffix = 'QSX_HIDDEN_SUFFIX_991';
        const aSuffix = 'ASX_HIDDEN_SUFFIX_882';
        const xss = '<img src=x onerror=alert(1)><script>evil()</script>';
        const fullQ = `${xss} ` + 'q'.repeat(240) + ` ${qSuffix}`;
        const fullA = `${xss} ` + 'a'.repeat(260) + ` eighty-six ${aSuffix}`;
        const env = setupUI([{ _storeId: 'row-1', _answerId: 'ans-1', text: fullQ, answer: fullA }], showAnswers);
        await env.render();
        const toc = env.getTOC();
        assertNoDomLeaks(toc, [qSuffix, aSuffix, 'row-1', 'ans-1']);

        // Literal HTML payload check
        const qText = toc.querySelector('.toc-question-text').textContent;
        assert.ok(qText.includes('<img src=x onerror=alert(1)>'));
        assert.ok(qText.endsWith('\u2026'));

        // Answer-only and hidden-suffix search works regardless of showAnswers
        const search = env.ui.searchManager;
        const li = toc.querySelector('li');
        for (const term of ['eighty-six', aSuffix, qSuffix]) {
            search.searchInput.value = term;
            search.updateSearchResults();
            assert.equal(li.style.display, '', `Expected match for ${term}`);
        }
        search.searchInput.value = 'not-present-xyz';
        search.updateSearchResults();
        assert.equal(li.style.display, 'none');

        // Full untruncated copy from memory
        const ul = toc.querySelector('ul');
        await ul.dispatchClick(li.querySelector('.toc-copy-btn'));
        assert.equal(env.copied.at(-1), fullQ);
        if (showAnswers) {
            await ul.dispatchClick(li.querySelector('.toc-answer-copy'));
            assert.equal(env.copied.at(-1), fullA);
        }

        // Full untruncated export
        env.ui.exportAsText(env.ui.config.getQueries());
        assert.ok(env.copied.at(-1).includes(fullQ));
        if (showAnswers) assert.ok(env.copied.at(-1).includes(fullA));
        env.ui.exportAsMarkdown(env.ui.config.getQueries());
        assert.ok(env.copied.at(-1).includes(fullQ));
        if (showAnswers) assert.ok(env.copied.at(-1).includes(fullA));
    });
}

test('progressive answer updates, prepended reordering, and clearRenderedRows keep memory registry exact', async () => {
    const q1 = 'First question ' + 'x'.repeat(200) + ' ENDQ1';
    const a1Initial = 'Initial reply';
    const a1Updated = 'Updated reply ' + 'y'.repeat(220) + ' ENDA1';
    const q0 = 'Prepended older prompt ' + 'z'.repeat(200) + ' ENDQ0';
    const a0 = 'Prepended answer ' + 'w'.repeat(220) + ' ENDA0';

    const env = setupUI([{ _storeId: 'id-1', _answerId: 'ans-1', text: q1, answer: a1Initial }], true);
    await env.render();
    const ul = env.getTOC().querySelector('ul');

    // Progressive answer update patches memory AND bounded preview
    env.setQueries([{ _storeId: 'id-1', _answerId: 'ans-1', text: q1, answer: a1Updated }]);
    await env.render();
    assertNoDomLeaks(env.getTOC(), ['ENDQ1', 'ENDA1']);
    await ul.dispatchClick(ul.children[0].querySelector('.toc-answer-copy'));
    assert.equal(env.copied.at(-1), a1Updated);

    // Prepending an older turn rebuilds cleanly with accurate per-row copy mapping
    env.setQueries([
        { _storeId: 'id-0', _answerId: 'ans-0', text: q0, answer: a0 },
        { _storeId: 'id-1', _answerId: 'ans-1', text: q1, answer: a1Updated },
    ]);
    await env.render();
    assertNoDomLeaks(env.getTOC(), ['ENDQ0', 'ENDA0', 'ENDQ1', 'ENDA1']);
    await ul.dispatchClick(ul.children[0].querySelector('.toc-copy-btn'));
    assert.equal(env.copied.at(-1), q0);
    await ul.dispatchClick(ul.children[1].querySelector('.toc-answer-copy'));
    assert.equal(env.copied.at(-1), a1Updated);

    // clearRenderedRows wipes registry and search hits cleanly (route switch / DOM-only transition)
    const oldLi = ul.children[0];
    env.ui.searchManager.searchInput.value = 'ENDQ0';
    env.ui.clearRenderedRows();
    assert.equal(env.ui._rowRegistry.size, 0);
    assert.equal(env.ui._getRowEntry(oldLi), null);
    assert.equal(env.ui.searchManager.allListItems.length, 0);
    const copiedBefore = env.copied.length;
    await ul.dispatchClick(oldLi.querySelector('.toc-copy-btn'));
    assert.equal(env.copied.length, copiedBefore);
});

test('Markdown backslash escapes are cleaned in preview and search while preserving literal paths and raw copy text', async () => {
    const rawQ = '\\# Comprehensive 2027 \\(draft\\) C:\\Users\\name';
    const rawA = '1\\. First item with eighty-six \\*notes\\*';
    const env = setupUI([{ _storeId: 'md-1', _answerId: 'md-a1', text: rawQ, answer: rawA }], true);
    await env.render();
    const toc = env.getTOC();
    const li = toc.querySelector('li');
    const link = li.querySelector('a');
    const qSpan = li.querySelector('.toc-question-text');
    const aSpan = li.querySelector('.toc-answer-text');

    assert.equal(qSpan.textContent, '# Comprehensive 2027 (draft) C:\\Users\\name');
    assert.equal(link.title, '# Comprehensive 2027 (draft) C:\\Users\\name');
    assert.equal(aSpan.textContent, '1. First item with eighty-six *notes*');
    assert.equal(aSpan.title, '1. First item with eighty-six *notes*');

    // Search matches unescaped Markdown text
    const search = env.ui.searchManager;
    search.searchInput.value = '# comprehensive';
    search.updateSearchResults();
    assert.equal(li.style.display, '');
    search.searchInput.value = '1. first item';
    search.updateSearchResults();
    assert.equal(li.style.display, '');

    // Copy retains exact raw text
    const ul = toc.querySelector('ul');
    await ul.dispatchClick(li.querySelector('.toc-copy-btn'));
    assert.equal(env.copied.at(-1), rawQ);
    await ul.dispatchClick(li.querySelector('.toc-answer-copy'));
    assert.equal(env.copied.at(-1), rawA);

    // Attachment class toggles off on incremental upgrade
    const envAtt = setupUI([{ _storeId: 'att-1', text: '[Attachment]', answer: '' }], false);
    await envAtt.render();
    const attLi = envAtt.getTOC().querySelector('li');
    assert.equal(attLi.classList.contains('toc-attachment-item'), true);
    envAtt.setQueries([{ _storeId: 'att-1', text: 'Real prompt text', answer: '' }]);
    await envAtt.render();
    assert.equal(attLi.classList.contains('toc-attachment-item'), false);
});

test('side-by-side docking syncs html classes, clears on undock/reset/0-query, and applySize uses max-height', async () => {
    const env = setupUI([{ _storeId: 'dock-1', text: 'Orchard prompt', answer: 'Harbor reply' }], false);
    await env.render();
    const toc = env.getTOC();
    const docEl = env.doc.documentElement;

    // applySize uses max-height and removes fixed height so short chats hug naturally
    toc.style.setProperty('height', '220px');
    env.ui.positionManager.applySize(toc, 320, 420);
    assert.equal(toc.style.getPropertyValue('width'), '320px');
    assert.equal(toc.style.getPropertyValue('max-height'), '420px');
    assert.equal(toc.style.getPropertyValue('height'), '');

    // 1-click dock from floating enables stickyEnabled and pushes page right
    env.ui.themeManager.settings.stickyEnabled = false;
    env.ui.themeManager.settings.preferredDockSide = 'right';
    env.ui.themeManager.settings.dockedSide = '';
    env.ui.toggleDock(toc);
    assert.equal(env.ui.themeManager.settings.stickyEnabled, true);
    assert.equal(docEl.classList.contains('toc-page-docked-right'), true);
    assert.equal(docEl.classList.contains('toc-page-docked-left'), false);

    // Undock clears page class
    env.ui.toggleDock(toc);
    assert.equal(docEl.classList.contains('toc-page-docked-right'), false);

    // Left dock + resetLayout clears page class
    env.ui.themeManager.settings.preferredDockSide = 'left';
    env.ui.toggleDock(toc);
    assert.equal(docEl.classList.contains('toc-page-docked-left'), true);
    env.ui.resetLayout();
    assert.equal(docEl.classList.contains('toc-page-docked-left'), false);

    // Right dock + 0-query route removal clears page class
    env.ui.themeManager.settings.preferredDockSide = 'right';
    env.ui.toggleDock(toc);
    assert.equal(docEl.classList.contains('toc-page-docked-right'), true);
    env.setQueries([]);
    await env.render();
    assert.equal(docEl.classList.contains('toc-page-docked-right'), false);
    assert.equal(env.getTOC(), null);
});

test('C6 observes characterData, rekeys streaming fallback IDs, and updates live search for streamed answers', async () => {
    const observeCalls = [];
    let obsCallback = null;
    const docEl = new FakeEl('html');
    const body = new FakeEl('body');
    const head = new FakeEl('head');
    docEl.appendChild(head);
    docEl.appendChild(body);
    const scroller = new FakeEl('div');
    scroller.className = 'thread-scroll-container';
    scroller.clientHeight = 500;
    scroller.scrollHeight = 1200;
    scroller.offsetHeight = 500;
    scroller.offsetParent = body;
    const turn = new FakeEl('div');
    turn.setAttribute('data-turn-key', 'turn-uuid-1');
    turn.offsetTop = 0;
    const userBubble = new FakeEl('div');
    userBubble.setAttribute('data-user-message-bubble', 'true');
    userBubble.textContent = 'Reply with Orchard and Harbor';
    const assistantUnit = new FakeEl('div');
    assistantUnit.setAttribute('data-chatgpt-search-unit-key', 'fallback-turn-1:0:assistant');
    const assistantMsg = new FakeEl('div');
    assistantMsg.setAttribute('data-markdown-text-style', 'assistant-message');
    assistantMsg.textContent = 'Thinking...';
    assistantUnit.appendChild(assistantMsg);
    turn.appendChild(userBubble);
    turn.appendChild(assistantUnit);
    scroller.appendChild(turn);
    body.appendChild(scroller);

    const origMatch = matchSimple;
    const attrMatch = (el, sel) => {
        const attrRe = /\[([^\]=^$*]+)(?:(\^=|\$=|\*=|=)"?([^"\]]*)"?)?\]/g;
        const attrs = [];
        const rest = sel.replace(attrRe, (_, k, op, v) => { attrs.push([k, op, v]); return ''; });
        if (rest.trim() && !origMatch(el, rest)) return false;
        return attrs.every(([k, op, v]) => {
            const val = el.getAttribute(k);
            if (val === null) return false;
            if (!op) return true;
            if (op === '=') return val === v;
            if (op === '$=') return val.endsWith(v);
            if (op === '^=') return val.startsWith(v);
            if (op === '*=') return val.includes(v);
            return false;
        });
    };
    const patchQuery = el => {
        el.querySelectorAll = sel => {
            if (sel.includes(',')) {
                return sel.split(',').flatMap(s => el.querySelectorAll(s.trim()));
            }
            const parts = sel.trim().split(/\s+/);
            let pool = [el];
            for (const part of parts) {
                const next = [];
                for (const root of pool) {
                    const walk = node => {
                        for (const c of node.children) {
                            if (attrMatch(c, part)) next.push(c);
                            walk(c);
                        }
                    };
                    walk(root);
                }
                pool = next;
            }
            return pool;
        };
        el.querySelector = sel => el.querySelectorAll(sel)[0] || null;
        for (const c of el.children) patchQuery(c);
    };
    patchQuery(docEl);

    const doc = {
        body, head, documentElement: docEl,
        hidden: false,
        createElement: tag => { const el = new FakeEl(tag); patchQuery(el); return el; },
        createDocumentFragment: () => new FakeEl('fragment'),
        getElementById: id => docEl.querySelector(`#${id}`),
        querySelector: sel => docEl.querySelector(sel),
        querySelectorAll: sel => docEl.querySelectorAll(sel),
        addEventListener() {},
        removeEventListener() {},
    };
    const ctx = vm.createContext({
        URL, URLSearchParams, Set, Map, Date, AbortController, performance,
        document: doc,
        location: new URL('https://chatgpt.com/c/00000000-0000-4000-8000-000000000099'),
        history: {},
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ overflowY: 'auto', flexDirection: 'column' }),
        MutationObserver: class {
            constructor(cb) { this.cb = cb; }
            observe(target, opts) {
                observeCalls.push({ target, opts, cb: this.cb });
                if (target === scroller) obsCallback = this.cb;
            }
            disconnect() {}
        },
        requestAnimationFrame: cb => { cb(); return 0; },
        setTimeout: fn => { fn(); return 0; },
        clearTimeout() {},
        setInterval: () => 0,
        addEventListener() {},
        removeEventListener() {},
        chrome: {
            runtime: {
                id: 'synthetic-addon',
                getManifest: () => ({ manifest_version: 2, version: '0.1.0' }),
                getURL: f => `moz-extension://synthetic/${f}`,
                onMessage: { addListener() {} },
            },
            storage: {
                local: { get: (_k, cb) => cb({ domOnlyMode: true }), set: (_u, cb) => cb?.() },
                onChanged: { addListener() {} },
            },
        },
        console: { log() {}, debug() {}, warn() {}, error() {} },
    });
    ctx.window = ctx;
    for (const file of ['themes.js', 'storage.js', 'store.js', 'chatgpt-api.js', 'virtual.js', 'ui.js']) {
        vm.runInContext(source(file), ctx, { filename: file });
    }
    const ui = new ctx.TOC.UI({
        name: 'ChatGPT',
        platformKey: 'chatgpt',
        storageKey: 'chatgpt-toc-position',
        selectors: { sendButton: '', promptInput: '' },
        delays: { pageLoad: 0 },
        getQueries: () => ctx.TOC.StoreManager.getStore().toLegacyQueries(),
    });
    ctx.TOC.Virtual.C6.start('chatgpt', () => ui.createTOC(true));
    await new Promise(r => setImmediate(r));

    const c6Obs = observeCalls.find(c => c.target === scroller);
    assert.ok(c6Obs, 'Expected C6 observer on scroller');
    assert.equal(c6Obs.opts.characterData, true);
    assert.ok(c6Obs.opts.attributeFilter.includes('aria-hidden'));

    // Stream final answer (different text) AND attach message UUID for rekeying
    assistantMsg.textContent = 'Orchard: forty-seven. Harbor: eighty-six.';
    assistantUnit.setAttribute('data-chatgpt-search-message-ids', 'msg-asst-final-1');
    obsCallback();
    await new Promise(r => setImmediate(r));

    const store = ctx.TOC.StoreManager.getStore();
    assert.equal(store.has('turn-uuid-1:assistant'), false);
    assert.equal(store.has('msg-asst-final-1'), true);
    assert.equal(store.getById('msg-asst-final-1').text, 'Orchard: forty-seven. Harbor: eighty-six.');

    // Live search matches streamed answer-only word "eighty"
    const li = doc.getElementById('toc-extension').querySelector('li');
    ui.searchManager.searchInput.value = 'eighty';
    ui.searchManager.updateSearchResults();
    assert.equal(li.style.display, '');
});

