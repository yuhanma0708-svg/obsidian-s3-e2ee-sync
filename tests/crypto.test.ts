import { describe, expect, it, vi } from "vitest";
import {
  clearCryptoKeyCache, decrypt, deriveKey, encrypt, fromBase64, fromBase64Url, generateKey, hmacSha256,
  objectKey, sha256Hex, toBase64, toBase64Url, toHex,
} from "../src/crypto/aes";

const utf8 = new TextEncoder();
const fromHex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], byte => parseInt(byte, 16));

describe("authenticated file encryption", () => {
  it("decrypts the AES-256-GCM zero-key, zero-IV known-answer vector", async () => {
    const ciphertext = "cea7403d4d606b6e074ec5d3baf39d18";
    const tag = "d0d1c8a799996bf0265b98b5d48ab919";
    const wire = fromHex("00".repeat(12) + ciphertext + tag);
    await expect(decrypt(new Uint8Array(32), "", wire)).resolves.toEqual(new Uint8Array(16));
  });

  it("uses fresh 96-bit IVs, a 128-bit tag, and handles binary attachments and empty files", async () => {
    const key = generateKey();
    const path = "附件/相片.png";
    const attachment = Uint8Array.of(0, 255, 1, 127, 128);
    expect(key).toHaveLength(32);
    expect(generateKey()).not.toEqual(key);
    const first = await encrypt(key, path, attachment);
    const second = await encrypt(key, path, attachment);
    expect(first.byteLength).toBe(12 + attachment.length + 16);
    expect(first.slice(0, 12)).not.toEqual(second.slice(0, 12));
    await expect(decrypt(key, path, first)).resolves.toEqual(attachment);
    const empty = await encrypt(key, "空.md", new Uint8Array());
    expect(empty).toHaveLength(28);
    await expect(decrypt(key, "空.md", empty)).resolves.toHaveLength(0);
  });

  it("rejects path substitution, the wrong key, truncated ciphertext, and modifications to IV/ciphertext/tag", async () => {
    const key = generateKey();
    const wire = await encrypt(key, "note.md", utf8.encode("private"));
    await expect(decrypt(key, "manifest.enc", wire)).rejects.toThrow();
    await expect(decrypt(generateKey(), "note.md", wire)).rejects.toThrow();
    await expect(decrypt(key, "note.md", wire.slice(0, 27))).rejects.toThrow();
    for (const offset of [0, 12, wire.length - 1]) {
      const changed = wire.slice();
      changed[offset] ^= 1;
      await expect(decrypt(key, "note.md", changed)).rejects.toThrow();
    }
    await expect(encrypt(new Uint8Array(16), "note.md", new Uint8Array())).rejects.toThrow();
  });

  it("imports one AES key for concurrent encryptions and decryptions with byte-equal key copies", async () => {
    const material = generateKey();
    const spy = vi.spyOn(globalThis.crypto.subtle, "importKey");
    try {
      const wires = await Promise.all(Array.from({ length: 24 }, (_, i) =>
        encrypt(material.slice(), "note-" + i, Uint8Array.of(i))));
      await Promise.all(wires.map((wire, i) => decrypt(material.slice(), "note-" + i, wire)));
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("reimports both AES and HMAC keys after the crypto cache is cleared", async () => {
    const key = generateKey();
    const importKey = vi.spyOn(crypto.subtle, "importKey");
    const base64 = vi.spyOn(globalThis, "btoa");
    const signAndEncrypt = () => Promise.all([
      hmacSha256(key, utf8.encode("a")), encrypt(key, "a", utf8.encode("a")),
    ]);
    try {
      await signAndEncrypt();
      await signAndEncrypt();
      expect(importKey).toHaveBeenCalledTimes(2);
      clearCryptoKeyCache();
      await signAndEncrypt();
      expect(importKey).toHaveBeenCalledTimes(4);
      expect(base64).not.toHaveBeenCalled();
    } finally {
      importKey.mockRestore();
      base64.mockRestore();
    }
  });
});

describe("hashing, derivation and encoding", () => {
  it("matches SHA-256 and RFC 4231 HMAC test vectors and uses the HMAC as the object name", async () => {
    expect(await sha256Hex(utf8.encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const key = new Uint8Array(20).fill(0x0b);
    const expected = "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7";
    expect(toHex(await hmacSha256(key, utf8.encode("Hi There")))).toBe(expected);
    expect(await objectKey(key, "Hi There")).toBe("objects/" + expected + ".enc");
    expect(await objectKey(key, "hi there")).not.toBe(await objectKey(key, "Hi There"));
  });

  it("derives a 32-byte PBKDF2-SHA-256 key and enforces the salt and passphrase requirements", async () => {
    const salt = Uint8Array.from({ length: 16 }, (_, i) => i);
    const key = await deriveKey("correct horse battery staple", salt);
    // Independent hashlib.pbkdf2_hmac result with this salt, 600000 iterations and dklen 32.
    expect(toHex(key)).toBe("ef177144eec9420cbc1093d2a8b344a92bc506d0d4ec9c028dd19f8324d8c1e6");
    await expect(deriveKey("", salt)).rejects.toThrow();
    await expect(deriveKey("1234567", salt)).rejects.toThrow(/8/);
    await expect(deriveKey("🔐🔐🔐🔐", salt)).rejects.toThrow(/8/);
    await expect(deriveKey("long pass", salt.subarray(1))).rejects.toThrow(/16/);
  });

  it("handles large binary input across chunk boundaries and uses unpadded Base64URL", async () => {
    const bytes = Uint8Array.from({ length: 512 * 1024 + 2 }, (_, i) => (i * 37) % 256);
    expect(await sha256Hex(fromBase64(toBase64(bytes)))).toBe(await sha256Hex(bytes));
    expect(await sha256Hex(fromBase64Url(toBase64Url(bytes)))).toBe(await sha256Hex(bytes));
    expect(toBase64(Uint8Array.of(251, 255))).toBe("+/8=");
    expect(toBase64Url(Uint8Array.of(251, 255))).toBe("-_8");
    expect(fromBase64Url("-_8")).toEqual(Uint8Array.of(251, 255));
    for (const malformed of ["AB==", "A", "a=b=", " AA="]) expect(() => fromBase64(malformed)).toThrow();
    for (const malformed of ["A", "+/8=", "AB", "a.b"]) expect(() => fromBase64Url(malformed)).toThrow();
  });
});
