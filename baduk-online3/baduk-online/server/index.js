// 게임 서버: 웹 화면 배포 + 매칭 + 방 관리 + 실시간 착수 동기화(웹소켓)
// 외부 패키지 없이 Node.js 기본 모듈만 사용한다 → 클라우드 서버에서 `node server/index.js` 한 줄로 실행

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { attachWebSocket } = require('./ws');
const { Game, GoError, BLACK, WHITE } = require('./game');
const { chooseMove } = require('./bot');
const store = require('./store');

const PORT = Number(process.env.PORT || 3000);
const BOARD_SIZE = Number(process.env.BOARD_SIZE || 19);
const MAIN_TIME_MIN = Number(process.env.MAIN_TIME_MIN || 10);
const KOMI = Number(process.env.KOMI || 6.5);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

/** token → { name, connId, roomCode } */
const players = new Map();
/** code → { code, type, seats:[token], colors:{1:token,2:token}, game, status, createdAt, finishedAt } */
const rooms = new Map();
/** connId → 연결 객체 */
const conns = new Map();
/** 빠른 대전 대기열 (token 목록) */
let queue = [];

// ───────────────────── HTTP: 화면 파일 + 상태 API ─────────────────────
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, obj) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // 헬스체크: 로드밸런서/모니터링이 서버 상태를 확인하는 주소
  if (url.pathname === '/health') {
    const playing = [...rooms.values()].filter((r) => r.status === 'playing').length;
    return sendJson(res, {
      ok: true,
      online: [...players.values()].filter((p) => p.connId).length,
      playing,
      queue: queue.length,
      uptimeSec: Math.round(process.uptime()),
    });
  }
  if (url.pathname === '/api/games') return sendJson(res, store.listGames(20));

  // 정적 파일 (public 폴더 밖은 접근 불가)
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ───────────────────── 도우미 ─────────────────────
const cleanName = (s) => String(s || '').replace(/[<>]/g, '').trim().slice(0, 16);

function newCode() {
  let c;
  do c = crypto.randomBytes(3).toString('hex').toUpperCase();
  while (rooms.has(c));
  return c;
}

function emitTo(connId, event, data) {
  const c = connId && conns.get(connId);
  if (c) c.emit(event, data);
}

function colorOf(room, token) {
  if (!room.colors) return null;
  if (room.colors[BLACK] === token) return BLACK;
  if (room.colors[WHITE] === token) return WHITE;
  return null;
}

function seatInfo(token) {
  if (!token) return null;
  const p = players.get(token);
  return { name: p?.name || '이름 없음', online: !!p?.connId };
}

function viewFor(room, token) {
  return {
    code: room.code,
    type: room.type,
    status: room.status,
    you: colorOf(room, token),
    black: room.colors ? seatInfo(room.colors[BLACK]) : null,
    white: room.colors ? seatInfo(room.colors[WHITE]) : null,
    game: room.game ? room.game.snapshot() : null,
  };
}

// 방에 있는 두 사람에게 각자의 시점으로 최신 상태를 보낸다.
function broadcast(room) {
  for (const t of room.seats) {
    const p = players.get(t);
    if (p?.connId && p.roomCode === room.code) emitTo(p.connId, 'state', viewFor(room, t));
  }
}

function createRoom(type, seats) {
  const code = newCode();
  const room = { code, type, seats, colors: null, game: null, status: 'waiting', createdAt: Date.now() };
  rooms.set(code, room);
  for (const t of seats) players.get(t).roomCode = code;
  return room;
}

function startRoom(room) {
  const [a, b] = room.seats;
  // 흑백은 무작위. 봇 대전은 사람이 흑(먼저 둠)
  const aIsBlack = room.type === 'bot' ? true : Math.random() < 0.5;
  room.colors = { [BLACK]: aIsBlack ? a : b, [WHITE]: aIsBlack ? b : a };
  room.game = new Game(room.size || BOARD_SIZE, KOMI, MAIN_TIME_MIN * 60 * 1000);
  room.game.start();
  room.status = 'playing';
  room.startedAt = Date.now();
  const label = { quick: '빠른 대전', invite: '방 초대', bot: `봇 대전 · ${room.botLevel}` }[room.type];
  console.log(`[room ${room.code}] 대국 시작 (${label})`);
}

// ── 봇 ──
const isBotToken = (t) => typeof t === 'string' && t.startsWith('bot:');

// 상태가 바뀐 뒤 공통 처리: 끝났으면 기록, 아니면 전송하고 봇 차례면 봇이 둔다.
function afterChange(room) {
  if (room.game.over) return finish(room);
  broadcast(room);
  scheduleBot(room);
}

