/**
 * The X engine: all 30 MCP tools implemented against X directly.
 *
 * This is a port of `twitter_mcp.py` + the twikit calls it makes. The Worker
 * serves the SAME tool names, arguments and result shapes as the Python server,
 * so a client cannot tell the two apart — the only difference is that this build
 * runs entirely on Cloudflare (no Render, no container, no VM process).
 *
 * Every tool is a `(engine, args) => data` function. `runTool` wraps them with the
 * retry policy and the MCP error contract in one place: a domain failure becomes
 * `{ok:false, error}` (which the server turns into `isError:true`), never a crash.
 */
import { EP, REST, FEATURES, USER_FEATURES } from './client';
import type { XClient } from './client';
import { XError } from './client';
import {
    friendshipUsers,
    homeTimeline,
    notificationDict,
    placeTrends,
    tweetDetail,
    tweetFromEntry,
    userProfile,
    userTimeline,
} from './parse';
import type { Timeline, TweetDict } from './parse';

const TRANSIENT = /429|500|502|503|504|timeout|timed out|connect|network|read ?error|reset|ssl|502|internal error/i;

/** Retry transient failures up to 3 times with exponential backoff (twikit's policy). */
async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
    let last: unknown;
    for (let i = 0; i < attempts; i += 1) {
        try {
            return await fn();
        } catch (e) {
            last = e;
            const msg = e instanceof Error ? e.message : String(e);
            const transient = e instanceof XError ? e.transient : TRANSIENT.test(msg);
            if (!transient || i === attempts - 1) throw e;
            await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
        }
    }
    throw last;
}

export class Engine {
    client: XClient;
    constructor(client: XClient) {
        this.client = client;
    }

    // ---------------------------------------------------------------- users
    async getUser(screenName: string): Promise<Record<string, unknown>> {
        const resp = await this.client.gqlGet(EP.USER_BY_SCREEN_NAME, {
            screen_name: screenName.replace(/^@/, ''),
            withSafetyModeUserFields: false,
        }, USER_FEATURES, { fieldToggles: { withAuxiliaryUserLabels: false } });
        const r = resp?.data?.user?.result;
        if (!r || r.__typename === 'UserUnavailable') throw new XError(`no such user: ${screenName}`);
        return userProfile(r);
    }

    async searchUsers(q: string, count: number): Promise<unknown[]> {
        // X 404s the People search GraphQL query id now; the typeahead user search
        // answers with the same identities (name/screen_name), just no follower count.
        const cap = Math.min(Math.max(count, 1), 20);
        const resp = await this.client.restGet(REST.SEARCH_TYPEAHEAD, {
            q,
            src: 'search_box',
            result_type: 'users',
        });
        const users: any[] = Array.isArray(resp?.users) ? resp.users : [];
        // The typeahead endpoint does not carry follower counts; report null rather
        // than a fabricated 0 (a caller sees "unknown", not "none").
        return users.slice(0, cap).map((u) => ({
            id: String(u.id_str ?? u.id ?? ''),
            name: String(u.name ?? ''),
            screen_name: String(u.screen_name ?? ''),
            followers: u.followers_count === undefined ? null : Number(u.followers_count),
        }));
    }

    async getFollowers(screenName: string, count: number): Promise<unknown[]> {
        return this.friendship(screenName, count, 'followers');
    }

    async getFollowing(screenName: string, count: number): Promise<unknown[]> {
        return this.friendship(screenName, count, 'following');
    }

    private async friendship(screenName: string, count: number, kind: 'followers' | 'following'): Promise<unknown[]> {
        const cap = Math.min(Math.max(count, 1), 40);
        const user = await this.getUser(screenName);
        const path = kind === 'followers' ? EP.FOLLOWERS : EP.FOLLOWING;
        try {
            const resp = await this.client.gqlGet(path, { userId: user.id, count: cap, includePromotedContent: false }, FEATURES);
            const users = friendshipUsers(resp);
            if (users.length) return users.slice(0, cap);
        } catch {
            // GraphQL Followers/Following query IDs rotate; the v1.1 REST list keeps working.
        }
        const rest = await this.client.restGet(kind === 'followers' ? REST.FOLLOWERS_LIST : REST.FRIENDS_LIST, {
            user_id: String(user.id),
            count: cap,
        });
        return friendshipUsers(rest).slice(0, cap);
    }

