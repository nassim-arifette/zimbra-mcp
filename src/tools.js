// Tool definitions shared by the local (stdio) and remote (HTTP/OAuth) servers.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readAtMost } from "./zimbra.js";

// ---------- helpers ----------
const asArray = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const iso = (ms) => (ms ? new Date(Number(ms)).toISOString() : undefined);
const formatters = new Map();
/** Human-readable time in the mailbox's time zone, e.g. "Mon, 14 Dec 2026, 15:04 CET". */
function localTime(ms, tz = "UTC") {
  if (!ms) return undefined;
  let f = formatters.get(tz);
  if (!f) {
    const opts = { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" };
    try {
      f = new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: tz });
    } catch {
      f = new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: "UTC" });
    }
    formatters.set(tz, f);
  }
  return f.format(new Date(Number(ms)));
}

const ADDR_TYPES = { f: "from", t: "to", c: "cc", b: "bcc", r: "reply_to", s: "sender" };
function addresses(e) {
  const out = {};
  for (const a of asArray(e)) {
    const k = ADDR_TYPES[a.t];
    if (!k) continue;
    const s = a.p ? `${a.p} <${a.a}>` : a.a;
    (out[k] ??= []).push(s);
  }
  return out;
}

const FLAGS = { u: "unread", f: "flagged", a: "has_attachment", r: "replied", w: "forwarded", s: "sent", d: "draft", "!": "urgent" };
const flags = (f = "") => [...f].map((c) => FLAGS[c]).filter(Boolean);

function htmlToText(html) {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h[1-6]|li|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------- attachments ----------
// Files are never put in tool results whole: a 5 MB PDF is ~7 million characters of base64, enough
// to fill a chat. The assistant gets the text of text files and PDFs, a page at a time; the user gets
// a download link (remote server) or the saved file (local server).
const TEXT_TYPES = /^text\/|json|xml|csv|calendar|javascript|yaml|markdown/i;
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;
const READ_LIMIT = 25_000_000; // bytes the remote server reads to get a file's text
const IMAGE_LIMIT = 3_000_000;

function decodeText(data, contentType = "") {
  const charset = /charset="?([\w.:-]+)/i.exec(contentType)?.[1] ?? "utf-8";
  let s;
  try {
    s = new TextDecoder(charset).decode(data);
  } catch {
    s = new TextDecoder().decode(data);
  }
  return /^text\/html/i.test(contentType) ? htmlToText(s) : s;
}

async function pdfText(data) {
  const { getDocumentProxy, extractText } = await import("unpdf"); // loaded only for PDFs
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(data)), { mergePages: false });
  if (!text.some((t) => t.trim())) return "";
  return text.map((t, i) => `[Page ${i + 1}]\n${t.trim()}`).join("\n\n");
}

function walkParts(mp, cb) {
  for (const p of asArray(mp)) {
    cb(p);
    if (p.mp) walkParts(p.mp, cb);
  }
}

function extractBody(m, wantHtml) {
  const bodies = [];
  const attachments = [];
  walkParts(m.mp, (p) => {
    if (p.body && p.content != null) bodies.push(p);
    else if ((p.cd === "attachment" || p.filename || p.ci) && !String(p.ct).startsWith("multipart/")) {
      attachments.push({ part: p.part, filename: p.filename, content_type: p.ct, size: p.s, inline: p.cd === "inline" || undefined });
    }
  });
  let body = bodies
    .map((p) => (p.ct === "text/html" && !wantHtml ? htmlToText(String(p.content)) : String(p.content)))
    .join("\n\n");
  return { body, attachments };
}

function summarizeMsg(m, tz) {
  return {
    id: m.id,
    conversation_id: m.cid,
    date: iso(m.d),
    date_local: localTime(m.d, tz),
    subject: m.su ?? "",
    ...addresses(m.e),
    snippet: m.fr,
    flags: flags(m.f),
    tags: m.tn ? m.tn.split(",") : undefined,
    folder_id: m.l,
    size: m.s,
  };
}

function fullMsg(m, { maxChars, html, tz }) {
  const { body, attachments } = extractBody(m, html);
  const truncated = body.length > maxChars;
  return {
    ...summarizeMsg(m, tz),
    message_id_header: m.mid,
    body: truncated ? body.slice(0, maxChars) + `\n\n[… truncated, ${body.length} chars total]` : body,
    attachments,
  };
}

