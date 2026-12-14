// Find the Zimbra server for an email address: known presets, then the usual webmail host names
// derived from the address domain and its MX records, then RENATER's shared PARTAGE platform.
// Each candidate is probed for a Zimbra SOAP endpoint.
import dns from "node:dns/promises";

/** Domains whose webmail is not at an obvious host name. Contributions welcome. */
export const PRESETS = {
  "polytechnique.edu": "https://webmail.polytechnique.fr",
  "polytechnique.fr": "https://webmail.polytechnique.fr",
  "zimbra.polytechnique.fr": "https://webmail.polytechnique.fr",
};

// partage.<domain>: the usual host name for schools on RENATER PARTAGE.
const PREFIXES = ["webmail", "zimbra", "mail", "messagerie", "courrier", "zmail", "email", "partage"];

// RENATER PARTAGE is a shared Zimbra platform for French universities and research institutes.
// Each customer has a <name>.partage.renater.fr DNS record, and every account signs in here.
const PARTAGE = "https://webmail.partage.renater.fr";

// Shared relays and providers say nothing about where the webmail is.
const SHARED_MX = /renater\.fr|google\.com|googlemail\.com|outlook\.com|ovh\.net|mailinblack|proofpoint|mimecast|barracuda/;

/** Last two labels (or three for e.g. ac.uk / co.jp style second-level domains). */
function baseDomain(host) {
  const p = host.split(".");
  if (p.length <= 2) return host;
  const sld = p[p.length - 2];
  const n = sld.length <= 3 && /^(ac|co|com|edu|gov|net|org|univ)$/.test(sld) ? 3 : 2;
  return p.slice(-n).join(".");
}

async function resolves(host) {
  try {
    await dns.lookup(host);
    return true;
  } catch {
    return false;
  }
}

export async function candidateUrls(email) {
  const domain = String(email).split("@")[1]?.trim().toLowerCase();
  if (!domain) return [];
  const base = baseDomain(domain);
  const domains = new Set([domain, base]);
  const [mx, partageName] = await Promise.all([
    dns.resolveMx(domain).catch(() => []),
    resolves(`${base.split(".")[0]}.partage.renater.fr`),
  ]);
  let partage = partageName;
  for (const { exchange } of mx.sort((a, b) => a.priority - b.priority)) {
    const h = exchange.toLowerCase().replace(/\.$/, "");
    if (h.endsWith("partage.renater.fr")) partage = true;
    if (!SHARED_MX.test(h)) domains.add(baseDomain(h));
  }
  const urls = [];
  if (PRESETS[domain]) urls.push(PRESETS[domain]);
  for (const d of domains) for (const p of PREFIXES) urls.push(`https://${p}.${d}`);
  if (partage) urls.push(PARTAGE);
  return [...new Set(urls)];
}

const NOOP = JSON.stringify({ Body: { NoOpRequest: { _jsns: "urn:zimbraMail" } } });

/**
 * Probe `url` for the Zimbra JSON SOAP API. If the host redirects to another host (a school's
 * webmail address forwarding to a shared platform), probe that one instead, up to `hops` times.
 * Returns the base URL that answered like Zimbra, or null.
 */
export async function probeZimbra(url, fetchImpl = fetch, timeoutMs = 5000, hops = 1) {
  try {
    const res = await fetchImpl(`${url}/service/soap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: NOOP,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel().catch(() => {});
      const loc = res.headers.get("location");
      if (!loc || hops <= 0) return null;
      const next = new URL(loc, `${url}/service/soap`);
      if (next.protocol !== "https:" || next.origin === new URL(url).origin) return null;
      return probeZimbra(next.origin, fetchImpl, timeoutMs, hops - 1);
    }
    const text = await res.text();
    if (text.length > 100_000) return null;
    const j = JSON.parse(text);
    const ok = j?._jsns === "urn:zimbraSoap" || /^service\.|^account\./.test(j?.Body?.Fault?.Detail?.Error?.Code ?? "");
    return ok ? url : null;
  } catch {
    return null;
  }
}

/** True if `url` itself exposes the Zimbra JSON SOAP API. */
export async function isZimbra(url, fetchImpl = fetch, timeoutMs = 5000) {
  return (await probeZimbra(url, fetchImpl, timeoutMs, 0)) === url;
}

/** Returns the first candidate (in priority order) that leads to a Zimbra server, or null. */
export async function discoverZimbraUrl(email, fetchImpl = fetch) {
  const urls = await candidateUrls(email);
  if (!urls.length) return null;
  // probe all in parallel, but answer as soon as the best-ranked candidate is known
  const probes = urls.map((u) => probeZimbra(u, fetchImpl));
  for (const p of probes) {
    const found = await p;
    if (found) return found;
  }
  return null;
}
