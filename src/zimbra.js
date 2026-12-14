// Minimal Zimbra client using the JSON flavour of the SOAP API (/service/soap)
// plus the REST endpoints for attachment download/upload.
import fs from "node:fs";
import path from "node:path";

export class ZimbraError extends Error {
  constructor(message, code) {
    super(code ? `${message} (${code})` : message);
    this.code = code;
  }
}

const NS = {
  account: "urn:zimbraAccount",
  mail: "urn:zimbraMail",
};

/** Read a web stream into a Buffer. Returns null, and stops the download, past maxBytes. */
export async function readAtMost(body, maxBytes = Infinity) {
  const chunks = [];
  let n = 0;
  for await (const chunk of body ?? []) {
    n += chunk.length;
    if (n > maxBytes) return null; // leaving the loop cancels the stream
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export class ZimbraClient {
  /**
   * @param {{url: string, user: string, password?: string, token?: string, tokenExpires?: number, fetch?: typeof fetch}} opts
   *   Either a password, or an existing Zimbra auth token (or both: the password is used to renew it).
   *   `fetch` lets the public server plug in an SSRF-safe implementation.
   */
  constructor({ url, user, password, token, tokenExpires, fetch: fetchImpl }) {
    if (!user || (!password && !token)) {
      throw new ZimbraError(
        "Zimbra credentials missing. Run `npm run setup` in the plugin folder, " +
          "or set ZIMBRA_USER and ZIMBRA_PASSWORD.",
      );
    }
    if (!url) {
      throw new ZimbraError("Zimbra server unknown: set ZIMBRA_URL (or run `npm run setup`).");
    }
    this.url = url.replace(/\/+$/, "");
    this.fetch = fetchImpl ?? globalThis.fetch;
    this.user = user;
    this.password = password;
    this.token = token ?? null;
    this.tokenExpires = token ? (tokenExpires ?? Date.now() + 3_600_000) : 0;
  }

  async #post(body, withAuth) {
    const header = { context: { _jsns: "urn:zimbra" } };
    if (withAuth) header.context.authToken = { _content: this.token };
    const res = await this.fetch(`${this.url}/service/soap`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ Header: header, Body: body }),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new ZimbraError(`Unexpected response from Zimbra (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    const fault = json?.Body?.Fault;
    if (fault) {
      throw new ZimbraError(fault.Reason?.Text || "SOAP fault", fault.Detail?.Error?.Code);
    }
    return json.Body;
  }

  async login() {
    const body = await this.#post(
      {
        AuthRequest: {
          _jsns: NS.account,
          account: { by: "name", _content: this.user },
          password: { _content: this.password },
        },
      },
      false,
    );
    const r = body.AuthResponse;
    if (r.twoFactorAuthRequired?._content === true || r.twoFactorAuthRequired?._content === "true") {
      throw new ZimbraError("Two-factor authentication is enabled on this account, which is not supported yet", "account.TWO_FACTOR_AUTH_REQUIRED");
    }
    this.token = r.authToken[0]._content;
    // renew a bit before real expiry
    this.tokenExpires = Date.now() + Math.max(60_000, (r.lifetime ?? 3_600_000) - 300_000);
    return r;
  }

  async #ensureAuth() {
    if (!this.token || (this.password && Date.now() > this.tokenExpires)) await this.login();
  }

  /** Call a SOAP request, e.g. call("SearchRequest", {...}) -> SearchResponse */
  async call(requestName, payload = {}, ns = NS.mail) {
    await this.#ensureAuth();
    const responseName = requestName.replace(/Request$/, "Response");
    const doCall = () => this.#post({ [requestName]: { _jsns: ns, ...payload } }, true);
    let body;
    try {
      body = await doCall();
    } catch (e) {
      if (this.password && (e.code === "service.AUTH_EXPIRED" || e.code === "service.AUTH_REQUIRED")) {
        await this.login();
        body = await doCall();
      } else throw e;
    }
    return body[responseName];
  }

  #cookie() {
    return { Cookie: `ZM_AUTH_TOKEN=${this.token}` };
  }

  /**
   * Start downloading a MIME part of a message. Returns {filename, contentType, size, body}:
   * read `body` (a web ReadableStream) or cancel it. `size` is set only when the server sends it.
   */
  async openPart(msgId, part) {
    await this.#ensureAuth();
    const u = `${this.url}/service/home/~/?auth=co&id=${encodeURIComponent(msgId)}&part=${encodeURIComponent(part)}`;
    const res = await this.fetch(u, { headers: this.#cookie() });
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      throw new ZimbraError(`Download failed: HTTP ${res.status}`);
    }
    let filename = `part-${part}`;
    const cd = res.headers.get("content-disposition") || "";
    const m = cd.match(/filename\*=(?:UTF-8'')?([^;]+)/i) || cd.match(/filename="?([^";]+)"?/i);
    if (m) {
      try {
        filename = decodeURIComponent(m[1]);
      } catch {
        filename = m[1];
      }
    }
    // fetch() unzips compressed bodies, so the announced length only holds without Content-Encoding
    const size = res.headers.get("content-encoding") ? 0 : Number(res.headers.get("content-length"));
    return { filename, contentType: res.headers.get("content-type"), size: size > 0 ? size : undefined, body: res.body };
  }

  /** Fetch a MIME part of a message; returns {filename, contentType, data}. */
  async fetchPart(msgId, part) {
    const p = await this.openPart(msgId, part);
    return { filename: p.filename, contentType: p.contentType, data: await readAtMost(p.body) };
  }

  /** Save fetched data under destDir/<msgId>/<filename>; returns the path. */
  savePart(destDir, msgId, filename, data) {
    const safe = filename.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
    const dir = path.join(destDir, String(msgId).replace(/[^\w.-]/g, "_"));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, safe);
    fs.writeFileSync(file, data);
    return file;
  }

  /** Upload a local file; returns the attachment id (aid) to use in SendMsg/SaveDraft. */
  uploadFile(filePath) {
    return this.uploadBuffer(path.basename(filePath), fs.readFileSync(filePath));
  }

  async uploadBuffer(filename, data, contentType = "application/octet-stream") {
    await this.#ensureAuth();
    const enc = encodeURIComponent(filename);
    const res = await this.fetch(`${this.url}/service/upload?fmt=raw,extended`, {
      method: "POST",
      headers: {
        ...this.#cookie(),
        "Content-Type": contentType,
        "Content-Disposition": `attachment; filename="${enc}"; filename*=UTF-8''${enc}`,
      },
      body: data,
    });
    const text = await res.text();
    // format: 200,'null',[{"aid":"...","ct":"...","filename":"...","s":123}]
    const status = parseInt(text, 10);
    const jsonStart = text.indexOf("[");
    if (status !== 200 || jsonStart < 0) throw new ZimbraError(`Upload failed for ${filename}: ${text.slice(0, 200)}`);
    const [info] = JSON.parse(text.slice(jsonStart));
    return info.aid;
  }
}