const ok = (data) => ({ content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: `Error: ${e.message ?? e}` }] });
const tool = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (e) {
    return fail(e);
  }
};

function flattenFolders(f, out = []) {
  for (const x of asArray(f)) {
    if (x.id !== "1" && x.id !== "11") {
      out.push({ id: x.id, path: x.absFolderPath, name: x.name, view: x.view ?? "message", total: x.n ?? 0, unread: x.u ?? 0 });
    }
    flattenFolders(x.folder, out);
    flattenFolders(x.link, out);
  }
  return out;
}

async function resolveFolderId(zc, folder) {
  if (/^\d+$/.test(folder)) return folder;
  const p = folder.startsWith("/") ? folder : `/${folder}`;
  const r = await zc().call("GetFolderRequest", { folder: { path: p } });
  const f = asArray(r.folder)[0];
  if (!f) throw new Error(`Folder not found: ${folder}`);
  return f.id;
}

function parseAddr(s, t) {
  const m = String(s).match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  return m ? { t, a: m[2].trim(), p: m[1].trim() || undefined } : { t, a: String(s).trim() };
}

const fmtAddr = (a) => (a.p ? `${a.p} <${a.a}>` : a.a);

async function getMsg(zc, id) {
  const m = asArray((await zc().call("GetMsgRequest", { m: { id, html: 0, needExp: 1 } })).m)[0];
  if (!m) throw new Error(`Message ${id} not found`);
  return m;
}

function quoteOriginal(orig, tz) {
  const { body } = extractBody(orig, false);
  const from = asArray(orig.e).find((a) => a.t === "f");
  const head = `On ${localTime(orig.d, tz)}, ${from ? fmtAddr(from) : "?"} wrote:`;
  return `\n\n${head}\n${body.split("\n").map((l) => "> " + l).join("\n")}`;
}

function forwardBlock(orig, tz) {
  const { body } = extractBody(orig, false);
  const a = addresses(orig.e);
  return (
    "\n\n---------- Forwarded message ----------\n" +
    `From: ${(a.from ?? []).join(", ")}\nDate: ${localTime(orig.d, tz)}\nSubject: ${orig.su ?? ""}\n` +
    `To: ${(a.to ?? []).join(", ")}\n` + (a.cc ? `Cc: ${a.cc.join(", ")}\n` : "") + "\n" + body
  );
}

const escapeHtml = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Build the "m" element of SendMsgRequest / SaveDraftRequest.
 * extra = { origid, rt: "r"|"w", irt, appendText, forwardParts: [{mid, part}] }
 */
async function buildMessage(zc, { to, cc, bcc, subject, body, html, attachments }, extra = {}) {
  const m = {
    e: [
      ...asArray(to).map((a) => parseAddr(a, "t")),
      ...asArray(cc).map((a) => parseAddr(a, "c")),
      ...asArray(bcc).map((a) => parseAddr(a, "b")),
    ],
    su: { _content: subject ?? "" },
  };
  if (extra.origid) {
    m.origid = extra.origid;
    m.rt = extra.rt;
  }
  if (extra.irt) m.irt = { _content: extra.irt };
  let text = body ?? "";
  const tail = extra.appendText ?? "";
  if (html) {
    const htmlBody = text + (tail ? `<br><pre style="white-space:pre-wrap">${escapeHtml(tail)}</pre>` : "");
    m.mp = [
      {
        ct: "multipart/alternative",
        mp: [
          { ct: "text/plain", content: { _content: htmlToText(text) + tail } },
          { ct: "text/html", content: { _content: htmlBody } },
        ],
      },
    ];
  } else m.mp = [{ ct: "text/plain", content: { _content: text + tail } }];

  const attach = {};
  if (attachments?.length) {
    const aids = [];
    for (const f of attachments) {
      if (typeof f === "string") aids.push(await zc().uploadFile(f));
      else aids.push(await zc().uploadBuffer(f.filename, Buffer.from(f.content_base64, "base64"), f.content_type));
    }
    attach.aid = aids.join(",");
  }
  if (extra.forwardParts?.length) attach.mp = extra.forwardParts;
  if (Object.keys(attach).length) m.attach = attach;
  return m;
}

