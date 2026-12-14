// Remote MCP server (Streamable HTTP) with a built-in OAuth 2.1 authorization server,
// so it can be added as a connector in claude.ai, ChatGPT, Gemini CLI, Antigravity, Codex...
// Works with any Zimbra server: the user's server is detected from their email address.
//
// Stateless design (no database):
//  - every client_id / authorization code / token is an AES-256-GCM encrypted blob, keyed by SERVER_SECRET;
//  - the user logs in on our own page with their Zimbra credentials; the password is never stored server-side.
//    It only lives (encrypted) inside the refresh token held by the AI client, to renew the Zimbra session.
//  - rotate SERVER_SECRET to revoke every connection at once.
//
// Env:
//   SERVER_SECRET         required, >= 32 chars
//   ZIMBRA_URL            optional: lock the instance to one Zimbra server (no detection, no server field)
//   ALLOWED_ZIMBRA_HOSTS  optional: comma-separated host names users may connect to
//   ALLOWED_USERS         optional: comma-separated emails or @domains allowed to log in
//   PUBLIC_URL            optional: public base URL (default: from request headers)
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import crypto from "node:crypto";
import { discoverZimbraUrl, isZimbra } from "./discover.js";
import { normalizeZimbraUrl, safeFetch } from "./net.js";
import { createZimbraServer } from "./tools.js";
import { ZimbraClient } from "./zimbra.js";

const FIXED_URL = process.env.ZIMBRA_URL ? normalizeZimbraUrl(process.env.ZIMBRA_URL) : null;
const REPO_URL = "https://github.com/nassim-arifette/zimbra-mcp";
const ACCESS_TTL = 3600; // seconds
const REFRESH_TTL = 90 * 86400;
const CODE_TTL = 300;

// ---------- crypto ----------
function key() {
  const s = process.env.SERVER_SECRET;
  if (!s || s.length < 32) throw new Error("SERVER_SECRET env var missing or too short (>= 32 chars)");
  return crypto.createHash("sha256").update(s).digest();
}
const b64u = (b) => Buffer.from(b).toString("base64url");

function seal(typ, payload, ttl) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  c.setAAD(Buffer.from(typ));
  const body = { ...payload };
  if (ttl) body.exp = Math.floor(Date.now() / 1000) + ttl;
  const ct = Buffer.concat([c.update(JSON.stringify(body), "utf8"), c.final()]);
  return `${typ}.${b64u(Buffer.concat([iv, c.getAuthTag(), ct]))}`;
}

function unseal(typ, token) {
  try {
    if (typeof token !== "string" || !token.startsWith(`${typ}.`)) return null;
    const raw = Buffer.from(token.slice(typ.length + 1), "base64url");
    const d = crypto.createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
    d.setAAD(Buffer.from(typ));
    d.setAuthTag(raw.subarray(12, 28));
    const body = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8"));
    if (body.exp && body.exp < Date.now() / 1000) return null;
    return body;
  } catch {
    return null;
  }
}

const sha256b64u = (s) => crypto.createHash("sha256").update(s).digest("base64url");

// ---------- helpers ----------
function baseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, "");
  const proto = req.headers["x-forwarded-proto"]?.split(",")[0] || (req.socket?.encrypted ? "https" : "http");
  return `${proto}://${req.headers["x-forwarded-host"] || req.headers.host}`;
}

function send(res, status, body, headers = {}) {
  const isStr = typeof body === "string";
  res.writeHead(status, {
    "Content-Type": isStr ? "text/html; charset=utf-8" : "application/json",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(isStr ? body : JSON.stringify(body));
}

async function readBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === "string" || Buffer.isBuffer(req.body)) return parseRaw(String(req.body), req.headers["content-type"]);
    return req.body;
  }
  const chunks = [];
  let size = 0;
  for await (const ch of req) {
    size += ch.length;
    if (size > 10_000_000) throw new Error("Request body too large");
    chunks.push(ch);
  }
  return parseRaw(Buffer.concat(chunks).toString("utf8"), req.headers["content-type"]);
}

