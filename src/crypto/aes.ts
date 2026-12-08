const encoder = new TextEncoder();
let keys = new Map<string, Promise<CryptoKey>>();
export const MIN_PASSPHRASE_LENGTH = 8;

export function clearCryptoKeyCache(): void {
  // In-flight fingerprints/imports can finish using their old map after unload.
  keys = new Map();
}

// Web Crypto requires an ArrayBuffer-backed view. Keep ordinary file buffers zero-copy.
function webBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  return input.buffer instanceof ArrayBuffer
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);
}

async function cachedKey(raw: Uint8Array, algorithm: 'AES-GCM' | 'HMAC'): Promise<CryptoKey> {
  if (algorithm === 'AES-GCM' && raw.length !== 32) throw new Error('加密密钥必须为 256 位');
  const cache = keys;
  const material = new Uint8Array(raw);
  const id = algorithm + ':' + await sha256Hex(material);
  const existing = cache.get(id);
  if (existing) return existing;
  const value = globalThis.crypto.subtle.importKey('raw', material,
    algorithm === 'AES-GCM' ? algorithm : { name: 'HMAC', hash: 'SHA-256' },
    false, algorithm === 'AES-GCM' ? ['encrypt', 'decrypt'] : ['sign']);
  if (cache.size >= 16) cache.delete(cache.keys().next().value!);
  cache.set(id, value);
  value.catch(() => { if (cache.get(id) === value) cache.delete(id); });
  return value;
}

export function generateKey(): Uint8Array<ArrayBuffer> {
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}

export async function encrypt(raw: Uint8Array, path: string, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(path), tagLength: 128 },
    await cachedKey(raw, 'AES-GCM'), webBytes(plaintext));
  const wire = new Uint8Array(12 + encrypted.byteLength);
  wire.set(iv);
  wire.set(new Uint8Array(encrypted), 12);
  return wire;
}

export async function decrypt(raw: Uint8Array, path: string, wire: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (wire.byteLength < 28) throw new Error('密文长度不足');
  const key = await cachedKey(raw, 'AES-GCM');
  try {
    return new Uint8Array(await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: webBytes(wire.subarray(0, 12)), additionalData: encoder.encode(path), tagLength: 128 },
      key, webBytes(wire.subarray(12))));
  } catch {
    throw new Error('密文认证失败，请核对加密密钥。');
  }
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', webBytes(data))));
}

export async function hmacSha256(raw: Uint8Array, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', await cachedKey(raw, 'HMAC'), webBytes(data)));
}

export async function objectKey(raw: Uint8Array, path: string): Promise<string> {
  const digest = await hmacSha256(raw, encoder.encode(path));
  return 'objects/' + toHex(digest) + '.enc';
}

export async function deriveKey(passphrase: string, salt: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (Array.from(passphrase).length < MIN_PASSPHRASE_LENGTH) throw new Error('口令至少需要 8 个字符');
  if (salt.length < 16) throw new Error('盐值至少需要 16 字节');
  const material = await globalThis.crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await globalThis.crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: webBytes(salt), iterations: 600_000 }, material, 256));
}

export function toBase64(bytes: Uint8Array): string {
  // A multiple of three keeps every chunk except the last free of padding.
  const stride = 3 * 8192;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += stride) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + stride))));
  }
  return parts.join('');
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  if (text.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new Error('Base64 格式无效');
  const bytes = Uint8Array.from(atob(text), c => c.charCodeAt(0));
  if (toBase64(bytes) !== text) throw new Error('Base64 编码无效');
  return bytes;
}

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[\w-]+$/.test(text) || text.length % 4 === 1) throw new Error('Base64URL 格式无效');
  return fromBase64(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4));
}
