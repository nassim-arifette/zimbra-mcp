# Zimbra MCP

Use your **Zimbra** mailbox (universities, schools, companies…) from **Claude, ChatGPT, Gemini, Codex** and any [MCP](https://modelcontextprotocol.io) client — like the built-in Gmail connector, but for Zimbra.

*🇫🇷 Version française plus bas : [En français](#en-français).*

- 🔌 **Hosted connector**: `https://zimbra-mcp-six.vercel.app/mcp`. Add it, click *Connect*, then log in with your Zimbra email and password. That's it.
- 🔎 **Works with any Zimbra server**: it finds your server from your email address, or you type your webmail address.
- 🔐 **Nothing is stored server-side**: stateless OAuth 2.1, and your password stays encrypted inside the token held by your AI app.
- 🧰 **19 tools**: search, threads, read, attachments, reply/forward, drafts, tags (labels), folders, calendar, directory.
- 💻 Also runs **locally** (stdio) for Claude Code, Claude Desktop, Codex, Antigravity and Gemini CLI.

## Add the connector

| App | How |
|---|---|
| **Claude** (web, desktop, mobile) | Settings → Connectors → *Add custom connector* → paste `https://zimbra-mcp-six.vercel.app/mcp` → *Connect* |
| **ChatGPT** | Settings → Apps & Connectors → Advanced → enable *Developer mode* → *Create* → paste the URL, authentication *OAuth* |
| **Gemini CLI** | `gemini mcp add --transport http zimbra https://zimbra-mcp-six.vercel.app/mcp`, then `/mcp auth zimbra` |
| **Codex** | `codex mcp add zimbra --url https://zimbra-mcp-six.vercel.app/mcp`, then `codex mcp login zimbra` |
| **Claude Code** | `claude mcp add --transport http zimbra https://zimbra-mcp-six.vercel.app/mcp`, then `/mcp` → authenticate |

A login page opens. Enter your email and Zimbra password. If your server isn't detected automatically, open *Zimbra server* and enter your webmail address (e.g. `webmail.my-school.edu`).

Then ask things like *"Summarize my unread emails from this week"*, *"What's on my calendar tomorrow?"* or *"Draft a reply to the last email from the registrar"*.

## Compatibility

Works with Zimbra servers (8.x, 9.x, 10.x) that allow **password login** through the standard API, which is what the Zimbra web client and mobile apps use.

It does **not** work (yet):
- with servers where login only goes through an SSO page (CAS, Shibboleth, SAML…) that also protects the API;
- with accounts that have Zimbra **two-factor authentication** enabled.

Tested with École polytechnique (`webmail.polytechnique.fr`). Server auto-detection uses a few presets ([`src/discover.js`](src/discover.js)), then tries `webmail.`, `zimbra.`, `mail.`… on your email domain and its MX domain. PRs adding presets are welcome.

## Tools

| Tool | Gmail equivalent | What it does |
|---|---|---|
| `zimbra_search_messages` | search | Zimbra query syntax: `in:inbox is:unread`, `from:alice subject:exam`, `after:12/01/2026 has:attachment` |
| `zimbra_search_threads` | search_threads | Same, grouped by conversation |
| `zimbra_get_message` / `zimbra_get_thread` | get_message / get_thread | Read an email or a whole conversation |
| `zimbra_download_attachment` | download_attachment | Text, images and files (PDF, Office…) |
| `zimbra_send_message` | send_message | New email, with attachments |
| `zimbra_reply` | reply | Reply / reply-all, quoted, optionally as a draft |
| `zimbra_forward` | forward | Forward with original attachments |
| `zimbra_list_drafts` / `zimbra_save_draft` / `zimbra_send_draft` / `zimbra_delete_draft` | drafts | Manage drafts |
| `zimbra_update_messages` | labels / trash / spam | Read/unread, flag, move, trash/untrash, spam, tag/untag — per message or thread |
| `zimbra_list_tags` / `zimbra_manage_tags` | labels | Tags (Zimbra's labels): create, rename, color, delete |
| `zimbra_list_folders` / `zimbra_create_folder` | — | Folders with unread counts |
| `zimbra_list_events` | (Calendar) | Calendar events in a date range |
| `zimbra_find_contacts` | — | Personal contacts + organization directory (GAL) |

Sending tools tell the model to show you the email and get your confirmation first. Keep your client's manual approval on for them: emails can contain prompt injections.

## Security & privacy

- **Stateless server, no database.** The client IDs, authorization codes and tokens it issues are AES-256-GCM blobs encrypted with the server's `SERVER_SECRET`. Rotating that secret revokes every connection at once.
- **Your password is never stored on the server.** You type it on the connector's own login page, and it is checked directly with your Zimbra server. Only an encrypted copy travels inside the refresh token (valid 90 days) kept by your AI app, so the session can be renewed. Changing your Zimbra password invalidates it.
- **Email content** is fetched on demand and passed to the AI app you use, like any other connector.
- **SSRF protection.** Since users choose the server, the hosted instance only connects to public IPs, over HTTPS, on port 443. The check runs at DNS resolution time, so it also covers redirects and DNS rebinding.
- Don't want to trust someone else's instance? **Self-host it** in one click (below).

## Self-host on Vercel

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fnassim-arifette%2Fzimbra-mcp&env=SERVER_SECRET&envDescription=Random%20string%20(at%20least%2032%20characters)%20used%20to%20encrypt%20tokens&project-name=zimbra-mcp)

Or with the CLI: `vercel link`, `vercel env add SERVER_SECRET production`, then `vercel deploy --prod`. Your connector URL is `https://<your-project>.vercel.app/mcp`.

| Env var | |
|---|---|
| `SERVER_SECRET` | **Required.** ≥ 32 random characters, e.g. `openssl rand -base64 48` |
| `ZIMBRA_URL` | Lock the instance to one server (e.g. your organization's); hides the server field |
| `ALLOWED_ZIMBRA_HOSTS` | Comma-separated host names users may connect to |
| `ALLOWED_USERS` | Comma-separated emails or `@domain`s allowed to log in |
| `PUBLIC_URL` | Public base URL if it differs from the request host |

Run it anywhere else with `SERVER_SECRET=... node bin/serve.js 8787` (Node ≥ 22.19, behind HTTPS).

## Local mode (stdio)

For desktop/CLI agents on your own machine, no hosting needed:

```bash
git clone https://github.com/nassim-arifette/zimbra-mcp && cd zimbra-mcp
npm install
npm run setup        # Windows PowerShell: node bin/setup.js
```

`setup` asks for your email, detects your server, checks your password, and saves it in `~/.zimbra-mcp/config.json`. On Windows the password is encrypted with DPAPI. It then registers the server in **Claude Code**, **Claude Desktop**, **Codex** (`~/.codex/config.toml`) and **Antigravity** (`~/.gemini/config/mcp_config.json`), backing up each file first.

- `npm run register` / `npm run unregister`: (re)register in, or remove from, all clients
- Env vars instead of setup: `ZIMBRA_USER`, `ZIMBRA_PASSWORD`, `ZIMBRA_URL` (optional), `ZIMBRA_READ_ONLY=1` (disables every write tool), `ZIMBRA_DOWNLOAD_DIR`

Manual config: command `node`, args `["/path/to/zimbra-mcp/src/server.js"]`.

## Development

```bash
npm test                   # stdio: lists tools, calls zimbra_list_folders
node test/full.js          # stdio: every tool against your mailbox (only touches drafts/tags it creates)
node test/remote.js [url]  # HTTP: OAuth flow (DCR, PKCE, refresh), SSRF guards, MCP calls; local server if no url
```

Code: `src/tools.js` (tool definitions), `src/zimbra.js` (Zimbra SOAP/REST client), `src/remote.js` (HTTP + OAuth server), `src/server.js` (stdio), `src/discover.js` (server discovery), `src/net.js` (SSRF-safe fetch).

---

## En français

Connectez votre messagerie **Zimbra** (Polytechnique, universités, écoles, entreprises…) à **Claude, ChatGPT, Gemini, Codex**, comme le connecteur Gmail.

**URL du connecteur : `https://zimbra-mcp-six.vercel.app/mcp`**

1. **Claude** : Paramètres → Connecteurs → *Ajouter un connecteur personnalisé* → collez l'URL → *Connecter*. Le connecteur est ensuite disponible sur le web, sur l'application de bureau et sur mobile.
2. **ChatGPT** : Paramètres → Applications et connecteurs → Avancé → *Mode développeur* → *Créer* → collez l'URL (authentification OAuth).
3. **Gemini CLI / Codex / Claude Code** : voir le tableau en haut de page.

Une page de connexion s'ouvre : entrez votre adresse et votre mot de passe Zimbra. Le serveur est détecté automatiquement ; sinon, indiquez l'adresse de votre webmail dans *Serveur Zimbra*.

Votre mot de passe n'est **jamais stocké** sur le serveur : il est vérifié directement auprès de votre serveur Zimbra, et seule une copie chiffrée voyage dans le jeton conservé par l'application IA. Le connecteur ne fonctionne pas avec les serveurs accessibles uniquement par SSO (CAS…) ni avec la double authentification. Vous pouvez aussi **héberger votre propre instance** (bouton *Deploy with Vercel*) ou l'utiliser **en local** (`npm run setup`).

## License

MIT
