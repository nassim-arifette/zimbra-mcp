// Checks server discovery against real schools (needs network; results can change when a school
// moves its mail). Usage: node test/discover.js
import { discoverZimbraUrl } from "../src/discover.js";
import { safeFetch } from "../src/net.js";

const servers = [
  ["someone@polytechnique.edu", "https://webmail.polytechnique.fr"], // preset
  ["someone@telecom-paris.fr", "https://z.imt.fr"], // preset: IMT schools share one server
  ["someone@univ-lille.fr", "https://zimbra.univ-lille.fr"], // zimbra.<domain>
  ["someone@etu.univ-grenoble-alpes.fr", "https://webmail.etu.univ-grenoble-alpes.fr"], // separate student server
  ["someone@etu.sorbonne-universite.fr", "https://zcs.sorbonne-universite.fr"], // parent domain, zcs.<domain>
  ["someone@ac-paris.fr", "https://messagerie.education.gouv.fr"], // from the MX host's domain
  ["someone@uvsq.fr", "https://partage.uvsq.fr"], // RENATER PARTAGE, school host name
  ["someone@univ-smb.fr", "https://webmail.partage.renater.fr"], // PARTAGE, found from its DNS name
  ["someone@univ-st-etienne.fr", "https://webmail.partage.renater.fr"], // webmail host redirects to PARTAGE
  ["someone@univ-oran1.dz", "https://mail.univ-oran1.dz"], // abroad: Algeria
  ["someone@uni-sofia.bg", "https://zimbra.uni-sofia.bg"], // abroad: Bulgaria
  ["someone@ens-paris-saclay.fr", null], // Horde, not Zimbra
  ["someone@dauphine.psl.eu", null], // has a PARTAGE name, but its mail is on Microsoft 365
];
let failed = 0;
const check = (ok, msg) => {
  console.log(ok ? "✓" : "✗", msg);
  if (!ok) failed++;
};
// one at a time, like real sign-ins (hundreds of parallel probes would time out)
for (const [email, want] of servers) {
  const got = await discoverZimbraUrl(email, safeFetch);
  check(got === want, `${email} -> ${got ?? "not found"}${got === want ? "" : ` (expected ${want ?? "not found"})`}`);
}
if (failed) process.exit(1);
console.log("\nAll discovery checks passed");
