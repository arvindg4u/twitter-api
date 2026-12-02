# The twitter-api MCP on Cloudflare Workers

The MCP server and the X engine run on **Cloudflare Workers, free tier** — no Render, no container,
no long-running process. Two Workers:

| Worker | URL | Role |
| --- | --- | --- |
| `twitter-mcp` | `https://twitter-mcp.<sub>.workers.dev/mcp` | The MCP server + the whole X engine (30 tools). Stateless; no Durable Object, no D1, no KV. |
| `twitter-mcp-auth` | `https://twitter-mcp-auth.<sub>.workers.dev` | The OAuth 2.1 authorization server the connector signs in through. Its only storage is one Durable Object. |

There is **no KV binding anywhere** — KV's free tier allows ~1,000 writes/day, which an OAuth flow
and a hot cache exhaust. The auth state lives in a Durable Object's SQLite; nothing else needs storage.

## Why the engine is TypeScript, not the Python server

`twikit` needs `curl_cffi` (browser TLS impersonation) and, in places, Playwright, and the MCP Python
SDK's `anyio` stack does not load under Pyodide — the same wall `cron-job-org-mcp` documented. Cloudflare
Containers would run the Python image unchanged, but they require the **Workers Paid** plan.

So the engine was ported to TypeScript, and it reaches X directly. The pieces that made that possible,
all verified against the live site:

* **X does not block Cloudflare egress.** `guest/activate`, `trends/place`, and authed GraphQL all answer
  a Worker.
* **`X-Client-Transaction-Id` is pure math.** X refuses GraphQL without it (`SearchTimeline` 404s; with
  it, 200). It is a SHA-256 over the request path, a timestamp, and an "animation key" derived from the
  public `x.com` HTML and the `ondemand.s.js` bundle — no browser. Ported in `src/x/transaction.ts`.
