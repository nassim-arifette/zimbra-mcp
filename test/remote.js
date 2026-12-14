// End-to-end test of the remote server: DCR -> login page -> code -> token (PKCE) -> MCP calls -> refresh.
// Uses the credentials stored by `npm run setup`. Usage: node test/remote.js [baseUrl]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import crypto from "node:crypto";
import http from "node:http";
import { loadConfig } from "../src/config.js";
import { isPublicIp } from "../src/net.js";

let base = process.argv[2];
let srv;
if (!base) {
  process.env.SERVER_SECRET ||= crypto.randomBytes(32).toString("hex");
  const { default: handler } = await import("../src/remote.js");
  srv = http.createServer(handler);
  await new Promise((r) => srv.listen(0, r));
  base = `http://localhost:${srv.address().port}`;
}
const cfg = loadConfig();
const j = async (r) => ({ status: r.status, body: await r.json() });
const assert = (c, m) => { if (!c) { console.error("✗", m); process.exit(1); } console.log("✓", m); };

const prm = await j(await fetch(`${base}/.well-known/oauth-protected-resource`));
assert(prm.body.authorization_servers?.[0], "protected resource metadata");
const asm = await j(await fetch(`${base}/.well-known/oauth-authorization-server`));
assert(asm.body.registration_endpoint, "authorization server metadata");
assert(asm.body.scopes_supported?.includes("offline_access") && asm.body.authorization_response_iss_parameter_supported === true && asm.body.code_challenge_methods_supported?.includes("S256"), "metadata advertises offline_access, iss (RFC 9207) and S256");
const unauth = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
assert(unauth.status === 401 && /resource_metadata/.test(unauth.headers.get("www-authenticate")), "401 + WWW-Authenticate without token");

