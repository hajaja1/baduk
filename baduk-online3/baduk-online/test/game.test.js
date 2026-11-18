// 규칙 엔진 테스트:  npm test
const test = require('node:test');
const assert = require('node:assert');
const { Game, BLACK, WHITE } = require('../server/game');

// 좌표 목록을 흑백 번갈아 두는 도우미 ('pass'는 통과)
function playSeq(g, seq) {
  let color = g.turn;
  for (const m of seq) {
    if (m === 'pass') g.pass(color);
    else g.play(color, m[0], m[1]);
    color = color === BLACK ? WHITE : BLACK;
  }
}

test('흑백이 번갈아 두고, 차례가 아니면 둘 수 없다', () => {
  const g = new Game(9);
  g.start();
  g.play(BLACK, 2, 2);
  assert.strictEqual(g.turn, WHITE);
  assert.throws(() => g.play(BLACK, 3, 3), /상대 차례/);
});

test('이미 돌이 있는 자리에는 둘 수 없다', () => {
  const g = new Game(9);
  g.start();
  g.play(BLACK, 4, 4);
  assert.throws(() => g.play(WHITE, 4, 4), /이미 돌이/);
});

test('활로가 막힌 돌을 따낸다', () => {
  const g = new Game(9);
  g.start();
  // 백 (4,4)를 흑이 상하좌우로 둘러쌈
  playSeq(g, [[4, 3], [4, 4], [3, 4], [0, 0], [5, 4], [0, 1], [4, 5]]);
  assert.strictEqual(g.board[g.idx(4, 4)], 0);
  assert.strictEqual(g.captures[BLACK], 1);
});

test('자충수는 금지된다', () => {
  const g = new Game(9);
  g.start();
  // 흑이 (1,0),(0,1)을 두면 백은 (0,0)에 둘 수 없다
  playSeq(g, [[1, 0], [5, 5], [0, 1]]);
  assert.throws(() => g.play(WHITE, 0, 0), /자충수/);
});

test('패: 바로 되따낼 수 없다', () => {
  const g = new Game(9);
  g.start();
  // 흑: (1,0) (0,1) (2,1) (1,2)  백: (2,0)? → 표준 패 모양 구성
  // 흑 돌: (1,1)의 왼쪽 패 모양 / 백 돌: 오른쪽
  playSeq(g, [
    [1, 0], [2, 0],
    [0, 1], [3, 1],
    [1, 2], [2, 2],
    [2, 1], // 흑이 (2,1)에 둠 → 백 (1,1)로 따낼 수 있는 모양
    [1, 1], // 백이 (1,1)에 두어 흑 (2,1) 한 점을 따냄
  ]);
  assert.strictEqual(g.board[g.idx(2, 1)], 0, '흑 한 점이 따내졌어야 함');
  // 흑이 곧바로 (2,1)에 되따내려 하면 패로 금지
  assert.throws(() => g.play(BLACK, 2, 1), /패/);
  // 다른 곳에 한 수 주고받은 뒤에는 가능
  playSeq(g, [[8, 8], [8, 7]]);
  g.play(BLACK, 2, 1);
  assert.strictEqual(g.board[g.idx(1, 1)], 0);
});

test('양쪽이 연속으로 통과하면 계가로 끝난다', () => {
  const g = new Game(9, 6.5);
  g.start();
  // 흑이 x=0..3 세로줄, 백이 x=4 세로줄을 차지하도록 단순 배치
  const seq = [];
  for (let y = 0; y < 9; y++) seq.push([3, y], [4, y]);
  playSeq(g, seq);
  playSeq(g, ['pass', 'pass']);
  assert.ok(g.over);
  const s = g.finalScore;
  assert.strictEqual(s.black, 36); // 4열 × 9
  assert.strictEqual(s.white, 45 + 6.5); // 5열 × 9 + 덤
  assert.strictEqual(g.result.winner, WHITE);
});

test('기권하면 상대가 이긴다', () => {
  const g = new Game(9);
  g.start();
  g.resign(BLACK);
  assert.ok(g.over);
  assert.strictEqual(g.result.winner, WHITE);
});

test('시간이 다 되면 진다', () => {
  const g = new Game(9, 6.5, 1000);
  g.start(0);
  assert.strictEqual(g.tick(500), false);
  assert.strictEqual(g.tick(1200), true);
  assert.strictEqual(g.result.winner, WHITE);
});