function parseRaw(raw, ct = "") {
  if (!raw) return {};
  if (ct.includes("application/json")) return JSON.parse(raw);
  if (ct.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(raw));
  try {
    return JSON.parse(raw);
  } catch {
    return Object.fromEntries(new URLSearchParams(raw));
  }
}

const csv = (v) =>
  String(v || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

/** email: one address or several aliases of the same (already authenticated) account. */
function isAllowed(email) {
  if (Array.isArray(email)) return email.filter(Boolean).some(isAllowed);
  const list = csv(process.env.ALLOWED_USERS);
  if (!list.length) return true;
  const e = email.toLowerCase();
  return list.some((x) => (x.startsWith("@") ? e.endsWith(x) : e === x));
}

function isAllowedHost(url) {
  const list = csv(process.env.ALLOWED_ZIMBRA_HOSTS);
  return !list.length || list.includes(new URL(url).hostname);
}

const okRedirect = (u) => {
  try {
    const x = new URL(u);
    return x.protocol === "https:" || (x.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(x.hostname));
  } catch {
    return false;
  }
};

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const zimbraClient = (opts) => new ZimbraClient({ ...opts, fetch: safeFetch });

/** Log into Zimbra; returns the canonical account name + a Zimbra session token. */
async function zimbraLogin(url, user, password) {
  const z = zimbraClient({ url, user, password });
  await z.login();
  const info = await z.call("GetInfoRequest", { sections: "mbox" }, "urn:zimbraAccount");
  return { name: info.name || user, zt: z.token, zte: z.tokenExpires };
}

// ---------- i18n ----------
const T = {
  fr: {
    title: "Connecter votre messagerie Zimbra",
    asks: (c, h) => `<b>${c}</b>${h ? ` (${h})` : ""} demande l'accès à votre boîte mail : lecture, brouillons, envoi.`,
    someApp: "Une application",
    email: "Adresse email",
    password: "Mot de passe",
    server: "Serveur Zimbra",
    serverHint: "Optionnel : détecté automatiquement depuis votre adresse. Sinon, indiquez l'adresse de votre webmail (ex. webmail.mon-ecole.fr).",
    submit: "Autoriser l'accès",
    footer: (h) =>
      h
        ? `Vos identifiants sont vérifiés directement auprès de ${h} et ne sont jamais stockés sur ce serveur.`
        : "Vos identifiants sont vérifiés directement auprès de votre serveur Zimbra et ne sont jamais stockés sur ce serveur.",
    badCreds: (h) => `Identifiant ou mot de passe incorrect (serveur : ${h}).`,
    notFound: (d) => `Impossible de trouver automatiquement le serveur Zimbra de « ${d} ». Indiquez l'adresse de votre webmail ci-dessous.`,
    notZimbra: (h) => `${h} ne répond pas comme un serveur Zimbra (ou n'autorise pas la connexion par mot de passe, par exemple derrière un SSO).`,
    hostNotAllowed: (h) => `Le serveur ${h} n'est pas autorisé sur cette instance.`,
    userNotAllowed: (u) => `Le compte ${u} n'est pas autorisé sur cette instance.`,
    twoFactor: "La double authentification (2FA) est activée sur ce compte : elle n'est pas encore prise en charge.",
    zimbraError: (m) => `Erreur Zimbra : ${m}`,
    badServer: (m) => `Adresse de serveur invalide : ${m}`,
    unknownClient: "Application inconnue (client_id invalide). Supprimez puis rajoutez le connecteur.",
    badRedirect: "redirect_uri non autorisée pour cette application.",
    error: "Erreur",
  },
  en: {
    title: "Connect your Zimbra mailbox",
    asks: (c, h) => `<b>${c}</b>${h ? ` (${h})` : ""} is requesting access to your mailbox: read, drafts, send.`,
    someApp: "An application",
    email: "Email address",
    password: "Password",
    server: "Zimbra server",
    serverHint: "Optional: detected from your address. Otherwise enter your webmail address (e.g. webmail.my-school.edu).",
    submit: "Allow access",
    footer: (h) =>
      h
        ? `Your credentials are checked directly with ${h} and are never stored on this server.`
        : "Your credentials are checked directly with your Zimbra server and are never stored on this server.",
    badCreds: (h) => `Wrong username or password (server: ${h}).`,
    notFound: (d) => `Could not find the Zimbra server for "${d}" automatically. Please enter your webmail address below.`,
    notZimbra: (h) => `${h} does not answer like a Zimbra server (or does not allow password login, e.g. behind SSO).`,
    hostNotAllowed: (h) => `The server ${h} is not allowed on this instance.`,
    userNotAllowed: (u) => `The account ${u} is not allowed on this instance.`,
    twoFactor: "Two-factor authentication is enabled on this account: it is not supported yet.",
    zimbraError: (m) => `Zimbra error: ${m}`,
    badServer: (m) => `Invalid server address: ${m}`,
    unknownClient: "Unknown application (invalid client_id). Remove and re-add the connector.",
    badRedirect: "redirect_uri not allowed for this application.",
    error: "Error",
  },
};
function lang(req) {
  const al = String(req.headers["accept-language"] || "").toLowerCase();
  const fr = al.indexOf("fr");
  const en = al.indexOf("en");
  return fr !== -1 && (en === -1 || fr < en) ? "fr" : "en";
}

// ---------- OAuth metadata ----------
function asMetadata(base) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: ["mail"],
  };
}