const redirect = "https://claude.ai/api/mcp/auth_callback";
const reg = await j(await fetch(asm.body.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Test client", redirect_uris: [redirect] }) }));
assert(reg.status === 201 && reg.body.client_id, "dynamic client registration");

const verifier = crypto.randomBytes(32).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
const params = { response_type: "code", client_id: reg.body.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", scope: "mail" };
const page = await fetch(`${base}/authorize?${new URLSearchParams(params)}`);
const html = await page.text();
assert(page.status === 200 && html.includes("Allow access") && html.includes("Test client"), "login page rendered (shows client name)");
const badType = await fetch(`${base}/authorize?${new URLSearchParams({ ...params, response_type: "token" })}`, { redirect: "manual" });
const badLoc = new URL(badType.headers.get("location") ?? "about:blank");
assert(badType.status === 302 && badLoc.searchParams.get("error") === "unsupported_response_type" && badLoc.searchParams.get("iss") === asm.body.issuer && badLoc.searchParams.get("state") === "xyz", "error redirect carries error, state and iss");
const home = await fetch(`${base}/`);
const homeHtml = await home.text();
const nonce = home.headers.get("content-security-policy")?.match(/'nonce-([^']+)'/)?.[1];
assert(home.status === 200 && nonce && homeHtml.includes(`<script nonce="${nonce}">`) && (homeHtml.match(/data-copy=/g) || []).length === 5, "home page: 5 copy buttons, script allowed by CSP nonce");

const form = (extra) => fetch(`${base}/authorize`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept-Language": "en" }, body: new URLSearchParams({ ...params, ...extra }) });
const errOf = async (r) => (await r.text()).match(/class="err"[^>]*>([^<]*)/)?.[1] ?? "";
let e;
e = await errOf(await form({ email: cfg.user, password: "wrong-password" }));
assert(/Wrong username or password/.test(e), `wrong password rejected ("${e}")`);
e = await errOf(await form({ email: "someone@example.com", password: "x" }));
assert(/Could not find the Zimbra server/.test(e), `unknown domain -> asks for server ("${e.slice(0, 60)}…")`);
e = await errOf(await form({ email: "someone@example.com", password: "x", server: "example.com" }));
assert(/does not answer like a Zimbra server/.test(e), "non-Zimbra server rejected");
for (const s of ["127.0.0.1", "localhost", "http://webmail.polytechnique.fr", "169.254.169.254", "webmail.polytechnique.fr:8443"]) {
  e = await errOf(await form({ email: "someone@example.com", password: "x", server: s }));
  assert(/Invalid server address/.test(e), `SSRF blocked: ${s}`);
}
e = await errOf(await form({ email: "someone@example.com", password: "x", server: "127.0.0.1.nip.io" }));
assert(/does not answer like a Zimbra server/.test(e), "SSRF blocked: DNS name resolving to 127.0.0.1");
const ips = { "8.8.8.8": true, "10.1.2.3": false, "169.254.169.254": false, "::1": false, "::ffff:7f00:1": false, "fd00::1": false, "fe80::1%eth0": false,
  "2606:4700::6810:84e5": true, "64:ff9b::8168:1e2b": true, "64:ff9b::10.0.0.1": false, "64:ff9b::a9fe:a9fe": false, "64:ff9b:1::a00:1": false };
const wrongIps = Object.entries(ips).filter(([ip, pub]) => isPublicIp(ip) !== pub).map(([ip]) => ip);
assert(!wrongIps.length, `address filter: private ranges blocked, NAT64 judged by its IPv4 address${wrongIps.length ? ` (wrong: ${wrongIps})` : ""}`);
const explicit = await form({ email: cfg.user, password: cfg.password, server: "https://webmail.polytechnique.fr/zimbra/" });
assert(explicit.status === 302, "explicit server (webmail URL with /zimbra/ path) accepted");

const good = await form({ email: cfg.user, password: cfg.password });
const loc = new URL(good.headers.get("location"));
assert(good.status === 302 && loc.searchParams.get("code") && loc.searchParams.get("state") === "xyz" && loc.searchParams.get("iss") === asm.body.issuer, "login -> redirect with code, state and iss");

const tokForm = (o) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o) });
const badPkce = await j(await fetch(asm.body.token_endpoint, tokForm({ grant_type: "authorization_code", code: loc.searchParams.get("code"), redirect_uri: redirect, client_id: reg.body.client_id, code_verifier: "nope" })));
assert(badPkce.status === 400, "wrong PKCE verifier rejected");
const tok = await j(await fetch(asm.body.token_endpoint, tokForm({ grant_type: "authorization_code", code: loc.searchParams.get("code"), redirect_uri: redirect, client_id: reg.body.client_id, code_verifier: verifier })));
assert(tok.status === 200 && tok.body.access_token && tok.body.refresh_token && /\boffline_access\b/.test(tok.body.scope), `token exchange (expires_in=${tok.body.expires_in}s, scope="${tok.body.scope}")`);
assert(!tok.body.access_token.includes(cfg.password) && !Buffer.from(tok.body.refresh_token.split(".")[1], "base64url").toString("latin1").includes(cfg.password), "password not readable in tokens");

