/**
 * The HTTP client for X — the transport twikit's `Client` wraps.
 *
 * Everything the 30 MCP tools need is here: the base headers, the two GraphQL
 * verbs (GET with query params, POST with a body), the v1.1 REST calls, and the
 * cookie-derived CSRF header. The transaction-id (`transaction.ts`) is attached
 * to every GraphQL call, because X refuses without it.
 *
 * Errors follow twikit's split:
 *  - a transport/5xx/429 failure throws `XError` (the tool layer retries these);
 *  - a GraphQL `errors[]` on an otherwise-200 answer is returned, so a mutation
 *    that X rejects ("already liked", "not found") is data, not a crash.
 */
import { EP, REST } from './endpoints';
import { FEATURES, USER_FEATURES } from './features';
import { DEFAULT_UA, generateTransactionId, getState, invalidateState } from './transaction';
import { getQueryIdMap, invalidateQueryIds } from './queryIds';

/** A failure worth surfacing to the model; `transient` marks the retryable ones. */
export class XError extends Error {
    transient: boolean;
    constructor(message: string, transient = false) {
        super(message);
        this.name = 'XError';
        this.transient = transient;
    }
}

export interface Credentials {
    /** cookie name -> value, from the X_COOKIES secret. */
    cookies: Record<string, string>;
    /** The public bearer every web client uses. */
    bearer: string;
    /** The account's numeric id (twid), for conversation ids and "me" checks. */
    userId: string;
}

function cookieHeader(cookies: Record<string, string>): string {
    return Object.entries(cookies)
        .filter(([, v]) => v)
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
}

function baseHeaders(creds: Credentials): Record<string, string> {
    const h: Record<string, string> = {
        authorization: `Bearer ${creds.bearer}`,
        'content-type': 'application/json',
        'X-Twitter-Auth-Type': 'OAuth2Session',
        'X-Twitter-Active-User': 'yes',
        'X-Twitter-Client-Language': 'en',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: 'https://x.com/',
        'User-Agent': DEFAULT_UA,
        Cookie: cookieHeader(creds.cookies),
    };
    const ct0 = creds.cookies['ct0'];
    if (ct0) h['X-Csrf-Token'] = ct0;
    return h;
}

function transientStatus(status: number): boolean {
    return status === 429 || status >= 500;
}

/** Fetch a URL (GET, or POST with `body`), folding a non-2xx answer into an XError. JSON when possible. */
async function fetchJson(
    url: string,
    headers: Record<string, string>,
    init?: { method?: string; body?: string },
): Promise<{ status: number; json: any; text: string }> {
    let res: Response;
    try {
        res = await fetch(url, { headers, ...(init?.method ? { method: init.method } : {}), ...(init?.body ? { body: init.body } : {}) });
    } catch (e) {
        throw new XError(`request failed: ${e instanceof Error ? e.message : String(e)}`, true);
    }
    const text = await res.text();
    if (res.status >= 400 && res.status !== 200) {
        // GraphQL answers can be 200 with errors; a hard status is a real failure.
        throw new XError(`status: ${res.status}, message: "${text.slice(0, 300)}"`, transientStatus(res.status));
    }
    let json: any = null;
    try {
        json = JSON.parse(text);
    } catch {
        json = text;
    }
    return { status: res.status, json, text };
}

/**
 * The client. `me` is resolved lazily (from the twid cookie) so most calls need no
 * extra round trip.
 */
/** Operation name from a `queryId/OperationName` path. */
function operationOf(path: string): string {
    return path.split('/')[1] ?? '';
}

export class XClient {
    creds: Credentials;
    constructor(creds: Credentials) {
        this.creds = creds;
    }

    /** Swap a stale/placeholder query id for the one X's live bundle currently uses. */
    private async resolvePath(path: string): Promise<string> {
        const op = operationOf(path);
        if (!op) return path;
        try {
            const map = await getQueryIdMap(cookieHeader(this.creds.cookies));
            const live = map[op];
            if (live) return `${live}/${op}`;
        } catch {
            // Fall through to the static id.
        }
        return path;
    }

