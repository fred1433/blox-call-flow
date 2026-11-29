// Local TwiML server. Not connected to a phone number: point a Twilio number's
// voice webhook at POST /voice once you have one (that step costs money, so it is left to you).
//   npm start                      -> http://127.0.0.1:3000
//   PORT=8080 PUBLIC_BASE_URL=https://your-host npm start
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { handle } from './handler.js';
import { loadFlow, ROOT } from './load-flow.js';

const AUDIO_DIR = `${ROOT}site/audio/`;
const SAFE_FILE = /^[a-z0-9_-]+\.mp3$/;

export function makeServer({ flow = loadFlow(), baseUrl = process.env.PUBLIC_BASE_URL || '', clock = () => new Date() } = {}) {
  const audioExists = (file) => SAFE_FILE.test(file) && existsSync(AUDIO_DIR + file);
  return createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    if (req.method === 'GET' && url.pathname.startsWith('/audio/')) {
      const file = url.pathname.slice(7);
      if (!audioExists(file)) { res.writeHead(404).end('Not found\n'); return; }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end(readFileSync(AUDIO_DIR + file));
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
    req.on('end', () => {
      let out;
      try {
        out = handle(
          { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), form: Object.fromEntries(new URLSearchParams(body)) },
          { flow, now: clock(), baseUrl, audioExists },
        );
      } catch {
        out = { status: 500, headers: { 'Content-Type': 'text/plain' }, body: 'Server error\n' };
      }
      res.writeHead(out.status, out.headers).end(out.body);
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  makeServer().listen(port, host, () => console.log(`TwiML handler on http://${host}:${port}/voice (not connected to a phone number)`));
}
