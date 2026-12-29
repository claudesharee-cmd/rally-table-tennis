// Rally — LAN table tennis. Zero dependencies: `node server.js`
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '') || null; // internet address, if hosted or tunnelled
const W = 1.525, L = 2.74, NET = 0.1525, R = 0.02, G = 9.8, FLOOR = -0.76;
const WIN = 11;
// stroke: speed, landing depth (fraction of the far half), extra gravity (spin), sideways curve
const STROKES = [
  { id: 'drive', sp: 6.6, depth: 0.66, g: 0, ax: 0 },
  { id: 'top', sp: 7.4, depth: 0.78, g: 6, ax: 0 },     // dips, kicks forward off the table
  { id: 'chop', sp: 4.6, depth: 0.48, g: -3, ax: 0 },   // floats, dies short
  { id: 'snake', sp: 6.0, depth: 0.64, g: 0, ax: 14 },  // curves in the air, jinks back off the table
  { id: 'smash', sp: 12.5, depth: 0.8, g: 0, ax: 0 },   // only clears the net from a high ball
  { id: 'lob', sp: 3.4, depth: 0.86, g: 0, ax: 0 },
];
const newStats = () => ({ win: 0, err: 0, ace: 0, best: 0, streak: 0 });
const rooms = new Map();

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rand = (a, b) => a + Math.random() * (b - a);
const r3 = v => Math.round(v * 1000) / 1000;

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

// ---------- Rooms ----------
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function makeRoom(solo) {
  let code;
  do code = Array.from({ length: 4 }, () => ALPHA[crypto.randomInt(ALPHA.length)]).join(''); while (rooms.has(code));
  const room = {
    code, solo, players: [null, null], score: [0, 0], first: 0, server: 0, winner: -1,
    phase: 'waiting', timer: 0, bounces: 0, last: 0, sinceHit: 0, botErr: 0,
    rally: 0, long: 0, hist: '', wins: [0, 0], stats: [newStats(), newStats()],
    ball: { x: 0, y: 0, z: 0.3, vx: 0, vy: 0, vz: 0, g: G, ax: 0, k: 0 },
  };
  rooms.set(code, room);
  return room;
}
const newPlayer = (side, name, conn) => ({ conn, name, bot: !conn, k: 0, x: 0, y: (side ? 1 : -1) * (L / 2 + 0.15), vx: 0, vy: 0 });
const cleanName = n => (String(n || '').replace(/[<>]/g, '').trim().slice(0, 14)) || 'Player';

function broadcast(room, obj) {
  const f = frame(JSON.stringify(obj));
  for (const p of room.players) if (p && p.conn) p.conn.raw(f);
}
function sendRoom(room) {
  broadcast(room, {
    t: 'room', code: room.code, solo: room.solo, names: room.players.map(p => p ? p.name : null),
    score: room.score, server: room.server, phase: room.phase, winner: room.winner,
    stats: room.stats, long: room.long, hist: room.hist.slice(-30), wins: room.wins,
  });
}
function setPhase(room, ph) { room.phase = ph; room.timer = 0; sendRoom(room); }
function startMatch(room) {
  room.score = [0, 0]; room.winner = -1;
  room.stats = [newStats(), newStats()]; room.long = 0; room.hist = '';
  room.first = room.solo ? 0 : crypto.randomInt(2);
  room.server = room.first;
  setPhase(room, 'serve');
}
function addPlayer(room, conn, name) {
  const side = room.players[0] ? 1 : 0;
  room.players[side] = newPlayer(side, cleanName(name), conn);
  conn.room = room; conn.side = side;
  conn.send({ t: 'joined', side, code: room.code });
}
function leave(conn) {
  const room = conn.room;
  if (!room) return;
  conn.room = null;
  room.players[conn.side] = null;
  const other = room.players[1 - conn.side];
  if (!other || other.bot) { rooms.delete(room.code); return; }
  room.score = [0, 0]; room.winner = -1; room.wins = [0, 0];
  setPhase(room, 'waiting');
}