    /** One GraphQL GET. `extra` adds `fieldToggles` etc. Returns the parsed JSON (may carry `errors`). */
    async gqlGet(rawPath: string, variables: Record<string, unknown>, features?: Record<string, boolean>, extra?: Record<string, unknown>): Promise<any> {
        const path = await this.resolvePath(rawPath);
        const state = await getState(cookieHeader(this.creds.cookies));
        const tid = await generateTransactionId('GET', `/i/api/graphql/${path}`, state);
        const params: Record<string, string> = {};
        params['variables'] = JSON.stringify(variables);
        if (features) params['features'] = JSON.stringify(features);
        if (extra) for (const [k, v] of Object.entries(extra)) params[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
        const qs = Object.entries(params)
            .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
            .join('&');
        const headers = { ...baseHeaders(this.creds), 'X-Client-Transaction-Id': tid };
        const url = `https://x.com/i/api/graphql/${path}?${qs}`;
        try {
            return (await fetchJson(url, headers)).json;
        } catch (e) {
            if (!(e instanceof XError) || !e.message.includes('status: 404')) throw e;
            // X also rotates query IDs and periodically rejects the per-isolate
            // state; a stale bundle id or animation key surfaces as a bare 404.
            // Rebuild both and retry ONCE on the fresh path before declaring failure.
            invalidateState();
            invalidateQueryIds();
            const retryPath = await this.resolvePath(rawPath);
            const retryState = await getState(cookieHeader(this.creds.cookies));
            const retryTid = await generateTransactionId('GET', `/i/api/graphql/${retryPath}`, retryState);
            const retryHeaders = { ...baseHeaders(this.creds), 'X-Client-Transaction-Id': retryTid };
            const retryUrl = `https://x.com/i/api/graphql/${retryPath}?${qs}`;
            return (await fetchJson(retryUrl, retryHeaders)).json;
        }
    }

    /** One GraphQL POST (a mutation, or a timeline that X serves over POST). */
    async gqlPost(rawPath: string, variables: Record<string, unknown>, features?: Record<string, boolean>, extra?: Record<string, unknown>): Promise<any> {
        const path = await this.resolvePath(rawPath);
        const state = await getState(cookieHeader(this.creds.cookies));
        const tid = await generateTransactionId('POST', `/i/api/graphql/${path}`, state);
        const queryId = path.split('/')[0];
        const body: Record<string, unknown> = { variables, queryId };
        if (features) body['features'] = features;
        if (extra) Object.assign(body, extra);
        const headers = { ...baseHeaders(this.creds), 'X-Client-Transaction-Id': tid };
        const bodyStr = JSON.stringify(body);
        try {
            const { json } = await fetchJson(`https://x.com/i/api/graphql/${path}`, headers, {
                method: 'POST',
                body: bodyStr,
            });
            return json;
        } catch (e) {
            if (!(e instanceof XError) || !e.message.includes('status: 404')) throw e;
            invalidateState();
            invalidateQueryIds();
            const retryPath = await this.resolvePath(rawPath);
            const retryState = await getState(cookieHeader(this.creds.cookies));
            const retryTid = await generateTransactionId('POST', `/i/api/graphql/${retryPath}`, retryState);
            const retryHeaders = { ...baseHeaders(this.creds), 'X-Client-Transaction-Id': retryTid };
            const retryBody = { ...body, queryId: retryPath.split('/')[0] };
            const { json } = await fetchJson(`https://x.com/i/api/graphql/${retryPath}`, retryHeaders, {
                method: 'POST',
                body: JSON.stringify(retryBody),
            });
            return json;
        }
    }

    /** A v1.1 REST GET (trends, followers list, notifications, ...). */
    async restGet(url: string, params?: Record<string, string | number | undefined>): Promise<any> {
        const qs = params
            ? '?' +
              Object.entries(params)
                  .filter(([, v]) => v !== undefined)
                  .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
                  .join('&')
            : '';
        const { json } = await fetchJson(`${url}${qs}`, baseHeaders(this.creds));
        return json;
    }

    /** A v1.1 REST POST with a JSON body. */
    async restPostJson(url: string, body: Record<string, unknown>): Promise<any> {
        let res: Response;
        try {
            res = await fetch(url, { method: 'POST', headers: baseHeaders(this.creds), body: JSON.stringify(body) });
        } catch (e) {
            throw new XError(`request failed: ${e instanceof Error ? e.message : String(e)}`, true);
        }
        const text = await res.text();
        if (res.status >= 400) throw new XError(`status: ${res.status}, message: "${text.slice(0, 300)}"`, transientStatus(res.status));
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    /** A v1.1 REST POST with a form-encoded body (follow/unfollow). */
    async restPostForm(url: string, body: Record<string, string | number>): Promise<any> {
        const form = Object.entries(body)
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
            .join('&');
        const headers = { ...baseHeaders(this.creds), 'content-type': 'application/x-www-form-urlencoded' };
        let res: Response;
        try {
            res = await fetch(url, { method: 'POST', headers, body: form });
        } catch (e) {
            throw new XError(`request failed: ${e instanceof Error ? e.message : String(e)}`, true);
        }
        const text = await res.text();
        if (res.status >= 400) throw new XError(`status: ${res.status}, message: "${text.slice(0, 300)}"`, transientStatus(res.status));
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    /** The authenticated account's id (from the twid cookie, which is `u%3D<id>`). */
    me(): string {
        return this.creds.userId;
    }
}

export { EP, REST, FEATURES, USER_FEATURES };
