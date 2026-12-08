import { describe, expect, it, vi } from "vitest";
import { S3Client, type HttpRequest, type HttpResponse } from "../src/s3/client";
import { S3Signer } from "../src/s3/sigv4";
import type { S3Config } from "../src/types";

const config: S3Config = {
  endpoint: "https://storage.example", region: "auto", bucket: "notes",
  accessKeyId: "test-access-key", secretAccessKey: "test-secret-key", forcePathStyle: true,
};

describe("S3 native bridge requests", () => {
  it("omits the body property on HEAD, GET and DELETE, including empty GET responses", async () => {
    const requester = vi.fn(async (_request: HttpRequest) => ({ status: 200, headers: { ETag: '"v1"' } }));
    const client = new S3Client(config, requester);
    await client.headBucket();
    await expect(client.getObject("empty")).resolves.toEqual({ etag: '"v1"', body: new Uint8Array(0) });
    await client.deleteObject("empty");
    expect(requester.mock.calls.map(([request]) => [request.method, "body" in request]))
      .toEqual([["HEAD", false], ["GET", false], ["DELETE", false]]);
  });

  it("reports missing list data and ETags through their normal validation errors", async () => {
    const client = new S3Client(config, async () => ({ status: 200 }));
    await expect(client.listObjectsV2()).rejects.toThrow("Invalid S3 list response");
    await expect(client.headObject("manifest.enc")).rejects.toThrow("omitted the ETag");
  });
});

describe("interactive S3 connection tests", () => {
  it("reports a credential-free transport cause after a single failed attempt", async () => {
    const requester = vi.fn().mockRejectedValue(new Error(
      "net::ERR_CONNECTION_REFUSED " + config.endpoint + "?token=private " + config.secretAccessKey));
    const result = new S3Client(config, requester, { baseDelayMs: 0 }).testConnection();
    await expect(result).rejects.toMatchObject({
      name: "NetworkError", message: "S3 network request failed: connection refused",
    });
    expect(requester).toHaveBeenCalledTimes(1);
  });

  it.each([500, 503, 504])("surfaces an empty HEAD HTTP %i without retries or fallbacks", async status => {
    const requester = vi.fn().mockResolvedValue({ status, headers: undefined, arrayBuffer: undefined });
    await expect(new S3Client(config, requester, { baseDelayMs: 0 }).testConnection())
      .rejects.toMatchObject({ name: "S3HttpError", status });
    expect(requester).toHaveBeenCalledTimes(1);
  });

  it("reports NoSuchBucket from HeadBucket without probing object permissions", async () => {
    const xml = "<Error><Code>NoSuchBucket</Code></Error>";
    const requester = vi.fn(async (_request: HttpRequest) => ({ status: 404, arrayBuffer: new TextEncoder().encode(xml).buffer }));
    await expect(new S3Client(config, requester).testConnection())
      .rejects.toMatchObject({ status: 404, code: "NoSuchBucket" });
    expect(requester.mock.calls.map(([request]) => request.method)).toEqual(["HEAD"]);
  });

  it.each([400, 403, 405, 501])("checks ListObjectsV2 after HTTP %i with no headers or body", async status => {
    const xml = "<ListBucketResult></ListBucketResult>";
    const requester = vi.fn(async (request: HttpRequest) => request.method === "HEAD"
      ? { status } : { status: 200, arrayBuffer: new TextEncoder().encode(xml).buffer });
    await new S3Client(config, requester).testConnection();
    expect(requester.mock.calls.map(([request]) => request.method)).toEqual(["HEAD", "GET"]);
    const query = new URL(requester.mock.calls[1][0].url).searchParams;
    expect(Object.fromEntries(query)).toEqual({ "list-type": "2", "max-keys": "1", prefix: "" });
  });

  it.each([
    { requestTimeoutMs: undefined, expected: 10_000 },
    { requestTimeoutMs: 30_000, expected: 10_000 },
    { requestTimeoutMs: 250, expected: 250 },
  ])("times out a stalled HEAD once at $expected ms (configured $requestTimeoutMs)", async ({ requestTimeoutMs, expected }) => {
    vi.useFakeTimers();
    const sign = vi.spyOn(S3Signer.prototype, "sign").mockResolvedValue({});
    try {
      const requester = vi.fn(() => new Promise<HttpResponse>(() => {}));
      const client = new S3Client(config, requester, { requestTimeoutMs, baseDelayMs: 0 });
      const result = client.testConnection();
      const failure = expect(result).rejects.toThrow("timed out");
      const rejected = vi.fn();
      void result.catch(rejected);
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(rejected).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(rejected).toHaveBeenCalledOnce();
      await failure;
      expect(requester).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      sign.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shares the ten-second deadline with a stalled fallback", async () => {
    vi.useFakeTimers();
    const sign = vi.spyOn(S3Signer.prototype, "sign").mockResolvedValue({});
    try {
      const requester = vi.fn((request: HttpRequest) => new Promise<HttpResponse>(resolve => {
        if (request.method === "HEAD") setTimeout(() => resolve({ status: 403 }), 9_000);
      }));
      const client = new S3Client(config, requester);
      const failure = expect(client.testConnection()).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(9_000);
      expect(requester.mock.calls.map(([request]) => request.method)).toEqual(["HEAD", "GET"]);
      await vi.advanceTimersByTimeAsync(1_000);
      await failure;
      expect(requester).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      sign.mockRestore();
      vi.useRealTimers();
    }
  });
});