    // ---------------------------------------------------------------- tweets
    async searchTweets(q: string, product: 'Top' | 'Latest' | 'Media', count: number): Promise<unknown[]> {
        const cap = Math.min(Math.max(count, 1), 20);
        // X serves SearchTimeline over POST. GET answers 404 intermittently for the
        // same query (confirmed live; twikit PR #412 makes the same change), so use
        // POST where product search is the whole point.
        const resp = await this.client.gqlPost(EP.SEARCH_TIMELINE, {
            rawQuery: q,
            count: cap,
            querySource: 'typed_query',
            product,
        }, FEATURES);
        const entries = findEntries(resp);
        const out: TweetDict[] = [];
        for (const e of entries) {
            const t = tweetFromEntry(e);
            if (t) out.push(t);
        }
        return out.slice(0, cap);
    }

    async getUserTweets(screenName: string, count: number, order: 'ranked' | 'chronological', pages: number): Promise<unknown[]> {
        const cap = Math.min(Math.max(count, 1), 40);
        const user = await this.getUser(screenName);
        const maxPages = Math.min(Math.max(pages, 1), 10);
        let cursor: string | null = null;
        const seen = new Set<string>();
        const out: TweetDict[] = [];
        for (let p = 0; p < maxPages; p += 1) {
            const resp = await this.client.gqlGet(EP.USER_TWEETS, {
                userId: user.id,
                count: Math.min(Math.max(cap, 20), 40),
                includePromotedContent: true,
                withQuickPromoteEligibilityTweetFields: true,
                withVoice: true,
                withV2Timeline: true,
                ...(cursor ? { cursor } : {}),
            }, FEATURES);
            const tl: Timeline = userTimeline(resp);
            let fresh = false;
            for (const t of tl.tweets) {
                if (t.id && !seen.has(t.id)) {
                    seen.add(t.id);
                    out.push(t);
                    fresh = true;
                }
            }
            if (!tl.nextCursor || !fresh || out.length >= cap * 3) break;
            cursor = tl.nextCursor;
        }
        if (order === 'chronological') {
            // X returns timelines engagement-ranked; sort oldest-first, keep the newest `cap`.
            const ts = (s: string) => Date.parse(s) || 0;
            const newest = [...out].sort((a, b) => ts(b.created_at) - ts(a.created_at)).slice(0, cap);
            return newest.sort((a, b) => ts(a.created_at) - ts(b.created_at));
        }
        return out.slice(0, cap);
    }

    async getTweet(tweetId: string): Promise<unknown> {
        const resp = await this.client.gqlGet(EP.TWEET_DETAIL, {
            focalTweetId: tweetId,
            with_rux_injections: false,
            includePromotedContent: true,
            withCommunity: true,
            withQuickPromoteEligibilityTweetFields: true,
            withBirdwatchNotes: true,
            withVoice: true,
            withV2Timeline: true,
        }, FEATURES, { fieldToggles: { withAuxiliaryUserLabels: false } });
        if (resp?.errors && !resp?.data) {
            throw new XError(`tweet not available: ${resp.errors[0]?.message ?? 'unknown'}`);
        }
        const { tweet, replies } = tweetDetail(resp);
        if (!tweet) throw new XError(`tweet ${tweetId} not found`);
        return { ...tweet, replies };
    }

    async getTweetReplies(tweetId: string, count: number): Promise<unknown[]> {
        const detail = (await this.getTweet(tweetId)) as { replies?: unknown[] };
        return (detail.replies ?? []).slice(0, Math.min(Math.max(count, 1), 40));
    }