function prMetadata(base) {
  return {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: ["mail"],
    bearer_methods_supported: ["header"],
    resource_name: "Zimbra Mail",
  };
}

// ---------- pages ----------
const STYLE = `:root{color-scheme:light dark;--bg:#f5f5f4;--card:#fff;--fg:#1c1917;--mut:#78716c;--acc:#1d4ed8;--bd:#e7e5e4}
@media (prefers-color-scheme:dark){:root{--bg:#1c1917;--card:#292524;--fg:#f5f5f4;--mut:#a8a29e;--acc:#93b4f5;--bd:#44403c}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.card{width:min(420px,92vw);background:var(--card);border:1px solid var(--bd);border-radius:14px;padding:28px;margin:24px 0}
h1{font-size:20px;margin:0 0 4px}p{margin:0 0 18px;color:var(--mut)}b{color:var(--fg)}
label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}
input[type=password],input[type=text]{width:100%;padding:10px 12px;border:1px solid var(--bd);border-radius:8px;background:transparent;color:var(--fg);font:inherit}
input:focus{outline:2px solid var(--acc);outline-offset:-1px}
details{margin-top:14px}summary{cursor:pointer;font-size:13px;font-weight:600}details p{font-size:12px;margin:6px 0}
button{margin-top:20px;width:100%;padding:11px;border:0;border-radius:8px;background:var(--acc);color:#fff;font:inherit;font-weight:600;cursor:pointer}
@media (prefers-color-scheme:dark){button{color:#111}}
.err{background:#fee2e2;color:#991b1b;padding:10px 12px;border-radius:8px;margin-bottom:8px;font-size:14px}
small{display:block;margin-top:16px;color:var(--mut);font-size:12px}`;

function loginPage(t, { client, params, error, email, server, openServer }) {
  const hidden = Object.entries(params)
    .filter(([k]) => !["email", "password", "server"].includes(k))
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
  let host = "";
  try {
    host = new URL(params.redirect_uri).host;
  } catch {}
  const serverField = FIXED_URL
    ? ""
    : `<details${openServer || server ? " open" : ""}><summary>${t.server}</summary><p>${t.serverHint}</p>
<input id="server" name="server" type="text" inputmode="url" autocomplete="off" value="${esc(server)}" placeholder="webmail.example.edu"></details>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t.title}</title><style>${STYLE}</style></head><body><form class="card" method="post" action="/authorize">
<h1>${t.title}</h1>
<p>${t.asks(esc(client.n || t.someApp), esc(host))}</p>
${error ? `<div class="err">${esc(error)}</div>` : ""}
<label for="email">${t.email}</label>
<input id="email" name="email" type="text" inputmode="email" autocomplete="username" required value="${esc(email)}" placeholder="firstname.lastname@school.edu">
<label for="password">${t.password}</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
${serverField}
${hidden}
<button type="submit">${t.submit}</button>
<small>${t.footer(FIXED_URL ? esc(new URL(FIXED_URL).host) : "")}</small>
</form></body></html>`;
}

