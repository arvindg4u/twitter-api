/**
 * The MCP server: the generated tool surface, served by the SDK's stateless handler.
 *
 * The Worker names NO tool. `src/tools.json` is compiled from the Python server by
 * `mcp_surface.py`, and each entry's JSON Schema is advertised verbatim. A
 * `tools/call` runs the local engine (`x/engine.ts`) — X is reached directly, so the
 * Worker is the whole MCP server, not a proxy.
 */
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import surface from './tools.json';
import type { Env, Surface } from './env';
import { Engine } from './x/engine';
import { XClient } from './x/client';
import { runTool } from './x/engine';

const SURFACE = surface as Surface;
const BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

/**
 * Wrap a plain JSON Schema as a Standard Schema, so the SDK advertises our schema
 * verbatim in `tools/list`. Arguments are validated by the engine's own code paths,
 * so `validate` is a pass-through; what matters is `jsonSchema.input()`, which
 * returns the exact object `mcp_surface.py` generated.
 */
function jsonSchema(schema: Record<string, unknown>) {
    return {
        '~standard': {
            version: 1 as const,
            vendor: 'twitter-api',
            validate: (value: unknown) => ({ value }),
            jsonSchema: {
                input: () => schema,
                output: () => ({ type: 'object' }),
            },
        },
    };
}

/** Build an Engine from the Worker bindings (or throw if the cookie secret is missing). */
function engineFor(env: Env): Engine {
    const raw = String(env.X_COOKIES ?? '').trim();
    if (!raw) throw new Error('X_COOKIES is not configured on this Worker.');
    let cookies: Record<string, string>;
    try {
        cookies = JSON.parse(raw);
    } catch {
        throw new Error('X_COOKIES is not valid JSON.');
    }
    // twid is `u%3D<id>`; the numeric id is what conversation ids need.
    const twid = decodeURIComponent(cookies['twid'] ?? '');
    const userId = twid.replace(/^u=/, '');
    return new Engine(new XClient({ cookies, bearer: BEARER, userId }));
}

function createServer(env: Env): McpServer {
    const server = new McpServer(
        { name: SURFACE.server.name, title: SURFACE.server.title, version: SURFACE.server.version },
        { capabilities: { tools: {} }, instructions: SURFACE.instructions },
    );

    for (const tool of SURFACE.tools) {
        server.registerTool(
            tool.name,
            {
                description: tool.description,
                inputSchema: jsonSchema(tool.inputSchema),
                annotations: tool.annotations,
            } as never,
            async (args: unknown): Promise<CallToolResult> => {
                let engine: Engine;
                try {
                    engine = engineFor(env);
                } catch (e) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: `${tool.name} failed: ${e instanceof Error ? e.message : String(e)}` }],
                    };
                }
                const data = await runTool(engine, tool.name, (args ?? {}) as Record<string, unknown>);
                const failed = !data.ok;
                // A domain failure is a RESULT the model can read; it is never a protocol error.
                const text = failed
                    ? `${tool.name} failed: ${data.error ?? 'unknown error'}`
                    : JSON.stringify(data.result, null, 2);
                return {
                    isError: failed,
                    content: [{ type: 'text', text }],
                    ...(failed ? {} : { structuredContent: data.result as Record<string, unknown> }),
                };
            },
        );
    }

    return server;
}

/**
 * Serve a POSTed MCP message through the SDK's stateless web handler. A fresh server
 * is built per request (closing over this request's `env`), so there is no session
 * state to leak between invocations on the edge.
 */
export async function handleMcpRequest(request: Request, env: Env): Promise<Response> {
    const handler = createMcpHandler(() => createServer(env), {
        legacy: 'stateless',
        onerror: (error) => console.error('[mcp]', error),
    });
    try {
        const response = await handler.fetch(request);
        response.headers.set('Cache-Control', 'no-store');
        return response;
    } finally {
        try {
            await handler.close();
        } catch {
            // Per-request handler teardown never fails the response.
        }
    }
}
