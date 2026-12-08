const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const origin = 'https://chatgpt.com';
const id = '00000000-0000-4000-8000-000000000001';
const account = '00000000-0000-4000-8000-000000000002';
const token = 'synthetic.token';

function load(file, globals) {
    const context = vm.createContext({ URL, URLSearchParams, AbortController, setTimeout, clearTimeout, ...globals });
    context.window = context;
    for (const name of [file].flat()) {
        vm.runInContext(readFileSync(join(__dirname, '../src', name), 'utf8'), context, { filename: name });
    }
    return context.TOC;
}

function setup(href, respond = url => ({ url, status: 200, ok: true, json: async () => ({}) })) {
    const calls = [];
    const fetch = async (url, options) => {
        calls.push({ url, ...options });
        return respond(url, options);
    };
    const { chatgptApi } = load('chatgpt-api.js', { location: new URL(href), fetch });
    return { api: chatgptApi, calls };
}

test('only the required GET operations send cookies, with Bearer and account headers limited to their endpoints', async () => {
    const { api, calls } = setup(origin + '/c/' + id);
    const cursor = 'abc+/==';

    for (const result of [
        await api.session(), await api.accounts(), await api.share(id),
        await api.conversation(id, token), await api.conversation(id, token, true, account),
        await api.messages(id, token), await api.messages(id, token, cursor),
    ]) assert.equal(result.ok, true);

    assert.deepEqual(calls.map(({ url }) => url), [
        origin + '/api/auth/session',
        origin + '/backend-api/accounts/check/v4-2023-04-27',
        origin + '/backend-api/share/' + id,
        origin + '/backend-api/conversation/' + id,
        origin + '/backend-api/conversation/' + id + '?include_full_conversation=true',
        origin + '/backend-api/conversations/' + id + '/messages?num_turns=100&include_has_versions=true',
        origin + '/backend-api/conversations/' + id + '/messages?num_turns=100&include_has_versions=true&before=abc%2B%2F%3D%3D',
    ]);
    for (const [i, request] of calls.entries()) {
        assert.equal(request.method, 'GET');
        assert.equal(request.credentials, 'include');
        assert.equal(request.redirect, 'error');
        assert.equal(request.referrerPolicy, 'no-referrer');
        assert.equal(request.body, undefined);
        assert.equal(request.headers.Authorization, i >= 3 ? 'Bearer ' + token : undefined);
        assert.equal(request.headers['ChatGPT-Account-Id'], i === 4 ? account : undefined);
    }
});

test('credentials never leave the exact HTTPS ChatGPT origin', async () => {
    for (const base of [
        'http://chatgpt.com', 'https://chatgpt.com:444', 'https://chatgpt.com.example.test',
        'https://not-chatgpt.com', 'https://chatgpt.com.', 'https://chatgpt.com@example.test',
        'https://synthetic:synthetic@chatgpt.com', 'https://example.test', 'blob:https://chatgpt.com',
    ]) {
        const { api, calls } = setup(base + '/c/' + id);
        assert.equal(api.conversationRef(), null, base);
        assert.equal((await api.conversation(id, token)).ok, false, base);
        assert.equal(calls.length, 0, base);
    }
});

test('route and operation arguments cannot supply paths, queries, methods or extra headers', async () => {
    const { api, calls } = setup(origin + '/g/example/project/c/' + id + '?x=/share/not-a-route');
    assert.equal(api.conversationRef()?.id, id);
    assert.equal(api.conversationRef()?.kind, 'c');
    assert.equal(setup(origin + '/?next=/c/' + id).api.conversationRef(), null);
    assert.equal(setup(origin + '/c/' + id + 'oops').api.conversationRef(), null);
    for (const input of [id + '/messages', id + '?a=b', '../accounts/check', '//example.test', id + '%2f']) {
        assert.equal((await api.share(input)).ok, false);
        assert.equal((await api.conversation(input, token)).ok, false);
    }
    assert.equal((await api.conversation(id, token, { method: 'POST' })).ok, false);
    assert.equal((await api.messages(id, token, 'x&num_turns=999')).ok, false);
    assert.equal((await api.conversation(id, token, false, 'x\r\ny')).ok, false);
    assert.equal((await api.conversation(id, 'x\r\ny')).ok, false);
    assert.equal(calls.length, 0);
});

