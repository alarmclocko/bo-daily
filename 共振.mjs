// 共振骨架：找出当天「不同源、共享同一个罕见词」的条目对
// 用：node 共振.mjs [日期]   不传日期就取 每天/ 里最新那份
// 输出：读/<日期>.骨架.md
//
// 为什么要有这个：簸是逐条打分的，看不出两条在说同一件事。
// 2026-12-09 那天 Anthropic 改政策（第 13 条）和一篇檄文（第 9 条）
// 讲的是同一件事、同一天，簸给它们打了 45 和 37，隔四个位置，谁也看不出关系。
// 这一步能自动做的只有「共享罕见词」这一层——真读出它们为什么相关，还得我自己来。

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const 读目录 = join(HERE, '读');

function 挑日期() {
  const arg = process.argv[2];
  if (arg) return arg;
  const files = readdirSync(join(HERE, '每天'))
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .sort();
  if (!files.length) throw new Error('每天/ 里没有日报');
  return files[files.length - 1].slice(0, 10);
}

// 从 md 里刮出「该看的」和「扫一眼」两节的条目
function 刮条目(md) {
  const out = [];

  // 该看的：### N. 标题 / - 源｜时间｜分 X｜命中：... / - 链接 / 可选摘要行
  const hotSec = md.split(/^## 该看的/m)[1];
  if (hotSec) {
    const body = hotSec.split(/^## /m)[0];
    const blocks = body.split(/^### /m).slice(1);
    for (const b of blocks) {
      const lines = b.split('\n');
      const title = lines[0].replace(/^\d+\.\s*/, '').trim();
      // 源名里可能有空格（「InfoQ 中文」），所以不能写 \S+｜，得用 .+?｜
      const metaLine = lines.find((l) => /^-\s+.+｜.*分\s+[\d.]+/.test(l)) || '';
      const m = metaLine.match(/^-\s+(.+?)｜(.+?)｜\s*分\s+([\d.]+)/);
      const src = m ? m[1].trim() : '';
      const score = m ? Number(m[3]) : 0;
      const linkLine = lines.find((l) => /^-\s+https?:/.test(l)) || '';
      const link = linkLine.replace(/^-\s+/, '').trim();
      // 摘要：链接行之后那些不是空、不是「点击查看原文」的行
      const li = lines.findIndex((l) => /^-\s+https?:/.test(l));
      const desc = li >= 0
        ? lines.slice(li + 1)
            // 摘要行本身也是「- 」开头的列表项，先去前缀再判断，别把摘要当符号删掉
            .map((l) => l.trim().replace(/^-\s+/, ''))
            .filter((l) => l && !l.startsWith('点击查看原文'))
            .join(' ')
        : '';
      if (title) out.push({ title, src, score, link, desc, kind: 'hot' });
    }
  }

  // 扫一眼：- **[分]** 标题 — 源　链接
  const warmSec = md.split(/^## 扫一眼/m)[1];
  if (warmSec) {
    const body = warmSec.split(/^## /m)[0];
    for (const l of body.split('\n')) {
      // 源名后面是全角空格（U+3000）+ 链接，不能用 \s+ 收尾，否则「InfoQ 中文」会被截成「InfoQ」
      const m = l.match(/^-\s+\*\*\[([\d.]+)\]\*\*\s+(.+?)\s+—\s+(.+?)\s*(?:　|https?:|$)/);
      if (!m) continue;
      out.push({
        title: m[2].trim(),
        src: m[3].trim(),
        score: Number(m[1]),
        link: (l.match(/https?:\/\/\S+/) || [''])[0],
        desc: '',
        kind: 'warm',
      });
    }
  }

  return out;
}

// 太常见的词不参与共振——它们到处都是，串起来没信息
// 注意：new Set(字符串) 会把它拆成单个字符，必须先 split——2026-12-09 就栽在这儿，
// 停用表整张失效，model / language / learning / analysis 全涌进来，12 组里一半是噪音。
const 停用 = new Set(`ai llm llms agent agents model models learning language large new using use
based towards toward via your with from that this what when how why they them their there here
about into over under more most less least than then also just only very much many some any all
can could would should will shall may might must not nor but and for the a an of in on at to is are
was were be been being do does did done have has had having it its as by or if so no yes
benchmark benchmarks evaluation evaluating data paper approach method framework system systems
analysis study research results show shows using towards first second third
introduce introduces introduced presents present proposed propose describes describe
however therefore moreover furthermore although while such which their these those`.split(/\s+/));

function 切词(s) {
  // 只取英文词，长度 ≥5，全小写
  return (s.toLowerCase().match(/[a-z][a-z\-]{4,}/g) || [])
    .map((w) => w.replace(/-+$/, ''))
    .filter((w) => w.length >= 5 && !停用.has(w));
}

function 主(日期) {
  const p = join(HERE, '每天', `${日期}.md`);
  if (!existsSync(p)) throw new Error(`没有这份：${p}`);
  // 日报的换行很脏：有 BOM，有 \r\r（两个 CR 顶一个换行），也有正常的 \r\n。
  // 不先归一化，下面的 /^## /m 一条都切不开（m 标志只认 \n 后面的行首）。
  const md = readFileSync(p, 'utf8').replace(/^\uFEFF/, '').replace(/\r+/g, '\n');
  const 条目 = 刮条目(md);

  if (!条目.length) {
    console.log('没刮到条目，日报格式可能变了');
    return;
  }

  // 每个词被哪些条目用过
  const 词到条目 = new Map();
  条目.forEach((it, i) => {
    const 词集 = new Set(切词(it.title + ' ' + it.desc));
    for (const w of 词集) {
      if (!词到条目.has(w)) 词到条目.set(w, []);
      词到条目.get(w).push(i);
    }
  });

  // 只留「2-4 条共享、且这些条目不全是同一个源」的词
  const 共振 = [];
  for (const [w, idxs] of 词到条目) {
    if (idxs.length < 2 || idxs.length > 4) continue;
    const 源集 = new Set(idxs.map((i) => 条目[i].src));
    if (源集.size < 2) continue;
    共振.push({ w, idxs });
  }

  // 越罕见越靠前；同罕见度按涉及条目的总分排
  共振.sort((a, b) => {
    if (a.idxs.length !== b.idxs.length) return a.idxs.length - b.idxs.length;
    const sa = a.idxs.reduce((s, i) => s + 条目[i].score, 0);
    const sb = b.idxs.reduce((s, i) => s + 条目[i].score, 0);
    return sb - sa;
  });

  // 每个词只留一次，同一个条目组合被几个词串起来时合并
  const 组合到词 = new Map();
  for (const r of 共振) {
    const key = r.idxs.slice().sort((x, y) => x - y).join(',');
    if (!组合到词.has(key)) 组合到词.set(key, []);
    组合到词.get(key).push(r.w);
  }

  const 行 = [];
  行.push(`# ${日期} 共振骨架`);
  行.push('');
  行.push(`从 ${条目.length} 条正文里，找出「不同源、共享罕见词」的 ${组合到词.size} 组。`);
  行.push('');
  行.push('这只是线索，不是结论。共享一个词不等于在说同一件事，要靠读来判。');
  行.push('');
  行.push('---');
  行.push('');

  const 组合列表 = [...组合到词.entries()].sort((a, b) => {
    const sa = a[0].split(',').reduce((s, i) => s + 条目[Number(i)].score, 0);
    const sb = b[0].split(',').reduce((s, i) => s + 条目[Number(i)].score, 0);
    return sb - sa;
  });

  let n = 0;
  for (const [key, words] of 组合列表) {
    const idxs = key.split(',').map(Number);
    // 只留分数不太低的那些组，低于 30 的两条串起来意义不大
    const minScore = Math.min(...idxs.map((i) => 条目[i].score));
    if (minScore < 30) continue;
    n++;
    行.push(`## ${n}｜共享：${words.slice(0, 5).join(' · ')}`);
    行.push('');
    for (const i of idxs) {
      const it = 条目[i];
      行.push(`- **[${it.score}] ${it.title}**`);
      行.push(`  ${it.src}${it.kind === 'warm' ? '（扫一眼）' : ''}`);
      if (it.desc) {
        const 摘 = it.desc.length > 220 ? it.desc.slice(0, 220) + '…' : it.desc;
        行.push(`  > ${摘}`);
      }
      行.push('');
    }
  }

  if (!n) {
    行.push('今天没有够格的共振组（共享罕见词、不同源、最低分 ≥ 30）。');
    行.push('');
  }

  行.push('---');
  行.push('');
  行.push(`源：\`每天/${日期}.md\`｜这一步只用词面，读还是得自己读。`);

  if (!existsSync(读目录)) mkdirSync(读目录, { recursive: true });
  const out = join(读目录, `${日期}.骨架.md`);
  writeFileSync(out, 行.join('\n'), 'utf8');
  console.log(`条目 ${条目.length} 条 → 共振 ${组合到词.size} 组（入选 ${n} 组）`);
  console.log(`写出：${out}`);
}

主(挑日期());