    async getTrends(woeid: number, count: number): Promise<unknown[]> {
        const resp = await this.client.restGet(REST.PLACE_TRENDS, { id: woeid });
        return placeTrends(resp).slice(0, Math.min(Math.max(count, 1), 50));
    }

    async getUserLikes(screenName: string, count: number): Promise<unknown[]> {
        const cap = Math.min(Math.max(count, 1), 40);
        const user = await this.getUser(screenName);
        const resp = await this.client.gqlGet(EP.USER_LIKES, {
            userId: user.id,
            count: cap,
            includePromotedContent: true,
            withQuickPromoteEligibilityTweetFields: true,
            withVoice: true,
            withV2Timeline: true,
        }, FEATURES);
        return userTimeline(resp).tweets.slice(0, cap);
    }

    async getHomeTimeline(count: number): Promise<unknown[]> {
        const cap = Math.min(Math.max(count, 1), 40);
        const resp = await this.client.gqlPost(EP.HOME_TIMELINE, {
            count: cap,
            includePromotedContent: true,
            latestControlAvailable: true,
            requestContext: 'launch',
            withCommunity: true,
            seenTweetIds: [],
        }, FEATURES);
        return homeTimeline(resp).tweets.slice(0, cap);
    }

    async getBookmarks(count: number): Promise<unknown[]> {
        const cap = Math.min(Math.max(count, 1), 40);
        const resp = await this.client.gqlGet(
            EP.BOOKMARKS,
            { count: cap, includePromotedContent: true },
            { ...FEATURES, graphql_timeline_v2_bookmark_timeline: true },
        );
        return homeTimeline(resp).tweets.slice(0, cap);
    }

    // ---------------------------------------------------------------- notifications
    async getNotifications(count: number, raw: boolean): Promise<unknown[]> {
        const cap = Math.min(Math.max(count, 1), 40);
        const resp = await this.client.restGet(REST.NOTIFICATIONS_ALL, { count: cap });
        const notifs = resp?.globalObjects?.notifications;
        const items: any[] = notifs ? (Array.isArray(notifs) ? notifs : Object.values(notifs)) : [];
        if (raw) return items.slice(0, cap);
        return items.slice(0, cap).map((n) => notificationDict(n));
    }

    async getMentions(count: number): Promise<unknown[]> {
        const cap = Math.min(Math.max(count, 1), 40);
        const resp = await this.client.restGet(REST.NOTIFICATIONS_MENTIONS, { count: cap });
        const notifs = resp?.globalObjects?.notifications;
        const items: any[] = notifs ? (Array.isArray(notifs) ? notifs : Object.values(notifs)) : [];
        return items.slice(0, cap).map((n) => notificationDict(n));
    }

    // ---------------------------------------------------------------- writes
    async postTweet(text: string, replyTo: string): Promise<{ posted: true; id: string }> {
        const variables: Record<string, unknown> = {
            tweet_text: text,
            dark_request: false,
            media: { media_entities: [], possibly_sensitive: false },
            semantic_annotation_ids: [],
        };
        if (replyTo) variables.reply = { in_reply_to_tweet_id: replyTo, exclude_reply_user_ids: [] };
        const resp = await this.client.gqlPost(EP.CREATE_TWEET, variables, FEATURES);
        return { posted: true, id: createdId(resp) };
    }

    async quoteTweet(tweetId: string, text: string): Promise<{ posted: true; id: string }> {
        const src = (await this.getTweet(tweetId)) as { user: { screen_name: string }; id: string };
        const url = `https://x.com/${src.user.screen_name}/status/${src.id}`;
        const variables: Record<string, unknown> = {
            tweet_text: `${text} ${url}`.trim(),
            dark_request: false,
            media: { media_entities: [], possibly_sensitive: false },
            semantic_annotation_ids: [],
            attachment_url: url,
        };
        const resp = await this.client.gqlPost(EP.CREATE_TWEET, variables, FEATURES);
        return { posted: true, id: createdId(resp) };
    }

