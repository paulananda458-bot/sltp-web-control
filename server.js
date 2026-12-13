// SLTP Sync Manager V14 - server di controllo web
// Nessuna dipendenza: serve Node.js 18 o superiore.
//   CONTROL_TOKEN=una-password-lunga node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.CONTROL_TOKEN || '';
if (TOKEN.length < 12) {
  console.error('Imposta la variabile CONTROL_TOKEN (almeno 12 caratteri).');
  process.exit(1);
}

const CMD_TTL_MS = 30000;   // un comando non ritirato dall'EA entro 30 s viene scartato
const ONLINE_MS = 5000;     // EA considerato online se si e' fatto sentire negli ultimi 5 s
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

let eaState = null;
let lastSeen = 0;
let queue = [];
let nextId = 1;

// --- blocco tentativi con token sbagliato (10 errori / 10 min per IP)
const fails = new Map();
function ipOf(req) {
  return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}
function blocked(ip) {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.since > 600000) { fails.delete(ip); return false; }
  return f.count >= 10;
}
function auth(req) {
  const ip = ipOf(req);
  if (blocked(ip)) return false;
  const a = Buffer.from(String(req.headers['x-token'] || ''));
  const b = Buffer.from(TOKEN);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) {
    const f = fails.get(ip) || { count: 0, since: Date.now() };
    f.count++;
    fails.set(ip, f);
  } else fails.delete(ip);
  return ok;
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => {
      data += c;
      if (data.length > 256 * 1024) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

// --- validazione comandi
const ONOFF = v => v === '0' || v === '1';
const PRICE = v => v === '-1' || (/^\d+(\.\d+)?$/.test(v) && Number(v) >= 0);
const RULES = {
  BUY: [], SELL: [], CLOSE_ALL: [],
  SET_MODE: [v => v === 'PRICE' || v === 'PIPS'],
  SET_SYNC_SL: [ONOFF], SET_SYNC_TP: [ONOFF], SET_RISK: [ONOFF], SET_BE: [ONOFF],
  SET_BE_PIPS: [v => /^\d+$/.test(v) && +v >= 1 && +v <= 10000],
  SET_LEVELS: [v => v === 'BUY' || v === 'SELL', PRICE, PRICE],
};
function validCommand(cmd, args) {
  const rule = RULES[cmd];
  if (!rule || !Array.isArray(args) || args.length !== rule.length) return false;
  return rule.every((fn, i) => typeof args[i] === 'string' && fn(args[i]));
}

function dropExpired() {
  const now = Date.now();
  queue = queue.filter(c => now - c.at < CMD_TTL_MS);
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  try {
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
      return send(res, 200, INDEX, 'text/html; charset=utf-8');
    }

    // L'EA manda lo stato e riceve i comandi in coda (una riga per comando: id|CMD|arg|arg)
    if (req.method === 'POST' && url === '/api/ea') {
      if (!auth(req)) return send(res, 401, 'unauthorized', 'text/plain');
      const body = await readBody(req);
      try { eaState = JSON.parse(body); } catch { return send(res, 400, 'bad json', 'text/plain'); }
      lastSeen = Date.now();
      dropExpired();
      const out = queue.map(c => [c.id, c.cmd, ...c.args].join('|')).join('\n');
      queue = [];
      return send(res, 200, out, 'text/plain');
    }

    // Il sito legge lo stato
    if (req.method === 'GET' && url === '/api/state') {
      if (!auth(req)) return send(res, 401, { error: 'unauthorized' });
      dropExpired();
      return send(res, 200, {
        online: Date.now() - lastSeen < ONLINE_MS,
        lastSeenSec: lastSeen ? Math.round((Date.now() - lastSeen) / 1000) : null,
        pending: queue.length,
        state: eaState,
      });
    }

    // Il sito manda un comando
    if (req.method === 'POST' && url === '/api/cmd') {
      if (!auth(req)) return send(res, 401, { error: 'unauthorized' });
      let msg;
      try { msg = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad json' }); }
      const cmd = String(msg.cmd || '');
      const args = (msg.args || []).map(String);
      if (!validCommand(cmd, args)) return send(res, 400, { error: 'comando non valido' });
      const c = { id: nextId++, cmd, args, at: Date.now() };
      queue.push(c);
      return send(res, 200, { ok: true, id: c.id });
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: 'server error' });
  }
});

server.listen(PORT, () => console.log(`SLTP web control in ascolto sulla porta ${PORT}`));
