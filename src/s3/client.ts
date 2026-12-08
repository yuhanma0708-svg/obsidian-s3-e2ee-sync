import type { S3Config } from "../types";
import { retryWithBackoff } from "../utils/concurrency";
import { buildS3Url, S3Signer, type Query } from "./sigv4";

export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: ArrayBuffer;
  throw: false;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
}

export type HttpRequester = (request: HttpRequest) => Promise<HttpResponse>;
export interface WriteCondition { ifMatch?: string; ifNoneMatch?: "*" }
export interface S3ClientOptions {
  readOnly?: boolean;
  /** Override the size-based per-attempt timeout. */
  requestTimeoutMs?: number;
  baseDelayMs?: number;
}

export class S3HttpError extends Error {
  constructor(readonly status: number, method: string, readonly code?: string,
              readonly serviceMessage?: string, readonly retryAfterMs?: number) {
    super("S3 " + method + " returned HTTP " + status + (code ? " (" + code + ")" : "") +
      (serviceMessage ? " — " + serviceMessage : ""));
    this.name = "S3HttpError";
  }
}

export class ReadOnlyModeError extends Error {
  constructor() {
    super("S3 write blocked in pull-only mode");
    this.name = "ReadOnlyModeError";
  }
}

export class NetworkError extends Error {
  override name = "NetworkError";
}

const transient = new Set([429, 500, 502, 503, 504]);
// Obsidian's native requester has no cancellation API. A timeout releases the
// caller, but retries must join the original DELETE until its outcome is known.
// Clients are recreated between syncs, so this registry spans client instances.
const pendingDeletes = new Map<string, Promise<HttpResponse>>();

function conditionHeaders(condition: WriteCondition): Record<string, string> {
  if (condition.ifMatch && condition.ifNoneMatch) throw new Error("Conflicting S3 preconditions");
  if (condition.ifMatch !== undefined) {
    if (!condition.ifMatch.trim()) throw new Error("Missing ETag for conditional S3 write");
    return { "if-match": condition.ifMatch };
  }
  if (condition.ifNoneMatch !== undefined) return { "if-none-match": condition.ifNoneMatch };
  return {};
}

function responseHeader(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find(key => key.toLowerCase() === name);
  return key === undefined ? undefined : headers[key].trim();
}

function etagOf(response: HttpResponse): string {
  const etag = responseHeader(response.headers, "etag");
  if (!etag) throw new Error("S3 response omitted the ETag required for safe synchronization");
  return etag;
}

function exactBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer;
  return new Uint8Array(bytes).buffer;
}

export interface ListPage {
  objects: { key: string; etag: string; size: number }[];
  nextContinuationToken?: string;
}

const entities: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
};

function unescapeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, name: string) => {
    if (name[0] !== "#") return entities[name];
    const code = name[1] === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
  });
}

// Some test and mobile runtimes have Web Crypto but no XML DOM. S3 list fields are
// simple elements; capture their text, including whitespace that belongs to object keys.
function xmlTags(xml: string, name: string): string[] {
  const tag = "(?:[\\w.-]+:)?" + name;
  const expression = new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + "\\s*>", "g");
  return Array.from(xml.matchAll(expression), match => match[1]);
}

function errorFromResponse(response: HttpResponse, method: string, config: S3Config): S3HttpError {
  // Never surface raw responses, signed headers or S3's canonical-request diagnostics.
  const xml = new TextDecoder().decode(new Uint8Array(response.arrayBuffer).subarray(0, 16_384));
  let code: string | undefined;
  let message: string | undefined;
  if (!/<!DOCTYPE/i.test(xml) && /<(?:[\w.-]+:)?Error(?:\s|>)/.test(xml)) {
    const safeText = (tag: string): string | undefined => {
      const raw = xmlTags(xml, tag)[0];
      if (!raw || raw.includes("<")) return;
      const value = unescapeXml(raw).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
      for (const secret of [config.accessKeyId, config.secretAccessKey]) {
        if (secret && (value.includes(secret) || value.includes(encodeURIComponent(secret)))) return;
      }
      // Some providers echo credentials or signed URLs inside a Message rather than a separate field.
      if (/authorization|(?:AWS4-HMAC-SHA256|[a-z]*access[\s_-]*key|signature|credential|token|password)\s*[=:]|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/i.test(value)) return;
      return value;
    };
    const xmlCode = safeText("Code");
    if (xmlCode && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(xmlCode)) code = xmlCode;
    message = safeText("Message")?.slice(0, 180);
  }
  const retry = (response.status === 429 || response.status === 503)
    ? responseHeader(response.headers, "retry-after") : undefined;
  const retryAfterMs = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : undefined;
  return new S3HttpError(response.status, method, code, message, retryAfterMs);
}

function parseListPage(xml: string): ListPage {
  if (/<!DOCTYPE/i.test(xml)) throw new Error("Invalid S3 list response");
  function readPage<T>(root: T, contents: T[], field: (node: T, name: string) => string | undefined): ListPage {
    const objects = contents.map(node => {
      const key = field(node, "Key");
      const sizeText = field(node, "Size");
      const size = Number(sizeText);
      if (!key || !sizeText || !Number.isSafeInteger(size) || size < 0) {
        throw new Error("Invalid object in S3 list response");
      }
      return { key, size, etag: field(node, "ETag") ?? "" };
    });
    const nextContinuationToken = field(root, "NextContinuationToken");
    if (field(root, "IsTruncated")?.trim() === "true" && !nextContinuationToken) {
      throw new Error("Truncated S3 list response omitted its continuation token");
    }
    return { objects, nextContinuationToken };
  }

  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.documentElement.localName !== "ListBucketResult" ||
        doc.getElementsByTagNameNS("*", "parsererror").length) throw new Error("Invalid S3 list response");
    const root = doc.documentElement;
    return readPage(root, Array.from(root.getElementsByTagNameNS("*", "Contents")),
      (element, name) => element.getElementsByTagNameNS("*", name)[0]?.textContent ?? undefined);
  }
  const root = xmlTags(xml, "ListBucketResult")[0];
  if (root === undefined) throw new Error("Invalid S3 list response");
  return readPage(root, xmlTags(root, "Contents"), (source, name) => {
    const text = xmlTags(source, name)[0];
    return text === undefined ? undefined : unescapeXml(text);
  });
}