function onMessage(c, m) {
  const room = c.room;
  switch (m.t) {
    case 'create': {
      leave(c);
      const r = makeRoom(false); addPlayer(r, c, m.name); sendRoom(r);
      break;
    }
    case 'solo': {
      leave(c);
      const r = makeRoom(true); addPlayer(r, c, m.name);
      r.players[1] = newPlayer(1, 'Robo', null);
      startMatch(r);
      break;
    }
    case 'join': {
      const code = String(m.code || '').toUpperCase().trim();
      const r = rooms.get(code);
      console.log(`  [join] code "${code}" -> ${r && !r.solo ? 'found' : 'no such room'} (open rooms: ${[...rooms.values()].filter(x => !x.solo).map(x => x.code).join(', ') || 'none'})`);
      if (!r || r.solo) return c.send({ t: 'err', m: 'No room with that code — ask your friend for the current code' });
      if (r === room) return;
      if (r.players[0] && r.players[1]) return c.send({ t: 'err', m: 'That room is full' });
      leave(c);
      addPlayer(r, c, m.name);
      if (r.players[0] && r.players[1]) startMatch(r); else sendRoom(r);
      break;
    }
    case 'p': {
      if (!room) return;
      const p = room.players[c.side], f = c.side ? -1 : 1;
      const n = v => (Number.isFinite(v) ? v : 0);
      p.x = f * clamp(n(m.x), -1.2, 1.2);
      p.y = f * clamp(n(m.y), -L / 2 - 0.6, -0.1);
      p.vx = f * clamp(n(m.vx), -12, 12);
      p.vy = f * clamp(n(m.vy), -12, 12);
      break;
    }
    case 'k':
      if (room && Number.isInteger(m.k) && STROKES[m.k]) room.players[c.side].k = m.k;
      break;
    case 'pg':
      c.send({ t: 'pg', c: m.c });
      break;
    case 'serve':
      if (room && room.phase === 'serve' && room.server === c.side) serve(room);
      break;
    case 'rematch':
      if (room && room.phase === 'over' && room.players[0] && room.players[1]) startMatch(room);
      break;
    case 'leave':
      leave(c); break;
  }
}

// ---------- Game ----------
function ev(room, k, extra) {
  const b = room.ball;
  broadcast(room, Object.assign({ t: 'ev', k, x: r3(b.x), y: r3(b.y), z: r3(b.z) }, extra));
}

function hit(room, s, serving) {
  const p = room.players[s], b = room.ball, d = s ? -1 : 1;
  const kind = serving && p.k === 4 ? 0 : p.k;              // no smash serves
  const st = STROKES[kind] || STROKES[0];
  const fh = p.x * d >= 0;                                   // paddle on the player's right = forehand
  const sw = clamp(p.vy * d * 0.15, 0, 1);                   // forward swing adds a little pace
  const tx = clamp(b.x * 0.25 + (b.x - p.x) * 1.6 * (fh ? 1 : 0.8) + p.vx * 0.1, -0.8, 0.8);
  const ty = d * clamp(st.depth + 0.08 * sw + rand(-0.05, 0.05), 0.25, 0.97) * L / 2;
  const speed = st.sp * (fh ? 1.06 : 1) * (1 + 0.2 * sw);
  const ax = st.ax ? st.ax * (Math.abs(p.vx) > 0.3 ? Math.sign(p.vx) : (Math.random() < 0.5 ? -1 : 1)) : 0;
  const g = G + st.g;
  const dx = tx - b.x, dy = ty - b.y;
  let T = Math.hypot(dx, dy) / speed, vz = 0;
  const fn = (0 - b.y) / dy;                                 // fraction of the flight at which it crosses the net
  for (let i = 0; i < 14; i++) {
    vz = (R - b.z + 0.5 * g * T * T) / T;
    const tn = T * fn, zn = b.z + vz * tn - 0.5 * g * tn * tn;
    if (kind === 4 || fn <= 0 || zn > NET + 0.05) break;      // every stroke but the smash is lifted over the net
    T *= 1.09;
  }
  b.vx = dx / T - 0.5 * ax * T; b.vy = dy / T; b.vz = vz;
  b.g = g; b.ax = ax; b.k = kind;
  room.last = s; room.bounces = 0; room.sinceHit = 0; room.rally++;
  room.botErr = rand(-0.13, 0.13);
  ev(room, 'hit', { s, st: kind, fh: fh ? 1 : 0, n: room.rally, pw: r3(clamp(speed / 12, 0.2, 1)) });
}

