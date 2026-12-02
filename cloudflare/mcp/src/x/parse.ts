/**
 * Response parsers — ported from twikit's `tweet.py`, `user.py`, and the
 * timeline walkers. X returns deeply nested GraphQL objects with a handful of
 * entry shapes; these helpers pull out the stable fields and nothing else.
 *
 * The shape a tool returns is the shape the Python MCP server returned, so a
 * client sees the same objects whether it calls the Worker or the stdio server.
 */

export type Json = any;

/** twikit's `find_dict`: collect every value under `key`, depth-first. */
export function findAll(obj: Json, key: string, one = false): Json[] {
    const out: Json[] = [];
    if (obj && typeof obj === 'object') {
        if (!Array.isArray(obj) && key in obj) {
            out.push(obj[key]);
            if (one) return out;
        }
        const values = Array.isArray(obj) ? obj : Object.values(obj);
        for (const v of values) {
            const r = findAll(v, key, one);
            if (r.length) {
                out.push(...r);
                if (one) return out;
            }
        }
    }
    return out;
}

function get(obj: Json, ...path: string[]): Json {
    let cur = obj;
    for (const p of path) {
        if (cur == null) return undefined;
        cur = cur[p];
    }
    return cur;
}

/** The `result` object of a tweet entry (tombstones and unavailability return null). */
function resultOf(entry: Json): Json {
    const found = findAll(entry, 'result', true);
    if (!found.length) return null;
    let r = found[0];
    if (r?.__typename === 'TweetTombstone') return null;
    if (r?.tweet) r = r.tweet;
    if (!r?.core?.user_results?.result) return null;
    if (!r?.legacy) return null;
    return r;
}

export interface UserDict {
    id: string;
    name: string;
    screen_name: string;
    followers: number;
}

/**
 * X moved `name`/`screen_name` out of `legacy` into `core` for some payloads; read
 * whichever carries the value so an old and a new shape both parse.
 */
function userLegacy(raw: Json): Json {
    const legacy = raw?.legacy ?? {};
    const core = raw?.core ?? {};
    const rel = raw?.relationship_counts ?? {};
    const tc = raw?.tweet_counts ?? {};
    const bio = raw?.profile_bio ?? {};
    // X is migrating the profile from `legacy` to top-level `core` /
    // `relationship_counts` / `tweet_counts` / `profile_bio`. Read whichever
    // carries a value so an old and a new payload both parse.
    const pick = (...vals: unknown[]) => {
        for (const v of vals) if (v !== undefined && v !== null) return v;
        return undefined;
    };
    return {
        name: pick(legacy.name, core.name),
        screen_name: pick(legacy.screen_name, core.screen_name),
        followers_count: pick(legacy.followers_count, rel.followers),
        friends_count: pick(legacy.friends_count, rel.following),
        statuses_count: pick(legacy.statuses_count, tc.tweets),
        created_at: pick(legacy.created_at, core.created_at),
        description: pick(legacy.description, bio.description),
        location: pick(legacy.location, raw?.location?.location),
        profile_image_url_https: pick(legacy.profile_image_url_https, raw?.avatar?.image_url),
        verified: pick(legacy.verified, raw?.verification?.verified),
    };
}

/** A user as the tool surface returns it: id/name/screen_name/followers. */
export function userDict(raw: Json): UserDict {
    const u = userLegacy(raw);
    return {
        id: String(raw?.rest_id ?? raw?.id_str ?? raw?.id ?? ''),
        name: String(u.name ?? ''),
        screen_name: String(u.screen_name ?? ''),
        followers: Number(u.followers_count ?? 0) || 0,
    };
}

/** The full profile `get_user` returns. */
export function userProfile(raw: Json): Record<string, unknown> {
    const u = userLegacy(raw);
    return {
        id: String(raw?.rest_id ?? ''),
        name: String(u.name ?? ''),
        screen_name: String(u.screen_name ?? ''),
        followers: Number(u.followers_count ?? 0) || 0,
        following: Number(u.friends_count ?? 0) || 0,
        tweets_count: Number(u.statuses_count ?? 0) || 0,
        description: String(u.description ?? ''),
        ...(u.created_at ? { created_at: String(u.created_at) } : {}),
    };
}

