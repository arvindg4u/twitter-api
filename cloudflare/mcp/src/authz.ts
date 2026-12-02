/**
 * The extra token check the MCP Worker runs before it consults the authorization server.
 *
 * The connector's primary auth is the OAuth authorization-code flow: the client
 * discovers the auth server from our `401`, signs the owner in, and comes back
 * with a token the auth server issued. That is what `../mcp-auth` is for.
 *
 * A **static bearer token** is offered beside it, because some MCP clients (the
 * MCP Inspector, a shell script, a client with only a "custom header" field)
 * cannot run a browser redirect. The token is a Worker secret
 * (`MCP_BEARER_TOKEN`), never a config value.
 *
 * Two properties are deliberate:
 *
 * * **Unset means OAuth only.** An empty secret disables this branch rather than
 *   accepting an empty token, which would reopen the endpoint to everyone.
 * * **A short token is refused.** A 6-character secret is a guessable one, and
 *   this token grants the whole account — read, write and delete.
 *
 * The compare is constant-time, so a wrong token cannot be discovered a
 * character at a time.
 */

/** Shortest static token this accepts. A short secret is a guessable one. */
export const MIN_STATIC_TOKEN_CHARS = 24;

/**
 * Constant-time compare of two strings as UTF-8 bytes.
 *
 * `a === b` short-circuits at the first differing byte, which leaks the shared
 * prefix of a secret to anyone who can time the responses. The loop below always
 * reads both, and only the (non-secret) length is allowed to answer early.
 */
export function timingSafeEqualStr(a: unknown, b: unknown): boolean {
    const left = new TextEncoder().encode(String(a ?? ''));
    const right = new TextEncoder().encode(String(b ?? ''));
    if (left.length !== right.length) return false;
    let diff = 0;
    for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
    return diff === 0;
}

/**
 * Whether `token` is the configured static bearer token.
 *
 * `false` when no token is configured, when the configured one is too short to
 * be a secret, or when the presented one is too short to be it. `.trim()`
 * absorbs the trailing newline `echo` adds when a secret is piped in.
 */
export function staticTokenValid(env: { MCP_BEARER_TOKEN?: string }, token: unknown): boolean {
    const expected = String(env?.MCP_BEARER_TOKEN ?? '').trim();
    if (expected.length < MIN_STATIC_TOKEN_CHARS) return false;
    const supplied = String(token ?? '');
    if (supplied.length < MIN_STATIC_TOKEN_CHARS) return false;
    return timingSafeEqualStr(supplied, expected);
}

/** The bearer token on a request, or `null` when there is no `Authorization: Bearer` header. */
export function bearerFrom(request: Request): string | null {
    const header = request.headers.get('Authorization') ?? '';
    const match = header.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : null;
}
