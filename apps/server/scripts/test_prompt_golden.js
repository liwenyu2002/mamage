// 新闻稿默认提示词与已审阅的快照逐字对照。更新基准时显式传 --bootstrap，并核对 git diff。
const fs = require('fs');
const path = require('path');

const GOLDEN_DIR = path.join(__dirname, '__golden__');
const GOLDEN_FILE = path.join(GOLDEN_DIR, 'press_release.txt');

// ---------------------------------------------------------------------------
// 固定输入：字段齐全（含摄影师署名、人物姓名、参考资料、采访记录），覆盖 assemblePrompt 的所有分支。
// ---------------------------------------------------------------------------
const FORM = {
  eventName: '2026 校园科技节开幕式',
  eventDate: '2026-07-11',
  location: '主楼报告厅',
  organizer: '校团委',
  participants: '全体师生代表约300人',
  highlights: '揭幕仪式、机器人巡游、学生作品展',
  usage: '官网新闻稿',
  tone: '正式',
  targetWords: '800',
};

const SELECTED_PHOTOS = [
  {
    id: 'p1',
    description: '嘉宾致辞',
    tags: ['开幕式', '致辞'],
    projectTitle: '2026科技节',
    faceNames: ['张校长', '李主任'],
    photographerId: 'ph1',
    photographerName: '王摄影',
  },
  {
    id: 'p2',
    description: '机器人巡游现场',
    tags: ['机器人', '巡游'],
    projectTitle: '2026科技节',
    personNames: ['陈同学'],
    photographerId: 'ph2',
    photographerName: '赵摄影',
  },
];

const REFERENCE_ARTICLE = '往届科技节报道：2025年科技节吸引了超过500名师生参与，现场设置了20余个展位。';
const INTERVIEW_TEXT = '采访记录：张校长表示，本届科技节是校庆七十周年系列活动的重要组成部分。';

function buildLiveText() {
  const { assemblePrompt } = require('../routes/ai_news.js');
  const { buildSystemPrompt } = require('../ai_function/ai_for_news/ai_for_news.js');

  if (typeof assemblePrompt !== 'function') {
    throw new Error('routes/ai_news.js 未导出 assemblePrompt，无法校验 golden test');
  }
  if (typeof buildSystemPrompt !== 'function') {
    throw new Error('ai_function/ai_for_news/ai_for_news.js 未导出 buildSystemPrompt，无法校验 golden test');
  }

  const liveSystem = buildSystemPrompt({});
  const liveUser = assemblePrompt(FORM, SELECTED_PHOTOS, REFERENCE_ARTICLE, INTERVIEW_TEXT, {});
  return `===SYSTEM===\n${liveSystem}\n===USER===\n${liveUser}\n`;
}

function firstDiffLine(expected, actual) {
  const a = expected.split('\n');
  const b = actual.split('\n');
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) {
      return `第 ${i + 1} 行不一致：\n  期望: ${JSON.stringify(a[i])}\n  实际: ${JSON.stringify(b[i])}`;
    }
  }
  return '(内容长度不同但逐行相同，末尾存在多余/缺失空白)';
}

function main() {
  const forceBootstrap = process.argv.includes('--bootstrap');
  if (forceBootstrap) {
    fs.mkdirSync(GOLDEN_DIR, { recursive: true });
    const snapshot = buildLiveText();
    fs.writeFileSync(GOLDEN_FILE, snapshot, 'utf8');
    console.log(`[golden] 快照已写入: ${GOLDEN_FILE} (${snapshot.length} chars)`);
    return;
  }

  const expected = fs.readFileSync(GOLDEN_FILE, 'utf8');
  const actual = buildLiveText();

  if (actual !== expected) {
    console.error('[golden] FAIL: press_release 默认路径（不传 channelName/channelTemplate）与快照不一致');
    console.error(firstDiffLine(expected, actual));
    process.exit(1);
  }

  console.log('[golden] PASS: press_release 默认路径与快照逐字节一致');
}

main();