    async createPollTweet(text: string, options: string[], durationMinutes: number): Promise<{ posted: true; id: string }> {
        const opts = options.filter((o) => o.trim()).slice(0, 4);
        if (opts.length < 2) throw new XError('poll needs 2-4 non-empty options');
        const cardUri = await this.createPollCard(opts, Math.min(Math.max(durationMinutes, 5), 10080));
        const variables = {
            tweet_text: text,
            dark_request: false,
            media: { media_entities: [], possibly_sensitive: false },
            semantic_annotation_ids: [],
            card_uri: cardUri,
        };
        const resp = await this.client.gqlPost(EP.CREATE_TWEET, variables, FEATURES);
        return { posted: true, id: createdId(resp) };
    }

    private async createPollCard(choices: string[], durationMinutes: number): Promise<string> {
        // twikit's shape: a flat map sent form-encoded (not JSON), keyed by X's
        // `twitter:type:name` card fields.
        const cardData: Record<string, string | number> = {
            'twitter:card': `poll${choices.length}choice_text_only`,
            'twitter:api:api:endpoint': '1',
            'twitter:long:duration_minutes': durationMinutes,
        };
        choices.forEach((c, i) => {
            cardData[`twitter:string:choice${i + 1}_label`] = c;
        });
        const resp = await this.client.restPostForm(REST.CREATE_CARD, { card_data: JSON.stringify(cardData) });
        const uri = resp?.card_uri;
        if (!uri) throw new XError('X did not return a poll card_uri');
        return uri;
    }

    async deleteTweet(tweetId: string): Promise<{ deleted: true; id: string }> {
        await this.client.gqlPost(EP.DELETE_TWEET, { tweet_id: tweetId, dark_request: false }, FEATURES);
        return { deleted: true, id: tweetId };
    }

    async like(tweetId: string): Promise<{ liked: true; id: string }> {
        await this.client.gqlPost(EP.FAVORITE_TWEET, { tweet_id: tweetId }, FEATURES);
        return { liked: true, id: tweetId };
    }

    async unlike(tweetId: string): Promise<{ unliked: true; id: string }> {
        await this.client.gqlPost(EP.UNFAVORITE_TWEET, { tweet_id: tweetId }, FEATURES);
        return { unliked: true, id: tweetId };
    }

    async retweet(tweetId: string): Promise<{ retweeted: true; id: string }> {
        await this.client.gqlPost(EP.CREATE_RETWEET, { tweet_id: tweetId, dark_request: false }, FEATURES);
        return { retweeted: true, id: tweetId };
    }

    async unretweet(tweetId: string): Promise<{ unretweeted: true; id: string }> {
        await this.client.gqlPost(EP.DELETE_RETWEET, { source_tweet_id: tweetId, dark_request: false }, FEATURES);
        return { unretweeted: true, id: tweetId };
    }

    async bookmark(tweetId: string): Promise<{ bookmarked: true; id: string }> {
        await this.client.gqlPost(EP.CREATE_BOOKMARK, { tweet_id: tweetId }, FEATURES);
        return { bookmarked: true, id: tweetId };
    }

    async unbookmark(tweetId: string): Promise<{ unbookmarked: true; id: string }> {
        await this.client.gqlPost(EP.DELETE_BOOKMARK, { tweet_id: tweetId }, FEATURES);
        return { unbookmarked: true, id: tweetId };
    }

    async follow(screenName: string): Promise<Record<string, unknown>> {
        return this.followOp(screenName, true);
    }

    async unfollow(screenName: string): Promise<Record<string, unknown>> {
        return this.followOp(screenName, false);
    }

