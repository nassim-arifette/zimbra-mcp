#!/usr/bin/env node
// Run the remote (HTTP + OAuth) server locally: SERVER_SECRET=... node bin/serve.js [port]
import http from "node:http";
import handler from "../src/remote.js";
const port = Number(process.argv[2] || process.env.PORT || 8787);
http.createServer(handler).listen(port, () => console.log(`Zimbra MCP (remote mode) on http://localhost:${port}/mcp`));