export interface TweetDict {
    id: string;
    text: string;
    user: { id: string; name: string; screen_name: string };
    created_at: string;
    favorite_count: number | null;
    retweet_count: number | null;
    reply_count: number | null;
    in_reply_to: string | null;
    is_reply: boolean;
}

/** The tweet shape every read tool returns (matches `app.tweet_to_dict`). */
export function tweetDict(raw: Json): TweetDict | null {
    if (!raw?.legacy) return null;
    const legacy = raw.legacy;
    const noteText = get(raw, 'note_tweet', 'note_tweet_results', 'result', 'text');
    const user = raw.core?.user_results?.result ?? {};
    const u = userLegacy(user);
    return {
        id: String(raw.rest_id ?? ''),
        text: String(noteText ?? legacy.full_text ?? ''),
        user: {
            id: String(user.rest_id ?? ''),
            name: String(u.name ?? ''),
            screen_name: String(u.screen_name ?? ''),
        },
        created_at: String(legacy.created_at ?? ''),
        favorite_count: legacy.favorite_count ?? null,
        retweet_count: legacy.retweet_count ?? null,
        reply_count: legacy.reply_count ?? null,
        in_reply_to: legacy.in_reply_to_status_id_str ?? null,
        is_reply: Boolean(legacy.in_reply_to_status_id_str),
    };
}

/** Parse a tweet entry; null when it is a tombstone or has no author. */
export function tweetFromEntry(entry: Json): TweetDict | null {
    const r = resultOf(entry);
    return r ? tweetDict(r) : null;
}

export interface Timeline {
    tweets: TweetDict[];
    nextCursor: string | null;
}

const TWEET_ENTRY_PREFIXES = ['tweet', 'profile-conversation', 'profile-grid'];

/** Walk a `UserTweets`/`UserTweetsAndReplies`/`Likes`/`Media` response. */
export function userTimeline(resp: Json): Timeline {
    const instructionsArr = findAll(resp, 'instructions', true);
    if (!instructionsArr.length) return { tweets: [], nextCursor: null };
    const instructions = instructionsArr[0];
    // The entries live on the last instruction (usually TimelineAddEntries).
    const lastWithEntries = [...instructions].reverse().find((i: Json) => Array.isArray(i?.entries));
    let entries: Json[] = lastWithEntries?.entries ?? [];
    let nextCursor: string | null = null;
    if (entries.length) {
        // X serves the trailing cursor as either flat `content.value` or the older
        // `content.itemContent.value` (twikit PR #419); read both.
        const c = entries[entries.length - 1]?.content ?? {};
        nextCursor = c.value ?? c.itemContent?.value ?? null;
    }
    // Media timelines wrap the grid in a module; unwrap it like twikit does.
    const out: TweetDict[] = [];
    for (const item of entries) {
        const entryId = String(item?.entryId ?? '');
        if (entryId.startsWith('profile-grid') || entryId.startsWith('profile-conversation')) {
            const inner = item?.content?.items ?? [];
            for (const sub of inner) {
                const t = tweetFromEntry(sub);
                if (t) out.push(t);
            }
            continue;
        }
        if (!TWEET_ENTRY_PREFIXES.some((p) => entryId.startsWith(p))) continue;
        const t = tweetFromEntry(item);
        if (t) out.push(t);
    }
    return { tweets: out, nextCursor };
}

/** Walk a `HomeTimeline`/`HomeLatestTimeline`/`Bookmarks` response. */
export function homeTimeline(resp: Json): Timeline {
    const entriesArr = findAll(resp, 'entries', true);
    const entries: Json[] = entriesArr[0] ?? [];
    const out: TweetDict[] = [];
    let nextCursor: string | null = null;
    for (const item of entries) {
        if (String(item?.entryId ?? '').includes('cursor')) nextCursor = item?.content?.value ?? item?.content?.itemContent?.value ?? nextCursor;
        const t = tweetFromEntry(item);
        if (t) out.push(t);
    }
    return { tweets: out, nextCursor };
}