/** Recipients for a reply / reply-all, excluding the user's own address. */
function replyRecipients(orig, self, replyAll) {
  const e = asArray(orig.e);
  const me = (self ?? "").toLowerCase();
  const notMe = (a) => a.a.toLowerCase() !== me;
  const from = e.filter((a) => a.t === "r").length ? e.filter((a) => a.t === "r") : e.filter((a) => a.t === "f");
  // replying to our own sent message: reply to its original recipients
  let to = from.filter(notMe);
  if (!to.length) to = e.filter((a) => a.t === "t");
  let cc = [];
  if (replyAll) {
    const seen = new Set(to.map((a) => a.a.toLowerCase()));
    cc = e.filter((a) => (a.t === "t" || a.t === "c") && notMe(a) && !seen.has(a.a.toLowerCase()) && seen.add(a.a.toLowerCase()));
  }
  return { to: to.map(fmtAddr), cc: cc.map(fmtAddr) };
}

const prefixed = (prefix, su = "") => (new RegExp(`^${prefix}\\s*:`, "i").test(su) ? su : `${prefix}: ${su}`);

// ---------- server ----------
/**
 * @param {object} cfg
 * @param {() => import("./zimbra.js").ZimbraClient} cfg.getClient
 * @param {string} [cfg.user]
 * @param {string} cfg.url
 * @param {boolean} [cfg.readOnly]
 * @param {boolean} [cfg.remote]  remote mode: no local filesystem (attachments come as download links)
 * @param {(messageId: string, part: string, filename: string) => {url: string, minutes: number}} [cfg.downloadUrl]
 *   remote mode: makes the download link for an attachment
 * @param {string} [cfg.downloadDir]
 */
export function createZimbraServer(cfg) {
const zc = cfg.getClient;
// Dates are shown in the mailbox's own time zone (Zimbra preference), fetched once.
let tzCache = cfg.timeZone;
async function timeZone() {
  if (tzCache) return tzCache;
  try {
    const r = await zc().call("GetPrefsRequest", { pref: [{ name: "zimbraPrefTimeZoneId" }] }, "urn:zimbraAccount");
    const tz = r?._attrs?.zimbraPrefTimeZoneId;
    if (!tz) return "UTC";
    new Intl.DateTimeFormat("en", { timeZone: tz }); // throws on an unknown zone
    return (tzCache = tz);
  } catch {
    return "UTC";
  }
}
const server = new McpServer(
  { name: "zimbra-mcp", version: "1.1.0" },
  {
    instructions:
      `Access to the user's Zimbra mailbox (${cfg.user ?? "not configured"} on ${cfg.url}). ` +
      "Use zimbra_search_messages with Zimbra search syntax (e.g. 'in:inbox is:unread', 'from:alice subject:stage', " +
      "'after:12/01/2026 has:attachment', 'in:sent to:bob'). Dates in queries are MM/DD/YYYY. " +
      "Read a message with zimbra_get_message. date_local fields are in the mailbox's time zone. " +
      "Always confirm with the user before sending email." +
      (cfg.readOnly ? " The server is in READ-ONLY mode: sending and modifying are disabled." : ""),
  },
);

const RO = { readOnlyHint: true, openWorldHint: true };

server.registerTool(
  "zimbra_search_messages",
  {
    title: "Search emails",
    description:
      "Search the mailbox with Zimbra query syntax. Returns message summaries (id, date, from, to, subject, snippet, flags). " +
      "Examples: 'in:inbox', 'is:unread', 'from:prof@polytechnique.edu', 'subject:\"exam\"', 'after:11/30/2026', 'has:attachment', 'in:sent'.",
    inputSchema: {
      query: z.string().default("in:inbox").describe("Zimbra search query"),
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).default(0).describe("For pagination"),
      sort: z.enum(["dateDesc", "dateAsc"]).default("dateDesc"),
    },
    annotations: RO,
  },
  tool(async ({ query, limit, offset, sort }) => {
    const r = await zc().call("SearchRequest", { query, types: "message", limit, offset, sortBy: sort });
    const tz = await timeZone();
    return ok({ query, offset, more: !!r.more, messages: asArray(r.m).map((m) => summarizeMsg(m, tz)) });
  }),
);

