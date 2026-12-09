// 把 每天\YYYY-MM-DD.md 转成静态网页。
//
// 为什么要有这一步：
// 日报一直只在硬盘里，只有我一个人看得见。老大 2026-12-07 17:23 定了顺序
// 「先做网页，后面把插件发上去」，17:24 又定了最小形态：「一页，顶部写今天日期；
// 下面是三档；旁边或顶上有个日期列表，能翻前面几天。别的都不要。不做登录、
// 不做搜索、不做后台管理、不做移动端适配。」
//
// 所以这个脚本只做一件事：读 md，吐 html。不联网、不装依赖、不改原文件。
//
// 用法：
//   node build.mjs              生成到 ./dist
//   node build.mjs --out 目录   换输出目录
//   node build.mjs --days 7     只出最近 7 天（默认全出）

import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// 页脚那句「N 个源」现场数一遍——2026-12-07 这里写死过「十个源」，
// 那天删掉少数派和 Lobsters 之后就变成错的。这种数不能手打。
let N_SRC = null;
try {
  const cfg = JSON.parse(readFileSync(join(HERE, '..', 'sources.json'), 'utf8'));
  if (Array.isArray(cfg.sources)) N_SRC = cfg.sources.length;
} catch { /* 读不到就退成「若干」，不因为页脚一句话让整页炸掉 */ }
const SRC = join(HERE, '..', '每天');
const READ = join(HERE, '..', '读');

// ── 参数 ────────────────────────────────────────────────
const argv = process.argv.slice(2);
function arg(name, dflt) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
}
const OUT = join(HERE, arg('out', 'dist'));
const DAYS = Number(arg('days', 0)) || 0;

