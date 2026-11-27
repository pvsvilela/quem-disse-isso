// Servidor sem dependências: node server.js  (HTTP + Server-Sent Events). Estado só em memória.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';

const PORT = +process.env.PORT || 3000;
const HTML = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PLAYERS = 12;
const rooms = new Map(), buckets = new Map();
const norm = (s) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const okName = (n) => typeof n === 'string' && n.trim().length >= 1 && n.trim().length <= 20 && /[\p{L}\p{N}]/u.test(n);
const okPid = (p) => typeof p === 'string' && /^[a-z0-9]{4,16}$/.test(p);
const okCode = (c) => typeof c === 'string' && /^[A-HJ-NP-Z2-9]{6}$/.test(c);

function shuffle(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function score(author, votes, ids, st) {
  const bd = {}, ns = {}, ok = [];
  for (const id of ids) {
    bd[id] = [0, 0, 0];
    if (id !== author && votes[id] === author) { const k = (st[id] || 0) + 1; ns[id] = k; ok.push(id); bd[id][0] = 10; bd[id][1] = Math.min((k - 1) * 2, 10); }
    else ns[id] = id === author ? (st[id] || 0) : 0;
  }
  if (bd[author]) bd[author][2] = 5 * ok.length;
  const d = {}; for (const id of ids) d[id] = bd[id][0] + bd[id][1] + bd[id][2];
  return { d, bd, ns, ok };
}

const newRoom = (code, host) => ({ code, host, ph: 'lobby', per: 1, players: new Map(), subs: {}, items: [], idx: 0, votes: {}, sc: {}, st: {}, hits: {}, order: [], last: null, clients: new Set(), touched: Date.now() });
const addPlayer = (R, pid, name) => R.players.set(pid, { n: name.trim(), t: Date.now(), live: 0 });

function blocker(R) {
  const a = [...R.players.entries()].filter(([, p]) => p.live > 0);
  if (a.length < 2) return 'Você precisa de pelo menos 2 jogadores conectados.';
  const miss = a.filter(([id]) => (R.subs[id] || []).filter(Boolean).length < R.per);
  return miss.length ? `Aguardando ${miss.map(([, p]) => p.n).join(', ')} (${a.length - miss.length} de ${a.length} enviaram).` : null;
}
// Única função que monta o que o cliente vê. O autor só entra em `last`, depois da revelação.
function view(R, pid) {
  const ids = R.ph === 'lobby' ? [...R.players.keys()].sort((a, b) => R.players.get(a).t - R.players.get(b).t) : R.order;
  const pl = ids.map((id) => { const p = R.players.get(id); return { i: id, n: p.n, c: p.live > 0 ? 1 : 0, r: (R.subs[id] || []).filter(Boolean).length }; });
  const v = { ph: R.ph, per: R.per, h: R.host, code: R.code, pl, sc: R.sc, ix: R.idx, n: R.items.length, me: pid };
  if (R.ph === 'lobby') v.blk = blocker(R);
  if (R.ph === 'voting' || R.ph === 'revealing') { const it = R.items[R.idx]; v.it = it.text; v.vd = Object.keys(R.votes); v.mine = it.a === pid; }
  if (R.ph === 'revealing') v.last = R.last;
  if (R.ph === 'finished') v.hits = R.hits;
  return v;
}
const broadcast = (R) => { for (const c of R.clients) c.res.write(`data: ${JSON.stringify(view(R, c.pid))}\n\n`); };

function doReveal(R) {
  const it = R.items[R.idx], sc = score(it.a, R.votes, R.order, R.st);
  for (const id of R.order) R.sc[id] = (R.sc[id] || 0) + sc.d[id];
  R.st = sc.ns; R.hits[it.a] = (R.hits[it.a] || 0) + sc.ok.length;
  R.last = { a: it.a, v: { ...R.votes }, bd: sc.bd }; R.ph = 'revealing';
}
function checkVotes(R) {
  if (R.ph !== 'voting') return;
  const au = R.items[R.idx].a;
  if (R.order.filter((id) => R.players.get(id).live > 0 && id !== au).every((id) => id in R.votes)) doReveal(R);
}
function act(R, pid, d) {
  const host = pid === R.host, only = 'Só o anfitrião pode fazer isso.';
  switch (d.k) {
    case 'per': if (!host || R.ph !== 'lobby') return only; R.per = Math.min(5, Math.max(1, d.n | 0)); R.subs = {}; return null;
    case 'sub': {
      if (R.ph !== 'lobby') return 'O jogo já começou.';
      const t = typeof d.t === 'string' ? d.t.trim() : '', i = d.i | 0;
      if (t.length < 10 || t.length > 140 || i < 0 || i >= R.per) return 'A curiosidade precisa ter de 10 a 140 caracteres.';
      (R.subs[pid] = R.subs[pid] || [])[i] = t; return null;
    }
    case 'start': {
      if (!host || R.ph !== 'lobby') return only;
      const b = blocker(R); if (b) return b;
      const ids = [...R.players.entries()].filter(([, p]) => p.live > 0).sort((a, b2) => a[1].t - b2[1].t).map(([id]) => id), all = [];
      for (const id of ids) for (const t of (R.subs[id] || []).filter(Boolean).slice(0, R.per)) all.push({ text: t, a: id });
      R.order = ids; R.items = shuffle(all); R.idx = 0; R.votes = {}; R.sc = {}; R.st = {}; R.hits = {}; ids.forEach((id) => (R.sc[id] = 0)); R.ph = 'voting';
      return null;
    }
    case 'vote': {
      if (R.ph !== 'voting') return 'Não é hora de votar.';
      const it = R.items[R.idx], g = String(d.g);
      if (!R.order.includes(pid)) return 'Você está só assistindo.';
      if (pid === it.a) return 'Você não vota na sua própria curiosidade.';
      if (g === pid) return 'Você não pode votar em si mesmo.';
      if (!R.order.includes(g)) return 'Jogador inválido.';
      if (pid in R.votes) return null;
      R.votes[pid] = g; checkVotes(R); return null;
    }
    case 'reveal': if (!host || R.ph !== 'voting') return only; doReveal(R); return null;
    case 'next': if (!host || R.ph !== 'revealing') return only; if (R.idx + 1 < R.items.length) { R.idx++; R.votes = {}; R.ph = 'voting'; } else R.ph = 'finished'; return null;
    case 'again': if (!host || R.ph !== 'finished') return only; Object.assign(R, { ph: 'lobby', subs: {}, items: [], order: [], votes: {}, sc: {}, st: {}, hits: {}, idx: 0, last: null }); return null;
    default: return 'Ação desconhecida.';
  }
}
function electHost(R) {
  if (R.players.get(R.host)?.live > 0) return;
  const next = [...R.players.entries()].filter(([, p]) => p.live > 0).sort((a, b) => a[1].t - b[1].t)[0];
  if (next) { R.host = next[0]; broadcast(R); }
}

const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
const body = (req) => new Promise((ok, no) => { let s = ''; req.on('data', (c) => { s += c; if (s.length > 4096) { no(new Error('big')); req.destroy(); } }); req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch (e) { no(e); } }); });
const limited = (pid) => { const now = Date.now(), b = buckets.get(pid) || { t: now, n: 0 }; if (now - b.t > 5000) { b.t = now; b.n = 0; } b.n++; buckets.set(pid, b); return b.n > 40; };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'" });
      return res.end(HTML);
    }
    if (req.method === 'GET' && (u.pathname === '/api/events' || u.pathname === '/api/state')) {
      const code = u.searchParams.get('code'), pid = u.searchParams.get('pid'), R = okCode(code) && rooms.get(code);
      if (!R || !okPid(pid) || !R.players.has(pid)) return json(res, 404, { error: 'Sala não encontrada.' });
      if (u.pathname === '/api/state') return json(res, 200, view(R, pid));
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      const p = R.players.get(pid), c = { pid, res }; p.live++; R.clients.add(c);
      res.write(`retry: 2000\ndata: ${JSON.stringify(view(R, pid))}\n\n`); broadcast(R);
      const ka = setInterval(() => res.write(': ka\n\n'), 15000);
      req.on('close', () => { clearInterval(ka); p.live--; R.clients.delete(c); R.touched = Date.now(); checkVotes(R); broadcast(R); setTimeout(() => electHost(R), 10000); });
      return;
    }
    if (req.method === 'POST' && u.pathname.startsWith('/api/')) {
      const b = await body(req);
      if (!okPid(b.pid)) return json(res, 400, { error: 'Identificação inválida.' });
      if (u.pathname === '/api/create') {
        if (!okName(b.name)) return json(res, 400, { error: 'Digite um nome de até 20 caracteres.' });
        if (rooms.size >= 500) return json(res, 503, { error: 'Servidor cheio. Tente mais tarde.' });
        let code; do { code = Array.from({ length: 6 }, () => A[randomInt(A.length)]).join(''); } while (rooms.has(code));
        const R = newRoom(code, b.pid); addPlayer(R, b.pid, b.name); rooms.set(code, R);
        return json(res, 200, { code });
      }
      if (!okCode(b.code) || !rooms.has(b.code)) return json(res, 404, { error: 'Sala não encontrada. Confira o código.' });
      const R = rooms.get(b.code); R.touched = Date.now();
      if (u.pathname === '/api/join') {
        if (!okName(b.name)) return json(res, 400, { error: 'Digite um nome de até 20 caracteres.' });
        if (!R.players.has(b.pid)) {
          if ([...R.players.values()].some((p) => norm(p.n) === norm(b.name))) return json(res, 409, { error: 'Já existe alguém com esse nome na sala.' });
          if (R.players.size >= MAX_PLAYERS) return json(res, 409, { error: 'A sala está cheia.' });
          addPlayer(R, b.pid, b.name); broadcast(R);
        }
        return json(res, 200, { ok: true });
      }
      if (u.pathname === '/api/act') {
        if (!R.players.has(b.pid)) return json(res, 403, { error: 'Você não está nesta sala.' });
        if (limited(b.pid)) return json(res, 429, { error: 'Calma, muitas ações seguidas.' });
        const e = act(R, b.pid, b);
        if (e) return json(res, 400, { error: e });
        broadcast(R); return json(res, 200, { ok: true });
      }
    }
    json(res, 404, { error: 'Não encontrado.' });
  } catch (e) { json(res, 400, { error: 'Requisição inválida.' }); }
});
setInterval(() => { for (const [c, R] of rooms) if (![...R.players.values()].some((p) => p.live > 0) && Date.now() - R.touched > 30 * 60000) rooms.delete(c); }, 5 * 60000).unref();
server.listen(PORT, () => console.log(`Quem disse isso? em http://localhost:${PORT}`));
