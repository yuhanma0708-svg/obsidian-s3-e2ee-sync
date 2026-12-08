import type { S3Config } from "../types";
import { hmacSha256, sha256Hex, toHex } from "../crypto/aes";

const utf8 = new TextEncoder();
const reservedHeaderNames = new Set([
  "__proto__", "constructor", "prototype", "authorization", "host", "x-amz-date", "x-amz-content-sha256",
]);
export type Query = ReadonlyArray<readonly [string, string]>;

export function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, char =>
    "%" + char.charCodeAt(0).toString(16).toUpperCase());
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function canonicalQuery(pairs: Query): string {
  return pairs.map(([name, value]) => [rfc3986(name), rfc3986(value)] as const)
    .sort(([a, av], [b, bv]) => compare(a, b) || compare(av, bv))
    .map(([name, value]) => name + "=" + value)
    .join("&");
}

function queryFromUrl(url: URL): Query {
  if (!url.search) return [];
  return url.search.slice(1).split("&").map(pair => {
    const equals = pair.indexOf("=");
    if (equals < 0) return [decodeURIComponent(pair), ""];
    return [decodeURIComponent(pair.slice(0, equals)), decodeURIComponent(pair.slice(equals + 1))];
  });
}

// Preserve segment boundaries, repeated slashes, and already-escaped bytes in endpoint prefixes.
function canonicalPath(path: string): string {
  return path.split("/").map(segment => rfc3986(decodeURIComponent(segment))).join("/");
}

export function buildS3Url(config: S3Config, key = "", query: Query = []): URL {
  const endpoint = new URL(config.endpoint);
  if (!/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash) {
    throw new Error("S3 endpoint must be an HTTP(S) URL without credentials, query, or fragment");
  }
  const { bucket } = config;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(bucket) || bucket.includes("..")) {
    throw new Error("Invalid S3 bucket name");
  }
  const segments = key.split("/");
  if (segments.some(segment => segment === "." || segment === "..")) {
    throw new Error("Cannot address a dot-segment object key with a web URL");
  }
  const pathStyle = config.forcePathStyle || (endpoint.protocol === "https:" && bucket.includes("."));
  const url = pathStyle ? new URL(endpoint.origin)
    : new URL(endpoint.protocol + "//" + bucket + "." + endpoint.host);
  const prefix = canonicalPath(endpoint.pathname).replace(/\/$/, "");
  const bucketPath = pathStyle ? "/" + rfc3986(bucket) : "";
  url.pathname = prefix + bucketPath + (key ? "/" + segments.map(rfc3986).join("/") : "");
  url.search = canonicalQuery(query);
  return url;
}

type Credentials = Pick<S3Config, "accessKeyId" | "secretAccessKey" | "region">;

export class S3Signer {
  private readonly credentials: Credentials;
  private cachedKey?: { day: string; key: Promise<Uint8Array<ArrayBuffer>> };

  constructor(credentials: Credentials) {
    this.credentials = { ...credentials };
  }

  private signingKey(day: string): Promise<Uint8Array<ArrayBuffer>> {
    if (this.cachedKey?.day === day) return this.cachedKey.key;
    const derive = async () => {
      let key = utf8.encode("AWS4" + this.credentials.secretAccessKey);
      for (const component of [day, this.credentials.region, "s3", "aws4_request"]) {
        key = await hmacSha256(key, utf8.encode(component));
      }
      return key;
    };
    const key = derive();
    this.cachedKey = { day, key };
    // Parallel transfers share the derivation. A failed derivation can be tried again.
    void key.catch(() => { if (this.cachedKey?.key === key) this.cachedKey = undefined; });
    return key;
  }

  async sign(method: string, url: URL, extraHeaders: Record<string, string> = {},
             body?: ArrayBuffer, now = new Date()): Promise<Record<string, string>> {
    const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const day = timestamp.slice(0, 8);
    const hash = await sha256Hex(new Uint8Array(body ?? new ArrayBuffer(0)));
    const headers: Record<string, string> = {};
    for (const [rawName, rawValue] of Object.entries(extraHeaders)) {
      const name = rawName.toLowerCase();
      if (!/^[a-z0-9-]+$/.test(name) || /[\r\n]/.test(rawValue) || reservedHeaderNames.has(name)) {
        throw new Error("Invalid extra S3 request header");
      }
      headers[name] = rawValue.trim().replace(/[ \t]+/g, " ");
    }
    headers.host = url.host;
    headers["x-amz-date"] = timestamp;
    headers["x-amz-content-sha256"] = hash;
    const names = Object.keys(headers).sort();
    const signedNames = names.join(";");
    const canonical = [
      method.toUpperCase(), canonicalPath(url.pathname), canonicalQuery(queryFromUrl(url)),
      names.map(name => name + ":" + headers[name] + "\n").join(""), signedNames, hash,
    ].join("\n");
    const scope = [day, this.credentials.region, "s3", "aws4_request"].join("/");
    const stringToSign = ["AWS4-HMAC-SHA256", timestamp, scope,
      await sha256Hex(utf8.encode(canonical))].join("\n");
    const signature = toHex(await hmacSha256(await this.signingKey(day), utf8.encode(stringToSign)));
    headers.authorization = "AWS4-HMAC-SHA256 Credential=" + this.credentials.accessKeyId +
      "/" + scope + ", SignedHeaders=" + signedNames + ", Signature=" + signature;
    return headers;
  }
}
