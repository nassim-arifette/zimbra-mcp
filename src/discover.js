// Find the Zimbra server for an email address: known presets, then the usual webmail host names
// derived from the address domain and its MX records, each probed for a Zimbra SOAP endpoint.
import dns from "node:dns/promises";

/** Domains whose webmail is not at an obvious host name. Contributions welcome. */
export const PRESETS = {
  "polytechnique.edu": "https://webmail.polytechnique.fr",
  "polytechnique.fr": "https://webmail.polytechnique.fr",
  "zimbra.polytechnique.fr": "https://webmail.polytechnique.fr",
};

const PREFIXES = ["webmail", "zimbra", "mail", "messagerie", "courrier", "zmail", "email"];

/** Last two labels (or three for e.g. ac.uk / co.jp style second-level domains). */
function baseDomain(host) {
  const p = host.split(".");
  if (p.length <= 2) return host;
  const sld = p[p.length - 2];
  const n = sld.length <= 3 && /^(ac|co|com|edu|gov|net|org|univ)$/.test(sld) ? 3 : 2;
  return p.slice(-n).join(".");
}

export async function candidateUrls(email) {
  const domain = String(email).split("@")[1]?.trim().toLowerCase();
  if (!domain) return [];
  const domains = new Set([domain, baseDomain(domain)]);
  try {
    const mx = await dns.resolveMx(domain);
    for (const { exchange } of mx.sort((a, b) => a.priority - b.priority)) {
      const h = exchange.toLowerCase().replace(/\.$/, "");
      if (h.endsWith("partage.renater.fr")) domains.add("partage.renater.fr#direct");
      // shared relays/providers say nothing about where the webmail is
      if (!/(renater\.fr|google\.com|googlemail\.com|outlook\.com|protection\.outlook\.com|ovh\.net|mailinblack|proofpoint|mimecast|barracuda)/.test(h)) {
        domains.add(baseDomain(h));
      }
    }
  } catch {
    /* no MX: fine */
  }
  const urls = [];
  if (PRESETS[domain]) urls.push(PRESETS[domain]);
  for (const d of domains) {
    if (d.endsWith("#direct")) urls.push(`https://${d.slice(0, -7)}`);
    else for (const p of PREFIXES) urls.push(`https://${p}.${d}`);
  }
  return [...new Set(urls)];
}

/** True if `url` exposes the Zimbra JSON SOAP API. */
export async function isZimbra(url, fetchImpl = fetch, timeoutMs = 5000) {
  try {
    const res = await fetchImpl(`${url}/service/soap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ Body: { NoOpRequest: { _jsns: "urn:zimbraMail" } } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (text.length > 100_000) return false;
    const j = JSON.parse(text);
    return j?._jsns === "urn:zimbraSoap" || /^service\.|^account\./.test(j?.Body?.Fault?.Detail?.Error?.Code ?? "");
  } catch {
    return false;
  }
}

/** Returns the first candidate (in priority order) that answers like Zimbra, or null. */
export async function discoverZimbraUrl(email, fetchImpl = fetch) {
  const urls = await candidateUrls(email);
  if (!urls.length) return null;
  // probe all in parallel, but answer as soon as the best-ranked candidate is known
  const probes = urls.map((u) => isZimbra(u, fetchImpl));
  for (let i = 0; i < urls.length; i++) if (await probes[i]) return urls[i];
  return null;
}