function errorPage(t, msg) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${t.error}</title><style>${STYLE}</style></head>
<body><div class="card"><h1>${t.error}</h1><p>${esc(msg)}</p></div></body></html>`;
}

function homePage(base) {
  const mcp = `${base}/mcp`;
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Zimbra MCP</title><style>${STYLE}
.card{width:min(720px,94vw)} code{background:var(--bg);border:1px solid var(--bd);border-radius:6px;padding:2px 6px;font-size:14px;word-break:break-all}
li{margin:6px 0}h2{font-size:16px;margin:22px 0 6px}a{color:var(--acc)}</style></head><body><div class="card">
<h1>Zimbra MCP</h1>
<p>Use your Zimbra mailbox (schools, universities, companies…) from Claude, ChatGPT, Gemini and any MCP client.
Utilisez votre messagerie Zimbra depuis Claude, ChatGPT, Gemini et tout client MCP.</p>
<p>Connector URL / URL du connecteur :<br><code>${esc(mcp)}</code></p>
<h2>Add it / L'ajouter</h2><ul>
<li><b>Claude</b> (web, desktop, mobile): Settings → Connectors → Add custom connector → paste the URL → Connect.</li>
<li><b>ChatGPT</b>: Settings → Apps &amp; Connectors → Advanced → Developer mode → Create → paste the URL (OAuth).</li>
<li><b>Gemini CLI</b>: <code>gemini mcp add --transport http zimbra ${esc(mcp)}</code> then <code>/mcp auth zimbra</code>.</li>
<li><b>Codex</b>: <code>codex mcp add zimbra --url ${esc(mcp)}</code> then <code>codex mcp login zimbra</code>.</li>
<li><b>Claude Code</b>: <code>claude mcp add --transport http zimbra ${esc(mcp)}</code> then <code>/mcp</code>.</li></ul>
<h2>Privacy / Confidentialité</h2>
<p>Nothing is stored on this server. You log in on its page with your Zimbra credentials; your password is only kept encrypted
inside the token held by your AI app, to renew the session. Emails are fetched on demand and passed to the AI app you use.
Works with Zimbra servers that allow password login (not SSO-only, no 2FA yet).</p>
<p>Open source — <a href="${REPO_URL}">${REPO_URL.replace("https://", "")}</a> (self-hosting: one click on Vercel).</p>
</div></body></html>`;
}

