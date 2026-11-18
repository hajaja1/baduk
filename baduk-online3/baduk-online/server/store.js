// 대국 기록 저장소.
// 지금은 서버 디스크의 data/games.jsonl 파일에 한 줄씩 저장한다.
// 클라우드 DB(예: AWS RDS, DynamoDB)로 옮길 때는 이 파일의 saveGame / listGames만 바꾸면 된다.

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'games.jsonl');

fs.mkdirSync(DATA_DIR, { recursive: true });

function saveGame(record) {
  try {
    fs.appendFileSync(FILE, JSON.stringify(record) + '\n');
  } catch (err) {
    console.error('[store] 대국 기록 저장 실패:', err.message);
  }
}

function listGames(limit = 20) {
  try {
    const lines = fs.readFileSync(FILE, 'utf8').trim().split('\n').filter(Boolean);
    return lines
      .slice(-limit)
      .reverse()
      .map((l) => {
        const g = JSON.parse(l);
        delete g.moves; // 목록에는 수순 생략
        return g;
      });
  } catch {
    return [];
  }
}

module.exports = { saveGame, listGames };