    private async followOp(screenName: string, follow: boolean): Promise<Record<string, unknown>> {
        const user = await this.getUser(screenName);
        const rel = await this.relationship(String(user.id));
        const isFollowing = rel?.source?.following ?? rel?.source?.following_requested ?? null;
        if (follow && isFollowing === true) {
            return { followed: true, already_following: true, screen_name: String(user.screen_name) };
        }
        if (!follow && isFollowing === false) {
            return { unfollowed: true, already_unfollowed: true, screen_name: String(user.screen_name) };
        }
        const form = {
            include_profile_interstitial_type: 1,
            include_blocking: 1,
            include_blocked_by: 1,
            include_followed_by: 1,
            include_want_retweets: 1,
            include_mute_edge: 1,
            include_can_dm: 1,
            include_can_media_tag: 1,
            include_ext_is_blue_verified: 1,
            include_ext_verified_type: 1,
            include_ext_profile_image_shape: 1,
            skip_status: 1,
            user_id: String(user.id),
        };
        try {
            await this.client.restPostForm(follow ? REST.CREATE_FRIENDSHIPS : REST.DESTROY_FRIENDSHIPS, form);
        } catch (e) {
            // A duplicate follow is a no-op; confirm before surfacing the error.
            const after = await this.relationship(String(user.id));
            const now = after?.source?.following ?? null;
            if (follow && now === true) return { followed: true, already_following: true, screen_name: String(user.screen_name) };
            if (!follow && now === false) return { unfollowed: true, already_unfollowed: true, screen_name: String(user.screen_name) };
            throw e;
        }
        return follow
            ? { followed: true, screen_name: String(user.screen_name) }
            : { unfollowed: true, screen_name: String(user.screen_name) };
    }

    private async relationship(userId: string): Promise<any> {
        try {
            return await this.client.restGet(REST.SHOW_FRIENDSHIP, { source_id: this.client.me(), target_id: userId });
        } catch {
            return null;
        }
    }

    // ---------------------------------------------------------------- DMs & media (best-effort)
    async sendDm(userId: string, text: string): Promise<{ sent: true; to: string }> {
        try {
            await this.client.restPostJson(REST.DM_NEW, {
                cards_platform: 'Web-12',
                conversation_id: `${userId}-${this.client.me()}`,
                dm_users: false,
                include_cards: 1,
                include_quote_count: true,
                recipient_ids: false,
                text,
            });
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (msg.includes('344') || /daily limit/i.test(msg)) throw new XError('X rejected the DM: daily message limit reached (code 344).');
            if (msg.includes('476') || /not verified|message request/i.test(msg)) {
                throw new XError('X rejected the DM (code 476): this account is not verified to send message requests.');
            }
            if (msg.includes('349') || /cannot send messages/i.test(msg)) {
                throw new XError('X rejected the DM (code 349): this recipient does not accept messages from you.');
            }
            if (msg.includes('403') || /forbidden/i.test(msg)) {
                throw new XError('X rejected the DM (403). The recipient may not accept DMs from you, or this account lacks DM permission.');
            }
            throw new XError(`send_dm failed: ${msg.slice(0, 300)}`);
        }
        return { sent: true, to: userId };
    }

    async uploadMediaFromUrl(mediaUrl: string): Promise<{ media_id: string }> {
        const { bytes, contentType, category } = await downloadMedia(mediaUrl);
        const mediaId = await this.uploadMedia(bytes, contentType, category);
        return { media_id: mediaId };
    }

    async postTweetWithMedia(text: string, mediaUrls: string[]): Promise<{ posted: true; id: string }> {
        if (!mediaUrls.length) throw new XError('media_urls must contain at least one image URL');
        const mediaIds: string[] = [];
        for (const url of mediaUrls.slice(0, 4)) {
            mediaIds.push((await this.uploadMediaFromUrl(url)).media_id);
        }
        const variables: Record<string, unknown> = {
            tweet_text: text,
            dark_request: false,
            media: { media_entities: mediaIds.map((id) => ({ media_id: id, tagged_users: [] })), possibly_sensitive: false },
            semantic_annotation_ids: [],
        };
        const resp = await this.client.gqlPost(EP.CREATE_TWEET, variables, FEATURES);
        return { posted: true, id: createdId(resp) };
    }

