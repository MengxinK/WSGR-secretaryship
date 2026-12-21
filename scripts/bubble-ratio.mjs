/**
 * 双泡率统计：读会话文件，按「用户一轮 → 助手一条回复」算，避免把主动开口
 * （远征提醒那种没有用户消息的 assistant）算成一轮。
 *
 * 用法：
 *   node scripts/bubble-ratio.mjs                  → 当前角色，最近 20 轮
 *   node scripts/bubble-ratio.mjs "HMS Glowworm"   → 指定角色
 *   node scripts/bubble-ratio.mjs fubuki 30        → 最近 30 轮
 *
 * 判定口径和 docs/双气泡比例问题.md 一致：一条回复里有几个非空 [[bubble]] 段。
 * 第二泡超过 12 字、或比第一泡长，都单独标出来（那是「第二段正文」，不是半句）。
 */
import fs from 'node:fs';

const BUBBLE = /\[\[\s*bubble\s*\]\]/gi;
const EMO_HEAD = /^\s*\[\[\s*emo\s*[:：][^\]]*\]\]/;
const EMO_ALL = /\[\[\s*emo\s*[:：][^\]]*\]\]/gi;

const settingsPath = 'data/settings.json';
const settings = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : {};
const personaId = process.argv[2] ?? settings.activePersona ?? 'fubuki';
const limit = Number(process.argv[3] ?? 20);
const file = `data/sessions/${personaId}__main.json`;

if (!fs.existsSync(file)) {
  console.error(`没有会话文件：${file}`);
  const dir = 'data/sessions';
  if (fs.existsSync(dir)) {
    console.error('现有会话：');
    for (const name of fs.readdirSync(dir)) console.error('  ' + name.replace(/__main\.json$/, ''));
  }
  process.exit(1);
}

const session = JSON.parse(fs.readFileSync(file, 'utf8'));
const messages = session.messages ?? [];

/** 只取「用户消息 + 紧随其后的第一条助手回复」 */
const turns = [];
for (let i = 0; i < messages.length - 1; i += 1) {
  const user = messages[i];
  const reply = messages[i + 1];
  if (user.role !== 'user' || reply.role !== 'assistant') continue;
  turns.push({ user: String(user.content ?? ''), reply: String(reply.content ?? '') });
}
const picked = turns.slice(-limit);

const rows = picked.map((turn, index) => {
  const rawParts = turn.reply
    .split(BUBBLE)
    .map((part) => part.trim())
    .filter(Boolean);
  const parts = rawParts.map((part) => part.replace(EMO_ALL, '').trim()).filter(Boolean);
  const marked = rawParts.filter((part) => EMO_HEAD.test(part)).length;
  const lens = parts.map((part) => [...part].length);
  return {
    no: index + 1,
    count: parts.length,
    lens,
    marked,
    text: parts.join(' / ').replace(/\s+/g, ' '),
    full: parts.join(' ').replace(/\s+/g, ' ').trim(),
  };
});

const byCount = (n) => rows.filter((row) => row.count === n);
const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) + '%' : '—');
const median = (values) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

console.log(`角色：${personaId}    会话：${file}    共 ${turns.length} 轮，取最近 ${picked.length} 轮\n`);
rows.forEach((row) => {
  const len = row.lens.length === 2 ? `  ${row.lens[1]}字` : '';
  const tag = row.count === 1 ? '单 ' : row.count === 2 ? '双 ' : `多${row.count}`;
  const miss = row.marked < row.count ? `  表情${row.marked}/${row.count}` : '';
  console.log(`#${String(row.no).padStart(2, '0')} ${tag}${len}${miss}  ${row.text.slice(0, 52)}`);
});

const single = byCount(1).length;
const double = byCount(2).length;
const many = rows.filter((row) => row.count >= 3).length;
const secondLens = byCount(2).map((row) => row.lens[1]);
const longer = byCount(2).filter((row) => row.lens[1] > row.lens[0]).length;

console.log('\n=== 汇总 ===');
console.log(`轮数：${rows.length}`);
console.log(`单泡：${single}（${pct(single, rows.length)}）`);
console.log(`双泡：${double}（${pct(double, rows.length)}）  目标 < 30%`);
console.log(`三泡及以上：${many}`);
console.log(`第二泡中位：${median(secondLens)} 字（目标 3~12）`);
console.log(`第二泡 >12 字：${secondLens.filter((n) => n > 12).length}/${secondLens.length}`);
console.log(`第二泡比第一泡长：${longer}/${secondLens.length}`);
console.log(`每条都带表情的轮次：${rows.filter((row) => row.marked === row.count && row.count > 0).length}/${rows.length}`);

/* 关心句：同一顿饭 / 同一个晚上重复问，直接看这里的间隔 */
const CARE = /(吃了吗|吃饭|吃过了|饿不饿|睡了吗|早点睡|快去睡|该睡了|累不累|累吗|休息)/;
const care = rows.filter((row) => CARE.test(row.full));
if (care.length) {
  console.log('\n=== 关心句 ===');
  for (const row of care) console.log(`#${String(row.no).padStart(2, '0')}  ${row.full.slice(0, 60)}`);
  const gaps = care.slice(1).map((row, i) => row.no - care[i].no);
  if (gaps.length) console.log(`间隔（轮）：${gaps.join('、')}`);
}