function scheduleBot(room) {
  if (room.type !== 'bot' || room.status !== 'playing' || room.botTimer) return;
  const g = room.game;
  const botToken = room.colors[g.turn];
  if (!isBotToken(botToken)) return;
  // 사람처럼 잠깐 생각하는 시간
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    if (room.status !== 'playing' || room.game !== g || g.over || g.turn !== colorOf(room, botToken)) return;
    const mv = chooseMove(g, g.turn, room.botLevel);
    try {
      if (mv) g.play(g.turn, mv.x, mv.y);
      else g.pass(g.turn);
    } catch (err) {
      g.pass(g.turn); // 만일의 경우 통과
    }
    afterChange(room);
  }, 450 + Math.random() * 650);
}

function removeRoom(room) {
  clearTimeout(room.botTimer);
  for (const t of room.seats) {
    if (isBotToken(t)) players.delete(t);
  }
  rooms.delete(room.code);
}

function finish(room) {
  clearTimeout(room.botTimer);
  room.botTimer = null;
  room.status = 'finished';
  room.finishedAt = Date.now();
  const g = room.game;
  store.saveGame({
    code: room.code,
    type: room.type,
    startedAt: new Date(room.startedAt).toISOString(),
    endedAt: new Date().toISOString(),
    size: g.size,
    komi: g.komi,
    black: seatInfo(room.colors[BLACK]).name,
    white: seatInfo(room.colors[WHITE]).name,
    winner: g.result.winner === BLACK ? 'black' : 'white',
    reason: g.result.reason,
    moveCount: g.moves.length,
    moves: g.moves.map((m) => (m.pass ? 'pass' : `${m.x},${m.y}`)),
  });
  console.log(`[room ${room.code}] 대국 종료: ${g.result.reason}`);
  broadcast(room);
}

// 지금 있는 방/대기열에서 빠진다. 대국 중에 나가면 기권 처리.
function leaveCurrent(token) {
  const p = players.get(token);
  if (!p) return;
  queue = queue.filter((t) => t !== token);
  const room = p.roomCode && rooms.get(p.roomCode);
  p.roomCode = null;
  if (!room) return;
  if (room.status === 'waiting') {
    rooms.delete(room.code);
    return;
  }
  if (room.status === 'playing') {
    room.game.resign(colorOf(room, token));
    finish(room);
  }
  if (room.type === 'bot') removeRoom(room); // 봇 방은 사람이 나가면 바로 정리
}

// ───────────────────── 이벤트 처리 (클라이언트 → 서버) ─────────────────────
// 메시지 형식:  클라이언트 → 서버 {e: 이벤트, d: 데이터, ack?: 번호}
//              서버 → 클라이언트 {e: 이벤트, d: 데이터} 또는 {ack: 번호, d: 응답}

const handlers = {
  // 접속/재접속: 브라우저에 저장된 token으로 같은 사람임을 확인하고, 하던 대국을 복구한다.
  hello(conn, data = {}) {
    let token = typeof data.token === 'string' ? data.token : null;
    let p = token && players.get(token);
    if (!p) {
      token = crypto.randomUUID();
      p = { name: `손님${Math.floor(1000 + Math.random() * 9000)}`, connId: null, roomCode: null };
      players.set(token, p);
    }
    const prev = p.connId && conns.get(p.connId);
    if (prev && prev !== conn) {
      prev.emit('notice', '다른 탭에서 접속해 이 탭의 연결을 끊었습니다.');
      prev.kicked = true;
      prev.ws.close();
    }
    p.connId = conn.id;
    conn.token = token;
    if (data.name) p.name = cleanName(data.name);

    const room = p.roomCode && rooms.get(p.roomCode);
    setImmediate(() => (room ? broadcast(room) : conn.emit('lobby')));
    return { token, name: p.name };
  },

  setName(conn, name) {
    me(conn).p.name = cleanName(name);
  },

  quickMatch(conn) {
    const { token, p } = me(conn);
    const room = currentRoom(p);
    if (room && room.status !== 'finished') throw new GoError('이미 방에 들어가 있습니다.');
    p.roomCode = null;
    if (queue.includes(token)) return conn.emit('queued');

    queue = queue.filter((t) => players.get(t)?.connId); // 접속이 끊긴 사람 정리
    const opponent = queue.shift();
    if (opponent) {
      const r = createRoom('quick', [opponent, token]);
      startRoom(r);
      broadcast(r);
    } else {
      queue.push(token);
      conn.emit('queued');
    }
  },

  cancelMatch(conn) {
    const { token } = me(conn);
    queue = queue.filter((t) => t !== token);
    conn.emit('lobby');
  },

  createRoom(conn) {
    const { token, p } = me(conn);
    const room = currentRoom(p);
    if (room && room.status !== 'finished') throw new GoError('이미 방에 들어가 있습니다.');
    queue = queue.filter((t) => t !== token);
    broadcast(createRoom('invite', [token]));
  },

  joinRoom(conn, data = {}) {
    const { token, p } = me(conn);
    const code = String(data.code || '').toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) throw new GoError('방을 찾을 수 없습니다. 코드를 확인해 주세요.');
    if (room.seats.includes(token)) {
      p.roomCode = code;
      return broadcast(room);
    }
    if (room.status !== 'waiting') throw new GoError('이미 대국이 시작된 방입니다.');
    const cur = currentRoom(p);
    if (cur && cur.status !== 'finished') throw new GoError('이미 다른 방에 들어가 있습니다.');
    queue = queue.filter((t) => t !== token);
    room.seats.push(token);
    p.roomCode = code;
    startRoom(room);
    broadcast(room);
  },

  move(conn, data = {}) {
    const { token, room } = playing(conn);
    room.game.play(colorOf(room, token), Number(data.x), Number(data.y));
    afterChange(room);
  },

  pass(conn) {
    const { token, room } = playing(conn);
    room.game.pass(colorOf(room, token));
    afterChange(room);
  },

  // 봇과 연습 대국: level = 'easy' | 'normal', size = 9 | 13 | 19
  botMatch(conn, data = {}) {
    const { token, p } = me(conn);
    const room = currentRoom(p);
    if (room && room.status !== 'finished') throw new GoError('이미 방에 들어가 있습니다.');
    queue = queue.filter((t) => t !== token);
    const level = data.level === 'easy' ? 'easy' : 'normal';
    const size = [9, 13, 19].includes(Number(data.size)) ? Number(data.size) : 9;
    const botToken = `bot:${crypto.randomUUID()}`;
    players.set(botToken, { name: level === 'easy' ? '돌돌이 (쉬움)' : '돌돌이 (보통)', connId: 'bot', roomCode: null });
    const r = createRoom('bot', [token, botToken]);
    r.botLevel = level;
    r.size = size;
    startRoom(r);
    afterChange(r);
  },

  resign(conn) {
    const { token, room } = playing(conn);
    room.game.resign(colorOf(room, token));
    finish(room);
  },

  leave(conn) {
    leaveCurrent(me(conn).token);
    conn.emit('lobby');
  },
};

