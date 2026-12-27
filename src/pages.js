// HTML pages: home page (with copy buttons) and the OAuth login / error pages.
// Look: plain page, one memorable element — an airmail-envelope border around the connector URL.

export const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const TOKENS = `:root{color-scheme:light dark;--bg:#f3f5f8;--card:#fff;--ink:#161a21;--mut:#5a6270;--line:#d9dee6;--blue:#2346a8;--red:#c5303a;--ok:#1d7a46}
@media (prefers-color-scheme:dark){:root{--bg:#12151b;--card:#1a1e26;--ink:#e9ecf1;--mut:#9ba3b0;--line:#2b313c;--blue:#8fa8f0;--red:#e0646b;--ok:#6fd19a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 -apple-system,"Segoe UI",system-ui,Roboto,"Helvetica Neue",Arial,sans-serif}
a{color:var(--blue)}
:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.airmail{padding:6px;border-radius:12px;background:repeating-linear-gradient(-45deg,var(--red) 0 12px,var(--card) 12px 18px,var(--blue) 18px 30px,var(--card) 30px 36px)}
.airmail>*{background:var(--card);border-radius:7px}
code,pre{font-family:ui-monospace,"Cascadia Code","SF Mono",Menlo,Consolas,monospace;font-size:14px}`;

// ---------- login & error pages (no JavaScript) ----------
const LOGIN_STYLE = `${TOKENS}
body{min-height:100vh;display:grid;place-items:center;font-size:15px}
.wrap{width:min(430px,92vw);margin:24px 0}
.pad{padding:26px 26px 22px}
h1{font-size:20px;line-height:1.3;margin:0 0 6px}p{margin:0 0 16px;color:var(--mut)}b{color:var(--ink)}
label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}
input[type=password],input[type=text]{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--ink);font:inherit}
input:focus{outline:2px solid var(--blue);outline-offset:-1px}
details{margin-top:14px}summary{cursor:pointer;font-size:13px;font-weight:600}details p{font-size:13px;margin:6px 0}
button{margin-top:20px;width:100%;padding:11px;border:0;border-radius:8px;background:var(--blue);color:#fff;font:inherit;font-weight:600;cursor:pointer}
@media (prefers-color-scheme:dark){button{color:#0f1420}}
.err{background:#fde8e9;color:#8f1d25;padding:10px 12px;border-radius:8px;margin-bottom:8px;font-size:14px}
@media (prefers-color-scheme:dark){.err{background:#3a1d21;color:#ffc9cd}}
small{display:block;margin-top:16px;color:var(--mut);font-size:12.5px}`;

export function loginPage(t, { client, params, error, email, server, openServer, fixedHost }) {
  const hidden = Object.entries(params)
    .filter(([k]) => !["email", "password", "server"].includes(k))
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
  let host = "";
  try {
    host = new URL(params.redirect_uri).host;
  } catch {}
  const serverField = fixedHost
    ? ""
    : `<details${openServer || server ? " open" : ""}><summary>${t.server}</summary><p>${t.serverHint}</p>
<input id="server" name="server" type="text" inputmode="url" autocomplete="off" value="${esc(server)}" placeholder="webmail.example.edu"></details>`;
  return `<!doctype html><html lang="${t.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t.title}</title><style>${LOGIN_STYLE}</style></head><body><div class="wrap airmail"><form class="pad" method="post" action="/authorize">
<h1>${t.title}</h1>
<p>${t.asks(esc(client.n || t.someApp), esc(host))}</p>
${error ? `<div class="err" role="alert">${esc(error)}</div>` : ""}
<label for="email">${t.email}</label>
<input id="email" name="email" type="text" inputmode="email" autocomplete="username" required value="${esc(email)}" placeholder="${t.emailPlaceholder}">
<label for="password">${t.password}</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
${serverField}
${hidden}
<button type="submit">${t.submit}</button>
<small>${t.footer(fixedHost ? esc(fixedHost) : "")}</small>
</form></div></body></html>`;
}

export function errorPage(t, msg) {
  return `<!doctype html><html lang="${t.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t.error}</title><style>${LOGIN_STYLE}</style></head>
<body><div class="wrap airmail"><div class="pad"><h1>${t.error}</h1><p>${esc(msg)}</p></div></div></body></html>`;
}

// ---------- home page ----------
const COPY_ICON =
  '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_ICON =
  '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';

