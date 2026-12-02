/**
 * The authorization server for the twitter-api MCP connector.
 *
 * A deployment of Workers OAuth Provider has two roles
 * (<https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/>):
 * this Worker signs the owner in and issues tokens, and `twitter-mcp` accepts them
 * and forwards to the X engine. MCP clients learn about this server from the MCP
 * server's `401`, register themselves (CIMD or DCR), and send the owner here.
 *
 * The `/authorize` page is ours, and it is built from the library's consent helpers
 * (`describeConsent` / `beginConsent` / `approveConsent`) — the docs are explicit
 * that those make the page unframeable and the form unforgeable, and that everything
 * the client controls (its name, the scope strings) must be escaped before it
 * reaches the HTML.
 *
 * Sign-in is a single **connector password** held as the `ADMIN_PASSWORD` secret and
 * checked HERE, in constant time. That keeps the connector to one credential with no
 * external dependency: the token endpoint works even when the X engine is down. The
 * library's optional `remember` cookie is not used — a single owner authorizing a
 * connector rarely enough does not need a persistent approval browser-side.
 */
import { AuthorizationError, OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import { WorkerEntrypoint } from "cloudflare:workers";
import { makeOAuthKv } from "./oauthKv.js";
export { OAuthStore } from "./oauthStore.js";

//: Everything this server can grant. One scope, because the owner asked for full
//: access to the account and a checkbox that is always ticked says less than a scope
//: that is honestly named.
const SCOPES = ["twitter"];

let provider;

/** Lazily constructed so the module reads `env` only when a request arrives. */
function authServer(env) {
  if (!provider) {
    provider = new OAuthAuthorizationServer({
      issuer: env.ISSUER,
      resources: [env.MCP_SERVER_URL],
      scopesSupported: SCOPES,
      // CIMD makes "add a custom connector by URL" work with no pre-registration;
      // DCR covers clients that predate it.
      clientIdMetadataDocumentEnabled: true,
      clientRegistrationEndpoint: "/oauth/register",
    });
  }
  return provider;
}

const escape = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function page(title, inner) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escape(title)}</title>
<style>
 body{font:16px/1.55 -apple-system,system-ui,"Segoe UI",Roboto,sans-serif;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;background:#0f172a;color:#e2e8f0}
 main{max-width:26rem;width:100%;margin:1rem;padding:2rem;background:#1e293b;border-radius:14px;box-shadow:0 10px 40px rgba(0,0,0,.45)}
 h1{font-size:1.15rem;margin:0 0 .75rem} p{margin:.5rem 0;color:#94a3b8}
 strong{color:#e2e8f0}
 input[type=password]{width:100%;box-sizing:border-box;padding:.6rem .7rem;margin:.6rem 0;border:1px solid #334155;border-radius:8px;background:#0f172a;color:#e2e8f0;font-size:1rem}
 button{padding:.6rem 1rem;border:0;border-radius:8px;font-size:1rem;cursor:pointer;margin:.4rem .4rem 0 0}
 .ok{background:#2563eb;color:#fff} .no{background:#334155;color:#e2e8f0}
 .err{color:#fca5a5}
 label{display:block;color:#cbd5e1;margin:.2rem 0}
</style>
</head>
<body><main>${inner}</main></body>
</html>`;
}

function respond(markup, status = 200, extraHeaders = undefined) {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Frame-Options", "DENY");
  // NO `form-action`. The consent form's POST is answered with a 302 back to the MCP
  // client, and browsers DISAGREE about whether `form-action` governs a form
  // submission's redirects — Chrome blocks it, Firefox does not. With
  // `form-action 'self'` the Allow button left the reader on this page and never
  // returned to the client. The form's integrity is the library's browser-bound
  // consent handle, and there is no script and no client-controlled markup here, so
  // there is nothing for form-action to protect.
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  );
  return new Response(markup, { status, headers });
}

function loginPage(qs, error = "") {
  return page(
    "Authorize — Twitter API",
    `<h1>Twitter API connector</h1>
     <p>Enter the connector password to let this client use your X account over MCP.</p>
     <form method="post" action="/authorize">
       <input type="hidden" name="qs" value="${escape(qs)}">
       <input type="password" name="password" autocomplete="current-password"
              placeholder="Connector password" autofocus required>
       ${error ? `<p class="err">${escape(error)}</p>` : ""}
       <button class="ok" type="submit">Continue</button>
     </form>`,
  );
}

function consentPage(details, handle) {
  const name = escape(details.clientName || "this app");
  const publisher = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  const scopes = (details.scope || [])
    .map(
      (scope) =>
        `<label><input type="checkbox" name="scope" value="${escape(scope)}" checked> ${escape(scope)}</label>`,
    )
    .join("");
  return page(
    `Authorize ${name}`,
    `<h1>Allow ${name} to use your X account?</h1>
     <p>${publisher}</p>
     <p>Tokens will be sent to <strong>${escape(details.redirectHost || "")}</strong>.</p>
     ${
       details.redirectIsLoopback
         ? `<p class="err">This sends access to an app on your computer. Continue only if you just started signing in from it.</p>`
         : ""
     }
     <form method="post" action="/authorize">
       <input type="hidden" name="handle" value="${escape(handle)}">
       <p>Scopes:</p>
       ${scopes}
       <p>
         <button class="ok" name="decision" value="approve">Allow</button>
         <button class="no" name="decision" value="deny">Deny</button>
       </p>
     </form>`,
  );
}

/**
 * Constant-time compare of two strings as UTF-8 bytes. `===` short-circuits at the
 * first differing byte and leaks the shared prefix of a secret to anyone who can time
 * the responses; this reads both, letting only the (non-secret) length answer early.
 */
function timingSafeEqualStr(a, b) {
  const left = new TextEncoder().encode(String(a ?? ""));
  const right = new TextEncoder().encode(String(b ?? ""));
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

/** Is this the configured connector password? Verified HERE, with no backend hop. */
function verifyOwner(env, password) {
  if (!password) return { ok: false, reason: "invalid" };
  const expected = String(env.ADMIN_PASSWORD ?? "").trim();
  // An unset password is NOT "you typed it wrong": the page points at the secret
  // rather than at the keyboard, the same distinction the login page makes.
  if (expected.length < 8) return { ok: false, reason: "unset" };
  if (!timingSafeEqualStr(String(password).trim(), expected)) return { ok: false, reason: "invalid" };
  return { ok: true, reason: "" };
}

const FAILURE_MESSAGE = {
  unset: "No connector password is configured — set the ADMIN_PASSWORD secret on twitter-mcp-auth before connecting.",
  invalid: "That password was not right.",
};

/**
 * The library's documented error split: a validated client + redirect URI gets the
 * error REDIRECTED (so the app can show it); everything else is rendered here,
 * because redirecting to an unvalidated URI is the bug the check exists to prevent.
 */
function authError(error) {
  if (error instanceof AuthorizationError) {
    // Logged so the next refusal is diagnosable from `wrangler tail` instead of guessed at.
    console.error(
      "[authorize] refused:",
      error.description || "(no description)",
      error.redirectTo ? "redirectTo=yes" : "redirectTo=none",
    );
    if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
    return respond(
      page("Authorization failed", `<h1>Authorization failed</h1><p class="err">${escape(error.description || "The request was refused.")}</p>`),
      400,
    );
  }
  console.error("[authorize] failed:", (error && (error.stack || error.message)) || String(error));
  throw error;
}

async function handleAuthorize(request, env) {
  const oauth = authServer(env).getOAuthApi(env);
  const url = new URL(request.url);

  // HEAD is treated as GET: a browser only sends GET, but an uptime check or
  // `curl -I` must not fall through to the consent branch (an empty form).
  if (request.method === "GET" || request.method === "HEAD") {
    return respond(loginPage(url.search));
  }

  const form = await request.formData();

  if (form.has("password")) {
    const password = String(form.get("password") || "");
    const qs = String(form.get("qs") || "");
    const checked = verifyOwner(env, password);
    if (!checked.ok) {
      return respond(loginPage(qs, FAILURE_MESSAGE[checked.reason] || FAILURE_MESSAGE.invalid), 401);
    }
    // A POST has no query of its own, and `parseAuthRequest` reads the URL — so the
    // original query the client sent travels in the form and is restored here.
    let authRequest;
    try {
      authRequest = await oauth.parseAuthRequest(new Request(`${url.origin}/authorize${qs}`));
    } catch (error) {
      return authError(error);
    }
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    return respond(consentPage(details, consent.handle), 200, consent.headers);
  }

  const handle = String(form.get("handle") || "");
  try {
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(request, handle, {
      scope: form.getAll("scope").map(String),
    });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request, // from storage, never from the form
      userId: "owner",
      metadata: {},
      scope: approved.request.scope,
      props: { userId: "owner" },
    });
    console.log("[authorize] approved; handing the code back to the client");
    const headers = new Headers(approved.headers);
    headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers });
  } catch (error) {
    return authError(error);
  }
}

export default class AuthServer extends WorkerEntrypoint {
  /** env with the OAuth library's KV surface served by the Durable Object. */
  scopedEnv() {
    if (!this._scopedEnv) {
      this._scopedEnv = { ...this.env, OAUTH_KV: makeOAuthKv(this.env) };
    }
    return this._scopedEnv;
  }

  async fetch(request) {
    const env = this.scopedEnv();
    const url = new URL(request.url);
    if (url.pathname === "/authorize") {
      try {
        return await handleAuthorize(request, env);
      } catch (error) {
        return authError(error);
      }
    }
    // Discovery, client registration and the token endpoint are the library's.
    return authServer(env).fetch(request, env, this.ctx);
  }

  /** Called by `twitter-mcp` over its Service Binding, so a token check never leaves Cloudflare. */
  validateToken(resource, token) {
    return authServer(this.scopedEnv()).validateToken(resource, token, this.scopedEnv());
  }
}
