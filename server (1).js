// Сервер лобби и ретранслятор матча. Только стандартная библиотека Node 18+.
// Запуск: node server.js   (порт берётся из PORT, по умолчанию 8080)
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const VERSION = 2;
const MAX_PLAYERS = 10, MAX_ROOMS = 200, MAX_FRAME = 8192, MAX_PER_SEC = 250;
const MAPS = [0, 2, 4];
const DUEL = 1, DUEL_MAP = 2; // режим AWP DUEL всегда играется на AWP India
const clients = new Set();
const rooms = new Map();
let nextId = 1;

function frame(opcode, data) {
  const n = data.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n])
    : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255])
    : null;
  return head ? Buffer.concat([head, data]) : null;
}
function raw(c, opcode, data) {
  if (c.socket.destroyed) return;
  // Клиент не успевает читать: отключаем, чтобы не копить память.
  if (c.socket.writableLength > 1 << 20) return c.socket.destroy();
  const f = frame(opcode, data);
  if (f) c.socket.write(f);
}
const send = (c, msg) => raw(c, 1, Buffer.from(JSON.stringify(msg)));
const fail = (c, code) => send(c, { t: 'error', code });
const clean = (s, max, fallback) =>
  (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f\[\]]/g, '').trim().slice(0, max) : '') || fallback;

function lobbyState(room) {
  return {
    t: 'lobby', code: room.code, name: room.name, host: room.host, started: room.started,
    map: room.mode === DUEL ? DUEL_MAP : room.map, mode: room.mode, rounds: room.rounds,
    players: [...room.players].map(p => ({ id: p.id, nick: p.nick, ready: p.ready, team: p.team })),
  };
}
const broadcast = (room, msg, except) => { for (const p of room.players) if (p !== except) send(p, msg); };
const update = room => broadcast(room, lobbyState(room));

function leave(c) {
  const room = c.room;
  if (!room) return;
  c.room = null;
  room.players.delete(c);
  if (room.host === c.id || room.players.size === 0) {
    // Хост — это создатель: без него комната закрывается.
    broadcast(room, { t: 'closed', code: 'host_left' });
    for (const p of room.players) p.room = null;
    rooms.delete(room.code);
  } else {
    broadcast(room, { t: 'left', id: c.id });
    update(room);
  }
}

function join(c, room) {
  const count = team => [...room.players].filter(p => p.team === team).length;
  c.team = count(0) <= count(1) ? 0 : 1;
  c.ready = false;
  c.room = room;
  room.players.add(c);
  update(room);
}

function newCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do code = Array.from({ length: 5 }, () => abc[crypto.randomInt(abc.length)]).join('');
  while (rooms.has(code));
  return code;
}