function serve(room) {
  placeServeBall(room); room.rally = 0;
  room.phase = 'play'; room.timer = 0;
  hit(room, room.server, true);
  sendRoom(room);
}
function placeServeBall(room) {
  const s = room.server, p = room.players[s], b = room.ball, d = s ? -1 : 1;
  b.x = clamp(p.x, -0.7, 0.7); b.y = p.y + d * 0.12; b.z = 0.28; b.vx = b.vy = b.vz = 0; b.g = G; b.ax = 0; b.k = 0;
}

function point(room, w, r) {
  room.score[w]++;
  const l = 1 - w, sw = room.stats[w], sl = room.stats[l];
  if (r === 'net' || r === 'out' || r === 'fault') sl.err++;
  else { sw.win++; if (room.rally === 1 && w === room.last) sw.ace++; }
  sw.streak++; sl.streak = 0; sw.best = Math.max(sw.best, sw.streak);
  room.long = Math.max(room.long, room.rally); room.hist += w;
  const [a, b] = room.score;
  if (Math.max(a, b) >= WIN && Math.abs(a - b) >= 2) { room.winner = a > b ? 0 : 1; room.wins[room.winner]++; }
  room.phase = 'point'; room.timer = 0;
  broadcast(room, { t: 'ev', k: 'point', w, r, n: room.rally, sc: room.score });
  sendRoom(room);
}
function nextServer(room) {
  const total = room.score[0] + room.score[1];
  const deuce = room.score[0] >= WIN - 1 && room.score[1] >= WIN - 1;
  return (room.first + (deuce ? total : Math.floor(total / 2))) % 2;
}

function physics(room, dt, rules) {
  const b = room.ball, py = b.y, pz = b.z;
  b.vz -= b.g * dt; b.vx += b.ax * dt;
  b.x += b.vx * dt; b.y += b.vy * dt; b.z += b.vz * dt;

  // net
  if ((py < 0) !== (b.y < 0) && Math.abs(b.x) < W / 2 + 0.16 && b.z < NET + R * 0.5 && b.z > -0.05) {
    b.y = py < 0 ? -0.012 : 0.012; b.vy *= -0.15; b.vx *= 0.4;
    ev(room, 'net');
    if (rules) return point(room, 1 - room.last, 'net');
  }
  // table
  if (b.z < R && b.vz < 0 && pz >= R - 0.001 && Math.abs(b.x) <= W / 2 + 0.01 && Math.abs(b.y) <= L / 2 + 0.01) {
    const loud = b.vz < -0.5;
    let rest = 0.86;
    if (b.k === 1) { b.vy *= 1.15; rest = 0.78; }
    else if (b.k === 2) { b.vy *= 0.55; b.vx *= 0.7; rest = 0.8; }
    else if (b.k === 3) b.vx *= -0.7;
    else { b.vx *= 0.985; b.vy *= 0.985; }
    b.z = R; b.vz *= -rest; b.g = G; b.ax = 0; b.k = 0;
    if (loud) ev(room, 'bounce');
    if (rules) {
      const side = b.y < 0 ? 0 : 1;
      if (side === room.last) return point(room, 1 - room.last, 'fault');
      if (room.bounces === 0) room.bounces = 1;
      else return point(room, room.last, 'double');
    }
  }
  // floor
  if (b.z < FLOOR + R && b.vz < 0) {
    b.z = FLOOR + R; b.vz *= -0.6; b.vx *= 0.8; b.vy *= 0.8; b.g = G; b.ax = 0;
    if (rules) return room.bounces === 1 ? point(room, room.last, 'miss') : point(room, 1 - room.last, 'out');
  }
}