function me(conn) {
  const p = conn.token && players.get(conn.token);
  if (!p) throw new GoError('접속 정보가 없습니다. 새로고침해 주세요.');
  return { token: conn.token, p };
}
function currentRoom(p) {
  return p.roomCode ? rooms.get(p.roomCode) : null;
}
function playing(conn) {
  const { token, p } = me(conn);
  const room = currentRoom(p);
  if (!room || room.status !== 'playing') throw new GoError('진행 중인 대국이 없습니다.');
  return { token, room };
}

let nextConnId = 1;
attachWebSocket(server, '/ws', (ws) => {
  const conn = {
    id: nextConnId++,
    ws,
    token: null,
    emit: (e, d) => ws.send(JSON.stringify({ e, d })),
  };
  conns.set(conn.id, conn);

  ws.on('message', (text) => {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const fn = handlers[msg && msg.e];
    if (!fn || !Object.prototype.hasOwnProperty.call(handlers, msg.e)) return;
    try {
      const result = fn(conn, msg.d);
      if (msg.ack) ws.send(JSON.stringify({ ack: msg.ack, d: result ?? null }));
    } catch (err) {
      if (err instanceof GoError) conn.emit('notice', err.message); // 규칙 오류는 그 사람에게만 알림
      else {
        console.error(err);
        conn.emit('notice', '서버 오류가 발생했습니다.');
      }
    }
  });

  ws.on('close', () => {
    conns.delete(conn.id);
    const p = conn.token && players.get(conn.token);
    if (!p || p.connId !== conn.id) return;
    p.connId = null;
    queue = queue.filter((t) => t !== conn.token);
    const room = currentRoom(p);
    if (room) broadcast(room); // 상대에게 '연결 끊김' 표시 (시계는 계속 흐름)
  });
});

// ───────────────────── 주기 작업 ─────────────────────
// 1초마다: 시간 초과 검사
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.status === 'playing' && room.game.tick()) finish(room);
  }
}, 1000);

// 25초마다: 연결 확인(ping). 응답 없는 연결은 정리
setInterval(() => {
  for (const c of conns.values()) {
    if (!c.ws.alive) {
      c.ws.terminate();
      continue;
    }
    c.ws.alive = false;
    c.ws.ping();
  }
}, 25 * 1000);

// 1분마다: 오래된 방 정리
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    const stale =
      (room.status === 'finished' && now - room.finishedAt > 30 * 60 * 1000) ||
      (room.status === 'waiting' && now - room.createdAt > 60 * 60 * 1000);
    if (!stale) continue;
    for (const t of room.seats) {
      const p = players.get(t);
      if (p && p.roomCode === room.code) p.roomCode = null;
    }
    removeRoom(room);
  }
}, 60 * 1000);

server.listen(PORT, () => {
  console.log(`온라인 바둑 서버 실행 중: http://localhost:${PORT}  (판 ${BOARD_SIZE}줄, 제한시간 ${MAIN_TIME_MIN}분, 덤 ${KOMI})`);
});
