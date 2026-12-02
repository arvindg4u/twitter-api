/**
 * Cloudflare Worker entrypoint for the twitter-api MCP server.
 *
 * One stateless Streamable HTTP endpoint at `/mcp`. The Worker owns the MCP
 * transport, the auth, and the tool list; it forwards every `tools/call` to the
 * X engine (`x/engine.ts`). See `../../docs/CLOUDFLARE.md` for the full picture.
 * engine is not inside this Worker.
 *
 * Two ways in, one handler:
 *
 *  * a token the authorization server issued (the OAuth connector flow), or
 *  * the static `MCP_BEARER_TOKEN` Worker secret, for a client that can only send
 *    a header (the MCP Inspector, a script).
 *
 * The `OAuthResourceServer` publishes the protected-resource metadata a client
 * discovers from a `401`, validates the bearer token (OAuth over the Service
 * Binding, or the static token locally), and routes an authorized call to the
 * handler below.
 */
import { OAuthResourceServer, insufficientScope } from '@cloudflare/workers-oauth-provider';
import { env as cfEnv } from 'cloudflare:workers';
import surface from './tools.json';
import type { Env, Surface, ValidatedToken } from './env';
import { staticTokenValid } from './authz';
import { handleMcpRequest } from './server';

const SURFACE = surface as Surface;
// `cloudflare:workers` exposes this Worker's bindings at module scope; cast to our Env.
const env = cfEnv as unknown as Env;
const SCOPE = 'twitter';

const CORS_HEADERS: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
        'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id',
    'Access-Control-Max-Age': '86400',
};

function withCors(response: Response): Response {
    for (const [key, value] of Object.entries(CORS_HEADERS)) {
        response.headers.set(key, value);
    }
    return response;
}

function json(data: unknown, status = 200): Response {
    return withCors(
        new Response(JSON.stringify(data, null, 2), {
            status,
            headers: { 'Content-Type': 'application/json' },
        }),
    );
}

/**
 * Reject a cross-origin browser request. Non-browser MCP clients send no `Origin`
 * at all, so only a mismatching one is a problem: a page that somehow holds a token
 * must not be able to replay it from another site.
 */
function isAllowedOrigin(request: Request): boolean {
    const origin = request.headers.get('Origin');
    if (!origin) return true;
    try {
        return new URL(origin).host === new URL(request.url).host;
    } catch {
        return false;
    }
}

const mcpServer = new OAuthResourceServer<Env>({
    resourceMetadata: {
        resource: env.MCP_SERVER_URL,
        authorization_servers: [env.AUTH_SERVER_URL],
        resource_name: 'Twitter API',
    },
    // Advertised, not enforced — the handler checks it (the library is explicit about that).
    requiredScopes: [SCOPE],
    // Two ways in, one handler: a token the authorization server issued (the connector
    // flow), or the static bearer token set as the `MCP_BEARER_TOKEN` secret — for a
    // client that can only send a header. An unset (or too short) secret leaves OAuth
    // as the only way in; see `authz.ts`.
    validateToken: (bindings: Env) => async (resource: string, token: string): Promise<ValidatedToken | null> => {
        if (staticTokenValid(bindings, token)) {
            return {
                props: { userId: 'owner', via: 'bearer' },
                audience: resource,
                scope: [SCOPE],
                userId: 'owner',
                clientId: 'static-bearer-token',
            };
        }
        return bindings.AUTH_SERVER.validateToken(resource, token);
    },
    handler: {
        async fetch(request: Request, bindings: Env, ctx: { auth: { scope: string[] } }): Promise<Response> {
            if (!ctx.auth.scope.includes(SCOPE)) {
                return insufficientScope(ctx.auth as never, [SCOPE]);
            }
            return handleMcpRequest(request, bindings);
        },
    },
});

export default {
    async fetch(request: Request, bindings: Env, ctx: ExecutionContext): Promise<Response> {
        const url = new URL(request.url);

        if (request.method === 'OPTIONS') {
            return withCors(new Response(null, { status: 204 }));
        }

        if (url.pathname === '/health' || url.pathname === '/') {
            return json({
                ok: true,
                service: SURFACE.server.name,
                title: SURFACE.server.title,
                version: SURFACE.server.version,
                tool_count: SURFACE.tool_count,
                // Presence only: never echo a cookie or a token.
                account: { configured: Boolean(String(bindings.X_COOKIES || '').trim()) },
            });
        }

        // Everything else under the resource URL (the MCP endpoint and the OAuth
        // discovery path) is the OAuthResourceServer's to route: it mints the 401
        // challenge, validates the bearer, or calls the handler above.
        if (!isAllowedOrigin(request)) {
            return json({ error: 'Origin not allowed' }, 403);
        }

        const response = await mcpServer.fetch(request, bindings, ctx);
        return withCors(response);
    },
} satisfies ExportedHandler<Env>;
