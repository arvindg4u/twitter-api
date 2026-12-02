/**
 * Durable storage backing the OAuth provider's KV surface.
 *
 * `@cloudflare/workers-oauth-provider` hardcodes `env.OAUTH_KV` (38 call sites,
 * no storage-adapter option) and KV's free tier allows only ~1,000 writes/day —
 * one OAuth flow is several writes, so a busy day exhausts it and every token,
 * consent and client registration then throws (Cloudflare 1101). This Durable
 * Object replaces that storage with SQLite, which is durable across isolate
 * eviction (OAuth tokens must be) and has no comparable per-operation budget.
 *
 * It implements the parts of `KVNamespace` the library actually uses: get, put
 * with expirationTtl, delete, and list with prefix/limit/cursor.
 */
import { DurableObject } from 'cloudflare:workers';

export class OAuthStore extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.sql = ctx.storage.sql;
        this.sql.exec(
            'CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL)'
        );
    }

    #now() {
        return Date.now();
    }

    /** Delete expired rows at most once a minute so reads stay cheap. */
    #gc() {
        const now = this.#now();
        if (this.lastGc !== undefined && now - this.lastGc < 60000) {
            return;
        }
        this.lastGc = now;
        this.sql.exec('DELETE FROM kv WHERE expires_at <= ?', now);
    }

    async get(key) {
        this.#gc();
        const rows = this.sql.exec('SELECT value, expires_at FROM kv WHERE key = ?', key).toArray();
        if (rows.length === 0) {
            return null;
        }
        if (rows[0].expires_at <= this.#now()) {
            this.sql.exec('DELETE FROM kv WHERE key = ?', key);
            return null;
        }
        return rows[0].value;
    }

    async put(key, value, options) {
        const ttl = Number(options?.expirationTtl || 0);
        // An explicit TTL of 0 or a missing one means "keep until overwritten";
        // the library always passes a TTL, so this only guards misuse.
        const expiresAt = ttl > 0 ? this.#now() + ttl * 1000 : this.#now() + 1000 * 60 * 60 * 24 * 365;
        this.sql.exec(
            'INSERT INTO kv (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at',
            key,
            String(value),
            expiresAt
        );
        return undefined;
    }

    async delete(key) {
        this.sql.exec('DELETE FROM kv WHERE key = ?', key);
        return undefined;
    }

    /**
     * Prefix enumeration with an opaque offset cursor. The library pages by
     * limit and keeps the cursor opaque; an integer offset satisfies that.
     */
    async list(options = {}) {
        this.#gc();
        const prefix = options.prefix || '';
        const limit = Math.max(1, Math.min(1000, Number(options.limit) || 1000));
        const offset = Number(options.cursor) || 0;
        const rows = this.sql
            .exec(
                'SELECT key, expires_at FROM kv WHERE key LIKE ? ORDER BY key LIMIT ? OFFSET ?',
                `${prefix}%`,
                limit + 1,
                offset
            )
            .toArray();
        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const now = this.#now();
        return {
            keys: page
                .filter((row) => row.expires_at > now)
                .map((row) => ({ name: row.key, expiration: Math.floor(row.expires_at / 1000) })),
            list_complete: !hasMore,
            ...(hasMore ? { cursor: String(offset + limit) } : {})
        };
    }
}
