// Remote MCP server (Streamable HTTP) with a built-in OAuth 2.1 authorization server,
// so it can be added as a connector in claude.ai, ChatGPT, Gemini, Codex...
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
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { discoverZimbraUrl, probeZimbra } from "./discover.js";
import { normalizeZimbraUrl, safeFetch } from "./net.js";
import { errorPage, homeHeaders, homePage, loginPage } from "./pages.js";
import { createZimbraServer } from "./tools.js";
import { ZimbraClient } from "./zimbra.js";

const FIXED_URL = process.env.ZIMBRA_URL ? normalizeZimbraUrl(process.env.ZIMBRA_URL) : null;
const REPO_URL = "https://github.com/nassim-arifette/zimbra-mcp";
const ACCESS_TTL = 3600; // seconds
const REFRESH_TTL = 90 * 86400;
const CODE_TTL = 300;
const DOWNLOAD_TTL = 3600;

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

const zimbraClient = (opts) => new ZimbraClient({ ...opts, fetch: safeFetch });

/** Log into Zimbra; returns the canonical account name + a Zimbra session token. */
async function zimbraLogin(url, user, password) {
  const z = zimbraClient({ url, user, password });
  await z.login();
  const info = await z.call("GetInfoRequest", { sections: "mbox" }, "urn:zimbraAccount");
  let tz;
  try {
    tz = (await z.call("GetPrefsRequest", { pref: [{ name: "zimbraPrefTimeZoneId" }] }, "urn:zimbraAccount"))?._attrs?.zimbraPrefTimeZoneId;
  } catch {}
  return { name: info.name || user, zt: z.token, zte: z.tokenExpires, tz };
}

// ---------- page texts ----------
const T = {
  lang: "en",
  emailPlaceholder: "firstname.lastname@school.edu",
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
  linkExpired: "This download link has expired. Ask your assistant for the attachment again.",
  downloadFailed: (m) => `Could not get the file from Zimbra (${m}). Ask your assistant for the attachment again.`,
  error: "Error",
};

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
    // offline_access: refresh tokens are always issued; ChatGPT only relies on them when this is advertised.
    scopes_supported: ["mail", "offline_access"],
    // RFC 9207: every authorization response (success or error) carries iss.
    authorization_response_iss_parameter_supported: true,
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
  const t = T;
  const p = Object.fromEntries(url.searchParams);
  const chk = checkAuthorizeParams(t, p);
  if (chk.fatal) return send(res, 400, errorPage(t, chk.fatal), PAGE_HEADERS);
  if (chk.redirectError) return redirectWith(res, p.redirect_uri, { error: chk.redirectError, error_description: chk.desc, state: p.state, iss: baseUrl(req) });
  send(res, 200, loginPage(t, { client: chk.client, params: p, fixedHost: FIXED_URL ? new URL(FIXED_URL).host : null }), PAGE_HEADERS);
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
    // a webmail address may redirect to the real Zimbra host (e.g. a shared platform): use the final one
    const found = await probeZimbra(url, safeFetch);
    if (!found) return { error: t.notZimbra(new URL(url).host), openServer: true };
    if (!isAllowedHost(found)) return { error: t.hostNotAllowed(new URL(found).host), openServer: true };
    return { url: found };
  }
  url = await discoverZimbraUrl(email, safeFetch);
  if (!url) return { error: t.notFound(email.split("@")[1] || email), openServer: true };
  if (!isAllowedHost(url)) return { error: t.hostNotAllowed(new URL(url).host), openServer: true };
  return { url };
}

async function authorizePost(req, res) {
  const t = T;
  const p = await readBody(req);
  const chk = checkAuthorizeParams(t, p);
  if (chk.fatal) return send(res, 400, errorPage(t, chk.fatal), PAGE_HEADERS);
  if (chk.redirectError) return redirectWith(res, p.redirect_uri, { error: chk.redirectError, error_description: chk.desc, state: p.state, iss: baseUrl(req) });
  const email = String(p.email || "").trim();
  const password = String(p.password || "");
  const serverInput = String(p.server || "").trim();
  const page = (error, extra = {}) =>
    send(res, 200, loginPage(t, { client: chk.client, params: p, error, email, server: serverInput, fixedHost: FIXED_URL ? new URL(FIXED_URL).host : null, ...extra }), PAGE_HEADERS);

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
    { u: login.name, al: aliases, zu: srv.url, tz: login.tz, pw: password, zt: login.zt, zte: login.zte, cid: p.client_id, ru: p.redirect_uri, cc: p.code_challenge },
    CODE_TTL,
  );
  redirectWith(res, p.redirect_uri, { code, state: p.state, iss: baseUrl(req) });
}

