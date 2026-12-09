// Direct, isolated-world ChatGPT requests. Callers select an operation, never a URL.
(function () {
    const origin = 'https://chatgpt.com';
    const idPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
    const idRE = new RegExp(`^${idPattern}$`, 'i');
    const routeRE = new RegExp(`/(c|share)/(${idPattern})/?$`, 'i');
    const isId = value => typeof value === 'string' && value.length === 36 && idRE.test(value);

    function chatgptURL(value) {
        const url = new URL(value);
        return url.protocol === 'https:' && url.origin === origin && !url.username && !url.password
            ? url : null;
    }

    function conversationRef() {
        const page = chatgptURL(location.href);
        const match = page?.pathname.match(routeRE);
        return match && (match[1] === 'c' || match[1] === 'share') ? { kind: match[1], id: match[2] } : null;
    }

    function failed(status = 0) {
        return {
            ok: false, status,
            json: async () => { throw new Error('ChatGPT API response unavailable'); },
        };
    }

    async function request(path, headers, timeout, cache = 'default') {
        if (!chatgptURL(location.href)) return failed();
        const url = chatgptURL(origin + path);
        if (!url) return failed();
        const controller = new AbortController();
        let timer = setTimeout(() => controller.abort(), timeout);
        try {
            const response = await fetch(url.href, {
                method: 'GET',
                credentials: 'include',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
                cache,
                headers,
                signal: controller.signal,
            });
            clearTimeout(timer);
            // Fetch rejects redirects before following them. Also reject any unexpected response
            // before attempting to read its body.
            if (response.redirected || response.type === 'opaqueredirect' || response.url !== url.href
                || (response.status >= 300 && response.status < 400)) {
                controller.abort();
                return failed();
            }
            try {
                const body = await Promise.race([
                    response.json(),
                    new Promise((_, reject) => {
                        timer = setTimeout(() => {
                            controller.abort();
                            reject(new Error('ChatGPT API body deadline'));
                        }, timeout);
                    }),
                ]);
                return { ok: response.ok, status: response.status, json: async () => body };
            } catch {
                const authStatus = response.status === 401 || response.status === 403;
                const status = controller.signal.aborted && !authStatus ? 0 : response.status;
                controller.abort();
                return failed(status);
            }
        } catch {
            return failed();
        } finally {
            clearTimeout(timer);
        }
    }

    const acceptsJSON = { Accept: 'application/json' };
    const isBearerToken = value => typeof value === 'string' && /^[a-z0-9._~+\/-]+=*$/i.test(value)
        && !/\s/.test(value);
    const shortTimeout = 10000;
    const conversationTimeout = 30000;

    function conversation(id, token, full = false, accountId = '') {
        if (!isId(id) || !isBearerToken(token) || typeof full !== 'boolean'
            || typeof accountId !== 'string' || /[^a-z0-9_-]/i.test(accountId) || accountId.length > 128) {
            return failed();
        }
        const headers = { ...acceptsJSON, Authorization: `Bearer ${token}` };
        if (accountId) headers['ChatGPT-Account-Id'] = accountId;
        const query = full ? '?include_full_conversation=true' : '';
        return request(`/backend-api/conversation/${id}${query}`, headers, conversationTimeout, 'no-store');
    }

    function messages(id, token, cursor = '') {
        if (!isId(id) || !isBearerToken(token) || typeof cursor !== 'string'
            || /[^a-z0-9._~+/=-]/i.test(cursor) || cursor.length > 1024) {
            return failed();
        }
        const query = new URLSearchParams({ num_turns: '100', include_has_versions: 'true' });
        if (cursor) query.set('before', cursor);
        return request(`/backend-api/conversations/${id}/messages?${query}`,
            { ...acceptsJSON, Authorization: `Bearer ${token}` }, conversationTimeout, 'no-store');
    }

    window.TOC = window.TOC || {};
    window.TOC.chatgptApi = Object.freeze({
        conversationRef,
        isId,
        isBearerToken,
        session: () => request('/api/auth/session', {}, shortTimeout, 'no-store'),
        accounts: () => request('/backend-api/accounts/check/v4-2023-04-27', acceptsJSON, shortTimeout, 'no-store'),
        share: id => isId(id) ? request(`/backend-api/share/${id}`, acceptsJSON, shortTimeout) : failed(),
        conversation,
        messages,
    });
})();
