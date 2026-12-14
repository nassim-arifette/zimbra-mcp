#!/usr/bin/env node
// Interactive setup:
//   1. asks for the Zimbra login + password, verifies them, stores them in ~/.zimbra-mcp/config.json
//      (password encrypted with Windows DPAPI on Windows)
//   2. registers the MCP server in Claude Code, Claude Desktop, Codex and Antigravity.
//
// Usage: node bin/setup.js              (credentials + register everywhere)
//        node bin/setup.js --register   (only register in the clients)
//        node bin/setup.js --credentials (only credentials)
//        node bin/setup.js --unregister (remove from all clients)
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { CONFIG_FILE, protectSecret, readConfigFile, writeConfigFile } from "../src/config.js";
import { discoverZimbraUrl } from "../src/discover.js";
import { ZimbraClient } from "../src/zimbra.js";

const NAME = "zimbra";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "src", "server.js");
const NODE = process.execPath;
const HOME = os.homedir();
const args = new Set(process.argv.slice(2));

function ask(question, { hidden = false, def } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const q = def ? `${question} [${def}]: ` : `${question}: `;
    if (hidden) {
      rl._writeToOutput = (s) => {
        if (s.startsWith(q)) rl.output.write(q);
        else if (!/[\r\n]/.test(s)) rl.output.write("*".repeat(s.length));
        else rl.output.write(s);
      };
    }
    rl.question(q, (a) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(a.trim() || def || "");
    });
  });
}

async function setupCredentials() {
  const current = readConfigFile();
  console.log("\n== Identifiants Zimbra ==");
  const user = await ask("Adresse email / email address", { def: current.user });
  if (!user) throw new Error("Email requis / email required.");
  let detected = current.user === user ? current.url : undefined;
  if (!detected) {
    process.stdout.write("Recherche du serveur Zimbra / looking for your Zimbra server... ");
    detected = await discoverZimbraUrl(user);
    console.log(detected ?? "introuvable / not found");
  }
  let url = await ask("URL du webmail Zimbra / Zimbra webmail URL", { def: detected });
  if (!url) throw new Error("URL du serveur requise / server URL required.");
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  const password = await ask("Mot de passe / password", { hidden: true });
  if (!password) throw new Error("Mot de passe requis / password required.");

  process.stdout.write("Vérification de la connexion... ");
  const c = new ZimbraClient({ url: url.replace(/\/+$/, ""), user, password });
  await c.login();
  const inbox = await c.call("GetFolderRequest", { folder: { path: "/Inbox" } });
  const f = inbox.folder?.[0];
  console.log(`OK (${f?.n ?? "?"} messages dans la boîte de réception, ${f?.u ?? 0} non lus)`);

  writeConfigFile({ ...current, url: url.replace(/\/+$/, ""), user, password: protectSecret(password) });
  console.log(`Identifiants enregistrés dans ${CONFIG_FILE}` + (process.platform === "win32" ? " (mot de passe chiffré DPAPI)" : ""));
}

// ---------- client registration ----------
const serverEntry = { command: NODE, args: [SERVER] };

function editJson(file, mutate) {
  let data = {};
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (raw) {
      data = JSON.parse(raw);
      fs.copyFileSync(file, `${file}.bak`);
    }
  } else fs.mkdirSync(path.dirname(file), { recursive: true });
  mutate(data);
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

function jsonClient(label, file, { requireDir } = {}) {
  return {
    label,
    available: () => fs.existsSync(requireDir ?? path.dirname(file)),
    register() {
      editJson(file, (d) => {
        d.mcpServers ??= {};
        d.mcpServers[NAME] = { ...serverEntry };
      });
      return file;
    },
    unregister() {
      if (!fs.existsSync(file)) return;
      editJson(file, (d) => {
        if (d.mcpServers) delete d.mcpServers[NAME];
      });
      return file;
    },
  };
}

function tomlString(s) {
  return `'${s}'`; // literal string: no escaping of backslashes needed (Windows paths)
}

