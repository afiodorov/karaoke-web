import { createReadStream, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, normalize, sep, extname } from 'node:path';
import { homedir } from 'node:os';
import type { Connect, Plugin } from 'vite';
import { defineConfig } from 'vite';

const SONGS_DIR = (process.env.SONGS ?? join(homedir(), 'songs')).replace(/\/$/, '');

const MEDIA_TYPES: Record<string, string> = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.txt': 'text/plain; charset=utf-8',
};

const OVERRIDES_FILE = join(process.cwd(), 'song-overrides.json');

/**
 * Accepts gap corrections from the tuning keys and stores them in
 * song-overrides.json, which the scanner folds into the manifest. This writes
 * only inside the project — never into the song library, which is read-only
 * and has no backup.
 */
const gapOverrides: Connect.NextHandleFunction = (req, res, next) => {
  if (req.url !== '/__gap' || req.method !== 'POST') return next();
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk: string) => {
    body += chunk;
    if (body.length > 4096) req.destroy();   // nothing legitimate is this big
  });
  req.on('end', () => {
    try {
      const { id, offset } = JSON.parse(body) as { id?: unknown; offset?: unknown };
      if (typeof id !== 'string' || !id || typeof offset !== 'number' || !Number.isFinite(offset)) {
        res.statusCode = 400;
        res.end('bad request');
        return;
      }
      let stored: Record<string, number> = {};
      try {
        const parsed: unknown = JSON.parse(readFileSync(OVERRIDES_FILE, 'utf8'));
        if (parsed && typeof parsed === 'object') stored = parsed as Record<string, number>;
      } catch { /* no overrides yet */ }

      if (offset === 0) delete stored[id];
      else stored[id] = Math.round(offset);

      const sorted = Object.fromEntries(Object.entries(stored).sort(([a], [b]) => a.localeCompare(b)));
      writeFileSync(OVERRIDES_FILE, `${JSON.stringify(sorted, null, 1)}\n`);
      res.statusCode = 204;
      res.end();
    } catch {
      res.statusCode = 400;
      res.end('bad request');
    }
  });
};

/**
 * Serves the UltraStar library at /songs/ during dev, with Range support.
 * Without 206 replies browsers cannot seek audio or video.
 * Read-only: this never writes into the library.
 */
function songLibrary(): Plugin {
  const middleware: Connect.NextHandleFunction = (req, res, next) => {
    const url = req.url ?? '';
    if (!url.startsWith('/songs/')) return next();

    const relative = decodeURIComponent(url.slice('/songs/'.length).split('?')[0] ?? '');
    const full = normalize(join(SONGS_DIR, relative));
    if (full !== SONGS_DIR && !full.startsWith(SONGS_DIR + sep)) {
      res.statusCode = 403;
      return res.end('forbidden');
    }

    let size: number;
    try {
      const stat = statSync(full);
      if (!stat.isFile()) throw new Error('not a file');
      size = stat.size;
    } catch {
      res.statusCode = 404;
      return res.end('not found');
    }

    res.setHeader('Content-Type', MEDIA_TYPES[extname(full).toLowerCase()] ?? 'application/octet-stream');
    res.setHeader('Accept-Ranges', 'bytes');

    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    let start = 0;
    let end = size - 1;
    if (match) {
      const [, lo, hi] = match;
      if (lo) {
        start = Number(lo);
        if (hi) end = Math.min(Number(hi), end);
      } else if (hi) {
        start = Math.max(size - Number(hi), 0);
      }
      if (start >= size || start > end) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${size}`);
        return res.end();
      }
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }

    res.setHeader('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') return res.end();
    createReadStream(full, { start, end }).pipe(res);
    return undefined;
  };

  return {
    name: 'song-library',
    configureServer: (server) => {
      server.middlewares.use(roomPage);
      server.middlewares.use(gapOverrides);
      server.middlewares.use(middleware);
    },
    configurePreviewServer: (server) => {
      server.middlewares.use(roomPage);
      server.middlewares.use(gapOverrides);
      server.middlewares.use(middleware);
    },
  };
}

/** /r/<code> is the phone page, as Caddy's rewrite makes it in production. */
const roomPage: Connect.NextHandleFunction = (req, _res, next) => {
  if (/^\/r(\/|$)/.test(req.url ?? '')) req.url = '/remote.html';
  next();
};

/**
 * The room server, scripts/roomd.py, run by hand beside `npm run dev`:
 *
 *     MANIFEST=public/songs.json PORT=8790 python3 -I scripts/roomd.py
 *
 * The two open paths get the X-Room-Guest header here the way Caddy gives it
 * in production; without roomd running these fail and the queue stays in the tab.
 */
const ROOMD = process.env.ROOMD ?? 'http://127.0.0.1:8790';
const roomProxy = {
  '/__room/guest': { target: ROOMD, headers: { 'X-Room-Guest': '1' } },
  '/__room/own': { target: ROOMD, headers: { 'X-Room-Guest': '1' } },
  '/__room/tv': { target: ROOMD },
};

export default defineConfig({
  plugins: [songLibrary()],
  build: {
    outDir: 'dist', target: 'es2022',
    // Two pages: the app, and what a phone opens from the TV's QR code.
    rollupOptions: { input: { main: 'index.html', remote: 'remote.html' } },
  },
  server: { port: 8765, strictPort: true, proxy: roomProxy },
  preview: { port: 8765, strictPort: true, proxy: roomProxy },
});
