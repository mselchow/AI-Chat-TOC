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

function setupC3(respond, scriptToken = null) {
    const location = new URL(origin + '/c/' + id);
    const events = new EventTarget();
    const calls = [];
    let now = Date.parse('2026-01-01T00:00:00Z');
    let urlChanged;
    let nextTimer = 0;
    const timers = new Map();
    const { Virtual } = load(['chatgpt-api.js', 'virtual.js'], {
        location,
        TOC: { ConversationIdentity: {
            getCurrentId: () => location.pathname.split('/').pop(),
            onUrlChange: callback => { urlChanged = callback; },
        } },
        addEventListener: events.addEventListener.bind(events),
        Date: class extends Date { static now() { return now; } },
        atob,
        setTimeout: (callback, delay) => {
            timers.set(++nextTimer, { callback, due: now + delay });
            return nextTimer;
        },
        clearTimeout: timer => timers.delete(timer),
        document: { querySelectorAll: () => scriptToken ? [{ textContent: JSON.stringify({ accessToken: scriptToken }) }] : [] },
        fetch: async (url, { headers, cache }) => {
            const path = new URL(url).pathname;
            calls.push({ path, bearer: headers.Authorization, cache });
            const [status, body] = await respond(path, headers.Authorization);
            return { url, status, ok: status === 200, json: async () => body };
        },
    });
    return {
        calls,
        fetchConversation: Virtual.C3.fetchConversation,
        advance: ms => {
            now += ms;
            for (const [timer, { callback, due }] of timers) {
                if (due > now) continue;
                timers.delete(timer);
                callback();
            }
        },
        navigate: path => {
            location.href = origin + path;
            urlChanged?.(location.pathname.split('/').pop(), location.href);
        },
        lifecycle: type => events.dispatchEvent(new Event(type)),
    };
}

const sessionPath = '/api/auth/session';
const mapping = {
    current_node: id,
    mapping: { [id]: { message: { id, author: { role: 'user' }, content: { parts: ['Synthetic prompt'] } } } },
};

test('C3 reuses a session within its TTL and respects an earlier session expiry', async () => {
    let sessions = 0;
    const c3 = setupC3(path => path === sessionPath
        ? [200, { accessToken: 'session.' + ++sessions, ...(sessions === 1 && { expires: '2026-01-01T00:00:10Z' }) }]
        : [200, mapping]);
    await c3.fetchConversation();
    c3.advance(9000);
    await c3.fetchConversation();
    c3.advance(1000);
    await c3.fetchConversation();
    c3.advance(59000);
    await c3.fetchConversation();
    c3.advance(1000);
    await c3.fetchConversation();
    assert.deepEqual(c3.calls.filter(call => call.bearer).map(call => call.bearer), [
        'Bearer session.1', 'Bearer session.1', 'Bearer session.2', 'Bearer session.2', 'Bearer session.3',
    ]);
    assert.ok(c3.calls.filter(call => call.path === sessionPath).every(call => call.cache === 'no-store'));
});

test('C3 discards an expired bootstrap bearer and uses the existing session endpoint', async () => {
    const expired = Buffer.from(JSON.stringify({ exp: Date.parse('2026-01-01T00:00:00Z') / 1000 })).toString('base64url');
    const c3 = setupC3(path => path === sessionPath ? [200, { accessToken: token }] : [200, mapping],
        'header.' + expired + '.signature');
    await c3.fetchConversation();
    assert.deepEqual(c3.calls.map(call => call.bearer), [undefined, 'Bearer ' + token]);
});

test('C3 shares a pending acquisition across concurrent callers', async () => {
    const c3 = setupC3(path => path === sessionPath ? [200, { accessToken: token }] : [200, mapping]);
    const results = await Promise.all([c3.fetchConversation(), c3.fetchConversation()]);
    assert.ok(results.every(result => result?.length === 1));
    assert.equal(c3.calls.filter(call => call.path === sessionPath).length, 1);
});

test('C3 coalesces refreshes even when a rejection for the old bearer arrives late', async () => {
    let finishOldRequest;
    const oldRequest = new Promise(resolve => { finishOldRequest = resolve; });
    let oldCalls = 0;
    let freshCalls = 0;
    const c3 = setupC3((path, bearer) => {
        if (path === sessionPath) return [200, { accessToken: 'fresh.token' }];
        if (bearer === 'Bearer ' + token) return ++oldCalls === 1 ? [401, {}] : oldRequest;
        freshCalls++;
        return [200, mapping];
    }, token);
    const first = c3.fetchConversation();
    const second = c3.fetchConversation();
    assert.equal((await first)?.length, 1);
    finishOldRequest([401, {}]);
    assert.equal((await second)?.length, 1);
    assert.equal(freshCalls, 2);
    assert.equal(c3.calls.filter(call => call.path === sessionPath).length, 1);
});

test('C3 ignores a late session response after a route boundary or pagehide', async () => {
    for (const transition of ['route', 'pagehide']) {
        let finishOldSession;
        const oldSession = new Promise(resolve => { finishOldSession = resolve; });
        let sessions = 0;
        const c3 = setupC3(path => path === sessionPath
            ? (++sessions === 1 ? oldSession : [200, { accessToken: 'new.token' }])
            : [200, mapping]);
        const stale = c3.fetchConversation();
        if (transition === 'route') {
            c3.navigate('/auth/logout');
            c3.navigate('/w/synthetic-workspace/c/' + id);
        } else {
            c3.lifecycle('pagehide');
            c3.lifecycle('pageshow');
        }
        assert.equal((await c3.fetchConversation())?.length, 1);
        finishOldSession([200, { accessToken: 'old.token' }]);
        assert.equal(await stale, null);
        await c3.fetchConversation();
        assert.deepEqual(c3.calls.filter(call => call.bearer).map(call => call.bearer), [
            'Bearer new.token', 'Bearer new.token',
        ]);
    }
});