const codexFile = path.join(HOME, ".codex", "config.toml");
const codexBlockRe = new RegExp(`\\n?# --- zimbra-mcp ---[\\s\\S]*?# --- /zimbra-mcp ---\\n?`, "g");
const codex = {
  label: "OpenAI Codex",
  available: () => fs.existsSync(path.dirname(codexFile)),
  register() {
    let toml = fs.existsSync(codexFile) ? fs.readFileSync(codexFile, "utf8") : "";
    if (toml) fs.copyFileSync(codexFile, `${codexFile}.bak`);
    toml = toml.replace(codexBlockRe, "\n");
    if (/^\[mcp_servers\.zimbra\]/m.test(toml)) {
      throw new Error(`[mcp_servers.zimbra] existe déjà dans ${codexFile} (ajouté à la main ?) — supprimez-le puis relancez.`);
    }
    const block =
      `\n# --- zimbra-mcp ---\n[mcp_servers.${NAME}]\ncommand = ${tomlString(NODE)}\nargs = [${tomlString(SERVER)}]\n` +
      `startup_timeout_sec = 30\n# --- /zimbra-mcp ---\n`;
    fs.writeFileSync(codexFile, toml.replace(/\s*$/, "\n") + block);
    return codexFile;
  },
  unregister() {
    if (!fs.existsSync(codexFile)) return;
    const toml = fs.readFileSync(codexFile, "utf8");
    fs.writeFileSync(codexFile, toml.replace(codexBlockRe, "\n"));
    return codexFile;
  },
};

function runClaude(argv) {
  const cmd = ["claude", ...argv.map((a) => (/^[\w.:=-]+$/.test(a) ? a : `"${a}"`))].join(" ");
  return execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
const claudeCode = {
  label: "Claude Code",
  available: () => {
    try {
      runClaude(["--version"]);
      return true;
    } catch {
      return false;
    }
  },
  register() {
    try {
      runClaude(["mcp", "remove", NAME, "-s", "user"]);
    } catch {}
    runClaude(["mcp", "add", "-s", "user", NAME, "--", NODE, SERVER]);
    return "claude mcp (scope user)";
  },
  unregister() {
    try {
      runClaude(["mcp", "remove", NAME, "-s", "user"]);
    } catch {}
    return "claude mcp (scope user)";
  },
};

function claudeDesktopFile() {
  const candidates = [];
  if (process.platform === "win32") {
    candidates.push(path.join(process.env.APPDATA ?? "", "Claude", "claude_desktop_config.json"));
    const pkgs = path.join(process.env.LOCALAPPDATA ?? "", "Packages");
    if (fs.existsSync(pkgs)) {
      for (const d of fs.readdirSync(pkgs).filter((d) => /^(Anthropic\.)?Claude/i.test(d))) {
        candidates.push(path.join(pkgs, d, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json"));
      }
    }
  } else if (process.platform === "darwin") {
    candidates.push(path.join(HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json"));
  } else candidates.push(path.join(HOME, ".config", "Claude", "claude_desktop_config.json"));
  return candidates.find((f) => fs.existsSync(path.dirname(f))) ?? candidates[0];
}

const clients = [
  claudeCode,
  jsonClient("Claude Desktop", claudeDesktopFile()),
  codex,
  jsonClient("Antigravity", path.join(HOME, ".gemini", "config", "mcp_config.json"), {
    requireDir: path.join(HOME, ".gemini"),
  }),
];

function forEachClient(action) {
  console.log(`\n== ${action === "register" ? "Enregistrement" : "Suppression"} du serveur MCP "${NAME}" ==`);
  for (const c of clients) {
    if (!c.available()) {
      console.log(`  - ${c.label}: non installé, ignoré`);
      continue;
    }
    try {
      const where = c[action]();
      console.log(`  ✓ ${c.label}${where ? `  →  ${where}` : ""}`);
    } catch (e) {
      console.log(`  ✗ ${c.label}: ${e.message.split("\n")[0]}`);
    }
  }
}

try {
  if (args.has("--unregister")) forEachClient("unregister");
  else {
    if (!args.has("--register")) await setupCredentials();
    if (!args.has("--credentials")) forEachClient("register");
    console.log("\nTerminé. Redémarrez Claude / Codex / Antigravity pour charger le serveur MCP.");
  }
} catch (e) {
  console.error(`\nÉchec : ${e.message}`);
  process.exit(1);
}