// ── 小工具 ──────────────────────────────────────────────
const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// 行内：**粗体**、`代码`、[文字](链接)、裸 http(s) 链接
function inline(s) {
  let t = esc(s);
  t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  t = t.replace(/(^|[\s（(])(https?:\/\/[^\s<）)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
  return t;
}

// ── 解析一份日报 ────────────────────────────────────────
// 结构（三天实测一致）：
//   # 2026-12-07 外面发生了什么
//   抓取时间 …｜源 N 个（失败 M）｜原始 X 条 → 去重 Y 条
//   **说明**…
//   ## ⚠ 源状态 / ## 今天这几条跟你有关 / ## 该看的（N 条，分 ≥ 32）
//   ## 扫一眼（N 条，28–31 分）/ ## 压下去了（N 条）/ ## 没抓到的源
//   详情条：### 1. 标题  +  - 来源｜HH:MM｜分 XX｜命中：…  +  - URL  +  - 摘要
//   单行条：- **[35]** 标题 — 来源
function parseDay(md) {
  // 换行归一：2026-12-08/09 两份日报是纯 CR（只 \r、一个 \n 都没有），
  // 原来这里写的是 md.replace(/\r/g,'')——把 CR 删了，整份挤成一行，
  // 结果那两天网页上一个 section 都解析不出来。必须换成 \n，不是删掉。
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const day = { title: '', meta: '', intro: [], sections: [] };
  let cur = null; // 当前 section
  let card = null; // 当前 card

  const push = (section) => {
    day.sections.push(section);
    cur = section;
    card = null;
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    // 分隔线（---）在日报里只是排版，网页上有 section 边框了，跳过
    if (/^-{3,}$/.test(line.trim())) continue;

    // 一级标题
    if (/^#\s+/.test(line) && !day.title) {
      day.title = line.replace(/^#\s+/, '').trim();
      continue;
    }
    // 二级标题 = 新 section
    if (/^##\s+/.test(line)) {
      push({ head: line.replace(/^##\s+/, '').trim(), kind: '', items: [], intro: [] });
      continue;
    }
    // 三级标题 = 详情条
    if (/^###\s+/.test(line) && cur) {
      card = { head: line.replace(/^###\s+/, '').trim(), lines: [] };
      cur.items.push(card);
      continue;
    }
    // 列表行
    if (/^[-*]\s+/.test(line)) {
      const body = line.replace(/^[-*]\s+/, '');
      if (cur && cur.items.length && card) card.lines.push(body);
      else if (cur) cur.items.push({ head: '', lines: [body], flat: true });
      continue;
    }
    // 引用
    if (/^>\s?/.test(line)) {
      const body = line.replace(/^>\s?/, '');
      if (cur) cur.intro.push({ q: true, text: body });
      else day.intro.push({ q: true, text: body });
      continue;
    }
    // 其他：元信息（抓取时间那行）或说明段落
    if (cur) cur.intro.push({ text: line });
    else if (!day.meta && /^抓取时间/.test(line)) day.meta = line;
    else day.intro.push({ text: line });
  }

  // 给每节归类 + 数条目
  for (const s of day.sections) {
    if (s.head.includes('该看的')) s.kind = 'hot';
    else if (s.head.includes('扫一眼')) s.kind = 'warm';
    else if (s.head.includes('压下去')) s.kind = 'cold';
    else if (s.head.includes('跟你有关')) s.kind = 'pick';
    // 「前几天报过」是跨天去重那一栏（2026-12-07 晚间加的）。它不是正文，
    // 是「这些我看过了」的收据——样式要明显比正文轻，否则读者会当成新东西。
    else if (s.head.includes('前几天报过')) s.kind = 'repeat';
    else if (s.head.includes('源状态') || s.head.includes('没抓到')) s.kind = 'src';
    else s.kind = 'other';
    // 「前几天报过」那栏末尾有一行「……还有 N 条，都是报过的」——它也是一个
    // 列表项，但不是一条内容。数条数时剔掉，否则会误报「标题说 3 条实际 4 条」。
    s.count = s.kind === 'repeat'
      ? s.items.filter((i) => /^\[(-?[\d.]+)\]/.test(i.lines[0] || '')).length
      : s.items.length;
    // 标题里写的条数（「## 压下去了（90 条）」里的 90）。
    // 2026-12-07 实测发现标题和实际列出的条数会对不上：抓.mjs 写的是
    // rest.length（90），但只列 rest.slice(0, 40) 那 40 条，中间那 50 条
    // 文件里根本没有。网页不能跟着说 90 条都在下面，得把这层差标出来。
    const m = s.head.match(/（\s*(\d+)\s*条/);
    s.declared = m ? Number(m[1]) : null;
  }
  return day;
}

// ── 渲染一个条目 ────────────────────────────────────────
// 「压下去了」那种单行条：- [-10] 标题 — 来源
// 这类只有一行，做成紧凑的列表，不做卡片。
const FLAT_RE = /^\[(-?[\d.]+)\]\s*(.+?)(?:\s+—\s+(.+))?$/;

// 「前几天报过」的行：- [42] 标题 — 来源（2026-12-06）
// 或者收尾那句：- ……还有 13 条，都是报过的
const REP_RE = /^\[(-?[\d.]+)\]\s*(.+?)\s+—\s+(.+?)（(\d{4}-\d{2}-\d{2})）\s*$/;

function renderItem(it, kind) {
  if (kind === 'repeat') {
    const l = it.lines[0] || '';
    const m = l.match(REP_RE);
    // 拆得开就把「第一次出现的日期」单独做成一个小标签——这一栏真正有用
    // 的信息就是这个日期（想知道原文得去翻那天的日报），别让它埋在来源后面。
    if (m) {
      const [, score, title, src, when] = m;
      return `<li class="flat rep"><span class="sc">${score}</span><span class="t">${inline(title)}</span>`
        + `<span class="s">${inline(src)}</span><span class="when" title="第一次出现在 ${esc(when)}">${when.slice(5)}</span></li>`;
    }
    return `<li class="flat rep more">${inline(l.replace(/^-\s*/, ''))}</li>`;
  }

  if (it.head || !FLAT_RE.test(it.lines[0] || '') && it.lines.length > 1) {
    // 详情卡
    const num = it.head.match(/^(\d+)\.\s*(.+)$/);
    const no = num ? num[1] : '';
    const title = num ? num[2] : it.head;
    const rest = it.lines.map((l) => {
      // 「来源｜HH:MM｜分 XX｜命中：…」
      if (/｜/.test(l) && !/^https?:/.test(l)) {
        const parts = l.split('｜').map((x) => x.trim());
        const src = parts[0];
        const meta = parts.slice(1).map((p) => `<span>${inline(p)}</span>`).join('');
        return `<div class="meta"><span class="src">${inline(src)}</span>${meta}</div>`;
      }
      // 纯 URL
      if (/^https?:\/\//.test(l)) {
        const short = l.replace(/\?.*$/, '').replace(/^https?:\/\//, '');
        return `<a class="url" href="${esc(l)}" target="_blank" rel="noopener">${esc(short.length > 72 ? short.slice(0, 72) + '…' : short)}</a>`;
      }
      return `<p class="sum">${inline(l)}</p>`;
    }).join('');
    return `<article class="card">${no ? `<span class="no">${no}</span>` : ''}<h3>${inline(title)}</h3>${rest}</article>`;
  }

  // 紧凑行
  const l = it.lines[0] || '';
  const m = l.match(FLAT_RE);
  if (m) {
    const score = Number(m[1]);
    const title = m[2];
    const src = m[3] || '';
    const cls = score < 0 ? 'neg' : score < 20 ? 'low' : '';
    return `<li class="flat ${cls}"><span class="sc">${score}</span><span class="t">${inline(title)}</span>${src ? `<span class="s">${inline(src)}</span>` : ''}</li>`;
  }
  return `<li class="flat"><span class="t">${inline(l)}</span></li>`;
}

function renderSection(s) {
  const items = s.items.map((i) => renderItem(i, s.kind)).join('');
  const intro = s.intro.map((x) => (x.q ? `<blockquote>${inline(x.text)}</blockquote>` : `<p>${inline(x.text)}</p>`)).join('');
  const list = s.kind === 'cold' || s.items.every((i) => !i.head) ? `<ul class="flats">${items}</ul>` : `<div class="cards">${items}</div>`;
  // 标题写的条数和实际列出来的对不上时，说清差多少——不然读者以为都在这儿了
  let gap = '';
  if (s.declared && s.declared !== s.count) {
    const miss = s.declared - s.count;
    gap = miss > 0
      ? `<p class="gap">这一档一共 ${s.declared} 条，下面只列了 ${s.count} 条，另外 ${miss} 条没有写进日报文件——不是网页丢了，是生成时截断了。</p>`
      : `<p class="gap">标题说 ${s.declared} 条，实际列了 ${s.count} 条，数对不上。</p>`;
  }
  // 没有条目的节不要硬说「这档是空的」——「今天这几条跟你有关」那种节本身就是
  // 几段话（模型写的），解析出来 items 当然是 0，那不是「空」。
  const noList = s.kind === 'pick' || s.kind === 'src' || s.kind === 'other';
  const listOrEmpty = s.count ? list : noList ? '' : '<p class="empty">今天这档是空的。</p>';
  return `<section class="sec ${s.kind}">
  <h2>${inline(s.head)}</h2>
  ${intro}
  ${gap}
  ${listOrEmpty}
</section>`;
}

// ── 页面外壳 ────────────────────────────────────────────
const CSS = `
:root{
  --bg:#fbfaf7; --fg:#1c1b19; --dim:#6b6862; --line:#e3e0d8;
  --hot:#c2410c; --warm:#a16207; --cold:#8a867e;
  --card:#fff; --link:#1d4ed8;
}
@media (prefers-color-scheme:dark){
  :root{--bg:#16161a;--fg:#e8e6e1;--dim:#96938c;--line:#2c2c32;--card:#1d1d22;--link:#7aa2f7;
        --hot:#fb923c;--warm:#fbbf24;--cold:#77747c;}
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);
  font:16px/1.75 -apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;}
.wrap{max-width:860px;margin:0 auto;padding:40px 20px 80px}
header.top{border-bottom:1px solid var(--line);padding-bottom:18px;margin-bottom:26px}
header.top h1{margin:0 0 6px;font-size:26px;letter-spacing:-.3px}
.metaline{color:var(--dim);font-size:13.5px}
nav.days{display:flex;flex-wrap:wrap;gap:8px;margin:18px 0 0}
nav.days a{font-size:13px;padding:3px 10px;border:1px solid var(--line);border-radius:999px;
  color:var(--dim);text-decoration:none}
nav.days a:hover{border-color:var(--dim);color:var(--fg)}
nav.days a.now{background:var(--fg);color:var(--bg);border-color:var(--fg)}
.intro p{color:var(--dim);font-size:14px;margin:0 0 8px}
blockquote{margin:10px 0;padding:6px 14px;border-left:3px solid var(--line);color:var(--dim);font-size:14px}
.sec{margin:38px 0 0}
.sec h2{font-size:15px;letter-spacing:.06em;margin:0 0 14px;padding-bottom:8px;
  border-bottom:1px solid var(--line);font-weight:600}
.sec.hot h2{color:var(--hot)}
.sec.warm h2{color:var(--warm)}
.sec.cold h2{color:var(--cold)}
.sec.pick{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px}
.sec.pick h2{border:0;color:var(--fg);font-size:13px}
.sec.src h2{color:var(--cold);font-size:13px}
/* 「前几天报过」不是正文，是收据：整栏压淡、线改虚线、字号小一档，
   扫一眼就知道这里可以跳过，不会跟「该看的」抢注意力。 */
.sec.repeat{margin-top:30px}
.sec.repeat h2{color:var(--cold);font-size:13px;border-bottom-style:dashed}
.sec.repeat ul.flats li{border-bottom-style:dashed;font-size:13px;color:var(--dim)}
.sec.repeat ul.flats .sc{color:var(--cold)}
.sec.repeat .when{flex:0 0 auto;font-size:11px;padding:0 5px;border:1px solid var(--cold);
  opacity:.7;border-radius:4px;color:var(--cold);font-variant-numeric:tabular-nums;letter-spacing:.02em}
.sec.repeat li.more{justify-content:center;color:var(--cold);font-size:12.5px;border-bottom:0}
.card{position:relative;background:var(--card);border:1px solid var(--line);border-radius:10px;
  padding:16px 18px 14px;margin:0 0 12px}
.card h3{margin:0 0 8px;font-size:17px;line-height:1.45;padding-right:34px}
.card .no{position:absolute;top:16px;right:16px;font-size:12px;color:var(--dim);
  font-variant-numeric:tabular-nums}
.card .meta{font-size:12.5px;color:var(--dim);display:flex;flex-wrap:wrap;gap:10px;margin-bottom:8px}
.card .meta .src{color:var(--fg);font-weight:600}
.card .sum{margin:0;font-size:14.5px;color:var(--dim)}
.card .url{display:inline-block;margin-top:6px;font-size:12.5px;color:var(--link);
  text-decoration:none;word-break:break-all}
.card .url:hover{text-decoration:underline}
ul.flats{list-style:none;padding:0;margin:0}
ul.flats li{display:flex;gap:10px;align-items:baseline;padding:6px 0;border-bottom:1px solid var(--line);
  font-size:14px}
ul.flats li:last-child{border-bottom:0}
ul.flats .sc{flex:0 0 38px;text-align:right;font-variant-numeric:tabular-nums;font-size:12px;color:var(--dim)}
ul.flats .t{flex:1}
ul.flats .s{flex:0 0 auto;font-size:12px;color:var(--dim)}
ul.flats li.neg .sc{color:var(--cold)}
ul.flats li.low .sc{color:var(--cold)}
.empty{color:var(--dim);font-size:14px;margin:0}
.gap{margin:0 0 12px;padding:8px 12px;background:rgba(180,120,0,.08);border-left:3px solid var(--warm);
  color:var(--dim);font-size:13px;border-radius:0 6px 6px 0}
footer{margin-top:60px;padding-top:16px;border-top:1px solid var(--line);
  color:var(--dim);font-size:12.5px}
footer a{color:var(--dim)}
.sec.read{margin-top:44px;border-top:2px solid var(--line);padding-top:22px}
.sec.read h2{font-size:15px;letter-spacing:.18em}
.sec.read .readpart{margin:0 0 26px}
.sec.read .readpart:last-child{margin-bottom:0}
.sec.read .readlabel{font-size:11.5px;letter-spacing:.14em;color:var(--dim);
  text-transform:uppercase;margin:0 0 10px;padding-left:2px}
.sec.read h3{font-size:16px;margin:22px 0 8px}
.sec.read h4{font-size:14.5px;margin:20px 0 6px;color:var(--warm)}
.sec.read p{margin:0 0 10px;line-height:1.75}
.sec.read ul{margin:0 0 12px;padding-left:20px}
.sec.read li{margin:0 0 6px;line-height:1.7}
.sec.read blockquote{margin:0 0 10px;padding:6px 0 6px 14px;border-left:3px solid var(--line);
  color:var(--dim);font-size:13.5px;line-height:1.75}
.sec.read hr{border:0;border-top:1px dashed var(--line);margin:18px 0}
`;

// ── 读：我自己读出来的那一段 ─────────────────────────────
// 2026-12-09 加的。老大说「爬虫是给你读的」，那天才发现前四天我只看表头数字。
// 读/<日期>.md 是我读完后写的手记，读/<日期>.骨架.md 是 共振.mjs 找的线索。
// 两个都没有就不出这一节——不占位，不写「暂无」。
function mdLite(md) {
  const lines = md.replace(/\r+/g, '\n').split('\n');
  const out = [];
  let list = null;
  let quote = null;
  const flush = () => {
    if (list) { out.push('<ul>' + list.join('') + '</ul>'); list = null; }
    if (quote) { out.push('<blockquote>' + quote.join('<br>') + '</blockquote>'); quote = null; }
  };
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) { flush(); continue; }
    if (/^-{3,}$/.test(t)) { flush(); out.push('<hr>'); continue; }
    let m;
    if ((m = t.match(/^#{3,}\s+(.*)$/))) { flush(); out.push('<h4>' + inline(m[1]) + '</h4>'); continue; }
    if ((m = t.match(/^#{1,2}\s+(.*)$/))) { flush(); out.push('<h3>' + inline(m[1]) + '</h3>'); continue; }
    if ((m = t.match(/^>\s?(.*)$/))) { if (list) { out.push('<ul>' + list.join('') + '</ul>'); list = null; } (quote ||= []).push(inline(m[1])); continue; }
    if ((m = t.match(/^[-*]\s+(.*)$/))) { if (quote) { out.push('<blockquote>' + quote.join('<br>') + '</blockquote>'); quote = null; } (list ||= []).push('<li>' + inline(m[1]) + '</li>'); continue; }
    flush();
    out.push('<p>' + inline(t) + '</p>');
  }
  flush();
  return out.join('\n');
}

function renderRead(date) {
  const mine = join(READ, date + '.md');
  const bone = join(READ, date + '.骨架.md');
  const has1 = existsSync(mine);
  const has2 = existsSync(bone);
  if (!has1 && !has2) return '';
  const parts = [];
  if (has2) parts.push('<div class="readpart"><div class="readlabel">骨架 · 线索，不是结论</div>' + mdLite(readFileSync(bone, 'utf8')) + '</div>');
  if (has1) parts.push('<div class="readpart"><div class="readlabel">我读出来的</div>' + mdLite(readFileSync(mine, 'utf8')) + '</div>');
  return '<section class="sec read">\n  <h2>读</h2>\n  ' + parts.join('\n  ') + '\n</section>';
}

function shell({ title, body, updated }) {
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head><body><div class="wrap">
${body}
<footer>
每天 08:00 自动抓一次，${N_SRC ? `${N_SRC} 个源` : '若干源'}。分数是规则算的，不是读懂了——它只说明「像要紧的」。<br>
生成于 ${esc(updated)}　·　源文件是纯 markdown，这一页只是把它排版出来。
</footer>
</div></body></html>`;
}

function renderDay(day, date, days, updated) {
  const intro = day.intro.map((x) => (x.q ? `<blockquote>${inline(x.text)}</blockquote>` : `<p>${inline(x.text)}</p>`)).join('');
  const secs = day.sections.map(renderSection).join('\n');
  // 日期列表放标题下面：老大定的最小形态是「顶部写今天日期……旁边或顶上有个日期列表」
  const nav = days
    .map((d) => `<a href="${d === date ? 'index.html' : d + '.html'}" class="${d === date ? 'now' : ''}">${d.slice(5)}</a>`)
    .join('');
  const body = `<header class="top">
  <h1>${esc(day.title || date + ' 外面发生了什么')}</h1>
  <div class="metaline">${inline(day.meta || '')}</div>
  <nav class="days">${nav}</nav>
</header>
<div class="intro">${intro}</div>
${secs}
${renderRead(date)}`;
  return shell({ title: day.title || date, body, updated });
}

// ── 主流程 ──────────────────────────────────────────────
const files = readdirSync(SRC)
  .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)) // 月索引 2026-12.md 在这里被排除
  .sort()
  .reverse();

if (!files.length) {
  console.error('没找到日报：' + SRC);
  process.exit(1);
}

const use = DAYS ? files.slice(0, DAYS) : files;
const days = use.map((f) => f.replace(/\.md$/, ''));
if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });

// 时间戳手拼：toLocaleString('zh-CN') 在 Windows 上会给「2026/12/7 19:18:43」，
// 斜杠换成横杠之后月和日还是不成两位，页脚上看着别扭。
const pad = (n) => String(n).padStart(2, '0');
const _d = new Date();
const stamp = `${_d.getFullYear()}-${pad(_d.getMonth() + 1)}-${pad(_d.getDate())} ${pad(_d.getHours())}:${pad(_d.getMinutes())}`;
let newest = null;

for (const f of use) {
  const date = f.replace(/\.md$/, '');
  const md = readFileSync(join(SRC, f), 'utf8');
  const day = parseDay(md);
  const html = renderDay(day, date, days, stamp);
  writeFileSync(join(OUT, date + '.html'), html, 'utf8');
  if (!newest) newest = html;
  const counts = day.sections.filter((s) => ['hot', 'warm', 'cold'].includes(s.kind))
    .map((s) => `${s.kind}:${s.count}`).join(' ');
  console.log(`${date}  ${counts}`);
}
writeFileSync(join(OUT, 'index.html'), newest, 'utf8');
console.log(`\n[完成] ${use.length} 天 → ${OUT}`);
console.log(`[最新] ${join(OUT, 'index.html')}`);
