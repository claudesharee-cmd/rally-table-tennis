// Room-code handshake for direct (browser-to-browser) matches.
// The host stores a connection offer under a 4-letter code; the guest fetches it and stores an answer.
// After that the two browsers talk to each other directly and this function is no longer involved.
import { getStore } from '@netlify/blobs';
import { randomBytes, randomInt } from 'node:crypto';

const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_AGE = 3 * 60 * 60 * 1000; // rooms expire after three hours
const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export default async (req) => {
  const store = getStore({ name: 'rally-rooms', consistency: 'strong' });
  const q = new URL(req.url).searchParams;
  const code = (q.get('code') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4), key = q.get('key');
  const load = async c => { const r = c ? await store.get(c, { type: 'json' }) : null; return r && Date.now() - r.t < MAX_AGE ? r : null; };

  let m = {};
  if (req.method === 'POST' || req.method === 'PUT') {
    const text = await req.text();
    if (text.length > 40000) return out(413, { error: 'too large' });
    try { m = text ? JSON.parse(text) : {}; } catch { return out(400, { error: 'bad json' }); }
  }

  if (req.method === 'POST') {
    if (typeof m.offer !== 'string') return out(400, { error: 'offer missing' });
    let c = typeof m.code === 'string' ? m.code : '', k = m.key;
    const mine = await load(c);
    if (mine) { if (mine.key !== k) return out(403, { error: 'not your room' }); }
    else {
      do c = Array.from({ length: 4 }, () => ALPHA[randomInt(ALPHA.length)]).join(''); while (await load(c));
      k = randomBytes(9).toString('hex');
    }
    await store.setJSON(c, { offer: m.offer, answer: null, key: k, t: Date.now() });
    return out(200, { code: c, key: k });
  }

  const r = await load(code);
  if (!r) return out(404, { error: 'No room with that code — ask your friend for the current code' });
  if (req.method === 'GET') {
    if (key) return key === r.key ? out(200, { answer: r.answer }) : out(403, { error: 'not your room' });
    return r.answer ? out(409, { error: 'That room is full' }) : out(200, { offer: r.offer });
  }
  if (req.method === 'PUT') {
    if (r.answer) return out(409, { error: 'That room is full' });
    if (typeof m.answer !== 'string') return out(400, { error: 'answer missing' });
    await store.setJSON(code, { ...r, answer: m.answer });
    return out(200, { ok: true });
  }
  if (req.method === 'DELETE') { if (key === r.key) await store.delete(code); return out(200, { ok: true }); }
  return out(405, { error: 'method not allowed' });
};

export const config = { path: '/api/room' };