function tryHit(room, s) {
  if (room.last === s || room.bounces !== 1) return;
  const p = room.players[s], b = room.ball, d = s ? -1 : 1;
  const rel = (b.y - p.y) * d; // >0: ball still in front of the paddle
  if (rel <= 0.1 && rel > -0.4 && Math.abs(b.x - p.x) < 0.28 && b.z > -0.3) {
    if (p.bot) {
      p.vx = rand(-3.6, 3.6); p.vy = -rand(0, 3.2);
      const q = Math.random();
      p.k = b.z > 0.3 && q < 0.45 ? 4 : q < 0.5 ? 0 : q < 0.7 ? 1 : q < 0.84 ? 2 : q < 0.95 ? 3 : 5;
    }
    hit(room, s);
    if (p.bot) p.vx = p.vy = 0;
  }
}

function botThink(room, dt) {
  const p = room.players[1], b = room.ball;
  let tx = 0;
  if (room.phase === 'play' && room.last === 0) {
    const t = b.vy > 0.1 ? clamp((p.y - b.y) / b.vy, 0, 1.5) : 0;
    tx = b.x + b.vx * t + room.botErr;
  } else if (room.phase === 'serve' && room.server === 1) tx = Math.sin(room.timer * 3) * 0.3;
  const ms = 2.3 * dt;
  p.x += clamp(tx - p.x, -ms, ms);
  // step in for short, dying balls
  const short = room.phase === 'play' && room.last === 0 && room.bounces === 1 && b.vy < 3.2;
  const ty = short ? clamp(b.y + 0.05, 0.3, L / 2 + 0.15) : L / 2 + 0.15;
  p.y += clamp(ty - p.y, -3 * dt, 3 * dt);
}

function tick(room, dt) {
  const ph = room.phase;
  if (ph === 'waiting' || ph === 'over') return;
  room.timer += dt;
  if (room.solo) botThink(room, dt);
  if (ph === 'serve') {
    placeServeBall(room);
    const p = room.players[room.server];
    if (p.bot && room.timer > 1.3) { p.vx = rand(-2, 2); p.vy = -rand(0.5, 2); p.k = Math.random() < 0.6 ? 0 : Math.random() < 0.5 ? 1 : 3; serve(room); p.vx = p.vy = 0; }
    return;
  }
  if (ph === 'point') {
    physics(room, dt, false);
    if (room.timer > 1.5) {
      if (room.winner >= 0) setPhase(room, 'over');
      else { room.server = nextServer(room); setPhase(room, 'serve'); }
    }
    return;
  }
  room.sinceHit += dt;
  if (room.sinceHit > 8) return setPhase(room, 'serve'); // safety: replay the point
  physics(room, dt, true);
  if (room.phase === 'play') { tryHit(room, 0); if (room.phase === 'play') tryHit(room, 1); }
}

const STEP = 1 / 120;
let prev = process.hrtime.bigint(), acc = 0;
setInterval(() => {
  const now = process.hrtime.bigint();
  acc = Math.min(acc + Number(now - prev) / 1e9, 0.1); prev = now;
  let steps = 0;
  while (acc >= STEP) { acc -= STEP; steps++; }
  for (const room of rooms.values()) {
    if (!room.players[0] || !room.players[1]) continue;
    for (let i = 0; i < steps; i++) tick(room, STEP);
    if (room.phase === 'waiting' || room.phase === 'over') continue;
    const b = room.ball, [p0, p1] = room.players;
    broadcast(room, {
      t: 's', b: [b.x, b.y, b.z, b.vx, b.vy, b.vz, b.g, b.ax, b.k].map(r3),
      p: [p0.x, p0.y, p1.x, p1.y].map(r3),
    });
  }
}, 1000 / 60);

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  Rally table tennis is running\n');
  console.log(`  On this computer:   http://localhost:${PORT}`);
  for (const ip of lanIPs()) console.log(`  Friends on Wi-Fi:   http://${ip}:${PORT}`);
  if (PUBLIC_URL) console.log(`  Friends anywhere:   ${PUBLIC_URL}`);
  console.log('');
});