test('C3 keeps terminally rejected credentials out of the cache', async () => {
    let authorized = false;
    const c3 = setupC3(path => {
        if (path === sessionPath) return [200, { accessToken: authorized ? 'usable.token' : 'rejected.token' }];
        if (path.includes('/accounts/check')) return [200, { accounts: {} }];
        return authorized ? [200, mapping] : [403, {}];
    }, token);
    assert.equal(await c3.fetchConversation(), null);
    assert.equal(c3.calls.filter(call => call.path === sessionPath).length, 1);
    authorized = true;
    assert.equal((await c3.fetchConversation())?.length, 1);
    assert.equal(c3.calls.at(-1).bearer, 'Bearer usable.token');
});

test('C3 reuses the bearer across ordinary chat routes and permalink query changes', async () => {
    const c3 = setupC3(path => path === sessionPath ? [200, { accessToken: token }] : [200, mapping]);
    assert.equal((await c3.fetchConversation())?.apiTotal, 1);
    c3.navigate('/c/' + id + '?message=' + account);
    assert.equal((await c3.fetchConversation())?.apiTotal, 1);
    c3.navigate('/c/' + account);
    assert.equal((await c3.fetchConversation())?.apiTotal, 1);
    assert.equal(c3.calls.filter(call => call.path === sessionPath).length, 1);
});

test('C3 leaves the bootstrap bearer behind after a workspace route change', async () => {
    const c3 = setupC3(path => path === sessionPath ? [200, { accessToken: 'workspace.token' }] : [200, mapping], token);
    await c3.fetchConversation();
    c3.navigate('/w/synthetic-workspace/c/' + id);
    await c3.fetchConversation();
    assert.deepEqual(c3.calls.filter(call => call.bearer).map(call => call.bearer), [
        'Bearer ' + token, 'Bearer workspace.token',
    ]);
});

test('C3 keeps pagination available after an authorized mapping candidate is incomplete', async () => {
    let mappingCalls = 0;
    const c3 = setupC3(path => {
        if (path === sessionPath) return [200, { accessToken: token }];
        if (path.includes('/accounts/check')) return [200, { accounts: {} }];
        if (path.includes('/messages')) return [200, { messages: [mapping.mapping[id].message] }];
        return ++mappingCalls === 1 ? [200, { current_node: id, mapping: { [id]: { parent: 'missing' } } }] : [403, {}];
    });
    const messages = await c3.fetchConversation();
    assert.equal(messages?.apiTotal, 1);
    assert.equal(c3.calls.at(-1)?.path, '/backend-api/conversations/' + id + '/messages');
    assert.equal(c3.calls.filter(call => call.path === sessionPath).length, 2);
});

test('C3 joins an in-flight refresh after simultaneous authorization failures', async () => {
    let finishRefresh;
    const refresh = new Promise(resolve => { finishRefresh = resolve; });
    const c3 = setupC3((path, bearer) => {
        if (path === sessionPath) return refresh;
        return bearer === 'Bearer ' + token ? [401, {}] : [200, mapping];
    }, token);
    const results = Promise.all([c3.fetchConversation(), c3.fetchConversation()]);
    await new Promise(resolve => setImmediate(resolve));
    const sessionCalls = c3.calls.filter(call => call.path === sessionPath).length;
    finishRefresh([200, { accessToken: 'fresh.token' }]);
    assert.ok((await results).every(result => result?.apiTotal === 1));
    assert.equal(sessionCalls, 1);
});

test('C3 clears the refreshed bearer after a final pagination rejection', async () => {
    let sessions = 0;
    let mappingAvailable = false;
    const c3 = setupC3(path => {
        if (path === sessionPath) return [200, { accessToken: 'session.' + ++sessions }];
        if (path.includes('/messages')) return [401, {}];
        return mappingAvailable ? [200, mapping] : [404, { detail: { code: 'conversation_not_found' } }];
    }, token);
    assert.equal(await c3.fetchConversation(), null);
    assert.equal(sessions, 1);
    mappingAvailable = true;
    assert.equal((await c3.fetchConversation())?.apiTotal, 1);
    assert.equal(c3.calls.at(-1).bearer, 'Bearer session.2');
});

test('C3 retires a rejected bearer after switching chats within the same auth scope', async () => {
    let finishOldRequest;
    const firstRequest = new Promise(resolve => { finishOldRequest = resolve; });
    const c3 = setupC3((path, bearer) => {
        if (path === sessionPath) return [200, { accessToken: 'fresh.token' }];
        return bearer === 'Bearer ' + token ? firstRequest : [200, mapping];
    }, token);
    const stale = c3.fetchConversation();
    await new Promise(resolve => setImmediate(resolve));
    c3.navigate('/c/' + account);
    finishOldRequest([401, {}]);
    assert.equal(await stale, null);
    assert.equal((await c3.fetchConversation())?.apiTotal, 1);
    assert.deepEqual(c3.calls.map(call => call.bearer), ['Bearer ' + token, undefined, 'Bearer fresh.token']);
});

test('the API keeps authorization status when its response body misses the deadline', async () => {
    for (const status of [401, 403, 200]) {
        const { chatgptApi } = load('chatgpt-api.js', {
            location: new URL(origin + '/c/' + id),
            setTimeout: setImmediate,
            clearTimeout: clearImmediate,
            fetch: async url => ({
                url, status, ok: status === 200,
                json: () => new Promise(() => {}),
            }),
        });
        const result = await chatgptApi.conversation(id, token);
        assert.equal(result.ok, false);
        assert.equal(result.status, status === 200 ? 0 : status);
    }
});
