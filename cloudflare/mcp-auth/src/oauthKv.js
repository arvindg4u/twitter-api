/**
 * `env.OAUTH_KV` implementation backed by a Durable Object (see oauthStore.js).
 *
 * The OAuth library calls `env.OAUTH_KV` directly, so this object is installed
 * under that name (in index.js) to keep the library unchanged while the data
 * lives in Durable Object SQLite instead of KV.
 *
 * The KV contract matters in one non-obvious place: the library reads clients
 * with `get(key, { type: "json" })` and expects a PARSED object, not a string.
 * Honouring `type` here is what makes client lookup (and therefore
 * `parseAuthRequest`) work at all.
 */
export function makeOAuthKv(env) {
    // One instance per issuer; the provider is bound to a single issuer anyway.
    const id = env.OAUTH_STORE.idFromName(env.ISSUER || 'oauth');
    const stub = env.OAUTH_STORE.get(id);

    return {
        async get(key, options) {
            const raw = await stub.get(String(key));
            if (raw === null || raw === undefined) {
                return null;
            }
            const type = typeof options === 'string' ? options : options && options.type;
            if (type === 'json') {
                try {
                    return JSON.parse(raw);
                } catch {
                    return null;
                }
            }
            return raw;
        },
        async put(key, value, options) {
            const ttl = options && options.expirationTtl;
            return stub.put(String(key), String(value), ttl ? { expirationTtl: ttl } : undefined);
        },
        async delete(key) {
            return stub.delete(String(key));
        },
        async list(options) {
            return stub.list(options || {});
        }
    };
}
