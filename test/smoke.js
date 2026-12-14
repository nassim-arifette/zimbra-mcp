// Smoke test: starts the MCP server over stdio, lists tools, and (if credentials are configured)
// runs a real read-only call against the mailbox.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
const client = new Client({ name: "smoke", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: { ...process.env } }));

const { tools } = await client.listTools();
console.log("tools:", tools.map((t) => t.name).join(", "));

const r = await client.callTool({ name: "zimbra_list_folders", arguments: {} });
console.log(r.isError ? "list_folders (expected to fail without credentials):" : "list_folders OK:");
console.log(r.content[0].text.slice(0, 600));
await client.close();