test('redirects fail and their response bodies are never read', async () => {
    for (const meta of [
        { status: 302 },
        { status: 200, redirected: true },
        { status: 0, type: 'opaqueredirect' },
        { status: 200, url: origin + '/different' },
        { status: 200, url: 'https://example.test/' },
    ]) {
        let reads = 0;
        const { api, calls } = setup(origin + '/c/' + id,
            url => ({ url, ok: true, ...meta, json: async () => { reads++; } }));
        const result = await api.session();
        assert.equal(result.ok, false);
        assert.equal(calls[0].redirect, 'error');
        assert.equal(reads, 0);
    }
});

test('Firefox UI messages accept only the expected action from its own extension page', () => {
    const extensionOrigin = 'moz-extension://synthetic';
    const getURL = file => extensionOrigin + '/' + file;
    const background = { id: 'synthetic-addon', url: getURL('_generated_background_page.html') };
    const popup = { id: background.id, url: getURL('popup.html') };
    let receive;
    const actions = [];
    const { UI } = load('ui.js', {
        location: new URL(origin + '/c/' + id),
        addEventListener() {},
        document: { addEventListener() {} },
        chrome: { runtime: {
            id: background.id,
            getURL,
            getManifest: () => ({ manifest_version: 2 }),
            onMessage: { addListener: fn => { receive = fn; } },
        } },
    });
    UI.prototype.setupEventListeners.call({
        toggleTOC: () => actions.push('toggle'),
        resetLayout: () => actions.push('reset'),
        themeManager: { onSettingsChanged() {} },
    });

    receive({ action: 'toggle-toc' }, { ...background, id: 'another-addon' });
    receive({ action: 'toggle-toc' }, { ...background, url: origin, tab: { id: 1 } });
    receive({ action: 'toggle-toc' }, { ...background, tab: { id: 1 } });
    receive({ action: 'toggle-toc' }, popup);
    receive({ action: 'reset-toc-layout' }, background);
    receive({ action: 'toggle-toc', url: 'https://example.test', method: 'POST' }, background);
    receive({ action: 'fetch' }, background);
    assert.deepEqual(actions, []);

    receive(null, background);
    receive({ action: 'toggle-toc' }, background);
    receive({ action: 'reset-toc-layout' }, popup);
    assert.deepEqual(actions, ['toggle', 'reset']);
});

test('C3 refreshes a classified 404, tries the workspace and full mapping, then paginates', async () => {
    const mappingPath = '/backend-api/conversation/' + id;
    const messagesPath = '/backend-api/conversations/' + id + '/messages';
    const accountsPath = '/backend-api/accounts/check/v4-2023-04-27';
    const sessionPath = '/api/auth/session';
    const authFailure = { detail: { code: 'conversation_inaccessible' } };
    const msg = { id, author: { role: 'user' }, content: { parts: ['Synthetic prompt'] } };
    const responses = [
        [mappingPath, token, undefined, 404, authFailure],
        [sessionPath, undefined, undefined, 200, { accessToken: 'fresh.token' }],
        [mappingPath, 'fresh.token', undefined, 404, authFailure],
        [accountsPath, undefined, undefined, 200, { accounts: { [account]: {} } }],
        [mappingPath, 'fresh.token', account, 200, { current_node: id, mapping: { [id]: { parent: 'missing' } } }],
        [mappingPath + '?include_full_conversation=true', 'fresh.token', undefined, 404, { detail: { code: 'conversation_not_found' } }],
        [messagesPath + '?num_turns=100&include_has_versions=true', 'fresh.token', undefined, 200, {
            messages: [msg], page_info: { has_previous_page: true, start_cursor: account },
        }],
        [messagesPath + '?num_turns=100&include_has_versions=true&before=' + account, 'fresh.token', undefined, 200, {
            messages: [{ ...msg, id: account }],
        }],
    ];
    const calls = [];
    const { Virtual } = load(['chatgpt-api.js', 'virtual.js'], {
        location: new URL(origin + '/c/' + id),
        document: { querySelectorAll: () => [{ textContent: JSON.stringify({ accessToken: token }) }] },
        fetch: async (url, { headers }) => {
            const { pathname, search } = new URL(url);
            calls.push([pathname + search, headers.Authorization, headers['ChatGPT-Account-Id']]);
            const [, , , status, body] = responses[calls.length - 1];
            return { url, status, ok: status === 200, json: async () => body };
        },
    });

    const messages = await Virtual.C3.fetchConversation();
    assert.deepEqual(calls, responses.map(([path, bearer, workspace]) => [
        path, bearer && 'Bearer ' + bearer, workspace,
    ]));
    assert.deepEqual(Array.from(messages, message => message.id), [account, id]);
    assert.equal(messages.apiTotal, 2);
});