const mcpClient = async (at) => {
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${at}` } } }));
  return c;
};
let c = await mcpClient(tok.body.access_token);
const tools = (await c.listTools()).tools.map((t) => t.name);
assert(tools.length >= 15, `MCP tools listed (${tools.length})`);
let r = await c.callTool({ name: "zimbra_search_threads", arguments: { limit: 3 } });
assert(!r.isError && JSON.parse(r.content[0].text).threads.length > 0, "zimbra_search_threads over HTTP");
// Attachments: a download link (plus the text of text files and PDFs), never the file itself.
const attachment = async (query, pick = () => true) => {
  const msgs = JSON.parse((await c.callTool({ name: "zimbra_search_messages", arguments: { query, limit: 5 } })).content[0].text).messages;
  for (const m of msgs) {
    const atts = JSON.parse((await c.callTool({ name: "zimbra_get_message", arguments: { id: m.id } })).content[0].text).attachments;
    const a = atts.filter(pick).sort((x, y) => (y.size ?? 0) - (x.size ?? 0))[0];
    if (!a) continue;
    const res = await c.callTool({ name: "zimbra_download_attachment", arguments: { message_id: m.id, part: a.part } });
    return { res, out: JSON.parse(res.content[0].text), chars: JSON.stringify(res).length };
  }
  console.log(`- no attachment found for "${query}", skipped`);
  return null;
};
const fetchLink = async (u) => {
  const t = Date.now();
  const resp = await fetch(u);
  const bytes = Buffer.from(await resp.arrayBuffer());
  return { resp, bytes, ms: Date.now() - t };
};
const any = await attachment("has:attachment");
if (any) {
  const { res, out, chars } = any;
  assert(!res.isError && res.content.length === 1 && res.content[0].type === "text" && out.download_url && chars < 60_000,
    `attachment -> download link, not the file (${out.content_type}, ${out.size ?? "?"} bytes, result ${chars} chars)`);
  const { resp, bytes } = await fetchLink(out.download_url);
  assert(resp.status === 200 && /^attachment;/.test(resp.headers.get("content-disposition")) && /sandbox/.test(resp.headers.get("content-security-policy")) && bytes.length > 0 && (!out.size || bytes.length === out.size),
    `download link serves the file (${bytes.length} bytes, attachment disposition, sandboxed; link ${out.download_url.length} chars)`);
  const tampered = out.download_url.replace(/\/download\/dl\.(.)/, (_, ch) => `/download/dl.${ch === "A" ? "B" : "A"}`);
  assert((await fetch(tampered)).status === 410, "tampered download link rejected");
}
const pdf = await attachment("attachment:application/pdf", (a) => /pdf/i.test(a.content_type ?? "") || /\.pdf$/i.test(a.filename ?? ""));
if (pdf) {
  const { out, chars } = pdf;
  assert((out.text?.length > 0 || out.note) && chars < 60_000, `PDF -> its text, not the file (${out.text_length ?? 0} chars of text${out.next_offset ? `, continues at ${out.next_offset}` : ""}${out.note ? `; note: ${out.note}` : ""}; result ${chars} chars)`);
}
for (const [label, query, re] of [["Word", "attachment:word", /wordprocessingml|\.docx$/i], ["Excel", "attachment:excel", /spreadsheetml|\.xlsx$/i], ["PowerPoint", "attachment:ppt", /presentationml|\.pptx$/i]]) {
  const doc = await attachment(query, (a) => re.test(`${a.content_type} ${a.filename}`));
  if (doc) assert(doc.out.text_length > 0 && doc.chars < 60_000, `${label} -> its text (${doc.out.text_length} chars of text; result ${doc.chars} chars)`);
}
const big = await attachment("larger:5mb has:attachment", (a) => (a.size ?? 0) > 4_700_000);
if (big) {
  const { out, chars } = big;
  const { resp, bytes, ms } = await fetchLink(out.download_url);
  assert(chars < 60_000 && resp.status === 200 && bytes.length > 4_500_000 && (!out.size || bytes.length === out.size),
    `large attachment streams through the link (${(bytes.length / 1e6).toFixed(1)} MB in ${ms} ms)`);
}
await c.close();

const ref = await j(await fetch(asm.body.token_endpoint, tokForm({ grant_type: "refresh_token", refresh_token: tok.body.refresh_token, client_id: reg.body.client_id })));
assert(ref.status === 200 && ref.body.access_token, "refresh token -> new access token");
c = await mcpClient(ref.body.access_token);
r = await c.callTool({ name: "zimbra_list_folders", arguments: {} });
assert(!r.isError, "MCP call with refreshed token");
await c.close();
srv?.close();
console.log("\nAll remote tests passed against", base);
