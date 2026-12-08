import { describe, expect, it, vi } from "vitest";
import { buildS3Url, canonicalQuery, S3Signer } from "../src/s3/sigv4";
import { NetworkError, ReadOnlyModeError, S3Client, type HttpRequest, type HttpResponse } from "../src/s3/client";
import { retryWithBackoff } from "../src/utils/concurrency";
import type { S3Config } from "../src/types";

// Published example credentials, inputs, and signatures:
// https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html
const aws: S3Config = {
  endpoint: "https://s3.amazonaws.com", bucket: "examplebucket", region: "us-east-1",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  forcePathStyle: false,
};
const time = new Date("2013-05-24T00:00:00Z");
const text = new TextEncoder();

describe("S3 Signature Version 4", () => {
  it("matches AWS GetObject's byte-range signature", async () => {
    const url = buildS3Url(aws, "test.txt");
    const signed = await new S3Signer(aws).sign("GET", url, { Range: "bytes=0-9" }, undefined, time);
    expect(Object.getPrototypeOf(signed)).toBe(Object.prototype);
    expect(signed.authorization).toBe("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/" +
      "20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
      "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });

  it.each(["__proto__", "constructor", "PrOtOtYpE", "invalid name"])(
    "rejects the extra request header %s", async name => {
      const signer = new S3Signer(aws);
      await expect(signer.sign("HEAD", buildS3Url(aws), { [name]: "value" }))
        .rejects.toThrow("Invalid extra S3 request header");
    });

  it("matches AWS PutObject's payload and encoded-path signature", async () => {
    const body = text.encode("Welcome to Amazon S3.").buffer;
    const url = buildS3Url(aws, "test$file.text");
    const headers = { Date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" };
    const signed = await new S3Signer(aws).sign("PUT", url, headers, body, time);
    expect(signed["x-amz-content-sha256"]).toBe("44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");
    expect(signed.authorization).toMatch(/Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/);
  });

  it("matches AWS GetBucketLifecycle's empty subresource query", async () => {
    const url = buildS3Url(aws, "", [["lifecycle", ""]]);
    const signed = await new S3Signer(aws).sign("GET", url, {}, undefined, time);
    expect(signed.authorization).toMatch(/Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543$/);
  });

  it("encodes RFC 3986 bytes before sorting names and duplicate values", () => {
    const pairs = [
      ["z", " "], ["x", "~"], ["!", "中文"], ["x", "+"], ["z", "!'()*"], ["a", ""], ["x", "/"],
    ] as const;
    const encoded = "%21=%E4%B8%AD%E6%96%87&a=&x=%2B&x=%2F&x=~&z=%20&z=%21%27%28%29%2A";
    expect(canonicalQuery(pairs)).toBe(encoded);
    expect(buildS3Url(aws, "a//%/图 #?.md", pairs).href).toBe(
      "https://examplebucket.s3.amazonaws.com/a//%25/%E5%9B%BE%20%23%3F.md?" + encoded);
  });

  it("retains MinIO custom port and proxy prefix in path-style URLs", async () => {
    const config = { ...aws, endpoint: "http://127.0.0.1:9000/gateway%20one/", forcePathStyle: true };
    const url = buildS3Url(config, "objects/a.enc");
    expect(url.href).toBe("http://127.0.0.1:9000/gateway%20one/examplebucket/objects/a.enc");
    const signed = await new S3Signer(config).sign("HEAD", url);
    expect(signed.host).toBe("127.0.0.1:9000");
  });

  it("addresses dotted buckets in the path on HTTPS, including behind a proxy prefix", () => {
    const config = { ...aws, bucket: "my.notes", endpoint: "https://s3.example.com:9443/prefix/" };
    expect(buildS3Url(config, "manifest.enc").href).toBe("https://s3.example.com:9443/prefix/my.notes/manifest.enc");
    expect(buildS3Url({ ...config, endpoint: "http://s3.example.com" }, "manifest.enc").hostname)
      .toBe("my.notes.s3.example.com");
  });

  it("supports AWS path style and R2 account endpoints with the auto signing region", async () => {
    expect(buildS3Url({ ...aws, forcePathStyle: true }, "manifest.enc").href)
      .toBe("https://s3.amazonaws.com/examplebucket/manifest.enc");
    const r2 = { ...aws, endpoint: "https://accountid.r2.cloudflarestorage.com", region: "auto" };
    const url = buildS3Url(r2, "manifest.enc");
    expect(url.href).toBe("https://examplebucket.accountid.r2.cloudflarestorage.com/manifest.enc");
    expect(buildS3Url({ ...r2, forcePathStyle: true }, "manifest.enc").href)
      .toBe("https://accountid.r2.cloudflarestorage.com/examplebucket/manifest.enc");
    expect((await new S3Signer(r2).sign("GET", url, {}, undefined, time)).authorization)
      .toContain("20130524/auto/s3/aws4_request");
  });

  it("canonicalizes reordered parameters and request header whitespace identically", async () => {
    const signer = new S3Signer(aws);
    const url1 = new URL("https://examplebucket.s3.amazonaws.com/?z=a%20b&a=b&a=a");
    const url2 = new URL("https://examplebucket.s3.amazonaws.com/?a=a&a=b&z=a%20b");
    const one = await signer.sign("GET", url1, { "X-Test": "  a\t  b  " }, undefined, time);
    const two = await signer.sign("GET", url2, { "x-test": "a b" }, undefined, time);
    expect(one.authorization).toBe(two.authorization);
    const tomorrow = await signer.sign("GET", url1, {}, undefined, new Date(time.getTime() + 86_400_000));
    expect(tomorrow.authorization).toContain("/20130525/");
  });
});

function response(status = 200, body = "", headers: Record<string, string> = {}): HttpResponse {
  return { status, headers, arrayBuffer: text.encode(body).buffer };
}

describe("injectable native HTTP transport", () => {
  it("preserves ETag quotes, sends a sliced payload's exact bytes, and signs each conditional write", async () => {
    const requester = vi.fn(async (_request: HttpRequest) => response(200, "encrypted", { ETag: '"tag"' }));
    const client = new S3Client(aws, requester);
    await expect(client.headObject("manifest.enc")).resolves.toEqual({ etag: '"tag"' });
    await expect(client.getObject("manifest.enc")).resolves.toEqual({ etag: '"tag"', body: text.encode("encrypted") });
    const bytes = Uint8Array.of(1, 2, 3, 4).subarray(1, 3);
    await expect(client.putObject("manifest.enc", bytes, { ifMatch: '"old"' })).resolves.toEqual({ etag: '"tag"' });
    const put = requester.mock.calls[2][0];
    expect(new Uint8Array(put.body!)).toEqual(Uint8Array.of(2, 3));
    expect(put.headers.authorization).toContain("SignedHeaders=host;if-match;x-amz-content-sha256;x-amz-date");
    expect(put.headers["if-match"]).toBe('"old"');
    expect(put.headers.host).toBeUndefined();
    expect(put.throw).toBe(false);
    await client.putObject("manifest.enc", bytes, { ifNoneMatch: "*" });
    expect(requester.mock.calls[3][0].headers["if-none-match"]).toBe("*");
    await client.deleteObject("objects/gone.enc");
    expect(requester.mock.calls[4][0].method).toBe("DELETE");
    expect(requester.mock.calls[4][0].headers["if-match"]).toBeUndefined();
  });

  it("blocks both writes in pull-only mode before invoking transport", async () => {
    const requester = vi.fn();
    const client = new S3Client(aws, requester, { readOnly: true });
    await expect(client.putObject("manifest.enc", Uint8Array.of(0))).rejects.toBeInstanceOf(ReadOnlyModeError);
    await expect(client.deleteObject("objects/x.enc")).rejects.toBeInstanceOf(ReadOnlyModeError);
    expect(requester).not.toHaveBeenCalled();
  });

  it("falls back from HeadBucket to a one-item listing on restricted endpoints", async () => {
    const requester = vi.fn(async (req: HttpRequest) => req.method === "HEAD" ? response(403) :
      response(200, "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"));
    await new S3Client(aws, requester).testConnection();
    expect(requester.mock.calls.map(([req]) => req.method)).toEqual(["HEAD", "GET"]);
    expect(requester.mock.calls[1][0].url).toContain("?list-type=2&max-keys=1");
  });

  it.each([200, 404])("accepts object-scoped access when the manifest HEAD returns %i", async status => {
    const requester = vi.fn(async (req: HttpRequest) => response(req.url.endsWith("/manifest.enc") ? status : 403));
    await new S3Client(aws, requester).testConnection();
    expect(requester.mock.calls.map(([req]) => [req.method, new URL(req.url).pathname]))
      .toEqual([["HEAD", "/"], ["GET", "/"], ["HEAD", "/manifest.enc"]]);
  });

  it("propagates object-level permission errors", async () => {
    const requester = vi.fn(async () => response(403));
    await expect(new S3Client(aws, requester).testConnection()).rejects.toMatchObject({ status: 403 });
    expect(requester).toHaveBeenCalledTimes(3);
  });

  it.each(["RequestTimeTooSkewed", "SignatureDoesNotMatch", "AccessDenied", "NoSuchBucket"])(
    "extracts %s and bounded message text from S3 XML", async code => {
      const xml = "<Error><Code>" + code + "</Code><Message>Try &amp; retry\n" +
        "x".repeat(250) + "</Message><Other>" + aws.secretAccessKey + "</Other></Error>";
      const requester = vi.fn(async () => response(403, xml));
      const result = new S3Client(aws, requester).getObject("manifest.enc");
      await expect(result).rejects.toMatchObject({ status: 403, code, serviceMessage: "Try & retry " + "x".repeat(168) });
      await expect(result).rejects.toThrow(code);
      await expect(result).rejects.not.toThrow(aws.secretAccessKey);
    });

  it.each([aws.secretAccessKey, aws.accessKeyId, encodeURIComponent(aws.secretAccessKey), "Authorization: Bearer Foo"])(
    "omits service messages containing credentials", async sensitive => {
      const xml = "<Error><Code>AccessDenied</Code><Message>" + sensitive + "</Message></Error>";
      await expect(new S3Client(aws, async () => response(403, xml)).headBucket())
        .rejects.toMatchObject({ code: "AccessDenied", serviceMessage: undefined });
    });

  it.each([429, 503])("observes Retry-After seconds for HTTP %i", async status => {
    vi.useFakeTimers();
    const sign = vi.spyOn(S3Signer.prototype, "sign").mockResolvedValue({});
    try {
      const requester = vi.fn().mockResolvedValueOnce(response(status, "", { "rEtRy-AfTeR": "1" }))
        .mockResolvedValueOnce(response(200));
      const request = new S3Client(aws, requester, { baseDelayMs: 0 }).headBucket();
      await vi.advanceTimersByTimeAsync(999);
      expect(requester).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await request;
      expect(requester).toHaveBeenCalledTimes(2);
    } finally {
      sign.mockRestore();
      vi.useRealTimers();
    }
  });

  it("uses a default 500ms backoff base with jitter", async () => {
    vi.useFakeTimers();
    const jitter = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      const operation = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce("ready");
      const request = retryWithBackoff(operation, () => true);
      await vi.advanceTimersByTimeAsync(374);
      expect(operation).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(request).resolves.toBe("ready");
    } finally {
      jitter.mockRestore();
      vi.useRealTimers();
    }
  });

  it("times out a stalled request, retries, and clears the timer after a successful attempt", async () => {
    const requester = vi.fn().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce(response(200));
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    try {
      await new S3Client(aws, requester, { requestTimeoutMs: 5, baseDelayMs: 0 }).headBucket();
      expect(requester).toHaveBeenCalledTimes(2);
      expect(cleared).toHaveBeenCalledTimes(2);
    } finally {
      cleared.mockRestore();
    }
  });

  it("reports NetworkError after four timed-out attempts", async () => {
    const requester = vi.fn(() => new Promise<HttpResponse>(() => {}));
    await expect(new S3Client(aws, requester, { requestTimeoutMs: 5, baseDelayMs: 0 }).headBucket())
      .rejects.toBeInstanceOf(NetworkError);
    expect(requester).toHaveBeenCalledTimes(4);
  });

  it("joins a timed-out native DELETE across retries and new clients until it completes", async () => {
    vi.useFakeTimers();
    const sign = vi.spyOn(S3Signer.prototype, "sign").mockResolvedValue({});
    try {
      let finish!: (result: HttpResponse) => void;
      const pending = new Promise<HttpResponse>(resolve => { finish = resolve; });
      const requester = vi.fn(() => pending);
      const nextRequester = vi.fn(async () => response(204));
      const options = { requestTimeoutMs: 5, baseDelayMs: 0 };
      const key = "objects/deferred.enc";
      const first = new S3Client(aws, requester, options);
      const failure = expect(first.deleteObject(key)).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(20);
      await failure;
      expect(requester).toHaveBeenCalledTimes(1);

      const next = new S3Client(aws, nextRequester, options);
      const resumed = next.deleteObject(key);
      await vi.advanceTimersByTimeAsync(3);
      finish(response(204));
      await resumed;
      expect(nextRequester).not.toHaveBeenCalled();
      await next.deleteObject(key);
      expect(nextRequester).toHaveBeenCalledTimes(1);
    } finally {
      sign.mockRestore();
      vi.useRealTimers();
    }
  });

  it("adds a second per started 100 KiB of request body and caps attempts at five minutes", async () => {
    const sign = vi.spyOn(S3Signer.prototype, "sign").mockResolvedValue({});
    const scheduled = vi.spyOn(globalThis, "setTimeout");
    try {
      const client = new S3Client(aws, async () => response(200, "", { ETag: '"ok"' }));
      await client.headBucket();
      await client.putObject("objects/small.enc", new Uint8Array(100 * 1024 + 1));
      await client.putObject("objects/large.enc", new Uint8Array(28 * 1024 * 1024));
      expect(scheduled.mock.calls.map(call => call[1])).toEqual([30_000, 32_000, 300_000]);
    } finally {
      sign.mockRestore();
      scheduled.mockRestore();
    }
  });

  it("parses namespaced list XML, preserves key whitespace and decodes all five XML entities exactly once", async () => {
    const xml = '<s:ListBucketResult xmlns:s="urn:s3"><s:Contents>' +
      '<s:Key> &amp;&lt;&gt;&quot;&apos;&amp;lt; </s:Key><s:Size>42</s:Size><s:ETag>&quot;v&quot;</s:ETag>' +
      '</s:Contents><s:IsTruncated>true</s:IsTruncated><s:NextContinuationToken>a+b&amp;c</s:NextContinuationToken></s:ListBucketResult>';
    const requester = vi.fn(async (_req: HttpRequest) => response(200, xml));
    const result = await new S3Client(aws, requester).listObjectsV2({ prefix: "a/", continuationToken: "x+y=" });
    expect(result).toEqual({ objects: [{ key: " &<>\"'&lt; ", size: 42, etag: '"v"' }], nextContinuationToken: "a+b&c" });
    expect(requester.mock.calls[0][0].url).toContain("?continuation-token=x%2By%3D&list-type=2&prefix=a%2F");
  });

  it("rejects invalid XML and responses without ETags", async () => {
    const client = new S3Client(aws, async () => response(200, "<html>wrong endpoint</html>"));
    await expect(client.listObjectsV2()).rejects.toThrow(/list response/);
    await expect(client.headObject("manifest.enc")).rejects.toThrow("ETag");
  });

  it.each([401, 403, 404, 412])("surfaces HTTP %s without retry", async status => {
    const requester = vi.fn(async () => response(status));
    const client = new S3Client(aws, requester);
    await expect(client.getObject("manifest.enc")).rejects.toMatchObject({ status });
    expect(requester).toHaveBeenCalledTimes(1);
    if (status === 404) await expect(client.headObject("manifest.enc")).resolves.toBeNull();
  });

  it("retries an unacknowledged network request and transient HTTP errors", async () => {
    const requester = vi.fn().mockRejectedValueOnce(new TypeError("network timeout"))
      .mockResolvedValueOnce(response(503)).mockResolvedValueOnce(response(200));
    await new S3Client(aws, requester, { baseDelayMs: 0 }).headBucket();
    expect(requester).toHaveBeenCalledTimes(3);
  });
});