/** `get_tweet`: the focal tweet plus its replies (the TweetDetail conversation). */
export function tweetDetail(resp: Json): { tweet: TweetDict | null; replies: TweetDict[] } {
    const entriesArr = findAll(resp, 'entries', true);
    const entries: Json[] = entriesArr[0] ?? [];
    let tweet: TweetDict | null = null;
    const replies: TweetDict[] = [];
    for (const entry of entries) {
        if (String(entry?.entryId ?? '').startsWith('cursor')) continue;
        const entryId = String(entry?.entryId ?? '');
        if (entryId.startsWith('tweetdetailrelatedtweets')) continue;
        if (entryId.startsWith('tweet-')) {
            const t = tweetFromEntry(entry);
            if (t) tweet = t;
            continue;
        }
        // A `profile-conversation`-style entry holds [root, ...replies].
        const inner = entry?.content?.items;
        if (Array.isArray(inner)) {
            for (const sub of inner) {
                const t = tweetFromEntry(sub);
                if (t) replies.push(t);
            }
        }
    }
    return { tweet, replies };
}

/** A user-search response (`SearchTimeline` with product `People`). */
export function peopleSearch(resp: Json): UserDict[] {
    const entriesArr = findAll(resp, 'entries', true);
    const entries: Json[] = entriesArr[0] ?? [];
    const out: UserDict[] = [];
    for (const item of entries) {
        if (!item?.content?.itemContent) continue;
        const r = findAll(item, 'result', true);
        if (r.length && r[0]?.__typename !== 'UserUnavailable') out.push(userDict(r[0]));
    }
    return out;
}

/** A followers/following response (`Followers`/`Following` over GraphQL, or v1.1). */
export function friendshipUsers(resp: Json): UserDict[] {
    // v1.1 `followers/list.json` / `friends/list.json`: { users: [...] }
    if (Array.isArray(resp?.users)) {
        return resp.users.map((u: Json) => ({
            id: String(u.id_str ?? u.id ?? ''),
            name: String(u.name ?? ''),
            screen_name: String(u.screen_name ?? ''),
            followers: Number(u.followers_count ?? 0) || 0,
        }));
    }
    const entriesArr = findAll(resp, 'entries', true);
    const entries: Json[] = entriesArr[0] ?? [];
    const out: UserDict[] = [];
    for (const item of entries) {
        if (!String(item?.entryId ?? '').startsWith('user')) continue;
        const info = findAll(item, 'result', true);
        if (!info.length || info[0]?.__typename === 'UserUnavailable') continue;
        out.push(userDict(info[0]));
    }
    return out;
}

/** A trends response (`trends/place.json`). */
export function placeTrends(resp: Json): { rank: number; name: string; tweet_count: number | null }[] {
    const trendData = Array.isArray(resp) ? resp[0] : resp;
    const trends: Json[] = trendData?.trends ?? [];
    return trends.map((t, i) => ({ rank: i + 1, name: String(t?.name ?? ''), tweet_count: t?.tweet_volume ?? null }));
}

/** The notification shape `get_notifications`/`get_mentions` return. */
export function notificationDict(n: Json): Record<string, unknown> {
    const data = n ?? {};
    const actions = data?.template?.aggregateUserActionsV1 ?? {};
    const fromUsers = actions?.fromUsers ?? [];
    let fromUserId = '';
    if (Array.isArray(fromUsers) && fromUsers[0]?.user?.id) fromUserId = String(fromUsers[0].user.id);
    let tweetId = '';
    const targets = actions?.targetObjects ?? [];
    if (Array.isArray(targets) && targets[0]?.tweet?.id) tweetId = String(targets[0].tweet.id);
    const fromUser = data?.from_user ?? {};
    // `message` can be an object (a template) on some kinds; twikit surfaces a string.
    const rawMessage = data?.message;
    const message =
        typeof rawMessage === 'string'
            ? rawMessage
            : rawMessage && typeof rawMessage === 'object'
              ? String(rawMessage.text ?? rawMessage.template?.text ?? '')
              : '';
    return {
        id: String(data?.id ?? ''),
        kind: String(data?.icon?.id ?? ''),
        message,
        from_user: {
            id: String(fromUser.id ?? fromUserId ?? ''),
            screen_name: String(fromUser.screen_name ?? ''),
            name: String(fromUser.name ?? ''),
        },
        tweet_id: tweetId,
        timestamp_ms: Number(data?.timestamp_ms ?? 0) || 0,
    };
}

