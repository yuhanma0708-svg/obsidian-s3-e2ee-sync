import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, it, expect } from 'vitest';
import { verifyMobileBundle } from '../scripts/verify-mobile-bundle.mjs';

let root;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

it('rejects free Node globals in source and output while allowing lexical bindings and properties', async () => {
  root = await mkdtemp(join(tmpdir(), 's3-mobile-'));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'manifest.json'), '{"isDesktopOnly":false}');
  const bundle = join(root, 'main.js');
  const source = join(root, 'src', 'example.ts');
  const safe = 'function run(process) { return { process, global: process.Buffer }; }';
  await writeFile(bundle, safe);
  await writeFile(source, 'type Buffer = { process: string };\n' + safe);
  await expect(verifyMobileBundle(root)).resolves.toBeUndefined();

  const globals = ['Buffer', 'process', 'global', '__dirname', '__filename', 'setImmediate'];
  await writeFile(source, 'declare const Buffer: unknown;\n' + globals.map(id => 'void typeof ' + id).join('\n'));
  await writeFile(bundle, 'use({' + globals.join(', ') + '});');
  const error = await verifyMobileBundle(root).then(() => undefined, cause => cause);
  for (const id of globals) {
    expect(error.message).toMatch(new RegExp('example\\.ts:\\d+ free Node global ' + id + '\\b'));
    expect(error.message).toMatch(new RegExp('main\\.js:1 free Node global ' + id + '\\b'));
  }
});