* **SearchTimeline is a POST.** X serves product search over POST; the same query over GET answers
  404 intermittently (twikit PR #412 makes the same change). A 404 on any other GraphQL call is treated
  as a possibly stale bundle id / animation key: the Worker rebuilds both and retries **once** before
  failing.
* **Query IDs are read from the live bundles.** X rotates each operation's `queryId` independently and
  often. `src/x/queryIds.ts` reads `{queryId,operationName}` pairs from X's own JS bundles and caches
  them, so the Worker does not ship a number that rots (the pinned twikit constants had already gone
  stale for `SearchTimeline` and `CreateRetweet`).

The whole port lives in `cloudflare/mcp/src/x/`:

| File | What it is |
| --- | --- |
| `transaction.ts` | The `X-Client-Transaction-Id` algorithm (ported from `twikit/x_client_transaction`). |
| `queryIds.ts` | Live GraphQL query-ID resolution from X's bundles, cached per isolate. |
| `client.ts` | The HTTP client: GraphQL GET/POST, v1.1 REST, the base headers and the CSRF header. |
| `parse.ts` | Tweet/user/timeline/notification parsers (ported from `twikit/tweet.py`, `user.py`). |
| `engine.ts` | The 30 tools. |
| `endpoints.ts`, `features.ts` | REST URLs, GraphQL paths and feature flags (generated; see below). |

## The tool surface is generated

`cloudflare/mcp/src/tools.json` is compiled from the live Python server by `mcp_surface.py` — it is not
hand-edited, so a tool's name, description and arguments cannot drift between the two:

```bash
python mcp_surface.py            # regenerate cloudflare/mcp/src/tools.json
python mcp_surface.py --check    # fail if it is stale (wire into CI)
```

The Worker loads that file at startup, serves `tools/list` from it, and advertises each JSON Schema
verbatim; the engine validates the arguments.

`endpoints.ts` and `features.ts` are copies of `twikit/client/gql.py` and `twikit/constants.py`. Regenerate
them when updating twikit:

```bash
python - <<'PY'
import json, re, twikit.client.gql, twikit.constants as c
# (see the generator block in docs/CLOUDFLARE.md history, or read them off the two modules)
PY
```

The runtime query-ID resolver makes a stale `endpoints.ts` mostly harmless, but keeping it current is
still the right default.

## Deploy

Prerequisites: `CLOUDFLARE_API_TOKEN` in the environment and the X account's browser cookies as JSON.

```bash
# 1) the authorization server (its Durable Object is created by the migration on deploy)
cd cloudflare/mcp-auth
npm install
printf '%s' "$ADMIN_PASSWORD" | npx wrangler@4 secret put ADMIN_PASSWORD   # the connector password
npx wrangler@4 deploy

# 2) the MCP server (binds to the auth Worker by name)
cd ../mcp
npm install
cat cookies.json | npx wrangler@4 secret put X_COOKIES              # the browser-exported cookies
openssl rand -hex 32 | tee /tmp/bearer | npx wrangler@4 secret put MCP_BEARER_TOKEN
npx wrangler@4 deploy
```

Deploy `mcp-auth` first: `mcp` binds to it as the `AUTH_SERVER` service.

The two `wrangler.jsonc` files carry the `*.workers.dev` URLs. `MCP_SERVER_URL` must be **exactly** the
URL clients connect to — every OAuth token is bound to it — and `ISSUER`/`MCP_SERVER_URL` must agree
between the two files.

## Connect

**As an OAuth connector** (Claude, ChatGPT, the MCP Inspector): add a custom connector with the URL

```
https://twitter-mcp.<sub>.workers.dev/mcp
```

The client gets a `401`, discovers `twitter-mcp-auth`, registers itself, and opens `/authorize`. Enter the
**connector password** (`ADMIN_PASSWORD`), approve, done.

**With a static bearer token** (a script, a client that only sends a header):

```json
{
  "mcpServers": {
    "twitter-api": {
      "type": "http",
      "url": "https://twitter-mcp.<sub>.workers.dev/mcp",
      "headers": { "Authorization": "Bearer <MCP_BEARER_TOKEN>" }
    }
  }
}
```

An unset `MCP_BEARER_TOKEN` (or one shorter than 24 characters) leaves OAuth as the only way in; the
compare is constant-time (`src/authz.ts`).

## Rotating the cookies

`X_COOKIES` is the one credential the engine uses. When it expires, update the secret; the next call
picks it up (the per-isolate state is rebuilt on the first 404):

```bash
cd cloudflare/mcp
cat cookies.json | npx wrangler@4 secret put X_COOKIES   # deploys a new version immediately
```

## Verify

```bash
curl -s https://twitter-mcp.<sub>.workers.dev/health
# {"ok":true,"service":"twitter-api","tool_count":30,"account":{"configured":true}}

curl -s -X POST https://twitter-mcp.<sub>.workers.dev/mcp \
  -H "Authorization: Bearer $MCP_BEARER_TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'      # 401 without the token
```

Then, in the MCP Inspector, connect and call `get_user{"screen_name":"openai"}` and `get_trends`.

## What is verified live (2026-12-02)

Reads: `get_user`, `get_user_tweets`, `search_tweets`, `search_users`, `get_tweet`, `get_tweet_replies`,
`get_followers`, `get_following`, `get_user_likes`, `get_home_timeline`, `get_bookmarks`, `get_mentions`,
`get_notifications`, `get_trends`. Writes: `post_tweet`, `reply_to_tweet`, `quote_tweet`, `delete_tweet`,
`like`/`unlike`, `retweet`/`unretweet`, `bookmark`/`unbookmark`, `follow`/`unfollow`, `create_poll_tweet`,
`upload_media`, `post_tweet_with_media` — each round-tripped and cleaned up. `send_dm` reaches X and maps
its error codes (344/476/349/403); whether a DM lands depends on the recipient.

`search_tweets` sends SearchTimeline over POST; under a 30- and 60-call concurrent load it returned
**0 failures** (the pre-fix GET path failed ~10% under the same load). `search_users` uses X's typeahead
endpoint, which carries no follower count, so it reports `followers: null` rather than a fabricated `0`;
`get_user` returns the real count.