// ---------- endpoints ----------
async function register(req, res) {
  const b = await readBody(req);
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
  if (!uris.length || uris.length > 10 || !uris.every(okRedirect)) {
    return send(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris must be https (or localhost)" });
  }
  const name = String(b.client_name || "").slice(0, 100);
  const client_id = seal("cid", { r: uris, n: name });
  const out = {
    client_id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: b.token_endpoint_auth_method || "none",
  };
  if (out.token_endpoint_auth_method !== "none") {
    // We don't verify secrets (PKCE protects the flow) but some clients insist on getting one.
    out.client_secret = b64u(crypto.randomBytes(24));
    out.client_secret_expires_at = 0;
  }
  send(res, 201, out, { "Access-Control-Allow-Origin": "*" });
}

function checkAuthorizeParams(t, p) {
  const client = unseal("cid", p.client_id);
  if (!client) return { fatal: t.unknownClient };
  if (!p.redirect_uri || !client.r.includes(p.redirect_uri)) return { fatal: t.badRedirect };
  if (p.response_type !== "code") return { client, redirectError: "unsupported_response_type" };
  if (!p.code_challenge || (p.code_challenge_method && p.code_challenge_method !== "S256")) {
    return { client, redirectError: "invalid_request", desc: "PKCE S256 required" };
  }
  return { client };
}

function redirectWith(res, uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  res.writeHead(302, { Location: u.toString(), "Cache-Control": "no-store" });
  res.end();
}

const PAGE_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

async function authorizeGet(req, res, url) {
  const t = T[lang(req)];
  const p = Object.fromEntries(url.searchParams);
  const chk = checkAuthorizeParams(t, p);
  if (chk.fatal) return send(res, 400, errorPage(t, chk.fatal), PAGE_HEADERS);
  if (chk.redirectError) return redirectWith(res, p.redirect_uri, { error: chk.redirectError, error_description: chk.desc, state: p.state });
  send(res, 200, loginPage(t, { client: chk.client, params: p }), PAGE_HEADERS);
}

/** Pick the Zimbra server: fixed, user-provided, or discovered. Returns {url} or {error, openServer}. */
async function resolveServer(t, email, serverInput) {
  if (FIXED_URL) return { url: FIXED_URL };
  let url;
  if (serverInput) {
    try {
      url = normalizeZimbraUrl(serverInput.replace(/\/+$/, "").replace(/\/(zimbra|mail|service)(\/.*)?$/i, ""));
    } catch (e) {
      return { error: t.badServer(e.message), openServer: true };
    }
    if (!isAllowedHost(url)) return { error: t.hostNotAllowed(new URL(url).host), openServer: true };
    if (!(await isZimbra(url, safeFetch))) return { error: t.notZimbra(new URL(url).host), openServer: true };
    return { url };
  }
  url = await discoverZimbraUrl(email, safeFetch);
  if (!url) return { error: t.notFound(email.split("@")[1] || email), openServer: true };
  if (!isAllowedHost(url)) return { error: t.hostNotAllowed(new URL(url).host), openServer: true };
  return { url };
}

async function authorizePost(req, res) {
  const t = T[lang(req)];
  const p = await readBody(req);
  const chk = checkAuthorizeParams(t, p);
  if (chk.fatal) return send(res, 400, errorPage(t, chk.fatal), PAGE_HEADERS);
  if (chk.redirectError) return redirectWith(res, p.redirect_uri, { error: chk.redirectError, state: p.state });
  const email = String(p.email || "").trim();
  const password = String(p.password || "");
  const serverInput = String(p.server || "").trim();
  const page = (error, extra = {}) =>
    send(res, 200, loginPage(t, { client: chk.client, params: p, error, email, server: serverInput, ...extra }), PAGE_HEADERS);

  const srv = await resolveServer(t, email, serverInput);
  if (srv.error) return page(srv.error, { openServer: srv.openServer });
  const host = new URL(srv.url).host;

  let login;
  try {
    login = await zimbraLogin(srv.url, email, password);
  } catch (e) {
    const code = e.code || "";
    if (/AUTH_FAILED/.test(code)) return page(t.badCreds(host), { server: serverInput || host });
    if (/TWO_FACTOR/.test(code)) return page(t.twoFactor);
    return page(t.zimbraError(e.message), { server: serverInput || host });
  }
  const aliases = [...new Set([email.toLowerCase(), login.name.toLowerCase()])];
  if (!isAllowed(aliases)) return page(t.userNotAllowed(email));
  const code = seal(
    "code",
    { u: login.name, al: aliases, zu: srv.url, pw: password, zt: login.zt, zte: login.zte, cid: p.client_id, ru: p.redirect_uri, cc: p.code_challenge },
    CODE_TTL,
  );
  redirectWith(res, p.redirect_uri, { code, state: p.state, iss: baseUrl(req) });
}

function issueTokens(res, { u, al, zu, pw, zt, zte, cid }) {
  const accessTtl = Math.max(60, Math.min(ACCESS_TTL, Math.floor((zte - Date.now()) / 1000)));
  send(
    res,
    200,
    {
      access_token: seal("at", { u, al, zu, zt, zte }, accessTtl),
      token_type: "Bearer",
      expires_in: accessTtl,
      refresh_token: seal("rt", { u, al, zu, pw, cid }, REFRESH_TTL),
      scope: "mail",
    },
    { "Access-Control-Allow-Origin": "*" },
  );
}

async function token(req, res) {
  const b = await readBody(req);
  const tokenErr = (error, desc, status = 400) => send(res, status, { error, error_description: desc }, { "Access-Control-Allow-Origin": "*" });
  let clientId = b.client_id;
  if (!clientId && req.headers.authorization?.startsWith("Basic ")) {
    clientId = decodeURIComponent(Buffer.from(req.headers.authorization.slice(6), "base64").toString().split(":")[0]);
  }
  if (b.grant_type === "authorization_code") {
    const c = unseal("code", b.code);
    if (!c) return tokenErr("invalid_grant", "code invalid or expired");
    if (clientId && clientId !== c.cid) return tokenErr("invalid_grant", "client mismatch");
    if (b.redirect_uri && b.redirect_uri !== c.ru) return tokenErr("invalid_grant", "redirect_uri mismatch");
    if (!b.code_verifier || sha256b64u(b.code_verifier) !== c.cc) return tokenErr("invalid_grant", "PKCE verification failed");
    return issueTokens(res, c);
  }
  if (b.grant_type === "refresh_token") {
    const r = unseal("rt", b.refresh_token);
    if (!r || !r.zu) return tokenErr("invalid_grant", "refresh token invalid or expired");
    if (clientId && clientId !== r.cid) return tokenErr("invalid_grant", "client mismatch");
    if ((FIXED_URL && r.zu !== FIXED_URL) || !isAllowedHost(r.zu)) return tokenErr("invalid_grant", "server no longer allowed");
    let login;
    try {
      login = await zimbraLogin(r.zu, r.u, r.pw);
    } catch (e) {
      return tokenErr("invalid_grant", `Zimbra login failed (password changed?): ${e.message}`);
    }
    if (!isAllowed([login.name, ...(r.al ?? [])])) return tokenErr("invalid_grant", "account no longer allowed");
    return issueTokens(res, { u: login.name, al: r.al, zu: r.zu, pw: r.pw, zt: login.zt, zte: login.zte, cid: r.cid });
  }
  return tokenErr("unsupported_grant_type", `grant_type ${b.grant_type} not supported`);
}

async function mcp(req, res) {
  const base = baseUrl(req);
  const auth = req.headers.authorization || "";
  const at = auth.startsWith("Bearer ") ? unseal("at", auth.slice(7).trim()) : null;
  const valid = at?.zu && isAllowed([at.u, ...(at.al ?? [])]) && isAllowedHost(at.zu) && (!FIXED_URL || at.zu === FIXED_URL);
  if (!valid) {
    return send(
      res,
      401,
      { error: "invalid_token", error_description: "Missing or expired access token" },
      {
        "WWW-Authenticate": `Bearer realm="zimbra", resource_metadata="${base}/.well-known/oauth-protected-resource"`,
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "WWW-Authenticate",
      },
    );
  }
  const client = zimbraClient({ url: at.zu, user: at.u, token: at.zt, tokenExpires: at.zte });
  const server = createZimbraServer({ url: at.zu, user: at.u, remote: true, getClient: () => client });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  const body = req.method === "POST" ? await readBody(req) : undefined;
  await transport.handleRequest(req, res, body);
}

// ---------- router ----------
export default async function handler(req, res) {
  const url = new URL(req.url, "http://x");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const base = baseUrl(req);
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version",
        "Access-Control-Max-Age": "86400",
      });
      return res.end();
    }
    const cors = { "Access-Control-Allow-Origin": "*" };
    if (path.startsWith("/.well-known/oauth-protected-resource")) return send(res, 200, prMetadata(base), cors);
    if (path.startsWith("/.well-known/oauth-authorization-server") || path.startsWith("/.well-known/openid-configuration")) {
      return send(res, 200, asMetadata(base), cors);
    }
    if (path === "/register" && req.method === "POST") return await register(req, res);
    if (path === "/authorize" && req.method === "GET") return await authorizeGet(req, res, url);
    if (path === "/authorize" && req.method === "POST") return await authorizePost(req, res);
    if (path === "/token" && req.method === "POST") return await token(req, res);
    if (path === "/mcp" || path === "/sse") return await mcp(req, res);
    if (path === "/") return send(res, 200, homePage(base), PAGE_HEADERS);
    send(res, 404, { error: "not_found" });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: "server_error", error_description: e.message });
  }
}
