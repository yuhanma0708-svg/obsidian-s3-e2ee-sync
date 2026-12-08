import { afterEach, describe, expect, it, vi } from "vitest";
import { fromBase64Url, toBase64, toBase64Url } from "../src/crypto/aes";
import { decodeSyncKey, encodeSyncKey, type SyncKey } from "../src/sync/syncKey";

const config: SyncKey = {
  version: 1, endpoint: "https://example.net:9443/s3", region: "auto", bucket: "vault",
  accessKeyId: "id", secretAccessKey: "a/very+private=secret", forcePathStyle: true,
  encryptionKey: toBase64(Uint8Array.from({ length: 32 }, (_, i) => i)),
};
const utf8 = new TextEncoder();
const rawUri = (json: unknown) => "obs3://1.r." + toBase64Url(utf8.encode(JSON.stringify(json)));
const nativeRawDeflate = (() => {
  try { new CompressionStream("deflate-raw"); new DecompressionStream("deflate-raw"); return true; }
  catch { return false; }
})();

afterEach(() => { vi.unstubAllGlobals(); });

describe("portable obs3 sync keys", () => {
  it.skipIf(!nativeRawDeflate)("uses interoperable native raw DEFLATE and round-trips all fields", async () => {
    const encoded = await encodeSyncKey(config);
    expect(encoded).toMatch(/^obs3:\/\/1\.z\.[A-Za-z0-9_-]+$/);
    const compressed = fromBase64Url(encoded.slice("obs3://1.z.".length));
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    const unwrapped = JSON.parse(await new Response(stream).text());
    expect(unwrapped).toEqual(config);
    await expect(decodeSyncKey(encoded)).resolves.toEqual(config);
  });

  it.each([undefined, class { constructor() { throw new TypeError("unsupported format"); } }])(
    "falls back to raw UTF-8 JSON on WebViews with missing or partial compression support", async compressor => {
      vi.stubGlobal("CompressionStream", compressor);
      vi.stubGlobal("DecompressionStream", undefined);
      const encoded = await encodeSyncKey(config);
      expect(encoded).toMatch(/^obs3:\/\/1\.r\.[A-Za-z0-9_-]+$/);
      await expect(decodeSyncKey(" \n" + encoded + "\n")).resolves.toEqual(config);
    });

  it("transfers only supported credential fields", async () => {
    const extra = { ...config, customIgnorePaths: "local/", nestedPrivateData: "device-only" };
    vi.stubGlobal("CompressionStream", undefined);
    const encoded = await encodeSyncKey(extra);
    const json = JSON.parse(new TextDecoder().decode(fromBase64Url(encoded.split(".")[2])));
    expect(json).toEqual(config);
    await expect(decodeSyncKey(rawUri(extra))).resolves.toEqual(config);
  });

  it("keeps malformed JSON snippets and credentials out of import errors", async () => {
    const bytes = utf8.encode('{"secretAccessKey":' + config.secretAccessKey + '}');
    await expect(decodeSyncKey("obs3://1.r." + toBase64Url(bytes)))
      .rejects.toThrow(/^同步密钥 JSON 格式无效$/);
  });

  it.each([
    "plain", "obs3://1.", "obs3://1.r.invalid.a", "obs3://1.r.A", "obs3://1.q.e30", "obs3://2.r.e30",
    "obs3://1.r.!!!!", "obs3://1.r._w", "obs3://1.r." + toBase64Url(utf8.encode("{")),
    "obs3://1.z." + toBase64Url(utf8.encode("corrupted compressed payload")),
  ])("rejects malformed or unsupported envelopes (%s)", async input => {
    await expect(decodeSyncKey(input)).rejects.toThrow();
  });

  it.each([
    { version: 2 }, { endpoint: "file:///test" }, { endpoint: "https://u:p@example.com" },
    { endpoint: "https://example.com?redirect=1" }, { endpoint: "https://example.com/#label" },
    { bucket: "../vault" }, { bucket: "a/b" }, { bucket: "" }, { region: " " },
    { forcePathStyle: 1 }, { accessKeyId: null }, { secretAccessKey: "" },
    { encryptionKey: "bad!" }, { encryptionKey: toBase64(new Uint8Array(31)) },
    { encryptionKey: toBase64(new Uint8Array(33)) },
  ])("validates decoded payload fields %#", async invalid => {
    await expect(decodeSyncKey(rawUri({ ...config, ...invalid }))).rejects.toThrow();
  });

  it("bounds the envelope, raw data and export payload sizes", async () => {
    await expect(decodeSyncKey("obs3://1.r." + "A".repeat(70_000))).rejects.toThrow();
    const tooLarge = { ...config, secretAccessKey: "a".repeat(33 * 1024) };
    await expect(encodeSyncKey(tooLarge)).rejects.toThrow();
    await expect(decodeSyncKey(rawUri(tooLarge))).rejects.toThrow();
  });

  it.skipIf(!nativeRawDeflate)("bounds inflated data even when a valid compressed envelope is tiny", async () => {
    const large = utf8.encode(JSON.stringify({ ...config, secretAccessKey: "x".repeat(128 * 1024) }));
    const stream = new Blob([large]).stream().pipeThrough(new CompressionStream("deflate-raw"));
    const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
    const encoded = "obs3://1.z." + toBase64Url(compressed);
    expect(encoded.length).toBeLessThan(1024);
    await expect(decodeSyncKey(encoded)).rejects.toThrow();
  });

  it("reports an unsupported decompressor for compressed imports", async () => {
    vi.stubGlobal("DecompressionStream", undefined);
    await expect(decodeSyncKey("obs3://1.z.AA")).rejects.toThrow(/WebView/);
  });
});
