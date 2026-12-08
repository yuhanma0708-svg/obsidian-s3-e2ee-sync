import { fromBase64, fromBase64Url, toBase64Url } from '../crypto/aes';
import { buildS3Url } from '../s3/sigv4';
import type { S3Config } from '../types';

export interface SyncKey extends S3Config {
  version: 1;
  encryptionKey: string;
}

const limit = 32 * 1024;

function validate(input: unknown): SyncKey {
  if (!input || typeof input !== 'object') throw new Error('同步密钥格式无效');
  const data = input as Record<string, unknown>;
  if (data.version !== 1) throw new Error('不支持的同步密钥版本');
  const field = (name: string): string => {
    const value = data[name];
    if (typeof value !== 'string' || !value.trim()) throw new Error('同步密钥字段无效 (' + name + ')');
    return value;
  };
  if (typeof data.forcePathStyle !== 'boolean') throw new Error('Force Path Style 设置无效');
  const encryptionKey = field('encryptionKey');
  if (fromBase64(encryptionKey).length !== 32) throw new Error('加密密钥必须为 256 位');
  const config: SyncKey = {
    version: 1, endpoint: field('endpoint'), bucket: field('bucket'), region: field('region'), accessKeyId: field('accessKeyId'),
    secretAccessKey: field('secretAccessKey'), forcePathStyle: data.forcePathStyle, encryptionKey,
  };
  buildS3Url(config);
  return config;
}

async function readLimited(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error('同步密钥过长');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

export async function encodeSyncKey(config: S3Config & { encryptionKey: string }, compress = true): Promise<string> {
  const raw = new TextEncoder().encode(JSON.stringify(validate({ ...config, version: 1 })));
  if (raw.byteLength > limit) throw new Error('同步密钥过长');
  if (!compress) return 'obs3://1.r.' + toBase64Url(raw);
  try {
    const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return 'obs3://1.z.' + toBase64Url(await readLimited(stream));
  } catch {
    // Older mobile WebViews may expose CompressionStream without deflate-raw support.
    return 'obs3://1.r.' + toBase64Url(raw);
  }
}

export async function decodeSyncKey(input: string): Promise<SyncKey> {
  const key = input.trim();
  if (key.length > 2 * limit) throw new Error('同步密钥过长');
  const match = /^obs3:\/\/(\d+)\.([zr])\.([\w-]+)$/.exec(key);
  if (!match) throw new Error('无效的 obs3:// 同步密钥');
  if (match[1] !== '1') throw new Error('不支持的同步密钥版本');
  let raw = fromBase64Url(match[3]);
  if (raw.byteLength > limit) throw new Error('同步密钥过长');
  if (match[2] === 'z') {
    let decompressor: DecompressionStream;
    try { decompressor = new DecompressionStream('deflate-raw'); }
    catch { throw new Error('当前 WebView 不支持解压缩，请更新 Obsidian 或使用原始格式同步密钥'); }
    raw = await readLimited(new Blob([raw]).stream().pipeThrough(decompressor));
  }
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new Error('同步密钥 JSON 格式无效');
  }
  return validate(data);
}
