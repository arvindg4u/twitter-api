/**
 * Live GraphQL query IDs, resolved from X's own JavaScript bundles.
 *
 * X rotates the `queryId` of every operation independently and often (the twikit
 * constants in `endpoints.ts` go stale within weeks — `CreateRetweet` and
 * `SearchTimeline` both 404'd on theirs). Each bundle embeds its operation as
 * `{queryId:"<id>",operationName:"<Op>"}`, so rather than pin a number that rots,
 * the Worker reads them from the same bundles the browser runs.
 *
 * The map is built once per isolate (the IDs change rarely) and cached; a 404 on a
 * GraphQL call invalidates it and the next request refetches. A static fallback in
 * `endpoints.ts` is used only if the bundle can't be read at all.
 */
import { parseHTML } from 'linkedom';
import { DEFAULT_UA } from './transaction';

const BUNDLE_ORIGIN = 'https://abs.twimg.com';
const OP_RE = /queryId:"([A-Za-z0-9_-]{19,25})",operationName:"([A-Za-z0-9_]+)"/g;
const MAX_BUNDLES = 12;

let cache: { map: Record<string, string>; at: number } | null = null;
const TTL_MS = 6 * 60 * 60 * 1000;

async function bundlePaths(cookieHeader?: string): Promise<string[]> {
    const res = await fetch('https://x.com/home', {
        headers: { 'User-Agent': DEFAULT_UA, ...(cookieHeader ? { Cookie: cookieHeader } : {}) },
    });
    const html = await res.text();
    // The `<script src>` list and any inline reference both name the bundles.
    const doc = parseHTML(html).document;
    const fromTags = Array.from(doc.querySelectorAll('script[src]')).map((el) => el.getAttribute('src') ?? '');
    const fromText = [...html.matchAll(/(\/responsive-web\/client-web[^"'<> ]+\.js)/g)].map((m) => m[1]);
    const all = [...new Set([...fromTags, ...fromText])].filter((p) => p.includes('/responsive-web/client-web') && p.endsWith('.js'));
    return all.slice(0, MAX_BUNDLES);
}

/** Build the operationName -> queryId map from the live bundles. */
export async function resolveQueryIds(cookieHeader?: string): Promise<Record<string, string>> {
    const map: Record<string, string> = {};
    let paths: string[] = [];
    try {
        paths = await bundlePaths(cookieHeader);
    } catch {
        return map;
    }
    for (const path of paths) {
        const url = path.startsWith('http') ? path : `${BUNDLE_ORIGIN}${path}`;
        try {
            const res = await fetch(url, { headers: { 'User-Agent': DEFAULT_UA } });
            if (!res.ok) continue;
            const js = await res.text();
            OP_RE.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = OP_RE.exec(js))) {
                // First writer wins; later duplicate bundles repeat the same value.
                if (!map[m[2]]) map[m[2]] = m[1];
            }
        } catch {
            // A single unreadable bundle is skipped; others still contribute.
        }
    }
    return map;
}

/** The cached map, built on first use. */
export async function getQueryIdMap(cookieHeader?: string): Promise<Record<string, string>> {
    if (cache && Date.now() - cache.at < TTL_MS) return cache.map;
    const map = await resolveQueryIds(cookieHeader);
    if (Object.keys(map).length) cache = { map, at: Date.now() };
    return map;
}

export function invalidateQueryIds(): void {
    cache = null;
}