    private async uploadMedia(bytes: Uint8Array, contentType: string, category: string): Promise<string> {
        // twikit's exact shape: INIT and FINALIZE are query-param POSTs (not multipart),
        // APPEND is a multipart body, and every request carries the session cookie + csrf.
        const cookie = Object.entries(this.client.creds.cookies)
            .filter(([, v]) => v)
            .map(([k, v]) => `${k}=${v}`)
            .join('; ');
        const auth: Record<string, string> = {
            authorization: `Bearer ${this.client.creds.bearer}`,
            'X-Csrf-Token': this.client.creds.cookies['ct0'] ?? '',
            'X-Twitter-Auth-Type': 'OAuth2Session',
            'X-Twitter-Active-User': 'yes',
            'X-Twitter-Client-Language': 'en',
            'Accept-Language': 'en-US,en;q=0.9',
            Referer: 'https://x.com/',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Cookie: cookie,
        };
        const base = 'https://upload.x.com/i/media/upload.json';

        const initQs = new URLSearchParams({
            command: 'INIT',
            total_bytes: String(bytes.length),
            media_type: contentType,
            media_category: category,
        });
        const initRes = await fetch(`${base}?${initQs}`, {
            method: 'POST',
            headers: { ...auth, 'content-type': 'application/json' },
        });
        const initText = await initRes.text();
        if (initRes.status >= 400) throw new XError(`media INIT failed (${initRes.status}): ${initText.slice(0, 200)}`);
        const mediaId = JSON.parse(initText).media_id_string as string;

        const appendQs = new URLSearchParams({ command: 'APPEND', media_id: mediaId, segment_index: '0' });
        const appendForm = new FormData();
        appendForm.set('media', new Blob([new Uint8Array(bytes).buffer as ArrayBuffer], { type: 'application/octet-stream' }), 'blob');
        const appendRes = await fetch(`${base}?${appendQs}`, { method: 'POST', headers: auth, body: appendForm });
        if (appendRes.status >= 400) throw new XError(`media APPEND failed (${appendRes.status}): ${(await appendRes.text()).slice(0, 200)}`);

        const finalQs = new URLSearchParams({ command: 'FINALIZE', media_id: mediaId });
        const finalRes = await fetch(`${base}?${finalQs}`, {
            method: 'POST',
            headers: { ...auth, 'content-type': 'application/json' },
        });
        const finalText = await finalRes.text();
        if (finalRes.status >= 400) throw new XError(`media FINALIZE failed (${finalRes.status}): ${finalText.slice(0, 200)}`);
        return mediaId;
    }
}

// ------------------------------------------------------------------ helpers
function findEntries(resp: any): any[] {
    const arr = findFirst(resp, 'entries');
    return arr ?? [];
}

function findFirst(obj: any, key: string): any {
    if (obj && typeof obj === 'object') {
        if (!Array.isArray(obj) && key in obj) return obj[key];
        for (const v of Array.isArray(obj) ? obj : Object.values(obj)) {
            const r = findFirst(v, key);
            if (r !== undefined && r !== null) return r;
        }
    }
    return undefined;
}

function createdId(resp: any): string {
    return String(resp?.data?.create_tweet?.tweet_results?.result?.rest_id ?? resp?.data?.create_tweet?.tweet_results?.rest_id ?? '');
}

async function downloadMedia(url: string): Promise<{ bytes: Uint8Array; contentType: string; category: string }> {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    let res: Response;
    try {
        // A browser UA matters: upload.wikimedia.org and some CDNs 403 the default Workers UA.
        res = await fetch(url, { headers: { 'User-Agent': ua, Accept: 'image/*,*/*' } });
        if (res.status === 403 || res.status === 406) {
            res = await fetch(url, { headers: { 'User-Agent': ua, Accept: 'image/*,*/*', Referer: 'https://x.com/' } });
        }
    } catch (e) {
        throw new XError(`could not download media: ${e instanceof Error ? e.message : String(e)}`, true);
    }
    if (!res.ok) throw new XError(`media URL answered HTTP ${res.status}`);
    const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!contentType.startsWith('image/')) throw new XError(`URL did not return an image (got ${contentType || 'unknown'})`);
    const category = contentType === 'image/gif' ? 'tweet_gif' : 'tweet_image';
    if (category === 'tweet_image' && bytes.length > 5 * 1024 * 1024) throw new XError("X's limit is 5242880 bytes for an image");
    if (category === 'tweet_gif' && bytes.length > 15 * 1024 * 1024) throw new XError("X's limit is 15728640 bytes for a GIF");
    return { bytes, contentType, category };
}

