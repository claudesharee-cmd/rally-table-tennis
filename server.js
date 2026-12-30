// Rally — LAN table tennis. Zero dependencies: `node server.js`
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '') || null; // internet address, if hosted or tunnelled
const createGame = require('./game.js');
const game = createGame({ log: console.log });
const { onMessage, leave } = game;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rand = (a, b) => a + Math.random() * (b - a);
function lanIPs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  return out;
}

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  const url = req.url.replace(/^https?:\/\/[^/]+/i, '').split('?')[0] || '/'; // some proxies send the full address
  if (url === '/info') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ips: lanIPs(), port: PORT, public: PUBLIC_URL }));
  }
  if (url === '/game.js' || url === '/peerjs.min.js') {
    return fs.readFile(path.join(__dirname, url.slice(1)), (err, data) => {
      res.writeHead(err ? 500 : 200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(err ? '' : data);
    });
  }
  if (url === '/api/room') return signal(req, res); // same room-code handshake the Netlify function provides
  console.log(`  [http] ${req.socket.remoteAddress} ${req.method} ${req.url}`);
  if (url !== '/favicon.ico') { // any other path opens the game, so a mangled link still works
    return fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) { res.writeHead(500); return res.end('index.html missing'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(data);
    });
  }
  res.writeHead(404); res.end('Not found');
});

// ---------- Room-code handshake for direct (browser-to-browser) matches ----------
// Mirrors netlify/functions/room.mjs so the direct mode can be tried locally with ?p2p=1
const sig = new Map();
function signal(req, res) {
  const q = new URL(req.url.replace(/^https?:\/\/[^/]+/i, ''), 'http://x').searchParams;
  const code = (q.get('code') || '').toUpperCase(), key = q.get('key');
  const out = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  let body = '';
  req.on('data', d => { body += d; if (body.length > 40000) req.destroy(); });
  req.on('end', () => {
    let m = {}; try { m = body ? JSON.parse(body) : {}; } catch { return out(400, { error: 'bad json' }); }
    const r = sig.get(code);
    if (req.method === 'POST') {
      if (typeof m.offer !== 'string') return out(400, { error: 'offer missing' });
      let c = m.code, k = m.key;
      if (c && sig.has(c)) { if (sig.get(c).key !== k) return out(403, { error: 'not your room' }); }
      else { do c = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[crypto.randomInt(24)]).join(''); while (sig.has(c)); k = crypto.randomBytes(9).toString('hex'); }
      sig.set(c, { offer: m.offer, answer: null, key: k, t: Date.now() });
      return out(200, { code: c, key: k });
    }
    if (!r) return out(404, { error: 'No room with that code — ask your friend for the current code' });
    if (req.method === 'GET') return key ? (key === r.key ? out(200, { answer: r.answer }) : out(403, { error: 'not your room' })) : (r.answer ? out(409, { error: 'That room is full' }) : out(200, { offer: r.offer }));
    if (req.method === 'PUT') { if (r.answer) return out(409, { error: 'That room is full' }); if (typeof m.answer !== 'string') return out(400, { error: 'answer missing' }); r.answer = m.answer; return out(200, { ok: true }); }
    if (req.method === 'DELETE') { if (key === r.key) sig.delete(code); return out(200, { ok: true }); }
    out(405, { error: 'method' });
  });
}

// ---------- Minimal WebSocket ----------
function frame(str, op = 0x81) {
  const p = Buffer.from(str), n = p.length;
  let h;
  if (n < 126) h = Buffer.from([op, n]);
  else { h = Buffer.alloc(4); h[0] = op; h[1] = 126; h.writeUInt16BE(n, 2); }
  return Buffer.concat([h, p]);
}

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);

  const conn = {
    room: null, side: -1,
    raw(buf) { if (!socket.destroyed && socket.writable) socket.write(buf); },
    send(obj) { this.raw(frame(JSON.stringify(obj))); },
  };
  let buf = Buffer.alloc(0);
  socket.on('data', d => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) break;
      const op = buf[0] & 15, masked = buf[1] & 128;
      let len = buf[1] & 127, off = 2;
      if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) return socket.destroy();
      if (len > 4096) return socket.destroy();
      const start = off + (masked ? 4 : 0), total = start + len;
      if (buf.length < total) break;
      const payload = Buffer.from(buf.subarray(start, total));
      if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[off + (i & 3)];
      buf = buf.subarray(total);
      if (op === 8) return socket.end();
      if (op === 9) conn.raw(frame(payload, 0x8a));
      else if (op === 1) {
        let m; try { m = JSON.parse(payload.toString()); } catch { continue; }
        if (m && typeof m === 'object') onMessage(conn, m);
      }
    }
  });
  const bye = () => leave(conn);
  socket.on('close', bye); socket.on('error', bye);
});

// ---------- Game loop ----------
let prev = process.hrtime.bigint();
setInterval(() => {
  const now = process.hrtime.bigint();
  game.step(Number(now - prev) / 1e9); prev = now;
}, 1000 / 60);

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  Rally table tennis is running\n');
  console.log(`  On this computer:   http://localhost:${PORT}`);
  for (const ip of lanIPs()) console.log(`  Friends on Wi-Fi:   http://${ip}:${PORT}`);
  if (PUBLIC_URL) console.log(`  Friends anywhere:   ${PUBLIC_URL}`);
  console.log('');
});
