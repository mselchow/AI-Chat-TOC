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

    const activeControllers = new Set();

    function isValidSignal(signal) {
        return signal === null || signal === undefined
            || (typeof signal === 'object'
                && typeof signal.aborted === 'boolean'
                && typeof signal.addEventListener === 'function'
                && typeof signal.removeEventListener === 'function');
    }

    function abortAll() {
        for (const controller of activeControllers) {
            try { controller.abort(); } catch { /* ignore */ }
        }
        activeControllers.clear();
    }

    async function request(path, headers, timeout, cache = 'default', externalSignal = null) {
        if (!chatgptURL(location.href) || !isValidSignal(externalSignal)) return failed();
        const url = chatgptURL(origin + path);
        if (!url) return failed();
        if (externalSignal?.aborted) return failed();
        const controller = new AbortController();
        activeControllers.add(controller);
        let abortedExternally = false;
        const onExternalAbort = () => {
            abortedExternally = true;
            controller.abort();
        };
        if (externalSignal) externalSignal.addEventListener('abort', onExternalAbort, { once: true });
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
            if (abortedExternally || controller.signal.aborted || externalSignal?.aborted) {
                return failed();
            }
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
                if (abortedExternally || controller.signal.aborted || externalSignal?.aborted) {
                    return failed();
                }
                return { ok: response.ok, status: response.status, json: async () => body };
            } catch {
                const authStatus = !abortedExternally && (response.status === 401 || response.status === 403);
                const status = controller.signal.aborted && !authStatus ? 0 : response.status;
                controller.abort();
                return failed(status);
            }
        } catch {
            return failed();
        } finally {
            clearTimeout(timer);
            activeControllers.delete(controller);
            if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        }
    }

    const acceptsJSON = { Accept: 'application/json' };
    const isBearerToken = value => typeof value === 'string' && /^[a-z0-9._~+\/-]+=*$/i.test(value)
        && !/\s/.test(value);
    const isAccountId = value => typeof value === 'string' && value.length > 0 && value.length <= 128
        && !/[^a-z0-9_-]/i.test(value);
    const shortTimeout = 10000;
    const conversationTimeout = 30000;

    function bearerHeaders(token, accountId) {
        if (!isBearerToken(token) || (accountId !== '' && !isAccountId(accountId))) return null;
        const headers = { ...acceptsJSON, Authorization: `Bearer ${token}` };
        if (accountId) headers['ChatGPT-Account-Id'] = accountId;
        return headers;
    }

    function conversation(id, token, full = false, accountId = '', signal = null) {
        const headers = bearerHeaders(token, accountId);
        if (!headers || !isId(id) || typeof full !== 'boolean' || !isValidSignal(signal)) return failed();
        const query = full ? '?include_full_conversation=true' : '';
        return request(`/backend-api/conversation/${id}${query}`, headers, conversationTimeout, 'no-store', signal);
    }

    function messages(id, token, cursor = '', accountId = '', signal = null) {
        const headers = bearerHeaders(token, accountId);
        if (!headers || !isId(id) || typeof cursor !== 'string'
            || /[^a-z0-9._~+/=-]/i.test(cursor) || cursor.length > 1024 || !isValidSignal(signal)) {
            return failed();
        }
        const query = new URLSearchParams({ num_turns: '100', include_has_versions: 'true' });
        if (cursor) query.set('before', cursor);
        return request(`/backend-api/conversations/${id}/messages?${query}`, headers, conversationTimeout, 'no-store', signal);
    }

    window.TOC = window.TOC || {};
    window.TOC.chatgptApi = Object.freeze({
        conversationRef,
        isId,
        isBearerToken,
        isAccountId,
        abortAll,
        session: (signal = null) => request('/api/auth/session', {}, shortTimeout, 'no-store', signal),
        share: (id, signal = null) => (isId(id) && isValidSignal(signal))
            ? request(`/backend-api/share/${id}`, acceptsJSON, shortTimeout, 'default', signal) : failed(),
        conversation,
        messages,
    });
})();