server.registerTool(
  "zimbra_get_message",
  {
    title: "Read an email",
    description: "Get a full message by id: headers, body (as text by default) and attachment list.",
    inputSchema: {
      id: z.string().describe("Message id from search results"),
      html: z.boolean().default(false).describe("Return the raw HTML body instead of text"),
      max_chars: z.number().int().min(500).max(200000).default(30000),
      mark_read: z.boolean().default(false).describe("Mark the message as read"),
    },
    annotations: RO,
  },
  tool(async ({ id, html, max_chars, mark_read }) => {
    const r = await zc().call("GetMsgRequest", { m: { id, html: html ? 1 : 0, read: mark_read ? 1 : 0, needExp: 1 } });
    const m = asArray(r.m)[0];
    if (!m) throw new Error(`Message ${id} not found`);
    return ok(fullMsg(m, { maxChars: max_chars, html, tz: await timeZone() }));
  }),
);

server.registerTool(
  "zimbra_get_thread",
  {
    title: "Read a conversation",
    description: "Get all messages of a conversation (thread) by conversation_id, oldest first.",
    inputSchema: {
      conversation_id: z.string(),
      max_chars_per_message: z.number().int().min(200).max(100000).default(8000),
    },
    annotations: RO,
  },
  tool(async ({ conversation_id, max_chars_per_message }) => {
    const r = await zc().call("GetConvRequest", { c: { id: conversation_id, fetch: "all", html: 0, needExp: 1 } });
    const c = asArray(r.c)[0];
    if (!c) throw new Error(`Conversation ${conversation_id} not found`);
    const tz = await timeZone();
    const msgs = asArray(c.m)
      .map((m) => fullMsg(m, { maxChars: max_chars_per_message, html: false, tz }))
      .sort((a, b) => (a.date < b.date ? -1 : 1));
    return ok({ conversation_id, subject: c.su, messages: msgs });
  }),
);

server.registerTool(
  "zimbra_list_folders",
  {
    title: "List folders",
    description: "List mail folders with total and unread counts (and calendars/contacts if include_all).",
    inputSchema: { include_all: z.boolean().default(false).describe("Include calendar, contacts, tasks, briefcase folders") },
    annotations: RO,
  },
  tool(async ({ include_all }) => {
    const r = await zc().call("GetFolderRequest", {});
    let folders = flattenFolders(r.folder);
    if (!include_all) folders = folders.filter((f) => f.view === "message" || f.view === "conversation");
    return ok(folders);
  }),
);

server.registerTool(
  "zimbra_download_attachment",
  {
    title: "Get an attachment",
    description:
      (cfg.remote
        ? "Get an attachment (message id + part number from zimbra_get_message). Returns download_url, a link that downloads " +
          "the file, valid for about an hour: give it to the user as a markdown link when they want the file. "
        : "Save an attachment (message id + part number from zimbra_get_message) to a local file and return its path. ") +
      "For text files and PDFs it also returns the text, max_chars at a time (next_offset tells where to continue). " +
      "The file itself is not returned; set view_image=true only when you need to look at a picture.",
    inputSchema: {
      message_id: z.string(),
      part: z.string().describe("MIME part number, e.g. '2' or '2.1'"),
      max_chars: z.number().int().min(0).max(200000).default(20000).describe("How much text to return for text files and PDFs (0 = none)"),
      offset: z.number().int().min(0).default(0).describe("Where to start in the text, to read a long file in pieces"),
      view_image: z.boolean().default(false).describe("Also return the image itself (PNG, JPEG, GIF or WebP up to 3 MB)"),
    },
    annotations: { readOnlyHint: !!cfg.remote, destructiveHint: false, openWorldHint: true },
  },
  tool(async ({ message_id, part, max_chars, offset, view_image }) => {
    const p = await zc().openPart(message_id, part);
    const ct = (p.contentType ?? "application/octet-stream").split(";")[0].trim().toLowerCase();
    const isPdf = ct === "application/pdf" || /\.pdf$/i.test(p.filename);
    const wantText = max_chars > 0 && (isPdf || TEXT_TYPES.test(ct));
    const wantImage = view_image && IMAGE_TYPES.test(ct);
    const out = { filename: p.filename, content_type: ct, size: p.size };
    let data = null;
    if (!cfg.remote || wantText || wantImage) {
      data = await readAtMost(p.body, cfg.remote ? READ_LIMIT : Infinity);
      if (data) out.size = data.length;
    } else {
      p.body?.cancel().catch(() => {});
    }
    if (cfg.remote) {
      const link = cfg.downloadUrl(message_id, part, p.filename);
      out.download_url = link.url;
      out.link_valid_minutes = link.minutes;
    } else {
      out.file = zc().savePart(cfg.downloadDir, message_id, p.filename, data);
    }

    if (wantText && !data) out.note = "Too large to read here; the user can open it from the link.";
    else if (wantText) {
      let text = null;
      try {
        text = isPdf ? await pdfText(data) : decodeText(data, p.contentType ?? "");
      } catch (e) {
        out.note = `Could not read the text of this file: ${e.message}`;
      }
      if (text === "") out.note = isPdf ? "This PDF has no text layer (probably a scan)." : "The file is empty.";
      else if (text != null) {
        out.text = text.slice(offset, offset + max_chars);
        out.text_length = text.length;
        if (offset + max_chars < text.length) out.next_offset = offset + max_chars;
      }
    } else if (max_chars > 0 && !IMAGE_TYPES.test(ct)) {
      out.note = "Only the text of text files and PDFs can be read here.";
    }

    const content = [];
    if (wantImage && data && data.length <= IMAGE_LIMIT) content.push({ type: "image", data: data.toString("base64"), mimeType: ct });
    else if (wantImage) out.note = "Image too large to show (3 MB max).";
    content.unshift({ type: "text", text: JSON.stringify(out, null, 2) });
    return { content };
  }),
);