function handle(c, m) {
  if (m.t === 'ping') return send(c, { t: 'pong' });
  if (m.t === 'hello') {
    if (m.v !== VERSION) return fail(c, 'version');
    c.nick = clean(m.nick, 16, 'Игрок ' + c.id);
    c.hello = true;
    return send(c, { t: 'welcome', id: c.id });
  }
  if (!c.hello) return fail(c, 'no_hello');
  const room = c.room;
  switch (m.t) {
    case 'list':
      return send(c, {
        t: 'rooms',
        rooms: [...rooms.values()].filter(r => !r.started && r.players.size < MAX_PLAYERS)
          .slice(-30).map(r => ({ code: r.code, name: r.name, count: r.players.size, max: MAX_PLAYERS })),
      });
    case 'create': {
      if (room) return fail(c, 'already_in_room');
      if (rooms.size >= MAX_ROOMS) return fail(c, 'server_full');
      const r = { code: newCode(), name: 'Лобби ' + c.nick, host: c.id, started: false, map: 0, mode: 0, rounds: 2, players: new Set() };
      rooms.set(r.code, r);
      return join(c, r);
    }
    case 'join': {
      if (room) return fail(c, 'already_in_room');
      const r = rooms.get(String(m.code).toUpperCase());
      if (!r) return fail(c, 'not_found');
      if (r.started) return fail(c, 'already_started');
      if (r.players.size >= MAX_PLAYERS) return fail(c, 'room_full');
      return join(c, r);
    }
    case 'leave': return leave(c);
  }
  if (!room) return fail(c, 'not_in_room');
  switch (m.t) {
    case 'ready':
      if (room.started) return;
      c.ready = m.value === true;
      return update(room);
    case 'team':
      if (room.started || (m.team !== 0 && m.team !== 1)) return;
      if ([...room.players].filter(p => p !== c && p.team === m.team).length >= MAX_PLAYERS / 2) return fail(c, 'team_full');
      c.team = m.team;
      c.ready = false;
      return update(room);
    case 'settings':
      if (room.started || room.host !== c.id) return;
      if (MAPS.includes(m.map) && room.mode !== DUEL) room.map = m.map;
      if (m.mode === 0 || m.mode === DUEL) room.mode = m.mode;
      if ([0, 1, 2].includes(m.rounds)) room.rounds = m.rounds;
      for (const p of room.players) p.ready = false;
      return update(room);
    case 'start': {
      if (room.host !== c.id) return fail(c, 'not_host');
      if (room.started) return;
      const all = [...room.players];
      // Сам хост «Готов» не жмёт. Одному можно начать тренировку.
      if (!all.every(p => p === c || p.ready)) return fail(c, 'not_ready');
      if (all.length > 1 && ![0, 1].every(t => all.some(p => p.team === t))) return fail(c, 'need_teams');
      room.started = true;
      return broadcast(room, { ...lobbyState(room), t: 'start' });
    }
    case 'end_match':
      if (room.host !== c.id || !room.started) return;
      room.started = false;
      for (const p of room.players) p.ready = false;
      return update(room);
    case 'relay': {
      if (!room.started || typeof m.d !== 'object' || m.d === null) return;
      const out = { t: 'relay', from: c.id, d: m.d };
      if (m.to === undefined) return broadcast(room, out, c);
      for (const p of room.players) if (p.id === m.to) send(p, out);
      return;
    }
  }
}

function onData(c, chunk) {
  c.buffer = Buffer.concat([c.buffer, chunk]);
  c.alive = Date.now();
  while (c.buffer.length >= 2) {
    const b = c.buffer;
    const opcode = b[0] & 15, fin = b[0] & 128, masked = b[1] & 128;
    let len = b[1] & 127, at = 2;
    if (len === 126) {
      if (b.length < 4) return;
      len = b.readUInt16BE(2); at = 4;
    }
    // Клиентские кадры обязаны быть с маской; игре хватает коротких цельных сообщений.
    if (len === 127 || len > MAX_FRAME || !masked || !fin) return c.socket.destroy();
    if (b.length < at + 4 + len) return;
    const mask = b.subarray(at, at + 4);
    const data = Buffer.from(b.subarray(at + 4, at + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
    c.buffer = b.subarray(at + 4 + len);
    if (opcode === 8) { raw(c, 8, data.subarray(0, 2)); return c.socket.end(); }
    if (opcode === 9) { raw(c, 10, data); continue; }
    if (opcode !== 1) continue;
    const second = Math.floor(Date.now() / 1000);
    if (second !== c.second) { c.second = second; c.count = 0; }
    if (++c.count > MAX_PER_SEC) return c.socket.destroy();
    try {
      const msg = JSON.parse(data.toString('utf8'));
      if (msg && typeof msg === 'object') handle(c, msg);
    } catch { fail(c, 'bad_message'); }
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`lobby ok, rooms: ${rooms.size}, players: ${clients.size}\n`);
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || clients.size >= MAX_ROOMS * MAX_PLAYERS) return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  const c = { id: nextId++, socket, buffer: Buffer.alloc(0), room: null, alive: Date.now(), count: 0 };
  clients.add(c);
  socket.on('data', d => onData(c, d));
  socket.on('error', () => socket.destroy());
  socket.on('end', () => socket.end());
  socket.on('close', () => { clients.delete(c); leave(c); });
});

// Телефон пропал из сети без закрытия соединения: убираем через 30 секунд.
setInterval(() => {
  for (const c of clients) {
    if (Date.now() - c.alive > 30000) c.socket.destroy();
    else raw(c, 9, Buffer.alloc(0));
  }
}, 8000).unref();

server.listen(PORT, () => console.log('lobby server on :' + PORT));
