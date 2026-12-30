import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createStaticServer, resolveRequestFile } = require('./staticServer.cjs');
const root = mkdtempSync(path.join(os.tmpdir(), 'cot-desktop-server-'));
const outside = path.join(path.dirname(root), `${path.basename(root)}-outside.txt`);

try {
  mkdirSync(path.join(root, 'assets'), { recursive: true });
  mkdirSync(path.join(root, 'de'), { recursive: true });
  writeFileSync(path.join(root, 'index.html'), '<main>game</main>');
  writeFileSync(path.join(root, 'home.html'), '<main>home</main>');
  writeFileSync(path.join(root, 'docs-multiplayer.html'), '<main>multiplayer</main>');
  writeFileSync(path.join(root, 'de', 'studio.html'), '<main>studio</main>');
  writeFileSync(path.join(root, 'assets', 'kernel.wasm'), Buffer.from([0, 97, 115, 109]));
  writeFileSync(outside, 'outside');

  assert.equal(resolveRequestFile(root, '/'), path.join(root, 'index.html'));
  assert.equal(resolveRequestFile(root, '/studio'), path.join(root, 'index.html'));
  assert.equal(resolveRequestFile(root, '/docs/multiplayer'), path.join(root, 'docs-multiplayer.html'));
  assert.equal(resolveRequestFile(root, '/de/studio'), path.join(root, 'de', 'studio.html'));
  assert.equal(resolveRequestFile(root, `/%2e%2e/${path.basename(outside)}`), null);
  assert.equal(resolveRequestFile(root, '/%00index.html'), null);

  const server = createStaticServer({ root, headers: { 'Content-Security-Policy': "default-src 'self'" } });
  const baseUrl = await server.listen();
  try {
    assert.equal(await server.listen(), baseUrl, 'reopening a window reuses the already-listening local server');
    const game = await fetch(`${baseUrl}/`);
    assert.equal(game.status, 200);
    assert.equal(await game.text(), '<main>game</main>');
    assert.equal(game.headers.get('content-security-policy'), "default-src 'self'");
    assert.equal(game.headers.get('x-content-type-options'), 'nosniff');

    const wasm = await fetch(`${baseUrl}/assets/kernel.wasm`);
    assert.equal(wasm.headers.get('content-type'), 'application/wasm');
    assert.deepEqual([...new Uint8Array(await wasm.arrayBuffer())], [0, 97, 115, 109]);

    assert.equal((await fetch(`${baseUrl}/unknown`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/`, { method: 'POST' })).status, 405);
  } finally {
    await server.close();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { force: true });
}

console.log('desktop static server: routes, security headers, WASM MIME, methods, and path containment pass');
