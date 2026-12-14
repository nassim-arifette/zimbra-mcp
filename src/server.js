#!/usr/bin/env node
// Local MCP server (stdio) — for Claude Code / Claude Desktop / Codex / Antigravity / Gemini CLI on this machine.
// For claude.ai / ChatGPT and other web apps, use the remote server (src/remote.js, deployed via api/index.js).
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { discoverZimbraUrl } from "./discover.js";
import { createZimbraServer } from "./tools.js";
import { ZimbraClient } from "./zimbra.js";

const cfg = loadConfig();
if (!cfg.url && cfg.user) cfg.url = await discoverZimbraUrl(cfg.user);
let client;
const server = createZimbraServer({ ...cfg, getClient: () => (client ??= new ZimbraClient(cfg)) });
await server.connect(new StdioServerTransport());
