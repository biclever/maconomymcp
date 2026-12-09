/**
 * HTTP for the Maconomy client, on node:http(s) rather than fetch, for what Maconomy needs:
 *
 *  - a cookie jar: a load balancer's sticky-route cookie must go back, so the reconnect token
 *    reaches the node that issued it;
 *  - HTTP/1.1 with an explicit Content-Length, also 0 on a body-less POST (load data, actions):
 *    some front ends answer 411 Length Required otherwise;
 *  - every value of a repeated response header (Maconomy-Warning, Link), as sent;
 *  - optionally any certificate (MACONOMY_VERIFY_SSL=false, self-signed dev systems).
 */
import http from "node:http";
import https from "node:https";

export type Headers = [name: string, value: string][];

export interface HttpRequest {
  method: string;
  url: string;
  headers: Headers;
  body?: Buffer;
  timeoutMs: number;
}

export class HttpResponse {
  constructor(
    readonly status: number,
    readonly headers: Headers,
    readonly body: Buffer,
  ) {}

  /** The first value of a header, case-insensitively. */
  first(name: string): string | undefined {
    const n = name.toLowerCase();
    return this.headers.find(([k]) => k.toLowerCase() === n)?.[1];
  }

  /** Every value of a header, in the order received. */
  all(name: string): string[] {
    const n = name.toLowerCase();
    return this.headers.filter(([k]) => k.toLowerCase() === n).map(([, v]) => v);
  }
}

export interface HttpTransport {
  send(request: HttpRequest): Promise<HttpResponse>;
}

/** scheme://host[:port] and the raw path with its query, exactly as given (no re-encoding). */
export function splitUrl(url: string): { origin: string; secure: boolean; host: string; port?: number; path: string } {
  const m = /^(https?):\/\/([^/?#]+)([^#]*)/i.exec(url);
  if (!m) throw new Error(`not an http(s) URL: ${url}`);
  const secure = m[1].toLowerCase() === "https";
  const authority = m[2].replace(/^[^@]*@/, "");
  const hp = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(authority);
  if (!hp) throw new Error(`not an http(s) URL: ${url}`);
  const path = m[3] === "" ? "/" : m[3].startsWith("?") ? "/" + m[3] : m[3];
  return {
    origin: `${m[1].toLowerCase()}://${authority}`,
    secure,
    host: hp[1].replace(/^\[|\]$/g, ""),
    port: hp[2] ? Number(hp[2]) : undefined,
    path,
  };
}

/** The path of a URL or of a path with a query, without the query: Java's `URI.rawPath`. */
export function rawPath(url: string): string {
  const p = /^https?:\/\//i.test(url) ? splitUrl(url).path : url;
  const q = p.indexOf("?");
  return q < 0 ? p : p.slice(0, q);
}

/** Cookies per origin, name → value; enough for session and sticky-route cookies. */
class CookieJar {
  private readonly jar = new Map<string, Map<string, string>>();

  header(origin: string): string | undefined {
    const c = this.jar.get(origin);
    if (!c || c.size === 0) return undefined;
    return [...c].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  store(origin: string, setCookies: string[]): void {
    for (const sc of setCookies) {
      const [pair, ...attrs] = sc.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => {
        const [k, v = ""] = a.split("=").map((s) => s.trim());
        if (k.toLowerCase() === "max-age") return Number(v) <= 0;
        if (k.toLowerCase() === "expires") return Date.parse(v) < Date.now();
        return false;
      });
      let c = this.jar.get(origin);
      if (!c) this.jar.set(origin, (c = new Map()));
      if (expired) c.delete(name);
      else c.set(name, value);
    }
  }
}

export class NodeHttpTransport implements HttpTransport {
  private readonly cookies = new CookieJar();
  private readonly httpAgent = new http.Agent({ keepAlive: true });
  private readonly httpsAgent: https.Agent;

  constructor(verifySsl = true) {
    // rejectUnauthorized=false also accepts a certificate issued to another host name.
    this.httpsAgent = new https.Agent({ keepAlive: true, rejectUnauthorized: verifySsl });
  }

  send(request: HttpRequest): Promise<HttpResponse> {
    const u = splitUrl(request.url);
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of request.headers) {
      const existing = Object.keys(headers).find((h) => h.toLowerCase() === k.toLowerCase());
      if (existing === undefined) headers[k] = v;
      else headers[existing] = ([] as string[]).concat(headers[existing], v);
    }
    const cookie = this.cookies.header(u.origin);
    if (cookie) headers["Cookie"] = cookie;
    const method = request.method.toUpperCase();
    if (request.body !== undefined || !["GET", "HEAD", "OPTIONS"].includes(method)) {
      headers["Content-Length"] = String(request.body?.length ?? 0);
    }
    const lib = u.secure ? https : http;
    return new Promise((resolve, reject) => {
      const req = lib.request(
        {
          method,
          host: u.host,
          port: u.port,
          path: u.path,
          headers,
          agent: u.secure ? this.httpsAgent : this.httpAgent,
          timeout: request.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            const raw = res.rawHeaders;
            const pairs: Headers = [];
            for (let i = 0; i + 1 < raw.length; i += 2) pairs.push([raw[i], raw[i + 1]]);
            const response = new HttpResponse(res.statusCode ?? 0, pairs, Buffer.concat(chunks));
            this.cookies.store(u.origin, response.all("Set-Cookie"));
            resolve(response);
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error(`no answer from ${u.origin} within ${request.timeoutMs / 1000} s`)));
      req.on("error", (e) => reject(e));
      req.end(request.body);
    });
  }
}
