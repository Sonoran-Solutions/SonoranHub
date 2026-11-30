import fs from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const NO_CACHE_FILENAMES = new Set(['index.html', 'sw.js', 'manifest.webmanifest']);
const RESERVED_PREFIXES = [
  '/api',
  '/agent',
  '/github',
  '/health',
  '/mcp',
  '/oauth',
  '/.well-known',
] as const;

export function isReservedBackendPath(pathname: string): boolean {
  return RESERVED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export function resolveWebDistDir(options: {
  readonly envValue?: string;
  readonly defaultDir: string;
}): string | undefined {
  const configured = options.envValue?.trim();
  if (configured) {
    const resolved = path.resolve(configured);
    if (hasIndexHtml(resolved)) {
      return resolved;
    }
    return undefined;
  }

  const candidate = path.resolve(options.defaultDir);
  if (hasIndexHtml(candidate)) {
    return candidate;
  }
  return undefined;
}

function hasIndexHtml(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, 'index.html')).isFile();
  } catch {
    return false;
  }
}

export type StaticSpaHandler = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<FastifyReply | Record<string, unknown>>;

export function createStaticSpaHandler(webDistDir: string): StaticSpaHandler {
  const canonicalRoot = fs.realpathSync(webDistDir);
  const rootPrefix = canonicalRoot.endsWith(path.sep)
    ? canonicalRoot
    : `${canonicalRoot}${path.sep}`;
  const indexFilePath = path.join(canonicalRoot, 'index.html');

  async function sendFile(
    filePath: string,
    urlPathname: string,
    method: string,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    const realFilePath = await realpath(filePath);
    if (!realFilePath.startsWith(rootPrefix)) {
      return reply.code(400).send({
        error: { code: 'invalid_path', message: 'Invalid request path' },
      });
    }

    const fileStat = await stat(realFilePath);
    if (!fileStat.isFile()) {
      return reply.code(404).send({
        error: { code: 'not_found', message: 'Not found' },
      });
    }

    const ext = path.extname(realFilePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    const fileName = path.basename(realFilePath);

    let cacheControl = 'public, max-age=3600';
    if (urlPathname.startsWith('/assets/')) {
      cacheControl = 'public, max-age=31536000, immutable';
    } else if (NO_CACHE_FILENAMES.has(fileName)) {
      cacheControl = 'no-cache';
    }

    reply
      .code(200)
      .header('content-type', contentType)
      .header('cache-control', cacheControl)
      .header('x-content-type-options', 'nosniff')
      .header('content-length', String(fileStat.size));

    if (ext === '.html') {
      reply
        .header('x-frame-options', 'DENY')
        .header('content-security-policy', "frame-ancestors 'none'");
    }

    if (method === 'HEAD') {
      return reply.send();
    }

    const contents = await readFile(realFilePath);
    return reply.send(contents);
  }

  return async (request, reply) => {
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return reply.code(404).send({
        error: { code: 'not_found', message: 'Route not found' },
      });
    }

    const rawUrl = request.raw.url ?? request.url;
    const rawPathname = stripQueryAndHash(rawUrl);

    if (!rawPathname.startsWith('/') || hasUnsafeRawSequence(rawPathname)) {
      return reply.code(400).send({
        error: { code: 'invalid_path', message: 'Invalid request path' },
      });
    }

    let decodedPathname: string;
    try {
      decodedPathname = decodeURIComponent(rawPathname);
    } catch {
      return reply.code(400).send({
        error: { code: 'invalid_path', message: 'Invalid request path' },
      });
    }

    if (hasUnsafeDecodedSequence(decodedPathname)) {
      return reply.code(400).send({
        error: { code: 'invalid_path', message: 'Invalid request path' },
      });
    }

    if (isReservedBackendPath(decodedPathname)) {
      return reply.code(404).send({
        error: { code: 'not_found', message: 'Route not found' },
      });
    }

    if (decodedPathname === '/') {
      try {
        return await sendFile(indexFilePath, '/index.html', method, reply);
      } catch {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'Not found' },
        });
      }
    }

    const relativePath = decodedPathname.replace(/^\/+/, '');
    const candidatePath = path.resolve(canonicalRoot, relativePath);
    if (!candidatePath.startsWith(rootPrefix)) {
      return reply.code(400).send({
        error: { code: 'invalid_path', message: 'Invalid request path' },
      });
    }

    try {
      const candidateStat = await stat(candidatePath);
      if (candidateStat.isFile()) {
        return await sendFile(candidatePath, decodedPathname, method, reply);
      }
    } catch {
      // File not found — check SPA fallback below.
    }

    const hasExtension = path.posix.extname(decodedPathname) !== '';
    const acceptHeader = typeof request.headers.accept === 'string' ? request.headers.accept : '';
    const acceptsHtml =
      acceptHeader === '' || acceptHeader.includes('text/html') || acceptHeader.includes('*/*');
    const allowSpaFallback =
      (method === 'GET' || method === 'HEAD') &&
      !decodedPathname.startsWith('/assets/') &&
      !hasExtension &&
      acceptsHtml;

    if (allowSpaFallback) {
      try {
        return await sendFile(indexFilePath, '/index.html', method, reply);
      } catch {
        // index.html missing
      }
    }

    return reply.code(404).send({
      error: { code: 'not_found', message: 'Not found' },
    });
  };
}

function stripQueryAndHash(rawUrl: string): string {
  const queryIndex = rawUrl.indexOf('?');
  const hashIndex = rawUrl.indexOf('#');
  let end = rawUrl.length;
  if (queryIndex !== -1 && queryIndex < end) end = queryIndex;
  if (hashIndex !== -1 && hashIndex < end) end = hashIndex;
  return rawUrl.slice(0, end);
}

function hasUnsafeRawSequence(rawPathname: string): boolean {
  if (rawPathname.includes('\0') || rawPathname.includes('\\')) {
    return true;
  }
  const lower = rawPathname.toLowerCase();
  if (lower.includes('%00') || lower.includes('%5c')) {
    return true;
  }
  return rawPathname.split('/').some((segment) => segment === '..');
}

function hasUnsafeDecodedSequence(decodedPathname: string): boolean {
  if (decodedPathname.includes('\0') || decodedPathname.includes('\\')) {
    return true;
  }
  return decodedPathname.split('/').some((segment) => segment === '..');
}
