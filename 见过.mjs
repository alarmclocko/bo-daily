// 见过.mjs —— 管「跨天去重」的那本账（见过.json）。
//
// 为什么要有这个：抓.mjs 每天写稿的时候，会把当天发出去的标题和链接记进 见过.json；
// 第二天抓到同样的，就不进正文、只报一条「前几天报过」。
// 账是空的怎么办？那就第一天不去重——所以要有这个脚本，能拿历史日报把账补起来。
//
// 用法：
//   node 见过.mjs                     看一眼现在记了多少条、最早最晚是哪天
//   node 见过.mjs --from 每天/2026-12-07.md   用一份日报补账（日期取文件名）
//   node 见过.mjs --from 全部          用 每天/ 下所有日报补账（同标题取最早那天）
//   node 见过.mjs --clear             清空（清之前会先备份到 归档/备份/）
//
// 不碰 抓.mjs 的主流程：账是共同的，谁写都行，写进来就要能查、能清、能补。

import { readFileSync, writeFileSync, existsSync, readdirSync, copyFileSync, mkdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(HERE, '每天');
const SEEN_FILE = join(HERE, '见过.json');
const BAK_DIR = join(HERE, '..', '归档', '备份');

const normLink = (u) => {
  try {
    const x = new URL(u);
    return `${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, '')}`;
  } catch { return String(u).trim().toLowerCase(); }
};
const normTitle = (t) => String(t || '').replace(/[\s\u3000]+/g, ' ').trim().toLowerCase();

function loadSeen() {
  try { return JSON.parse(readFileSync(SEEN_FILE, 'utf8')); } catch { return {}; }
}

// 从一份日报里抠出（标题, 链接）。三种行格式都得认：
//   详情卡标题  ### 3. 这是标题
//   详情卡链接  （标题下面第一条独立的 http 行，可能带缩进或 >）
//   扫一眼      - **[41]** 这是标题 — 源　https://...
//   压下去      - [27.5] 这是标题 — 源
function parseDay(file) {
  const md = readFileSync(file, 'utf8');
  const lines = md.split(/\r\n|\r|\n/);
  const out = [];
  let curTitle = null;
  // 2026-12-08：只补「该看的」「扫一眼」两节。压下去的不进账——
  // 判据是「他看见过的」才算报过，压下去那栏他没看见。
  let inReport = false;

  for (const raw of lines) {
    const line = raw.trim();

    const sec = line.match(/^##\s+(.+)$/);
    if (sec) { inReport = /该看的|扫一眼/.test(sec[1]); curTitle = null; continue; }
    if (!inReport) continue;

    const h = line.match(/^###\s+\d+\.\s+(.+)$/);
    if (h) { curTitle = h[1].trim(); continue; }

    // 单行条：- **[41]** 标题 — 源　URL   或   - [27.5] 标题 — 源   或   - [-10] 标题 — 源
    // 分数可能是负的（压下去那档全是负分），所以 [] 里要允许减号。
    const one = line.match(/^-\s+\*{0,2}\[?(-?[\d.]+)\]?\*{0,2}\s+(.+)$/);
    if (one) {
      let body = one[2];
      let link = '';
      const urls = body.match(/https?:\/\/\S+/g);
      if (urls) { link = urls[0]; body = body.slice(0, body.indexOf(urls[0])); }
      // 掐掉尾巴上的「— 源」：从右往左按破折号切一刀
      const cut = body.split(/\s+[—–]\s+/);
      const title = (cut.length > 1 ? cut.slice(0, -1).join(' — ') : body).trim();
      if (title) out.push({ title, link });
      curTitle = null;
      continue;
    }

    if (curTitle) {
      // 详情卡里的链接行写成「- https://…」——前面那个短横是列表符号，不是内容
      const u = line.match(/^(?:-\s*)?>?\s*(https?:\/\/\S+)$/);
      if (u) { out.push({ title: curTitle, link: u[1] }); curTitle = null; continue; }
      if (line.startsWith('## ') || line.startsWith('# ')) curTitle = null;
    }
  }
  return out;
}

const args = process.argv.slice(2);
const getArg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};

if (args.includes('--help') || args.includes('-h')) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(0, 18).join('\n'));
  process.exit(0);
}

const seen = loadSeen();

if (args.includes('--clear')) {
  mkdirSync(BAK_DIR, { recursive: true });
  const stamp = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 16).replace(/[:T]/g, '-');
  if (existsSync(SEEN_FILE)) {
    const bak = join(BAK_DIR, `见过.json.bak-${stamp}`);
    copyFileSync(SEEN_FILE, bak);
    console.log(`备份：${bak}`);
  }
  writeFileSync(SEEN_FILE, '{}\n', 'utf8');
  console.log(`清空完了。清之前有 ${Object.keys(seen).length} 条。`);
  process.exit(0);
}

const from = getArg('--from');

if (!from) {
  const keys = Object.keys(seen);
  if (!keys.length) {
    console.log('见过.json 是空的。明天第一次真跑会把当天的记进来，所以明天不会去重。');
    console.log('想现在就有账：node 见过.mjs --from 全部');
    process.exit(0);
  }
  const days = Object.values(seen).sort();
  const L = keys.filter((k) => k.startsWith('L:')).length;
  const T = keys.filter((k) => k.startsWith('T:')).length;
  console.log(`见过.json：${keys.length} 条（链接 ${L} / 标题 ${T}）`);
  console.log(`记得最早 ${days[0]}，最晚 ${days[days.length - 1]}`);
  console.log('14 天前的会被抓.mjs 自动清掉。');
  process.exit(0);
}

// 收一份或全部日报
let files = [];
if (from === '全部') {
  files = readdirSync(OUT_DIR)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .sort()
    .map((f) => join(OUT_DIR, f));
} else {
  const p = from.replace(/\\/g, '/');
  if (!existsSync(p)) { console.log(`找不到这个文件：${p}`); process.exit(2); }
  files = [p];
}

let addTitle = 0, addLink = 0, dup = 0;
for (const f of files) {
  const dayKey = (basename(f).match(/^(\d{4}-\d{2}-\d{2})/) || [])[1];
  if (!dayKey) { console.log(`文件名看不出日期，跳过：${f}`); continue; }
  const items = parseDay(f);
  console.log(`${basename(f)}：认出 ${items.length} 条`);
  for (const it of items) {
    const kT = `T:${normTitle(it.title)}`;
    const kL = it.link ? `L:${normLink(it.link)}` : '';
    if (seen[kT] && seen[kT] <= dayKey) dup++;
    // 同一条在多天出现时，记最早那天——「第一次见过」比「最后一次」有用
    if (!seen[kT] || dayKey < seen[kT]) { if (!seen[kT]) addTitle++; seen[kT] = dayKey; }
    if (kL && (!seen[kL] || dayKey < seen[kL])) { if (!seen[kL]) addLink++; seen[kL] = dayKey; }
  }
}

writeFileSync(SEEN_FILE, JSON.stringify(seen, null, 2), 'utf8');
console.log(`\n写好了：新增标题 ${addTitle}、链接 ${addLink}；账里现在共 ${Object.keys(seen).length} 条。`);
console.log('明天 08:00 抓到今天已经报过的，就会进「前几天报过」，不占正文。');
