'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const MIME_TYPES = Object.freeze({
  '.avif': 'image/avif',
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
});

const PUBLIC_PAGES = new Set(['brand', 'docs', 'gallery', 'home', 'pad']);
const DOC_TOPICS = new Set([
  'ai', 'audio', 'battlefields', 'build', 'combat', 'controls', 'filming', 'fleet',
  'models', 'modes', 'multiplayer', 'rendering', 'simulation', 'start', 'studio', 'tanks',
]);
const LOCALES = new Set(['cn', 'de', 'es', 'ja', 'pt', 'ru']);

function isWithinRoot(root, filePath) {
  const relative = path.relative(root, filePath);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function routeToFile(pathname) {
  if (pathname === '/' || pathname === '/studio') return 'index.html';

  const page = pathname.match(/^\/(brand|docs|gallery|home|pad)$/);
  if (page && PUBLIC_PAGES.has(page[1])) return `${page[1]}.html`;

  const topic = pathname.match(/^\/docs\/([a-z-]+)$/);
  if (topic && DOC_TOPICS.has(topic[1])) return `docs-${topic[1]}.html`;

  const localizedGame = pathname.match(/^\/(cn|de|es|ja|pt|ru)\/?$/);
  if (localizedGame && LOCALES.has(localizedGame[1])) return `${localizedGame[1]}/index.html`;

  const localizedPage = pathname.match(/^\/(cn|de|es|ja|pt|ru)\/(brand|docs|gallery|home|pad|studio|404)$/);
  if (localizedPage && LOCALES.has(localizedPage[1])) {
    const [, locale, name] = localizedPage;
    return `${locale}/${name === 'studio' ? 'studio' : name}.html`;
  }

  const localizedTopic = pathname.match(/^\/(cn|de|es|ja|pt|ru)\/docs\/([a-z-]+)$/);
  if (localizedTopic && LOCALES.has(localizedTopic[1]) && DOC_TOPICS.has(localizedTopic[2])) {
    return `${localizedTopic[1]}/docs-${localizedTopic[2]}.html`;
  }

  return pathname.replace(/^\/+/, '');
}

function resolveRequestFile(root, pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decodedPath.includes('\0') || decodedPath.includes('\\')) return null;

  const relativePath = routeToFile(decodedPath);
  const candidate = path.resolve(root, relativePath);
  if (!isWithinRoot(root, candidate)) return null;

  try {
    const resolved = fs.realpathSync(candidate);
    if (!isWithinRoot(root, resolved) || !fs.statSync(resolved).isFile()) return null;
    return resolved;
  } catch {
    return null;
  }
}

function createStaticServer({ root, headers = {}, port = 0 }) {
  const resolvedRoot = fs.realpathSync(root);
  if (!fs.statSync(resolvedRoot).isDirectory()) throw new TypeError('Desktop app assets root must be a directory');

  let origin = null;
  const server = http.createServer((request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }

    let pathname;
    try {
      pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      response.writeHead(400).end();
      return;
    }

    const file = resolveRequestFile(resolvedRoot, pathname);
    if (!file) {
      response.writeHead(404, { 'Cache-Control': 'no-store' }).end('Not found');
      return;
    }

    let stat;
    try {
      stat = fs.statSync(file);
    } catch (error) {
      console.error(`Desktop asset stat failed for ${pathname}:`, error);
      response.writeHead(500).end('Asset unavailable');
      return;
    }

    response.writeHead(200, {
      ...headers,
      'Cache-Control': 'no-cache',
      'Content-Length': stat.size,
      'Content-Type': MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }

    const stream = fs.createReadStream(file);
    stream.on('error', (error) => {
      console.error(`Desktop asset read failed for ${pathname}:`, error);
      if (!response.headersSent) response.writeHead(500);
      response.destroy(error);
    });
    stream.pipe(response);
  });

  return {
    listen() {
      if (server.listening && origin) return Promise.resolve(origin);
      return new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        server.once('error', onError);
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', onError);
          const address = server.address();
          if (!address || typeof address === 'string') {
            reject(new Error('Desktop asset server did not bind to a TCP port'));
            return;
          }
          origin = `http://127.0.0.1:${address.port}`;
          resolve(origin);
        });
      });
    },
    close() {
      if (!server.listening) return Promise.resolve();
      return new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

module.exports = { createStaticServer, resolveRequestFile };