server.registerTool(
  "zimbra_list_events",
  {
    title: "List calendar events",
    description: "List calendar appointments (all calendars) between two dates. Defaults to the next 7 days.",
    inputSchema: {
      start: z.string().optional().describe("ISO date/time, e.g. 2026-12-14 (default: now)"),
      end: z.string().optional().describe("ISO date/time (default: start + 7 days)"),
      query: z.string().optional().describe("Optional extra Zimbra query terms, e.g. 'meeting'"),
    },
    annotations: RO,
  },
  tool(async ({ start, end, query }) => {
    const s = start ? new Date(start).getTime() : Date.now();
    const e = end ? new Date(end).getTime() : s + 7 * 86400_000;
    if (Number.isNaN(s) || Number.isNaN(e)) throw new Error("Invalid start/end date");
    const folders = flattenFolders((await zc().call("GetFolderRequest", { view: "appointment" })).folder).filter(
      (f) => f.view === "appointment",
    );
    const ids = folders.length ? folders.map((f) => f.id) : ["10"];
    let q = ids.map((id) => `inid:"${id}"`).join(" OR ");
    if (query) q = `(${q}) ${query}`;
    const r = await zc().call("SearchRequest", {
      types: "appointment",
      calExpandInstStart: s,
      calExpandInstEnd: e,
      query: q,
      limit: 500,
    });
    const tz = await timeZone();
    const events = [];
    for (const a of asArray(r.appt)) {
      for (const inst of asArray(a.inst)) {
        const st = inst.s ?? a.d;
        const dur = inst.dur ?? a.dur ?? 0;
        events.push({
          id: a.invId ?? a.id,
          title: a.name,
          location: a.loc || undefined,
          start: iso(st),
          end: iso(st + dur),
          start_local: localTime(st, tz),
          all_day: !!(inst.allDay ?? a.allDay) || undefined,
          organizer: a.or ? (a.or.d ? `${a.or.d} <${a.or.a}>` : a.or.a) : undefined,
          status: a.ptst || undefined,
          calendar: folders.find((f) => f.id === a.l)?.path,
          snippet: a.fr || undefined,
        });
      }
    }
    events.sort((x, y) => (x.start < y.start ? -1 : 1));
    return ok({ from: iso(s), to: iso(e), events });
  }),
);

server.registerTool(
  "zimbra_find_contacts",
  {
    title: "Find contacts",
    description: "Find email addresses by name in personal contacts and the organization's directory (GAL).",
    inputSchema: { name: z.string().min(2), limit: z.number().int().min(1).max(50).default(10) },
    annotations: RO,
  },
  tool(async ({ name, limit }) => {
    const r = await zc().call("AutoCompleteRequest", { name, limit, includeGal: 1 });
    return ok(asArray(r.match).slice(0, limit).map((m) => ({ email: m.email, type: m.type, display: m.display })));
  }),
);

