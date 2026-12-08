'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { validCode, calcPF, advanceTurn, releaseGuestForNextChallenger } = require('./game-engine');

// Tiny .env reader so the project does not need an additional dotenv dependency.
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (match && !Object.hasOwn(process.env, match[1])) process.env[match[1]] = match[2].replace(/^(['\"])(.*)\1$/, '$2');
  }
}

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const WS_PATH = '/ws';
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 250);
const MAX_SPECTATORS = Number(process.env.MAX_SPECTATORS || 20);
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS || 120_000);
const ROOM_IDLE_MS = Number(process.env.ROOM_IDLE_MS || 3_600_000);
const MAX_MESSAGE_BYTES = 16 * 1024;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);

const rooms = new Map();
const connections = new Set();
const online = new Map();
const lobbyChat = [];

function token(bytes = 18) { return crypto.randomBytes(bytes).toString('base64url'); }
function now() { return Date.now(); }
function safeName(value) {
  const name = String(value || 'Jucător').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 18);
  return name || 'Jucător';
}
function validDigits(value) { return [3, 4, 5, 6].includes(Number(value)) ? Number(value) : 4; }
function safeSend(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try { ws.send(JSON.stringify(payload)); return true; } catch { return false; }
}
function fail(ws, code, message, actionId) {
  safeSend(ws, { type: 'error', code, message, ...(actionId ? { actionId } : {}) });
}
function roomFor(session) { return session?.roomId ? rooms.get(session.roomId) : null; }
function seatFor(room, playerId) {
  if (!room || !playerId) return null;
  if (room.host?.id === playerId) return room.host;
  if (room.guest?.id === playerId) return room.guest;
  return room.spectators.get(playerId) || null;
}
function publicSeat(seat, reveal = false) {
  if (!seat) return null;
  return {
    id: seat.id, name: seat.name, wins: seat.wins || 0, guesses: seat.guesses || [],
    ready: Boolean(seat.ready), online: Boolean(seat.ws && seat.ws.readyState === WebSocket.OPEN),
    ...(reveal ? { revealedSecret: seat.secret || '' } : {})
  };
}
function publicRoom(room, viewerId) {
  const mySeat = seatFor(room, viewerId);
  return {
    roomId: room.id,
    label: room.label,
    digits: room.digits,
    round: room.round,
    starterId: room.starterId,
    currentTurnId: room.currentTurnId,
    starterSolved: room.starterSolved,
    winner: room.winner,
    draws: room.draws,
    host: publicSeat(room.host, Boolean(room.winner)),
    guest: publicSeat(room.guest, Boolean(room.winner)),
    spectators: [...room.spectators.values()].map(s => ({ id: s.id, name: s.name })),
    spectatorCount: room.spectators.size,
    chatHistory: room.chatHistory.slice(-30),
    myReady: Boolean(mySeat?.ready),
    // Only the authenticated player's own secret is ever sent to that socket.
    mySecret: mySeat && mySeat.role !== 'spectator' ? (mySeat.secret || '') : ''
  };
}
function roomSummary(room) {
  return {
    roomId: room.id,
    label: room.label,
    digits: room.digits,
    hostId: room.host?.id || '',
    hostName: room.host?.name || 'Gazdă',
    guestId: room.guest?.id || null,
    guestName: room.guest?.name || null,
    spectatorCount: room.spectators.size,
    spectatorNames: [...room.spectators.values()].map(s => s.name),
    status: room.winner ? 'finished' : room.guest ? 'playing' : 'waiting',
    updatedAt: now()
  };
}
function broadcastRoomState(room) {
  room.updatedAt = now();
  for (const seat of [room.host, room.guest, ...room.spectators.values()]) {
    if (seat?.ws && seat.ws.readyState === WebSocket.OPEN) {
      safeSend(seat.ws, { type: 'room_state', room: publicRoom(room, seat.id) });
    }
  }
  broadcastRoomList();
}
function broadcastRoomList() {
  const list = [...rooms.values()].map(roomSummary);
  for (const ws of connections) safeSend(ws, { type: 'room_list', rooms: list });
}
function broadcastOnline() {
  const players = [...online.values()].filter(p => now() - p.updatedAt < 15_000);
  const packet = { type: 'online_players', players };
  for (const ws of connections) safeSend(ws, packet);
}
function broadcastRoomEvent(room, event, exceptId = '') {
  for (const seat of [room.host, room.guest, ...room.spectators.values()]) {
    if (seat?.id !== exceptId) safeSend(seat?.ws, { type: 'room_event', event });
  }
}
function sendJoined(ws, room, seat) {
  const p = publicRoom(room, seat.id);
  safeSend(ws, {
    type: 'room_joined', roomId: room.id, label: room.label, digits: room.digits,
    role: seat.role, playerId: seat.id, resumeToken: seat.resumeToken,
    myReady: Boolean(seat.ready), mySecret: seat.secret || '', room: p
  });
}
function setSession(ws, room, seat) {
  const session = ws.session || {};
  session.playerId = seat.id;
  session.name = seat.name;
  session.role = seat.role;
  session.roomId = room.id;
  session.resumeToken = seat.resumeToken;
  session.seat = seat;
  ws.session = session;
  seat.ws = ws;
  seat.disconnectedAt = 0;
  seat.lastSeen = now();
  online.set(seat.id, { id: seat.id, name: seat.name, status: room.label, updatedAt: now() });
}
function makeSeat(id, name, role, ws) {
  return { id, name: safeName(name), role, resumeToken: token(24), secret: '', wins: 0, guesses: [], ready: false, ws, lastSeen: now(), disconnectedAt: 0 };
}
function createRoom(ws, data) {
  if (rooms.size >= MAX_ROOMS) return fail(ws, 'ROOM_LIMIT', 'Sunt prea multe săli active. Încearcă din nou mai târziu.');
  const session = ws.session || (ws.session = { playerId: token(10), name: safeName(data.name) });
  if (session.roomId) return fail(ws, 'ALREADY_IN_ROOM', 'Ieși din sala actuală înainte să creezi alta.');
  const id = token(7);
  const host = makeSeat(session.playerId, data.name || session.name, 'host', ws);
  const room = {
    id, label: `Sala #${crypto.randomInt(100, 1000)}`, digits: validDigits(data.digits), round: 1,
    host, guest: null, spectators: new Map(), starterId: host.id, currentTurnId: '',
    starterSolved: false, winner: null, draws: 0, chatHistory: [],
    actionIds: new Map(), updatedAt: now()
  };
  rooms.set(id, room); setSession(ws, room, host); sendJoined(ws, room, host); broadcastRoomState(room);
}
function joinRoom(ws, data, role = 'guest') {
  const room = rooms.get(String(data.roomId || ''));
  if (!room) return fail(ws, 'ROOM_NOT_FOUND', 'Sala nu mai există. Reîmprospătează lista.');
  const session = ws.session || (ws.session = { playerId: token(10) });
  if (session.roomId) return fail(ws, 'ALREADY_IN_ROOM', 'Ești deja într-o sală.');
  let seat;
  if (role === 'guest') {
    if (room.guest) return fail(ws, 'ROOM_FULL', 'Sala este deja ocupată.');
    seat = makeSeat(session.playerId, data.name, 'guest', ws);
    room.guest = seat;
  } else {
    if (room.spectators.size >= MAX_SPECTATORS) return fail(ws, 'SPECTATORS_FULL', 'Sala are prea mulți spectatori.');
    seat = makeSeat(session.playerId, data.name, 'spectator', ws);
    room.spectators.set(seat.id, seat);
  }
  setSession(ws, room, seat); sendJoined(ws, room, seat); broadcastRoomState(room);
}
function resumeRoom(ws, data) {
  const room = rooms.get(String(data.roomId || ''));
  if (!room) return safeSend(ws, { type: 'resume_failed' });
  const candidates = [room.host, room.guest, ...room.spectators.values()].filter(Boolean);
  const seat = candidates.find(s => s.resumeToken && safeTokenEqual(s.resumeToken, String(data.resumeToken || '')));
  if (!seat || (seat.disconnectedAt && now() - seat.disconnectedAt > RECONNECT_GRACE_MS)) return safeSend(ws, { type: 'resume_failed' });
  const priorWs = seat.ws;
  if (priorWs && priorWs !== ws && priorWs.readyState === WebSocket.OPEN) priorWs.close(4001, 'Session resumed elsewhere');
  setSession(ws, room, seat);
  sendJoined(ws, room, seat); broadcastRoomState(room); broadcastOnline();
}
function safeTokenEqual(a, b) {
  const aa = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function leaveRoom(ws, explicit = true) {
  const session = ws.session;
  const room = roomFor(session);
  if (!room || !session) return;
  const playerId = session.playerId;
  const role = session.role;
  if (role === 'host') {
    for (const seat of [room.guest, ...room.spectators.values()].filter(Boolean)) {
      safeSend(seat.ws, { type: 'room_closed', roomId: room.id });
      if (seat.ws?.session) { seat.ws.session.roomId = ''; seat.ws.session.role = ''; seat.ws.session.seat = null; }
    }
    rooms.delete(room.id);
  } else if (role === 'guest') {
    releaseGuestForNextChallenger(room);
    broadcastRoomEvent(room, { type: 'leave', senderId: playerId }, playerId);
    broadcastRoomState(room);
  } else {
    room.spectators.delete(playerId);
    broadcastRoomEvent(room, { type: 'spec_leave', senderId: playerId }, playerId);
    broadcastRoomState(room);
  }
  online.delete(playerId);
  session.roomId = ''; session.role = ''; session.seat = null;
  if (explicit) safeSend(ws, { type: 'left_room', roomId: room.id });
  broadcastOnline(); broadcastRoomList();
}
function resetRoomForRematch(room) {
  room.round += 1;
  room.starterId = room.round % 2 === 1 ? room.host.id : (room.guest?.id || room.host.id);
  room.currentTurnId = '';
  room.starterSolved = false;
  room.winner = null;
  room.host.secret = ''; room.host.ready = false; room.host.guesses = [];
  if (room.guest) { room.guest.secret = ''; room.guest.ready = false; room.guest.guesses = []; }
  room.actionIds.clear();
  room.chatHistory.push({ id: `round_${room.round}`, senderId: '', name: 'Sistem', role: 'system', text: `— Runda ${room.round} —`, ts: now() });
  room.chatHistory = room.chatHistory.slice(-40);
  for (const seat of [room.host, room.guest, ...room.spectators.values()].filter(Boolean)) safeSend(seat.ws, { type: 'round_reset', round: room.round });
  broadcastRoomState(room);
}
function applyGuess(ws, data) {
  const session = ws.session; const room = roomFor(session);
  if (!room || !['host', 'guest'].includes(session.role)) return fail(ws, 'NOT_PLAYER', 'Doar jucătorii pot trimite mutări.', data.actionId);
  const actor = seatFor(room, session.playerId);
  const opponent = actor === room.host ? room.guest : room.host;
  const actionId = String(data.actionId || '').slice(0, 80);
  if (!actionId) return fail(ws, 'INVALID_ACTION', 'Mutarea nu are un identificator valid.');
  const prior = room.actionIds.get(`${actor.id}:${actionId}`);
  if (prior) return safeSend(ws, { type: 'action_ack', actionId, duplicate: true });
  if (!opponent || !actor.ready || !opponent.ready || !actor.secret || !opponent.secret) return fail(ws, 'NOT_READY', 'Ambii jucători trebuie să aleagă codul secret.', actionId);
  if (room.winner) return fail(ws, 'ROUND_FINISHED', 'Runda s-a încheiat deja.', actionId);
  if (room.currentTurnId !== actor.id) return fail(ws, 'NOT_YOUR_TURN', 'Nu este rândul tău.', actionId);
  const guess = String(data.guess || '');
  if (!validCode(guess, room.digits)) return fail(ws, 'INVALID_GUESS', `Introdu un cod valid din ${room.digits} cifre diferite.`, actionId);
  if (actor.guesses.some(g => g.guess === guess)) return fail(ws, 'DUPLICATE_GUESS', 'Ai încercat deja acest număr.', actionId);

  const score = calcPF(opponent.secret, guess);
  const index = actor.guesses.length;
  actor.guesses.push({ guess, p: score.p, f: score.f });

  advanceTurn(room, actor, score);
  room.actionIds.set(`${actor.id}:${actionId}`, { index, round: room.round });
  while (room.actionIds.size > 500) room.actionIds.delete(room.actionIds.keys().next().value);
  safeSend(ws, { type: 'action_ack', actionId, index, round: room.round });
  broadcastRoomState(room);
}
function roomEvent(ws, data) {
  const session = ws.session; const room = roomFor(session);
  if (!room || !session?.playerId) return;
  const p = data.payload || {};
  const role = session.role;
  if (p.type === 'chat') {
    const text = String(p.msg?.text || '').trim().slice(0, 140);
    if (!text) return;
    const suppliedId = String(p.msg?.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 100);
    const msg = { id: suppliedId || token(8), senderId: session.playerId, name: session.name, role, text, ts: now() };
    room.chatHistory.push(msg); room.chatHistory = room.chatHistory.slice(-40);
    broadcastRoomEvent(room, { type: 'chat', msg }, session.playerId);
  } else if (p.type === 'typing') {
    broadcastRoomEvent(room, { type: 'typing', senderId: session.playerId, name: session.name, active: Boolean(p.active) }, session.playerId);
  } else if (p.type === 'react') {
    const allowed = new Set(['😂', '😱', '🔥', '😭', '🤔', '👏', '❤️', '😈']);
    if (!allowed.has(p.emoji)) return;
    broadcastRoomEvent(room, { type: 'react', senderId: session.playerId, name: session.name, role, emoji: p.emoji }, session.playerId);
  } else if (p.type === 'spec_ping' && role === 'spectator') {
    broadcastRoomEvent(room, { type: 'spec_ping', senderId: session.playerId, name: session.name }, session.playerId);
  } else if (p.type === 'spec_leave' && role === 'spectator') {
    leaveRoom(ws, false);
  }
}
function handleMessage(ws, message) {
  const type = String(message?.type || '');
  if (type !== 'hello' && !ws.session?.playerId) return fail(ws, 'HELLO_REQUIRED', 'Conexiunea trebuie inițializată înainte de această acțiune.');
  switch (type) {
    case 'hello': {
      if (!ws.session) ws.session = { playerId: token(10), name: safeName(message.name) };
      ws.session.name = safeName(message.name || ws.session.name);
      safeSend(ws, { type: 'welcome', playerId: ws.session.playerId });
      safeSend(ws, { type: 'lobby_history', messages: lobbyChat.slice(-25) });
      broadcastOnline();
      break;
    }
    case 'create_room': createRoom(ws, message); break;
    case 'join_room': joinRoom(ws, message, 'guest'); break;
    case 'watch_room': joinRoom(ws, message, 'spectator'); break;
    case 'resume_room': resumeRoom(ws, message); break;
    case 'list_rooms': safeSend(ws, { type: 'room_list', rooms: [...rooms.values()].map(roomSummary) }); break;
    case 'subscribe_room': {
      const room = rooms.get(String(message.roomId || ''));
      if (room && seatFor(room, ws.session.playerId)) sendJoined(ws, room, seatFor(room, ws.session.playerId));
      break;
    }
    case 'set_secret': {
      const room = roomFor(ws.session); const seat = seatFor(room, ws.session.playerId);
      if (!room || !seat || !['host', 'guest'].includes(seat.role)) return fail(ws, 'NOT_PLAYER', 'Nu poți seta codul în această sală.');
      const secret = String(message.secret || '');
      if (!validCode(secret, room.digits)) return fail(ws, 'INVALID_SECRET', `Codul trebuie să aibă ${room.digits} cifre diferite și să nu înceapă cu 0.`);
      if (seat.ready && seat.secret) {
        if (seat.secret !== secret) return fail(ws, 'SECRET_LOCKED', 'Codul secret este blocat până la următoarea rundă.');
        return broadcastRoomState(room);
      }
      seat.secret = secret; seat.ready = true; seat.guesses = [];
      if (room.host.ready && room.guest?.ready) {
        room.starterId = room.round % 2 === 1 ? room.host.id : room.guest.id;
        room.currentTurnId = room.starterId;
      }
      broadcastRoomState(room);
      break;
    }
    case 'guess': applyGuess(ws, message); break;
    case 'request_rematch': {
      const room = roomFor(ws.session);
      if (!room || !['host', 'guest'].includes(ws.session.role)) return fail(ws, 'NOT_PLAYER', 'Doar jucătorii pot cere o rundă nouă.');
      if (!room.winner) return fail(ws, 'ROUND_ACTIVE', 'Runda trebuie să se încheie înainte de revanșă.');
      resetRoomForRematch(room);
      break;
    }
    case 'room_event': roomEvent(ws, message); break;
    case 'lobby_chat': {
      const text = String(message.msg?.text || '').trim().slice(0, 140);
      if (!text) return;
      const suppliedId = String(message.msg?.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 100);
      const msg = { id: suppliedId || token(8), senderId: ws.session.playerId, name: ws.session.name, text, ts: now() };
      lobbyChat.push(msg); while (lobbyChat.length > 50) lobbyChat.shift();
      for (const conn of connections) if (conn !== ws) safeSend(conn, { type: 'lobby_chat', msg });
      break;
    }
    case 'lobby_typing':
      for (const conn of connections) if (conn !== ws) safeSend(conn, { type: 'lobby_typing', senderId: ws.session.playerId, name: ws.session.name, active: Boolean(message.active) });
      break;
    case 'presence': {
      if (message.offline) online.delete(ws.session.playerId);
      else online.set(ws.session.playerId, { id: ws.session.playerId, name: ws.session.name, status: String(message.profile?.status || 'Online').slice(0, 48), updatedAt: now() });
      broadcastOnline();
      break;
    }
    case 'ping': safeSend(ws, { type: 'pong', id: String(message.id || '') }); break;
    case 'leave_room': leaveRoom(ws, true); break;
    default: fail(ws, 'UNKNOWN_MESSAGE', 'Tip de mesaj necunoscut.');
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon'
};
const httpServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size, online: online.size }));
  }
  const decoded = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
  const requested = path.normalize(path.join(PUBLIC_DIR, decoded));
  if (!requested.startsWith(PUBLIC_DIR + path.sep) && requested !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(requested, (err, body) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(200, {
      'content-type': MIME[path.extname(requested)] || 'application/octet-stream',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin'
    });
    res.end(body);
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });
httpServer.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== WS_PATH) { socket.destroy(); return; }
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.length && !ALLOWED_ORIGINS.includes(origin)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
  if (origin && !ALLOWED_ORIGINS.length) {
    try { if (new URL(origin).host !== req.headers.host) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; } }
    catch { socket.destroy(); return; }
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', ws => {
  connections.add(ws);
  ws.alive = true;
  ws.rate = { start: now(), count: 0 };
  ws.on('pong', () => { ws.alive = true; if (ws.session?.seat) { ws.session.seat.lastSeen = now(); ws.session.seat.disconnectedAt = 0; } });
  ws.on('message', raw => {
    if (raw.length > MAX_MESSAGE_BYTES) return ws.close(1009, 'Message too large');
    const timestamp = now();
    if (timestamp - ws.rate.start > 10_000) ws.rate = { start: timestamp, count: 0 };
    if (++ws.rate.count > 70) return fail(ws, 'RATE_LIMIT', 'Ai trimis prea multe mesaje.');
    try { handleMessage(ws, JSON.parse(raw.toString())); }
    catch (err) { console.error('message handling error:', err); fail(ws, 'BAD_MESSAGE', 'Mesaj invalid.'); }
  });
  ws.on('close', () => {
    connections.delete(ws);
    const session = ws.session;
    if (session?.seat && session.seat.ws === ws) {
      session.seat.disconnectedAt = now(); session.seat.lastSeen = now(); session.seat.ws = null;
      const profile = online.get(session.playerId); if (profile) profile.updatedAt = 0;
      const room = roomFor(session); if (room) broadcastRoomState(room);
    } else if (session?.playerId) online.delete(session.playerId);
    broadcastOnline();
  });
  ws.on('error', () => {});
});

