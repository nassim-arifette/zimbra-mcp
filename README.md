# Zimbra MCP

MCP server for Zimbra. Connect your Zimbra mailbox to Claude, ChatGPT, Gemini, Codex and other agents.

**Connector URL:** `https://zimbra-mcp-six.vercel.app/mcp`

Add it to your app and sign in with your Zimbra email and password. Steps for each app are below, and on the [website](https://zimbra-mcp-six.vercel.app) with copy buttons.

## Connect it

Every app opens the same sign-in page: enter your Zimbra email and password, then click *Allow access*.

### Claude (web, desktop app, phone)

1. Go to Customize → *Connectors* ([claude.ai/customize/connectors](https://claude.ai/customize/connectors)).
2. Click *+ Add* → *Add custom connector*.
3. Paste the URL and click *Continue*.
4. Keep the suggested name (or call it Zimbra) and leave the sign-in method on OAuth. Click *Add*.
5. Click *Connect* and sign in on the Zimbra page.
6. In a chat, click *+* (bottom left) → *Connectors* and turn Zimbra on.

The Free plan allows one custom connector. Once added, it also works in the desktop app, the phone app and Claude Code. On a paid plan you can also start from a terminal with `claude mcp add --web zimbra https://zimbra-mcp-six.vercel.app/mcp`.

### ChatGPT

1. Go to *Plugins* ([chatgpt.com/plugins](https://chatgpt.com/plugins)).
2. Click *+* → *Add custom MCP server*.
3. Name it Zimbra and paste the URL under *Connection*. For authentication, choose OAuth. If it asks, pick automatic registration; you don't need a client ID or secret.
4. Read the warning, tick *I understand and want to continue*, then click *Create as a plugin* and install it.
5. In a new chat, type `@`, pick Zimbra, ask something like "list my mail folders", and sign in when it asks.

OpenAI only lists this for Business, Enterprise and Edu plans, on the web. If you don't see *Add custom MCP server*, your plan doesn't include it, and in a Business workspace you may need an admin to add it. Mention `@Zimbra` again in any later message that needs fresh email data.

### Gemini (web and phone)

1. On [gemini.google.com](https://gemini.google.com), click Settings (bottom left) → *Connected Apps*.
2. Under *Custom apps*, click *Add a custom app*.
3. Paste the URL. Leave *Advanced features* alone, since the server registers itself. Click *Next*.
4. Sign in on the Zimbra page.
5. In a chat, type `@` and pick the app. It then works in the phone app too.

Google only offers custom apps to people 18 or older in the US who use a personal Google account, with Gemini in English and History turned on. Elsewhere, use the `agy` command below.

### Coding agents

| Agent | Command | Then |
|---|---|---|
| Claude Code | `claude mcp add --transport http zimbra https://zimbra-mcp-six.vercel.app/mcp` | `/mcp` and pick *Authenticate* |
| Codex | `codex mcp add zimbra --url https://zimbra-mcp-six.vercel.app/mcp` | `codex mcp login zimbra` |
| Gemini | `agy mcp add zimbra https://zimbra-mcp-six.vercel.app/mcp` | `/mcp`, pick zimbra, *Authenticate*, then paste the code the browser shows |
### Or let your agent set it up

Paste this into Claude Code, Codex, Gemini or Cursor:

```text
Install the Zimbra MCP connector for me.

It's a remote MCP server (Streamable HTTP, OAuth sign-in): https://zimbra-mcp-six.vercel.app/mcp

1. Add it to your MCP configuration under the name "zimbra". Use your own "mcp add" command if you have one, otherwise edit your MCP config file.
2. Start the OAuth sign-in. A page will open in my browser and I'll sign in there with my Zimbra email and password. Never ask me for my password.
3. Once I'm signed in, check that it works by listing my mail folders (names and message counts only).

Setup notes for each app: https://github.com/nassim-arifette/zimbra-mcp#readme
```

## What you can ask

- "Summarize my unread emails from this week."
- "What's on my calendar tomorrow?"
- "Find the email from the registrar about exam dates and draft a reply."
- "Forward the last invoice to accounting@example.com."
- "Tag everything from my thesis advisor with 'thesis'."

The assistant is told to show you each email and wait for your OK before sending it. Keep your app's tool approval turned on for sending anyway: an email you receive can contain text written to trick an AI, and you want to see what goes out.

## Will it work with my school or company?

Probably, if your school runs Zimbra with an ordinary email-and-password login. The sign-in page finds your server from your email address, including student addresses (`@etu.…`) and schools on RENATER PARTAGE. If it can't find it, open *Zimbra server* and type your webmail address, like `webmail.your-school.edu`.

It won't work in two cases:

- Your login goes through a single sign-on page (CAS, Shibboleth, SAML) that also guards the Zimbra API. ENS Lyon is set up like this, for example.
- Your account has Zimbra's two-factor authentication turned on.

Sign-in is tested with École polytechnique. Server detection finds about 70 French universities and schools, plus the Zimbra schools we tried in Algeria, Brazil, Bulgaria, Cuba, Germany, India, Italy, Poland, Portugal and Senegal (`node test/discover.js` checks a sample). If it fails for yours, open an issue and tell me which server. Addresses the auto-detection misses can go in [`src/discover.js`](src/discover.js).

## Is my password safe?

The server has no database and keeps nothing. When you sign in, it checks your password directly with your Zimbra server. Then it hands your AI app two tokens, encrypted with a key only the server knows:

- a short-lived one with your Zimbra session, valid for one hour;
- a long-lived one (90 days) that holds an encrypted copy of your password, so the session can be renewed without asking you again.

Your AI app keeps these, not the server. If you change your Zimbra password, the long-lived token stops working at its next renewal and you sign in again. Your emails are fetched when you ask for something and go to the AI app you're using, the same as with any other connector.

Attachment download links are encrypted the same way. Each one opens a single file and expires after an hour, so don't share them.

The home page counts visits with Vercel Web Analytics, which sets no cookies. The sign-in page and the connector don't load it.

If you'd rather not trust my copy of the server, [host your own](#host-your-own-copy). It's free on Vercel's hobby plan and takes about five minutes.

## What the assistant can do

| Tool | What it does |
|---|---|
| `zimbra_search_messages` | Search with Zimbra's syntax: `in:inbox is:unread`, `from:alice subject:exam`, `after:12/01/2026 has:attachment` |
| `zimbra_search_threads` | The same, grouped by conversation |
| `zimbra_get_message`, `zimbra_get_thread` | Read one email or a whole conversation |
| `zimbra_download_attachment` | Get an attachment: a download link for you (a saved file when run locally), and for the assistant the text of PDFs, Word, Excel, PowerPoint, LibreOffice and text files |
| `zimbra_send_message` | Write and send a new email, with attachments |
| `zimbra_reply`, `zimbra_forward` | Reply, reply all, or forward with the original attachments, either sent directly or saved as a draft |
| `zimbra_list_drafts`, `zimbra_save_draft`, `zimbra_send_draft`, `zimbra_delete_draft` | Work with drafts |
| `zimbra_update_messages` | Mark read or unread, flag, move, trash or restore, spam, tag, for single emails or whole conversations |
| `zimbra_list_tags`, `zimbra_manage_tags` | Tags, Zimbra's version of Gmail labels |
| `zimbra_list_folders`, `zimbra_create_folder` | Folders and unread counts |
| `zimbra_list_events` | Calendar events between two dates |
| `zimbra_find_contacts` | Look someone up in your contacts or your organization's directory |

Dates come back in the time zone set in your Zimbra preferences.

## Host your own copy

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fnassim-arifette%2Fzimbra-mcp&env=SERVER_SECRET&envDescription=Random%20string%20(at%20least%2032%20characters)%20used%20to%20encrypt%20tokens&project-name=zimbra-mcp)

The button asks for one setting, `SERVER_SECRET`: any random string of 32 characters or more (`openssl rand -base64 48` makes one). Your connector URL is then `https://<your-project>.vercel.app/mcp`.

Other settings, all optional:

| Variable | Use it to |
|---|---|
| `ZIMBRA_URL` | Lock your copy to one server, e.g. your organization's. The server field disappears from the sign-in page. |
| `ALLOWED_ZIMBRA_HOSTS` | Allow only some servers (comma-separated host names) |
| `ALLOWED_USERS` | Allow only some people (comma-separated emails, or `@domain`) |
| `PUBLIC_URL` | Set the public address if it differs from the one requests arrive on |

Changing `SERVER_SECRET` signs everyone out at once.

You can also skip Vercel and run `SERVER_SECRET=... node bin/serve.js 8787` on any machine with Node 22.19 or newer, behind HTTPS.

## Run it locally instead

If you only use desktop or terminal agents on your own computer, you don't need a server at all:

```bash
git clone https://github.com/nassim-arifette/zimbra-mcp
cd zimbra-mcp
npm install
npm run setup
```

On Windows PowerShell, run `node bin/setup.js` instead of `npm run setup` if scripts are blocked.

Setup asks for your email, finds your server and checks your password. It saves your details in `~/.zimbra-mcp/config.json`, with the password encrypted by Windows on Windows. Then it adds the connector to Claude Code, Claude Desktop, Codex and Gemini, whichever you have installed, after backing up each config file.

- `npm run register` adds it to your apps again, for example after you move the folder.
- `npm run unregister` removes it from all of them.
- Environment variables work too: `ZIMBRA_USER`, `ZIMBRA_PASSWORD`, `ZIMBRA_URL` (optional), and `ZIMBRA_READ_ONLY=1` to turn off sending and every other change.

## For developers

```bash
npm test                   # starts the local server, lists tools, lists folders
node test/full.js          # runs every tool on your mailbox; only touches drafts and tags it creates
node test/remote.js [url]  # sign-in flow, token refresh, SSRF checks and tool calls over HTTP
node test/discover.js      # server detection for a few real schools
node test/documents.js     # text from PDF, Word, Excel, PowerPoint and LibreOffice files (offline)
```

Without a URL, `test/remote.js` starts a server on your machine. The tests use the account saved by `npm run setup`.

The code is small:

- `src/tools.js`: the tools
- `src/zimbra.js`: talks to Zimbra
- `src/remote.js`: the hosted server and its OAuth sign-in
- `src/pages.js`: the website and sign-in page
- `src/server.js`: the local server
- `src/discover.js`: finds a Zimbra server from an email address
- `src/net.js`: keeps the hosted server from reaching private networks when users type a server address

## License

MIT
