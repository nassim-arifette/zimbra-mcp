// SSRF-safe fetch for the public multi-tenant server: users choose which Zimbra server we talk to,
// so we only ever connect to public IP addresses over HTTPS on port 443.
// The check runs inside the socket's DNS lookup, so it also covers redirects and DNS rebinding.
import dns from "node:dns";
import net from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

const V4_BLOCKED = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
const v4ToInt = (ip) => ip.split(".").reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;

/** The eight 16-bit groups of a valid IPv6 address, including forms like ::ffff:1.2.3.4. */
function v6Groups(ip) {
  let s = ip.toLowerCase().split("%")[0];
  const v4 = s.match(/\d+\.\d+\.\d+\.\d+$/);
  if (v4) {
    const n = v4ToInt(v4[0]);
    s = `${s.slice(0, v4.index)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail === undefined ? [] : tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(8 - h.length - t.length).fill("0");
  return [...h, ...fill, ...t].map((g) => parseInt(g, 16));
}

export function isPublicIp(ip) {
  if (net.isIPv4(ip)) {
    const n = v4ToInt(ip);
    return !V4_BLOCKED.some(([base, bits]) => (n >>> (32 - bits)) === (v4ToInt(base) >>> (32 - bits)));
  }
  if (net.isIPv6(ip)) {
    const g = v6Groups(ip);
    const zeros = (from, to) => g.slice(from, to).every((x) => x === 0);
    // Addresses that carry an IPv4 address in their last 32 bits are judged by that address:
    // ::ffff:0:0/96 mapped, ::/96 compatible (also :: and ::1), and 64:ff9b::/96, the NAT64 prefix
    // that IPv6-only networks use to reach IPv4 hosts.
    const embedsV4 = (zeros(0, 5) && (g[5] === 0 || g[5] === 0xffff)) || (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6));
    if (embedsV4) return isPublicIp([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join("."));
    // fc00::/7 unique-local, fe80::/9 link- and site-local, ff00::/8 multicast, 2001:db8::/32 documentation,
    // 64:ff9b:1::/48 local NAT64
    return !(
      (g[0] & 0xfe00) === 0xfc00 ||
      (g[0] & 0xff80) === 0xfe80 ||
      (g[0] & 0xff00) === 0xff00 ||
      (g[0] === 0x2001 && g[1] === 0xdb8) ||
      (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1)
    );
  }
  return false;
}

function guardedLookup(hostname, options, cb) {
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err);
    const bad = addrs.find((a) => !isPublicIp(a.address));
    if (bad || !addrs.length) {
      return cb(Object.assign(new Error(`Refusing to connect to non-public address for ${hostname}`), { code: "EBLOCKED" }));
    }
    if (options?.all) return cb(null, addrs);
    const pick = addrs.find((a) => !options?.family || a.family === options.family) ?? addrs[0];
    cb(null, pick.address, pick.family);
  });
}

const agent = new Agent({ connect: { lookup: guardedLookup, timeout: 10_000 } });

/** Validate a user-supplied Zimbra base URL; returns the normalized origin or throws. */
export function normalizeZimbraUrl(input) {
  let s = String(input ?? "").trim();
  if (!s) throw new Error("Empty server address");
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`Invalid server address: ${input}`);
  }
  if (u.protocol !== "https:") throw new Error("The Zimbra server must use https://");
  if (u.port && u.port !== "443") throw new Error("Only the standard HTTPS port (443) is allowed");
  if (u.username || u.password) throw new Error("Credentials are not allowed in the server address");
  const h = u.hostname.toLowerCase();
  if (net.isIP(h.replace(/^\[|\]$/g, "")) || !h.includes(".") || /(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(h)) {
    throw new Error("The server must be a public host name");
  }
  return `https://${h}`;
}

/** fetch() that can only reach public HTTPS hosts. */
export function safeFetch(url, init = {}) {
  const u = new URL(url);
  if (u.protocol !== "https:" || (u.port && u.port !== "443")) {
    return Promise.reject(new Error(`Blocked URL: ${u.origin}`));
  }
  return undiciFetch(url, { redirect: "manual", ...init, dispatcher: agent });
}