const H = {
  description: "MCP server for Zimbra. Connect your Zimbra mailbox to Claude, ChatGPT, Gemini, Codex and other agents.",
  lede: "Connect your Zimbra mailbox to Claude, ChatGPT, Gemini, Codex and other agents.",
  urlLabel: "Connector URL",
  copy: "Copy",
  copied: "Copied",
  copyCmd: (who) => `Copy the ${who} command`,
  copyPrompt: "Copy message",
  inApp: "In an app",
  claude: "Customize → Connectors → + Add → Add custom connector → paste the URL → Continue → Add → Connect. It then follows your account to the desktop app and mobile.",
  chatgpt: "Plugins → + button → Add custom MCP server → paste the URL under Connection, choose OAuth → Create as a plugin. OpenAI only offers this on Business, Enterprise and Edu plans.",
  gemini: "Settings → Connected Apps → Add a custom app → paste the URL → Next. Google only offers custom apps in the US, on personal accounts.",
  inTerminal: "In a terminal",
  terminalNote:
    "Then sign in: <code>/mcp</code> in Claude Code or Gemini, <code>codex mcp login zimbra</code> for Codex.",
  byAgent: "Or ask your agent to install it",
  byAgentNote:
    "Paste this message into Claude Code, Codex, Gemini or Cursor. The agent adds the connector and opens the sign-in page. You type the password yourself.",
  prompt: (mcp, repo) => `Install the Zimbra MCP connector for me.

It's a remote MCP server (Streamable HTTP, OAuth sign-in): ${mcp}

1. Add it to your MCP configuration under the name "zimbra". Use your own "mcp add" command if you have one, otherwise edit your MCP config file.
2. Start the OAuth sign-in. A page will open in my browser and I'll sign in there with my Zimbra email and password. Never ask me for my password.
3. Once I'm signed in, check that it works by listing my mail folders (names and message counts only).

Setup notes for each app: ${repo}#readme`,
  then: "What happens next",
  thenText:
    `A sign-in page opens: enter your Zimbra email and password. Your server is found from your address; if it isn't, type your webmail address. Then try "Summarize my unread emails from this week" or "What's on my calendar tomorrow?".`,
  data: "Your data",
  dataText:
    "This server stores nothing. Your password is checked directly with your Zimbra server, and only an encrypted copy stays inside the token your AI app keeps to renew the session. Emails are fetched when you ask and passed to the AI app you use.",
  limits: "It won't work with two-factor authentication, or with servers that only accept SSO (CAS, Shibboleth…).",
  foot: (repo) =>
    `The code is open on <a href="${repo}">GitHub</a>, and you can <a href="${repo}#host-your-own-copy">host your own copy</a>.`,
};

const HOME_STYLE = `${TOKENS}
main{max-width:680px;margin:0 auto;padding:56px 20px 40px}
h1{font-size:32px;line-height:1.15;letter-spacing:-.01em;margin:0 0 10px}
.lede{font-size:18px;color:var(--mut);margin:0 0 28px;max-width:56ch}
h2{font-size:17px;margin:38px 0 10px}
p{margin:0 0 12px;max-width:68ch}
.url{padding:16px 18px 18px}
.label{display:block;font-size:13px;color:var(--mut);margin-bottom:6px}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
.row code{font-size:16px;font-weight:600;word-break:break-all;flex:1 1 260px}
.copy{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:8px;padding:7px 11px;font:inherit;font-size:14px;cursor:pointer}
.copy:hover{border-color:var(--blue);color:var(--blue)}
.copy.done{color:var(--ok);border-color:var(--ok)}
.copy.icon{padding:7px}
dl{margin:0}dt{font-weight:600;margin-top:12px}dt:first-child{margin-top:0}dd{margin:2px 0 0;color:var(--mut)}
.cmds{border:1px solid var(--line);border-radius:10px;background:var(--card)}
.cmd{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:12px;align-items:center;padding:10px 10px 11px 14px;border-top:1px solid var(--line)}
.cmd:first-child{border-top:0}
.who{display:block;font-size:13px;font-weight:600;color:var(--mut);margin-bottom:2px}
.cmd code{display:block;white-space:pre-wrap;overflow-wrap:anywhere}
.note{font-size:14px;color:var(--mut);margin-top:10px}
.note code{white-space:nowrap;font-size:13px}
.prompt{position:relative;border:1px solid var(--line);border-radius:10px;background:var(--card)}
.prompt pre{margin:0;padding:14px 16px 58px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13.5px;line-height:1.5}
.prompt .copy{position:absolute;right:10px;bottom:10px}
footer{margin-top:48px;padding-top:16px;border-top:1px solid var(--line);font-size:14px;color:var(--mut)}
footer p{margin:0 0 6px}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media (prefers-reduced-motion:no-preference){.copy{transition:color .15s,border-color .15s}}`;