// ------------------------------------------------------------------ dispatch
export interface ToolResult {
    ok: boolean;
    result?: unknown;
    error?: string;
    tool?: string;
}

type Handler = (engine: Engine, args: Record<string, any>) => Promise<unknown>;

const TOOLS: Record<string, Handler> = {
    search_tweets: (e, a) => e.searchTweets(a.q, a.product ?? 'Latest', a.count ?? 10),
    search_users: (e, a) => e.searchUsers(a.q, a.count ?? 10),
    get_user: (e, a) => e.getUser(a.screen_name),
    get_user_tweets: (e, a) => e.getUserTweets(a.screen_name, a.count ?? 10, a.order ?? 'ranked', a.pages ?? 3),
    get_tweet: (e, a) => e.getTweet(a.tweet_id),
    get_tweet_replies: (e, a) => e.getTweetReplies(a.tweet_id, a.count ?? 10),
    get_trends: (e, a) => e.getTrends(a.woeid ?? 1, a.count ?? 10),
    get_followers: (e, a) => e.getFollowers(a.screen_name, a.count ?? 10),
    get_following: (e, a) => e.getFollowing(a.screen_name, a.count ?? 10),
    get_user_likes: (e, a) => e.getUserLikes(a.screen_name, a.count ?? 10),
    get_home_timeline: (e, a) => e.getHomeTimeline(a.count ?? 10),
    get_bookmarks: (e, a) => e.getBookmarks(a.count ?? 10),
    get_mentions: (e, a) => e.getMentions(a.count ?? 10),
    get_notifications: (e, a) => e.getNotifications(a.count ?? 10, Boolean(a.raw)),
    post_tweet: (e, a) => e.postTweet(a.text, a.reply_to ?? ''),
    reply_to_tweet: (e, a) => e.postTweet(a.text, a.tweet_id),
    quote_tweet: (e, a) => e.quoteTweet(a.tweet_id, a.text ?? ''),
    delete_tweet: (e, a) => e.deleteTweet(a.tweet_id),
    like_tweet: (e, a) => e.like(a.tweet_id),
    unlike_tweet: (e, a) => e.unlike(a.tweet_id),
    retweet: (e, a) => e.retweet(a.tweet_id),
    unretweet: (e, a) => e.unretweet(a.tweet_id),
    bookmark_tweet: (e, a) => e.bookmark(a.tweet_id),
    unbookmark_tweet: (e, a) => e.unbookmark(a.tweet_id),
    follow_user: (e, a) => e.follow(a.screen_name),
    unfollow_user: (e, a) => e.unfollow(a.screen_name),
    send_dm: (e, a) => e.sendDm(a.user_id, a.text),
    upload_media: (e, a) => e.uploadMediaFromUrl(a.media_url),
    post_tweet_with_media: (e, a) => e.postTweetWithMedia(a.text, a.media_urls ?? []),
    create_poll_tweet: (e, a) => e.createPollTweet(a.text, a.options ?? [], a.duration_minutes ?? 1440),
};

export const TOOL_NAMES = Object.keys(TOOLS);

/** Run one tool by name. Unknown names, and domain failures, are `{ok:false}` results. */
export async function runTool(engine: Engine, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const handler = TOOLS[name];
    if (!handler) return { ok: false, tool: name, error: `unknown tool: ${name}` };
    try {
        const result = await withRetry(() => handler(engine, (args ?? {}) as Record<string, any>));
        return { ok: true, result };
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { ok: false, tool: name, error: msg.slice(0, 400) };
    }
}
