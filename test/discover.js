// Checks server discovery against real schools (needs network; results can change when a school
// moves its mail). Usage: node test/discover.js
import { discoverZimbraUrl } from "../src/discover.js";
import { safeFetch } from "../src/net.js";

const servers = [
  ["someone@polytechnique.edu", "https://webmail.polytechnique.fr"], // preset
  ["someone@univ-lille.fr", "https://zimbra.univ-lille.fr"], // zimbra.<domain>
  ["someone@etu.univ-grenoble-alpes.fr", "https://webmail.etu.univ-grenoble-alpes.fr"], // separate student server
  ["someone@uvsq.fr", "https://partage.uvsq.fr"], // RENATER PARTAGE, school host name
  ["someone@univ-smb.fr", "https://webmail.partage.renater.fr"], // PARTAGE, found from its DNS name
  ["someone@univ-st-etienne.fr", "https://webmail.partage.renater.fr"], // webmail host redirects to PARTAGE
  ["someone@ens-paris-saclay.fr", null], // Horde, not Zimbra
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