export class S3Client {
  private readonly config: S3Config;
  private readonly signer: S3Signer;
  private readonly readOnly: boolean;

  constructor(config: S3Config, private readonly requester: HttpRequester, private readonly options: S3ClientOptions = {}) {
    if (options.requestTimeoutMs !== undefined &&
        (!Number.isFinite(options.requestTimeoutMs) || options.requestTimeoutMs <= 0)) {
      throw new RangeError("S3 request timeout must be positive");
    }
    this.config = { ...config };
    this.signer = new S3Signer(this.config);
    this.readOnly = options.readOnly === true;
  }

  private async send(request: HttpRequest): Promise<HttpResponse> {
    const sizeAllowanceMs = Math.ceil((request.body?.byteLength ?? 0) / (100 * 1024)) * 1000;
    const timeoutMs = Math.min(300_000, this.options.requestTimeoutMs ?? (30_000 + sizeAllowanceMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new NetworkError("S3 request timed out")), timeoutMs);
      });
      let response: Promise<HttpResponse>;
      if (request.method === "DELETE") {
        const pending = pendingDeletes.get(request.url);
        if (pending) response = pending;
        else {
          response = this.requester(request);
          pendingDeletes.set(request.url, response);
          const forget = () => { pendingDeletes.delete(request.url); };
          void response.then(forget, forget);
        }
      } else response = this.requester(request);
      return await Promise.race([response, timeout]);
    } catch (error) {
      if (error instanceof NetworkError) throw error;
      if (typeof error === "object" && error !== null && "status" in error &&
          typeof error.status === "number" && error.status > 0) throw new S3HttpError(error.status, request.method);
      throw new NetworkError("S3 network request failed");
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(method: string, key = "", options: {
    headers?: Record<string, string>; body?: ArrayBuffer; query?: Query;
  } = {}): Promise<HttpResponse> {
    const url = buildS3Url(this.config, key, options.query);
    return retryWithBackoff(async () => {
      const headers = await this.signer.sign(method, url, options.headers, options.body);
      // Electron and Capacitor supply Host (including custom ports) from the URL.
      // It must be signed, but setting it explicitly can be blocked by the native client.
      delete headers.host;
      const response = await this.send({ method, url: url.href, headers, body: options.body, throw: false });
      if (response.status === 0) throw new NetworkError("S3 network request failed");
      if (response.status < 200 || response.status >= 300) throw errorFromResponse(response, method, this.config);
      return response;
    }, error => error instanceof NetworkError || (error instanceof S3HttpError && transient.has(error.status)), {
      baseDelayMs: this.options.baseDelayMs,
      retryAfterMs: error => error instanceof S3HttpError ? error.retryAfterMs : undefined,
    });
  }

  async headBucket(): Promise<void> {
    await this.request("HEAD");
  }

  async listObjectsV2(options: { prefix?: string; continuationToken?: string; maxKeys?: number } = {}): Promise<ListPage> {
    const query: [string, string][] = [["list-type", "2"]];
    if (options.prefix !== undefined) query.push(["prefix", options.prefix]);
    if (options.continuationToken !== undefined) query.push(["continuation-token", options.continuationToken]);
    if (options.maxKeys !== undefined) {
      if (!Number.isInteger(options.maxKeys) || options.maxKeys < 0 || options.maxKeys > 1000) {
        throw new RangeError("S3 maxKeys must be an integer between 0 and 1000");
      }
      query.push(["max-keys", String(options.maxKeys)]);
    }
    const response = await this.request("GET", "", { query });
    return parseListPage(new TextDecoder().decode(response.arrayBuffer));
  }

  async testConnection(): Promise<void> {
    try {
      await this.headBucket();
    } catch (error) {
      if (!(error instanceof S3HttpError)) throw error;
      try {
        await this.listObjectsV2({ prefix: "", maxKeys: 1 });
      } catch (listError) {
        if (error.status !== 403 || !(listError instanceof S3HttpError) || listError.status !== 403) throw listError;
        await this.headObjectResponse("manifest.enc");
      }
    }
  }

  private async headObjectResponse(key: string): Promise<HttpResponse | null> {
    try {
      return await this.request("HEAD", key);
    } catch (error) {
      if (error instanceof S3HttpError && error.status === 404) return null;
      throw error;
    }
  }

  async headObject(key: string): Promise<{ etag: string } | null> {
    const response = await this.headObjectResponse(key);
    return response && { etag: etagOf(response) };
  }

  async getObject(key: string): Promise<{ etag: string; body: Uint8Array<ArrayBuffer> }> {
    const response = await this.request("GET", key);
    return { etag: etagOf(response), body: new Uint8Array(response.arrayBuffer) };
  }

  async putObject(key: string, body: Uint8Array, condition: WriteCondition = {}): Promise<{ etag: string }> {
    if (this.readOnly) throw new ReadOnlyModeError();
    const response = await this.request("PUT", key, {
      headers: conditionHeaders(condition), body: exactBuffer(body),
    });
    return { etag: etagOf(response) };
  }

  async deleteObject(key: string): Promise<void> {
    if (this.readOnly) throw new ReadOnlyModeError();
    await this.request("DELETE", key);
  }
}
