/**
 * Bindings and variables available to the MCP Worker.
 *
 * The Worker runs the whole MCP server AND the X engine, so it needs the account's
 * cookies (`X_COOKIES`, a secret) and the auth server's URL. There is no backend and
 * no durable storage: hot state is per-isolate, and the OAuth tokens live in the
 * auth Worker's Durable Object.
 */
export interface Env {
    /** The X account's cookies as a JSON object: browser-exported `{name: value}`. Secret. */
    X_COOKIES: string;
    /** The twitter-mcp-auth Worker's public URL, published as this resource's authorization server. */
    AUTH_SERVER_URL: string;
    /** THIS Worker's exact public MCP URL. Every OAuth token is bound to it. */
    MCP_SERVER_URL: string;
    /**
     * Optional static bearer token accepted beside OAuth (the MCP Inspector, a
     * script, a client with only a "custom header" field). Secret. Unset, or shorter
     * than 24 characters, leaves OAuth as the only way in.
     */
    MCP_BEARER_TOKEN?: string;
    /** The service binding to the authorization server, used to validate tokens. */
    AUTH_SERVER: AuthServerBinding;
}

export interface AuthServerBinding {
    validateToken(resource: string, token: string): Promise<ValidatedToken | null>;
}

export interface ValidatedToken {
    props: Record<string, unknown>;
    audience: string;
    scope: string[];
    userId: string;
    clientId: string;
    [key: string]: unknown;
}

export interface SurfaceTool {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
}

export interface Surface {
    _generated: string;
    server: { name: string; title: string; version: string };
    instructions: string;
    tool_count: number;
    tools: SurfaceTool[];
}