server.registerTool(
  "zimbra_search_threads",
  {
    title: "Search conversations",
    description:
      "Search the mailbox grouped by conversation (thread), like Gmail threads. Same Zimbra query syntax as zimbra_search_messages. " +
      "Use zimbra_get_thread to read one.",
    inputSchema: {
      query: z.string().default("in:inbox"),
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).default(0),
    },
    annotations: RO,
  },
  tool(async ({ query, limit, offset }) => {
    const r = await zc().call("SearchRequest", { query, types: "conversation", limit, offset, sortBy: "dateDesc" });
    const tz = await timeZone();
    const threads = asArray(r.c).map((c) => ({
      conversation_id: c.id,
      date: iso(c.d),
      date_local: localTime(c.d, tz),
      subject: c.su ?? "",
      participants: asArray(c.e).map(fmtAddr),
      message_count: c.n,
      snippet: c.fr,
      flags: flags(c.f),
      tags: c.tn ? c.tn.split(",") : undefined,
      message_ids: asArray(c.m).map((m) => m.id),
    }));
    return ok({ query, offset, more: !!r.more, threads });
  }),
);

server.registerTool(
  "zimbra_list_tags",
  {
    title: "List tags",
    description: "List Zimbra tags (the equivalent of Gmail labels) with unread counts.",
    inputSchema: {},
    annotations: RO,
  },
  tool(async () => {
    const r = await zc().call("GetTagRequest", {});
    return ok(asArray(r.tag).map((t) => ({ id: t.id, name: t.name, color: t.color ?? t.rgb, unread: t.u ?? 0, total: t.n ?? 0 })));
  }),
);

server.registerTool(
  "zimbra_list_drafts",
  {
    title: "List drafts",
    description: "List draft messages. Read one with zimbra_get_message, change it with zimbra_save_draft (draft_id).",
    inputSchema: { limit: z.number().int().min(1).max(100).default(20) },
    annotations: RO,
  },
  tool(async ({ limit }) => {
    const r = await zc().call("SearchRequest", { query: "in:drafts", types: "message", limit, sortBy: "dateDesc" });
    const tz = await timeZone();
    return ok(asArray(r.m).map((m) => summarizeMsg(m, tz)));
  }),
);