// Vercel only serves this path when Web Analytics is enabled on the project.
const ANALYTICS_SRC = process.env.VERCEL ? "/_vercel/insights/script.js" : null;

export function homePage({ base, nonce, repo }) {
  const h = H;
  const mcp = `${base}/mcp`;
  const cmds = [
    ["Claude Code", `claude mcp add --transport http zimbra ${mcp}`],
    ["Codex", `codex mcp add zimbra --url ${mcp}`],
    ["Gemini", `agy mcp add zimbra ${mcp}`],
  ];
  const cmdRows = cmds
    .map(
      ([who, cmd], i) =>
        `<div class="cmd"><div><span class="who">${who}</span><code id="cmd${i}">${esc(cmd)}</code></div>` +
        `<button class="copy icon" type="button" data-copy="cmd${i}" aria-label="${esc(h.copyCmd(who))}" title="${h.copy}">${COPY_ICON}</button></div>`,
    )
    .join("\n");
  const script = `const C=${JSON.stringify(CHECK_ICON)},W=${JSON.stringify(h.copied)},L=document.getElementById("live");
document.querySelectorAll("button[data-copy]").forEach(b=>{const o=b.innerHTML,lab=!!b.querySelector("span");
b.addEventListener("click",async()=>{const el=document.getElementById(b.dataset.copy),t=el.textContent;
try{await navigator.clipboard.writeText(t)}catch{const r=document.createRange();r.selectNodeContents(el);const s=getSelection();s.removeAllRanges();s.addRange(r);document.execCommand("copy");s.removeAllRanges()}
b.classList.add("done");b.innerHTML=C+(lab?"<span>"+W+"</span>":"");L.textContent=W;
clearTimeout(b.t);b.t=setTimeout(()=>{b.classList.remove("done");b.innerHTML=o;L.textContent=""},1600)})});`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Zimbra MCP</title><meta name="description" content="${esc(h.description)}"><style>${HOME_STYLE}</style></head>
<body><main>
<h1>Zimbra MCP</h1>
<p class="lede">${h.lede}</p>

<div class="airmail"><div class="url">
<span class="label" id="url-label">${h.urlLabel}</span>
<div class="row"><code id="url" aria-labelledby="url-label">${esc(mcp)}</code>
<button class="copy" type="button" data-copy="url">${COPY_ICON}<span>${h.copy}</span></button></div>
</div></div>

<h2>${h.inApp}</h2>
<dl><dt>Claude</dt><dd>${esc(h.claude)}</dd><dt>ChatGPT</dt><dd>${esc(h.chatgpt)}</dd><dt>Gemini</dt><dd>${esc(h.gemini)}</dd></dl>

<h2>${h.inTerminal}</h2>
<div class="cmds">
${cmdRows}
</div>
<p class="note">${h.terminalNote}</p>

<h2>${h.byAgent}</h2>
<p>${h.byAgentNote}</p>
<div class="prompt"><pre id="prompt">${esc(h.prompt(mcp, repo))}</pre>
<button class="copy" type="button" data-copy="prompt">${COPY_ICON}<span>${h.copyPrompt}</span></button></div>

<h2>${h.then}</h2>
<p>${esc(h.thenText)}</p>

<h2>${h.data}</h2>
<p>${esc(h.dataText)}</p>
<p>${esc(h.limits)}</p>

<footer><p>${h.foot(repo)}</p></footer>
</main>
<div class="sr-only" role="status" aria-live="polite" id="live"></div>
<script nonce="${nonce}">${script}</script>
${ANALYTICS_SRC ? `<script nonce="${nonce}" defer src="${ANALYTICS_SRC}"></script>` : ""}
</body></html>`;
}

export const homeHeaders = (nonce) => ({
  "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:;${ANALYTICS_SRC ? " connect-src 'self';" : ""} base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
});