setInterval(() => {
  const timestamp = now();
  for (const room of rooms.values()) {
    const expired = [room.host, room.guest, ...room.spectators.values()].filter(Boolean)
      .filter(s => s.disconnectedAt && timestamp - s.disconnectedAt > RECONNECT_GRACE_MS);
    for (const seat of expired) {
      if (seat.role === 'host') {
        for (const other of [room.guest, ...room.spectators.values()].filter(Boolean)) safeSend(other.ws, { type: 'room_closed', roomId: room.id });
        rooms.delete(room.id); break;
      }
      if (seat.role === 'guest') releaseGuestForNextChallenger(room);
      if (seat.role === 'spectator') room.spectators.delete(seat.id);
      online.delete(seat.id);
    }
    if (rooms.has(room.id) && expired.length) broadcastRoomState(room);
    if (rooms.has(room.id) && timestamp - room.updatedAt > ROOM_IDLE_MS && !room.host?.ws && !room.guest?.ws) rooms.delete(room.id);
  }
  for (const [id, player] of online) if (timestamp - player.updatedAt > 20_000) online.delete(id);
  broadcastOnline(); broadcastRoomList();
}, 8_000).unref();

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 25_000);
heartbeat.unref();

httpServer.listen(PORT, HOST, () => {
  console.log(`F sau Punct V4 server listening on http://${HOST}:${PORT}`);
  console.log(`WebSocket endpoint: ws://${HOST}:${PORT}${WS_PATH}`);
});

function shutdown() {
  clearInterval(heartbeat);
  for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
  httpServer.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
