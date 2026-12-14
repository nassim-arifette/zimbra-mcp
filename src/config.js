// Credential & settings loading.
// Priority: environment variables > ~/.zimbra-mcp/config.json (written by `npm run setup`).
// On Windows the stored password is encrypted with DPAPI (bound to the current Windows user).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_DIR = process.env.ZIMBRA_MCP_HOME || path.join(os.homedir(), ".zimbra-mcp");
export const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

function powershell(script, input) {
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { input, encoding: "utf8", windowsHide: true },
  ).trim();
}

export function protectSecret(plain) {
  if (process.platform !== "win32") return { scheme: "plain", value: plain };
  const value = powershell(
    "$s=[Console]::In.ReadToEnd(); ConvertTo-SecureString -String $s -AsPlainText -Force | ConvertFrom-SecureString",
    plain,
  );
  return { scheme: "dpapi", value };
}

export function unprotectSecret(stored) {
  if (!stored) return undefined;
  if (typeof stored === "string") return stored;
  if (stored.scheme === "plain") return stored.value;
  if (stored.scheme === "dpapi") {
    return powershell(
      "$e=[Console]::In.ReadToEnd().Trim(); $s=ConvertTo-SecureString -String $e; " +
        "[Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))",
      stored.value,
    );
  }
  throw new Error(`Unknown password scheme: ${stored.scheme}`);
}

export function readConfigFile() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  } catch {
    return {};
  }
}

export function writeConfigFile(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? ""));

export function loadConfig() {
  const file = readConfigFile();
  const url = (process.env.ZIMBRA_URL || file.url || "").replace(/\/+$/, "") || undefined; // undefined: auto-detect
  const user = process.env.ZIMBRA_USER || file.user;
  let password = process.env.ZIMBRA_PASSWORD;
  if (!password && file.password) password = unprotectSecret(file.password);
  return {
    url,
    user,
    password,
    readOnly: truthy(process.env.ZIMBRA_READ_ONLY ?? file.readOnly),
    downloadDir:
      process.env.ZIMBRA_DOWNLOAD_DIR || file.downloadDir || path.join(CONFIG_DIR, "attachments"),
  };
}
