// Exercises every tool against the configured mailbox. Only drafts/tags it creates itself are modified, then removed.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
const c = new Client({ name: "full", version: "0" });
await c.connect(new StdioClientTransport({ command: process.execPath, args: [server] }));
const call = async (name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  const t = r.content[0].text;
  if (r.isError) { console.log(`✗ ${name}: ${t}`); return null; }
  let j; try { j = JSON.parse(t); } catch { j = t; }
  return { j, r };
};
const shape = (o) => (o && typeof o === "object" ? Object.keys(o).join(",") : typeof o);
let r;
r = await call("zimbra_search_messages", { query: "in:inbox", limit: 5 }); console.log("✓ search_messages", r?.j.messages.length, "msgs; keys:", shape(r?.j.messages[0]));
const first = r?.j.messages[0];
r = await call("zimbra_search_threads", { limit: 5 }); console.log("✓ search_threads", r?.j.threads.length, "threads; keys:", shape(r?.j.threads[0]));
const conv = r?.j.threads[0];
r = await call("zimbra_get_message", { id: first.id }); console.log("✓ get_message body chars:", r?.j.body.length, "attachments:", r?.j.attachments.length);
r = await call("zimbra_get_thread", { conversation_id: conv.conversation_id }); console.log("✓ get_thread", r?.j.messages.length, "msgs");
r = await call("zimbra_list_tags"); console.log("✓ list_tags", r?.j.length);
r = await call("zimbra_list_drafts"); console.log("✓ list_drafts", r?.j.length);
r = await call("zimbra_list_events", { start: new Date(Date.now() - 30 * 864e5).toISOString(), end: new Date(Date.now() + 30 * 864e5).toISOString() }); console.log("✓ list_events", r?.j.events?.length);
r = await call("zimbra_find_contacts", { name: "direction" }); console.log("✓ find_contacts", r?.j.length);
const withAtt = await call("zimbra_search_messages", { query: "has:attachment", limit: 1 });
const am = withAtt?.j.messages[0];
if (am) {
  const full = await call("zimbra_get_message", { id: am.id });
  const att = full.j.attachments[0];
  if (att) { r = await call("zimbra_download_attachment", { message_id: am.id, part: att.part }); console.log("✓ download_attachment", r?.j.content_type, r?.j.size, "bytes ->", r?.j.file ? "saved" : ""); }
}
// drafts: reply-as-draft, update, delete
r = await call("zimbra_reply", { message_id: first.id, body: "[test zimbra-mcp, brouillon à supprimer]", save_as_draft: true });
const did = r?.j.draft_id; console.log("✓ reply (draft)", did);
if (did) {
  const d = await call("zimbra_get_message", { id: did }); console.log("  draft subject starts with Re:", /^re:/i.test(d.j.subject), "to:", d.j.to?.length, "quoted:", d.j.body.includes("a écrit"));
  r = await call("zimbra_delete_draft", { draft_id: did }); console.log("✓ delete_draft", !!r?.j.deleted);
}
r = await call("zimbra_manage_tags", { action: "create", name: "zimbra-mcp-test", color: "green" }); console.log("✓ create tag", !!r);
r = await call("zimbra_update_messages", { ids: [first.id], action: "tag", tag: "zimbra-mcp-test" }); console.log("✓ tag message", !!r);
r = await call("zimbra_update_messages", { ids: [first.id], action: "untag", tag: "zimbra-mcp-test" }); console.log("✓ untag message", !!r);
r = await call("zimbra_manage_tags", { action: "delete", name: "zimbra-mcp-test" }); console.log("✓ delete tag", !!r);
await c.close();