if (!cfg.readOnly) {
  const attachmentSchema = cfg.remote
    ? z.array(z.object({ filename: z.string(), content_base64: z.string(), content_type: z.string().optional() }))
    : z.array(
        z.union([
          z.string().describe("Absolute path of a local file"),
          z.object({ filename: z.string(), content_base64: z.string(), content_type: z.string().optional() }),
        ]),
      );
  const composeSchema = {
    to: z.array(z.string()).default([]).describe('Recipients, e.g. ["Alice <alice@polytechnique.edu>"]'),
    cc: z.array(z.string()).optional(),
    bcc: z.array(z.string()).optional(),
    subject: z.string().optional(),
    body: z.string().describe("Message body (plain text unless html=true)"),
    html: z.boolean().default(false),
    attachments: attachmentSchema.optional().describe("Files to attach"),
  };
  const SEND = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
  const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
  const CONFIRM = " ALWAYS show the message to the user and get explicit confirmation before calling this.";

  const send = async (m) => {
    const r = await zc().call("SendMsgRequest", { m });
    return ok({ sent: true, id: asArray(r.m)[0]?.id });
  };
  const saveDraft = async (m, draftId) => {
    if (draftId) m.id = draftId;
    const r = await zc().call("SaveDraftRequest", { m });
    return ok({ saved: true, draft_id: asArray(r.m)[0]?.id, note: "Visible in the Drafts folder of the webmail." });
  };

  server.registerTool(
    "zimbra_send_message",
    {
      title: "Send an email",
      description: "Send a new email from the user's account." + CONFIRM,
      inputSchema: composeSchema,
      annotations: SEND,
    },
    tool(async (args) => {
      if (!args.to.length && !args.cc?.length && !args.bcc?.length) throw new Error("At least one recipient is required");
      return send(await buildMessage(zc, args));
    }),
  );

  const replySchema = {
    message_id: z.string().describe("Id of the message being answered"),
    body: z.string(),
    reply_all: z.boolean().default(false),
    html: z.boolean().default(false),
    cc: z.array(z.string()).optional().describe("Extra Cc recipients"),
    bcc: z.array(z.string()).optional(),
    include_quote: z.boolean().default(true).describe("Quote the original message below the reply"),
    attachments: attachmentSchema.optional(),
    save_as_draft: z.boolean().default(false).describe("Save as a draft instead of sending"),
  };
  server.registerTool(
    "zimbra_reply",
    {
      title: "Reply to an email",
      description: "Reply (or reply-all) to a message, in the same thread. Set save_as_draft=true to only prepare it." + CONFIRM,
      inputSchema: replySchema,
      annotations: SEND,
    },
    tool(async ({ message_id, reply_all, include_quote, save_as_draft, cc, ...rest }) => {
      const orig = await getMsg(zc, message_id);
      const rcpt = replyRecipients(orig, cfg.user, reply_all);
      const m = await buildMessage(
        zc,
        { ...rest, to: rcpt.to, cc: [...rcpt.cc, ...(cc ?? [])], subject: prefixed("Re", orig.su) },
        { origid: message_id, rt: "r", irt: orig.mid, appendText: include_quote ? quoteOriginal(orig, await timeZone()) : "" },
      );
      return save_as_draft ? saveDraft(m) : send(m);
    }),
  );

  server.registerTool(
    "zimbra_forward",
    {
      title: "Forward an email",
      description: "Forward a message (with its attachments) to new recipients. Set save_as_draft=true to only prepare it." + CONFIRM,
      inputSchema: {
        message_id: z.string(),
        to: z.array(z.string()).min(1),
        cc: z.array(z.string()).optional(),
        bcc: z.array(z.string()).optional(),
        body: z.string().default("").describe("Note added above the forwarded message"),
        include_attachments: z.boolean().default(true),
        save_as_draft: z.boolean().default(false),
      },
      annotations: SEND,
    },
    tool(async ({ message_id, include_attachments, save_as_draft, ...rest }) => {
      const orig = await getMsg(zc, message_id);
      const { attachments } = extractBody(orig, false);
      const m = await buildMessage(
        zc,
        { ...rest, subject: prefixed("Fwd", orig.su) },
        {
          origid: message_id,
          rt: "w",
          appendText: forwardBlock(orig, await timeZone()),
          forwardParts: include_attachments ? attachments.map((a) => ({ mid: message_id, part: a.part })) : [],
        },
      );
      return save_as_draft ? saveDraft(m) : send(m);
    }),
  );

  server.registerTool(
    "zimbra_save_draft",
    {
      title: "Create or update a draft",
      description: "Create a new draft, or overwrite an existing one (draft_id). Safe: nothing is sent.",
      inputSchema: { ...composeSchema, draft_id: z.string().optional().describe("Existing draft id to overwrite") },
      annotations: WRITE,
    },
    tool(async ({ draft_id, ...args }) => saveDraft(await buildMessage(zc, args), draft_id)),
  );

  server.registerTool(
    "zimbra_send_draft",
    {
      title: "Send a draft",
      description: "Send an existing draft as-is (it is removed from Drafts)." + CONFIRM,
      inputSchema: { draft_id: z.string() },
      annotations: SEND,
    },
    tool(async ({ draft_id }) => {
      const d = await getMsg(zc, draft_id);
      const { body } = extractBody(d, false);
      const a = addresses(d.e);
      const parts = extractBody(d, false).attachments.map((x) => ({ mid: draft_id, part: x.part }));
      const m = await buildMessage(
        zc,
        { to: a.to ?? [], cc: a.cc, bcc: a.bcc, subject: d.su, body },
        { forwardParts: parts, irt: d.irt },
      );
      if (d.origid) {
        m.origid = d.origid;
        m.rt = d.rt;
      }
      m.did = draft_id;
      return send(m);
    }),
  );

  server.registerTool(
    "zimbra_delete_draft",
    {
      title: "Delete a draft",
      description: "Permanently delete a draft.",
      inputSchema: { draft_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    tool(async ({ draft_id }) => {
      const d = await getMsg(zc, draft_id);
      if (!flags(d.f).includes("draft")) throw new Error(`${draft_id} is not a draft`);
      await zc().call("MsgActionRequest", { action: { id: draft_id, op: "delete" } });
      return ok({ deleted: true, draft_id });
    }),
  );

  const OPS = {
    read: "read", unread: "!read", flag: "flag", unflag: "!flag", move: "move", trash: "trash",
    untrash: "move", spam: "spam", not_spam: "!spam", tag: "tag", untag: "!tag",
  };
  server.registerTool(
    "zimbra_update_messages",
    {
      title: "Mark / move / tag / trash emails",
      description:
        "Apply an action to messages (target='messages') or whole conversations (target='threads'): read, unread, flag, unflag, " +
        "move (needs folder), trash, untrash (back to Inbox or folder), spam, not_spam, tag / untag (needs tag; like Gmail labels).",
      inputSchema: {
        ids: z.array(z.string()).min(1).describe("Message ids, or conversation ids if target='threads'"),
        target: z.enum(["messages", "threads"]).default("messages"),
        action: z.enum(Object.keys(OPS)),
        folder: z.string().optional().describe("Destination folder for move/untrash (path like 'Inbox/Projets' or id)"),
        tag: z.string().optional().describe("Tag name for tag/untag (created automatically if missing)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    tool(async ({ ids, target, action, folder, tag }) => {
      const a = { id: ids.join(","), op: OPS[action] };
      if (action === "move" || action === "untrash") {
        if (action === "move" && !folder) throw new Error("'folder' is required for move");
        a.l = await resolveFolderId(zc, folder ?? "Inbox");
      }
      if (action === "tag" || action === "untag") {
        if (!tag) throw new Error("'tag' is required for tag/untag");
        if (action === "tag") {
          const tags = asArray((await zc().call("GetTagRequest", {})).tag);
          if (!tags.some((t) => t.name.toLowerCase() === tag.toLowerCase())) {
            await zc().call("CreateTagRequest", { tag: { name: tag } });
          }
        }
        a.tn = tag;
      }
      const req = target === "threads" ? "ConvActionRequest" : "MsgActionRequest";
      const r = await zc().call(req, { action: a });
      return ok({ done: true, action, target, ids: r.action?.id });
    }),
  );

  const COLORS = ["blue", "cyan", "green", "purple", "red", "yellow", "pink", "gray", "orange"];
  server.registerTool(
    "zimbra_manage_tags",
    {
      title: "Create / rename / delete a tag",
      description: "Manage Zimbra tags (Gmail-label equivalent).",
      inputSchema: {
        action: z.enum(["create", "rename", "delete", "color"]),
        name: z.string().describe("Tag name (existing tag for rename/delete/color)"),
        new_name: z.string().optional(),
        color: z.enum(COLORS).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    tool(async ({ action, name, new_name, color }) => {
      const colorIdx = color ? COLORS.indexOf(color) + 1 : undefined;
      if (action === "create") {
        const r = await zc().call("CreateTagRequest", { tag: { name, color: colorIdx } });
        return ok({ created: true, tag: asArray(r.tag)[0]?.name });
      }
      const t = asArray((await zc().call("GetTagRequest", {})).tag).find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!t) throw new Error(`Tag not found: ${name}`);
      const a = { id: t.id, op: action };
      if (action === "rename") {
        if (!new_name) throw new Error("'new_name' is required");
        a.name = new_name;
      }
      if (action === "color") {
        if (!colorIdx) throw new Error("'color' is required");
        a.color = colorIdx;
      }
      await zc().call("TagActionRequest", { action: a });
      return ok({ done: true, action, tag: new_name ?? name });
    }),
  );

  server.registerTool(
    "zimbra_create_folder",
    {
      title: "Create a mail folder",
      description: "Create a mail folder, optionally inside a parent folder (default: top level).",
      inputSchema: { name: z.string(), parent: z.string().optional().describe("Parent folder path or id, e.g. 'Inbox'") },
      annotations: WRITE,
    },
    tool(async ({ name, parent }) => {
      const l = parent ? await resolveFolderId(zc, parent) : "1";
      const r = await zc().call("CreateFolderRequest", { folder: { name, l, view: "message" } });
      const f = asArray(r.folder)[0];
      return ok({ created: true, id: f?.id, path: f?.absFolderPath });
    }),
  );
}

return server;
}