function issueTokens(res, { u, al, zu, tz, pw, zt, zte, cid }) {
  const accessTtl = Math.max(60, Math.min(ACCESS_TTL, Math.floor((zte - Date.now()) / 1000)));
  send(
    res,
    200,
    {
      access_token: seal("at", { u, al, zu, tz, zt, zte }, accessTtl),
      token_type: "Bearer",
      expires_in: accessTtl,
      refresh_token: seal("rt", { u, al, zu, pw, cid }, REFRESH_TTL),
      scope: "mail offline_access",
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
    return issueTokens(res, { u: login.name, al: r.al, zu: r.zu, tz: login.tz, pw: r.pw, zt: login.zt, zte: login.zte, cid: r.cid });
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
  const server = createZimbraServer({ url: at.zu, user: at.u, timeZone: at.tz, remote: true, getClient: () => client, downloadUrl: downloadUrl(base, at) });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  const body = req.method === "POST" ? await readBody(req) : undefined;
  await transport.handleRequest(req, res, body);
}

// ---------- attachment downloads ----------
// A download link carries, encrypted, the Zimbra session and which attachment it is for. It only
// fetches that one file, and expires after an hour or with the Zimbra session, whichever comes first.
// The assistant copies the link into its answer, so keep it short: the Zimbra host without https://,
// and the session token ("0_<hex mac>_<hex of readable text>") with its text part un-hexed.
function packZt(t) {
  const m = /^(\d+)_([0-9a-f]+)_((?:[0-9a-f]{2})+)$/.exec(t);
  const packed = m && [m[1], m[2], Buffer.from(m[3], "hex").toString("latin1")];
  return packed && /^[\x20-\x7e]*$/.test(packed[2]) && unpackZt(packed) === t ? packed : t;
}
const unpackZt = (t) => (Array.isArray(t) ? `${t[0]}_${t[1]}_${Buffer.from(t[2], "latin1").toString("hex")}` : t);

function downloadUrl(base, at) {
  return (m, p, filename) => {
    const left = Number.isFinite(at.zte) ? Math.floor((at.zte - Date.now()) / 1000) : DOWNLOAD_TTL;
    const ttl = Math.max(60, Math.min(DOWNLOAD_TTL, left));
    const name = encodeURIComponent(String(filename || "attachment").replace(/[\\/]/g, "_"));
    const token = seal("dl", { h: new URL(at.zu).host, t: packZt(at.zt), m, p }, ttl);
    return { url: `${base}/download/${token}/${name}`, minutes: Math.floor(ttl / 60) };
  };
}

const FILE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  // never let a file render on this site (an HTML attachment could run scripts)
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
};
const rfc5987 = (s) => encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

async function download(req, res, path) {
  const d = unseal("dl", path.split("/")[2]);
  const zu = d?.h && `https://${d.h}`;
  if (!zu || !isAllowedHost(zu) || (FIXED_URL && zu !== FIXED_URL)) return send(res, 410, errorPage(T, T.linkExpired), PAGE_HEADERS);
  let file;
  try {
    // a session token is enough to fetch the file; the account name isn't needed
    file = await zimbraClient({ url: zu, user: "-", token: unpackZt(d.t) }).openPart(d.m, d.p);
  } catch (e) {
    return send(res, 502, errorPage(T, T.downloadFailed(e.message)), PAGE_HEADERS);
  }
  const name = file.filename.replace(/[\x00-\x1f\x7f]/g, "_");
  res.writeHead(200, {
    ...FILE_HEADERS,
    "Content-Type": file.contentType || "application/octet-stream",
    "Content-Disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${rfc5987(name)}`,
    ...(file.size ? { "Content-Length": String(file.size) } : {}),
  });
  if (req.method === "HEAD" || !file.body) {
    file.body?.cancel().catch(() => {});
    return res.end();
  }
  // streamed, so files can be larger than the hosting platform's response size limit
  try {
    await pipeline(Readable.fromWeb(file.body), res);
  } catch {
    res.destroy(); // the browser went away, or Zimbra stopped mid-file
  }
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
    if (path.startsWith("/download/") && (req.method === "GET" || req.method === "HEAD")) return await download(req, res, path);
    if (path === "/") {
      const nonce = b64u(crypto.randomBytes(16));
      return send(res, 200, homePage({ base, nonce, repo: REPO_URL }), homeHeaders(nonce));
    }
    send(res, 404, { error: "not_found" });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: "server_error", error_description: e.message });
  }
}
