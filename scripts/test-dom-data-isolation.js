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
