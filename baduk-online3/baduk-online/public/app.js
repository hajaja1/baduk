// 클라이언트: 화면을 그리고 사용자의 입력을 서버로 보낸다.
// 규칙 판정은 하지 않는다 — 서버가 보내 준 상태(state)를 그대로 그린다.

(() => {
  const BLACK = 1;
  const WHITE = 2;
  const $ = (id) => document.getElementById(id);
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const storage = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* 저장 불가 환경 */ } },
  };

  let token = storage.get('baduk.token');
  let state = null; // 서버가 보낸 마지막 방 상태
  let receivedAt = 0; // 그 상태를 받은 시각 (시계 카운트다운용)
  let boardSize = 0;

  // ── 서버와의 웹소켓 연결. 끊기면 자동으로 다시 연결한다 ──
  function createSocket() {
    const listeners = {};
    const acks = {};
    let ws = null;
    let ackSeq = 0;
    const fire = (e, d) => (listeners[e] || []).forEach((fn) => fn(d));
    function connect() {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/ws`);
      ws.onopen = () => fire('connect');
      ws.onclose = () => {
        fire('disconnect');
        setTimeout(connect, 1500);
      };
      ws.onmessage = (ev) => {
        let m;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.ack) {
          const cb = acks[m.ack];
          delete acks[m.ack];
          if (cb) cb(m.d);
        } else fire(m.e, m.d);
      };
    }
    connect();
    return {
      on(e, fn) { (listeners[e] = listeners[e] || []).push(fn); },
      emit(e, d, cb) {
        if (!ws || ws.readyState !== WebSocket.OPEN) return toast('서버와 연결 중입니다. 잠시 후 다시 시도해 주세요.');
        const msg = { e, d };
        if (cb) { msg.ack = ++ackSeq; acks[msg.ack] = cb; }
        ws.send(JSON.stringify(msg));
      },
    };
  }
  const socket = createSocket();

  // ── 화면 전환 ──
  function show(id) {
    for (const s of ['lobby', 'waiting', 'game']) $(s).hidden = s !== id;
    if (typeof apply3d === 'function') apply3d();
  }

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 2600);
  }

  // ── 연결 / 재접속 ──
  socket.on('connect', () => {
    $('conn').textContent = '연결됨';
    $('conn').classList.add('ok');
    socket.emit('hello', { token, name: $('name').value || storage.get('baduk.name') || '' }, (res) => {
      token = res.token;
      storage.set('baduk.token', token);
      if (res.name && !$('name').value) $('name').value = res.name;
      // 초대 링크(?room=CODE)로 들어온 경우 자동 입장
      const code = new URLSearchParams(location.search).get('room');
      if (code) {
        history.replaceState(null, '', location.pathname);
        if (!state || state.code !== code.toUpperCase()) socket.emit('joinRoom', { code });
      }
    });
  });
  socket.on('disconnect', () => {
    $('conn').textContent = '연결 끊김 — 재접속 중…';
    $('conn').classList.remove('ok');
  });

  socket.on('notice', toast);

  socket.on('lobby', () => {
    state = null;
    show('lobby');
    loadRecent();
  });

  socket.on('queued', () => {
    show('waiting');
    $('waitTitle').textContent = '상대를 찾는 중…';
    $('invite').hidden = true;
  });

  socket.on('state', (s) => {
    const prevMoves = state?.game?.moveCount;
    const prev = state && state.code === s.code ? state : null;
    state = s;
    if (s.status !== 'waiting') react(prev, s);
    receivedAt = Date.now();
    if (s.status === 'waiting') {
      show('waiting');
      $('waitTitle').textContent = '친구를 기다리는 중…';
      $('invite').hidden = false;
      $('roomCode').textContent = s.code;
      $('inviteLink').value = `${location.origin}${location.pathname}?room=${s.code}`;
      return;
    }
    show('game');
    if (prevMoves === undefined && s.status === 'playing' && s.game.moveCount === 0) {
      toast(s.you === BLACK ? '대국 시작! 당신은 흑(선)입니다.' : '대국 시작! 당신은 백입니다.');
    }
    renderGame();
  });

  // ── 로비 동작 ──
  $('name').value = storage.get('baduk.name') || '';
  $('name').addEventListener('change', () => {
    storage.set('baduk.name', $('name').value);
    socket.emit('setName', $('name').value);
  });
  const sendName = () => {
    storage.set('baduk.name', $('name').value);
    socket.emit('setName', $('name').value);
  };
  $('btnQuick').onclick = () => { sendName(); socket.emit('quickMatch'); };
  $('btnCreate').onclick = () => { sendName(); socket.emit('createRoom'); };
  $('btnBot').onclick = () => {
    sendName();
    const level = document.querySelector('input[name=botLevel]:checked').value;
    const size = Number(document.querySelector('input[name=botSize]:checked').value);
    storage.set('baduk.botLevel', level);
    storage.set('baduk.botSize', String(size));
    socket.emit('botMatch', { level, size });
  };
  for (const [name, key] of [['botLevel', 'baduk.botLevel'], ['botSize', 'baduk.botSize']]) {
    const saved = storage.get(key);
    const input = saved && document.querySelector(`input[name=${name}][value="${saved}"]`);
    if (input) input.checked = true;
  }
  $('joinForm').onsubmit = (e) => {
    e.preventDefault();
    const code = $('joinCode').value.trim();
    if (!code) return toast('방 코드를 입력해 주세요.');
    sendName();
    socket.emit('joinRoom', { code });
  };
  $('btnCancel').onclick = () => {
    if (state && state.status === 'waiting') socket.emit('leave');
    else socket.emit('cancelMatch');
  };
  $('btnCopy').onclick = async () => {
    const link = $('inviteLink').value;
    try {
      await navigator.clipboard.writeText(link);
      toast('초대 링크를 복사했습니다.');
    } catch {
      $('inviteLink').select();
      toast('링크를 선택했습니다. 복사해서 보내 주세요.');
    }
  };

  async function loadRecent() {
    try {
      const games = await (await fetch('/api/games')).json();
      const ul = $('recent');
      ul.innerHTML = '';
      if (!games.length) {
        ul.innerHTML = '<li class="muted">아직 기록이 없습니다.</li>';
        return;
      }
      for (const g of games.slice(0, 8)) {
        const li = document.createElement('li');
        const who = document.createElement('span');
        who.textContent = `● ${g.black} vs ○ ${g.white}`;
        const res = document.createElement('span');
        res.className = 'muted';
        res.textContent = `${g.winner === 'black' ? '흑' : '백'} 승 · ${g.moveCount}수`;
        li.append(who, res);
        ul.append(li);
      }
    } catch { /* 기록 불러오기 실패는 무시 */ }
  }

  // ── 대국 동작 ──
  $('btnPass').onclick = () => socket.emit('pass');
  $('btnResign').onclick = () => {
    if ($('btnResign').dataset.confirm === '1') {
      socket.emit('resign');
      $('btnResign').dataset.confirm = '';
      $('btnResign').textContent = '기권';
    } else {
      $('btnResign').dataset.confirm = '1';
      $('btnResign').textContent = '정말 기권?';
      setTimeout(() => {
        $('btnResign').dataset.confirm = '';
        $('btnResign').textContent = '기권';
      }, 3000);
    }
  };
  $('btnLobby').onclick = () => socket.emit('leave');

  // ── 바둑판 그리기 ──
  const CELL = 40;
  const PAD = 34;
  const starPoints = (n) => {
    if (n === 19) return [3, 9, 15];
    if (n === 13) return [3, 6, 9];
    if (n === 9) return [2, 4, 6];
    return [];
  };
  const el = (tag, attrs, parent) => {
    const e = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.append(e);
    return e;
  };

  let stonesLayer, markLayer, ghost;

  function buildBoard(n) {
    boardSize = n;
    const svg = $('board');
    svg.innerHTML = '';
    const span = CELL * (n - 1) + PAD * 2;
    svg.setAttribute('viewBox', `0 0 ${span} ${span}`);

    const defs = el('defs', {}, svg);
    const gb = el('radialGradient', { id: 'gB', cx: '35%', cy: '30%', r: '70%' }, defs);
    el('stop', { offset: '0%', 'stop-color': '#5a5a5a' }, gb);
    el('stop', { offset: '100%', 'stop-color': '#0d0d0d' }, gb);
    const gw = el('radialGradient', { id: 'gW', cx: '35%', cy: '30%', r: '75%' }, defs);
    el('stop', { offset: '0%', 'stop-color': '#ffffff' }, gw);
    el('stop', { offset: '100%', 'stop-color': '#d6cfc1' }, gw);

    el('rect', { x: 0, y: 0, width: span, height: span, rx: 10, fill: '#dcb36f' }, svg);
    const lines = el('g', { stroke: '#4a3a24', 'stroke-width': 1.4 }, svg);
    for (let i = 0; i < n; i++) {
      const p = PAD + i * CELL;
      el('line', { x1: PAD, y1: p, x2: PAD + CELL * (n - 1), y2: p }, lines);
      el('line', { x1: p, y1: PAD, x2: p, y2: PAD + CELL * (n - 1) }, lines);
    }
    for (const x of starPoints(n)) for (const y of starPoints(n)) {
      if (n === 9 && (x === 4) !== (y === 4)) continue; // 9줄은 화점 5개
      el('circle', { cx: PAD + x * CELL, cy: PAD + y * CELL, r: 4.5, fill: '#4a3a24' }, svg);
    }
    stonesLayer = el('g', {}, svg);
    markLayer = el('g', { 'pointer-events': 'none' }, svg);
    ghost = el('circle', { r: CELL * 0.46, opacity: 0.45, visibility: 'hidden', 'pointer-events': 'none' }, svg);

    // 클릭 영역: 교차점마다 투명한 사각형
    const hits = el('g', {}, svg);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const r = el('rect', {
        x: PAD + x * CELL - CELL / 2, y: PAD + y * CELL - CELL / 2,
        width: CELL, height: CELL, fill: 'transparent', class: 'hit',
      }, hits);
      r.addEventListener('click', () => onPoint(x, y));
      r.addEventListener('mouseenter', () => onHover(x, y));
      r.addEventListener('mouseleave', () => (ghost.style.visibility = 'hidden'));
    }
  }

  const myTurn = () => state && state.status === 'playing' && state.game && state.game.turn === state.you;

  function onPoint(x, y) {
    if (!state || state.status !== 'playing') return;
    if (!myTurn()) return toast('상대 차례입니다.');
    if (state.game.board[y * boardSize + x] !== 0) return;
    socket.emit('move', { x, y });
  }

  function onHover(x, y) {
    if (!myTurn() || state.game.board[y * boardSize + x] !== 0) {
      ghost.style.visibility = 'hidden';
      return;
    }
    ghost.setAttribute('cx', PAD + x * CELL);
    ghost.setAttribute('cy', PAD + y * CELL);
    ghost.setAttribute('fill', state.you === BLACK ? '#111' : '#fff');
    ghost.style.visibility = 'visible';
  }

  function renderGame() {
    const g = state.game;
    if (!g) return;
    if (boardSize !== g.size) buildBoard(g.size);

    stonesLayer.innerHTML = '';
    markLayer.innerHTML = '';
    ghost.style.visibility = 'hidden';
    const lm = g.lastMove && !g.lastMove.pass ? g.lastMove.y * g.size + g.lastMove.x : -1;
    for (let i = 0; i < g.board.length; i++) {
      const c = g.board[i];
      if (!c) continue;
      const x = i % g.size;
      const y = Math.floor(i / g.size);
      // 돌 그림자 (3D 모드에서 입체감)
      el('ellipse', {
        cx: PAD + x * CELL + 2.5, cy: PAD + y * CELL + 4, rx: CELL * 0.46, ry: CELL * 0.42,
        fill: 'rgba(40,25,10,.35)',
      }, stonesLayer);
      el('circle', {
        cx: PAD + x * CELL, cy: PAD + y * CELL, r: CELL * 0.47,
        fill: c === BLACK ? 'url(#gB)' : 'url(#gW)',
        stroke: c === BLACK ? '#000' : '#a89f8e', 'stroke-width': 0.8,
        class: i === lm && g.moveCount !== drawnMoveCount ? 'stone-new' : '',
      }, stonesLayer);
    }
    drawnMoveCount = g.moveCount;
    if (g.lastMove && !g.lastMove.pass) {
      const { x, y, color } = g.lastMove;
      el('circle', {
        cx: PAD + x * CELL, cy: PAD + y * CELL, r: CELL * 0.17, fill: 'none',
        stroke: color === BLACK ? '#f3ede2' : '#1b1916', 'stroke-width': 2.6,
      }, markLayer);
    }

    // 플레이어 패널
    for (const [color, box, info] of [[BLACK, $('pBlack'), state.black], [WHITE, $('pWhite'), state.white]]) {
      box.querySelector('.pname').textContent = info?.name || '—';
      const stat = box.querySelector('.pstat');
      const caps = g.captures[color];
      stat.textContent = (info?.online ? '접속 중' : '연결 끊김') + ` · 따낸 돌 ${caps}`;
      stat.classList.toggle('off', !info?.online);
      box.classList.toggle('turn', !g.over && g.turn === color);
      box.classList.toggle('me', state.you === color);
    }

    // 상태 문구
    const last = g.lastMove;
    let status;
    if (g.over) status = '대국 종료';
    else if (myTurn()) status = '내 차례입니다';
    else status = state.type === 'bot' ? '돌돌이가 생각 중…' : '상대 차례입니다';
    if (!g.over && last && last.pass) status += ` (${last.color === BLACK ? '흑' : '백'}이 통과함)`;
    $('status').textContent = status;
    $('info').textContent = `${g.size}줄 · 덤 ${g.komi} · ${g.moveCount}수째 · 방 ${state.code}`;

    $('btnPass').disabled = !myTurn();
    $('btnResign').disabled = g.over;

    // 결과
    $('resultBox').hidden = !g.over;
    if (g.over && g.result) {
      const win = g.result.winner === state.you;
      $('resultTitle').textContent = `${g.result.winner === BLACK ? '흑' : '백'} 승 — ${win ? '승리!' : '패배'}`;
      $('resultReason').textContent = g.result.reason;
    }
    renderKifu();
    update3d();
    updateClocks();
  }

  // ── 시계: 서버 시각 기준 남은 시간을 받아 화면에서 줄여 나간다 ──
  const fmt = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  function updateClocks() {
    if (!state || !state.game) return;
    const g = state.game;
    for (const [color, box] of [[BLACK, $('pBlack')], [WHITE, $('pWhite')]]) {
      let ms = g.clock[color];
      if (!g.over && g.turn === color) ms -= Date.now() - receivedAt;
      const c = box.querySelector('.clock');
      c.textContent = fmt(ms);
      c.classList.toggle('low', ms < 60 * 1000);
    }
  }
  setInterval(updateClocks, 250);

  // ── 3D 장면 + 캐릭터 연출 ──
  // 캐릭터 '돌돌이'는 바둑판 건너편의 상대 역할. 봇 대전에서는 봇 자신, 사람과 둘 때는 상대의 아바타.
  let drawnMoveCount = -1;
  let view3d = null;
  if (window.Scene3D && Scene3D.supported()) {
    try {
      view3d = Scene3D.create($('view3d'), {
        onPick: (x, y) => onPoint(x, y),
        canHover: (x, y) => myTurn() && state.game.board[y * state.game.size + x] === 0,
        ghostColor: () => (myTurn() ? state.you : 0),
      });
    } catch (err) {
      console.warn('3D 장면을 만들 수 없습니다:', err);
      view3d = null;
    }
  }
  if (!view3d) {
    $('chk3d').checked = false;
    $('toggle3d').hidden = true;
  } else {
    const pref3d = storage.get('baduk.3d');
    $('chk3d').checked = pref3d === null ? true : pref3d === '1';
  }
  function apply3d() {
    const on = !!view3d && $('chk3d').checked;
    $('stage').classList.toggle('three', on);
    $('game').classList.toggle('immersive', on);
    if (view3d) view3d.setActive(on && !$('game').hidden);
  }
  $('chk3d').onchange = () => {
    storage.set('baduk.3d', $('chk3d').checked ? '1' : '0');
    apply3d();
  };
  $('btnResetView').onclick = () => view3d && view3d.resetView();
  apply3d();

  function update3d() {
    if (!view3d || !state || !state.game) return;
    const g = state.game;
    view3d.update({
      size: g.size,
      board: g.board,
      lastMove: g.lastMove,
      moveCount: g.moveCount,
      tvText: `흑 따낸 돌 ${g.captures[BLACK]}  ·  백 따낸 돌 ${g.captures[WHITE]}`,
    });
  }

  let moodTimer;
  function setMood(mood, holdMs) {
    if (!view3d) return;
    view3d.setMood(mood);
    clearTimeout(moodTimer);
    if (holdMs) moodTimer = setTimeout(() => setMood(baseMood()), holdMs);
  }
  function say(text, ms = 2600) {
    if (view3d) view3d.say(text, ms);
  }
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  // 대국 상황에 따른 기본 표정
  function baseMood() {
    if (!state || !state.game) return 'idle';
    const g = state.game;
    if (g.over) return g.result && g.result.winner === state.you ? 'sad' : 'happy';
    return g.turn === state.you ? 'idle' : 'think';
  }

  // 이전 상태와 새 상태를 비교해 캐릭터가 반응한다.
  function react(prev, s) {
    const g = s.game;
    if (!g) return;
    const opp = s.you === BLACK ? WHITE : BLACK;
    const oppInfo = s.you === BLACK ? s.white : s.black;
    const isBot = s.type === 'bot';

    if (!prev || !prev.game) {
      setMood(baseMood());
      if (s.status === 'playing' && g.moveCount === 0) say(isBot ? '잘 부탁해! 네가 먼저 둬.' : `잘 부탁해! 나는 ${oppInfo ? oppInfo.name : '상대'}의 아바타야.`);
      return;
    }
    const pg = prev.game;

    if (g.over && !pg.over) {
      const iWon = g.result.winner === s.you;
      setMood(iWon ? 'sad' : 'happy');
      say(iWon ? pick(['졌다… 다음엔 안 질 거야!', '으앙, 강하다…']) : pick(['이겼다! 한 판 더 할래?', '헤헤, 내가 이겼어!']), 5000);
      return;
    }
    if (oppInfo && (s.you === BLACK ? prev.white : prev.black)?.online && !oppInfo.online) {
      setMood('sad', 2500);
      say('상대가 잠깐 나갔어…');
      return;
    }
    if (g.captures[s.you] > pg.captures[s.you]) {
      setMood('surprised', 1600);
      say(pick(['앗, 잡혔다!', '헉! 내 돌이…', '아야!']));
      return;
    }
    if (g.captures[opp] > pg.captures[opp]) {
      setMood('happy', 1600);
      say(pick(['잡았다!', '냠냠, 맛있다!', '헤헤']));
      return;
    }
    if (g.lastMove && g.lastMove.pass && g.moveCount > pg.moveCount) {
      if (g.lastMove.color === s.you) say(isBot ? '통과? 그럼 나도 생각해 볼게.' : '통과했구나.');
      else say('나는 통과! 끝낼까?');
    } else if (g.moveCount > pg.moveCount && g.turn === opp && Math.random() < 0.25) {
      say(pick(['음… 어디 두지?', '흠흠…', '좋은 수인데?']), 1800);
    }
    setMood(baseMood());
  }

  // ── 기보: "12. 흑 D4" 형식 (I는 건너뛰는 바둑 좌표) ──
  const COLS = 'ABCDEFGHJKLMNOPQRST';
  function renderKifu() {
    const g = state.game;
    const ol = $('kifu');
    const moves = g.moves || [];
    if (ol.childElementCount > moves.length) ol.innerHTML = '';
    for (let i = ol.childElementCount; i < moves.length; i++) {
      const [color, x, y] = moves[i];
      const li = document.createElement('li');
      const where = x === undefined ? '통과' : `${COLS[x]}${g.size - y}`;
      li.innerHTML = `${i + 1}. ${color === BLACK ? '●' : '○'} <b></b>`;
      li.querySelector('b').textContent = where;
      ol.append(li);
    }
    ol.querySelectorAll('li.last').forEach((li) => li.classList.remove('last'));
    if (ol.lastElementChild) {
      ol.lastElementChild.classList.add('last');
      ol.scrollTop = ol.scrollHeight;
    }
  }

  loadRecent();
})();
