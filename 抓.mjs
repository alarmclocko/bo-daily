// 抓.mjs —— 一天的重要信息，抓出来
//
// 用途：node 抓.mjs            抓今天
//       node 抓.mjs --days 3   抓最近三天
//       node 抓.mjs --dry      只看抓到多少条，不写文件
//       node 抓.mjs --src 名字  只抓某个源
//
// 为什么不用 npm 包：这台机器 E:\大肥鱼 没有 node_modules，也不该为了一个 RSS 解析器
// 去装一棵树。RSS/Atom 的结构是固定的，正则够用；HTML 那层只抓「带标题的链接」，
// 抓不准就老实标出来，不假装抓全了。
//
// 三层：源表 sources.json → 抓 → 打分排序 → 写 每天/YYYY-MM-DD.md
// 重要的判据是「规则」，规则写在 sources.json 里，改规则不用改代码。

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCES_FILE = join(HERE, 'sources.json');
const OUT_DIR = join(HERE, '每天');
// 跨天去重用的记事本。2026-12-07 晚间老大说「行，那先做去重」时加的。
// 只记「这个 key 哪天见过」，不存标题正文——要翻原文去 每天/ 里找。
const SEEN_FILE = join(HERE, '见过.json');
const SEEN_KEEP_DAYS = 14;
const TIMEOUT_MS = 20000;

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const arg = (k, dv) => {
  const i = argv.indexOf(k);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dv;
};
const DAYS = Number(arg('--days', '1')) || 1;
const DRY = argv.includes('--dry');
const ONLY = arg('--src', '');

// ---------- 时间 ----------
const TZ_OFFSET = 8 * 3600 * 1000; // 这台机器 Asia/Hong_Kong，写中文日期不能用 toISOString（那是 UTC）
function dayKey(d) {
  const t = new Date(d.getTime() + TZ_OFFSET);
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`;
}
function hm(d) {
  const t = new Date(d.getTime() + TZ_OFFSET);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
}

// ---------- 抓 ----------
// 2026-12-06 加了重试。起因：HN 那天早上 8:00 报了 fetch failed，可同一分钟手动抓一次就通——
// 是偶发断连，不是源坏了。所以失败先等 1.5 秒再试一次，两次都不行才真报错，
// 报错文案把两次的原因都带上，别让人以为只试了一回。
async function fetchTextOnce(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; dafeiyu-feed/1.0)',
        'accept': 'text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url) {
  try {
    return await fetchTextOnce(url);
  } catch (e1) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      return await fetchTextOnce(url);
    } catch (e2) {
      const m1 = String(e1?.cause?.code || e1?.message || e1);
      const m2 = String(e2?.cause?.code || e2?.message || e2);
      throw new Error(`两次都失败（${m1} / ${m2}）`);
    }
  }
}

// ---------- 解 XML 里的脏东西 ----------
function unesc(s) {
  if (!s) return '';
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&')
    .trim();
}
function stripTags(s) {
  // 顺序不能反：先解 CDATA，再剥标签。
  // 反了的话 <![CDATA[https://x]]> 会被当成一个标签整段剥掉——
  // 2026-12-05 实测：Solidot 的 <link> 和所有 <title> 都是 CDATA 包的，
  // 先剥标签导致每个源都解析出 0 条，看着像「源没内容」。
  let t = unesc(String(s || ''));
  t = t.replace(/<[^>]*>/g, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

// ---------- Hacker News（firebase API，不走 RSS）----------
// 2026-12-09 加：hnrss.org 与 news.ycombinator.com/rss 连续两天 20 秒超时，
// 而 firebase 的 topstories / item 接口都在 1 秒内 200。
// 拿法：先取前 30 个 id，再并发 8 路挨个取详情，映射成和 parseFeed 一样的
// { title, link, date, desc }，后面打分的代码一个字都不用改。
async function parseHnTop(jsonText) {
  let ids = [];
  try { ids = JSON.parse(jsonText); } catch { return []; }
  if (!Array.isArray(ids)) return [];
  const out = [];
  const top = ids.slice(0, 30);
  const CONC = 8;
  for (let i = 0; i < top.length; i += CONC) {
    const batch = top.slice(i, i + CONC);
    const got = await Promise.all(
      batch.map(async (id) => {
        try {
          const t = await fetchText('https://hacker-news.firebaseio.com/v0/item/' + id + '.json');
          const it = JSON.parse(t);
          if (!it || it.type !== 'story' || !it.title) return null;
          return {
            title: it.title,
            link: it.url || 'https://news.ycombinator.com/item?id=' + it.id,
            date: it.time ? new Date(it.time * 1000) : null,
            desc: '',
            hnScore: it.score || 0,
          };
        } catch {
          return null;
        }
      })
    );
    for (const x of got) if (x) out.push(x);
  }
  return out;
}

// ---------- RSS 2.0 / Atom ----------
function parseFeed(xml) {
  const out = [];
  // RSS: <item><title/><link/><pubDate/><description/>
  const items = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const it of items) {
    const title = stripTags((it.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
    let link = stripTags((it.match(/<link[^>]*>([\s\S]*?)<\/link>/i) || [])[1]);
    if (!link) {
      // 有些 RSS 用 <link/> 自成一体是 Atom 的，RSS 里偶尔有 guid
      link = stripTags((it.match(/<guid[^>]*>([\s\S]*?)<\/guid>/i) || [])[1]);
    }
    const dateStr =
      stripTags((it.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i) || [])[1]) ||
      stripTags((it.match(/<dc:date[^>]*>([\s\S]*?)<\/dc:date>/i) || [])[1]);
    const desc = stripTags(
      (it.match(/<description[^>]*>([\s\S]*?)<\/description>/i) || [])[1] ||
      (it.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i) || [])[1]
    );
    if (title) out.push({ title, link, date: parseAnyDate(dateStr), desc });
  }
  // Atom: <entry><title/><link href=""/><updated/>
  const entries = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
  for (const en of entries) {
    const title = stripTags((en.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
    const link = unesc((en.match(/<link[^>]*href=["']([^"']+)["']/i) || [])[1] || '');
    const dateStr =
      stripTags((en.match(/<published[^>]*>([\s\S]*?)<\/published>/i) || [])[1]) ||
      stripTags((en.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i) || [])[1]);
    // 先 published 再 updated，不能反。2026-12-05 实测：阮一峰的 Atom 里 updated 是
    // 「这条最后一次被改的时间」，feed 一重排就全变成今天，导致上周的 421 期和
    // 这周的 422 期打平——日期不是给人看的，是拿来判新旧的，用错那一个就白判了。
    const desc = stripTags(
      (en.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i) || [])[1] ||
      (en.match(/<content[^>]*>([\s\S]*?)<\/content>/i) || [])[1]
    );
    if (title) out.push({ title, link, date: parseAnyDate(dateStr), desc });
  }
  return out;
}

function parseAnyDate(s) {
  if (!s) return null;
  const t = Date.parse(s);
  if (!Number.isNaN(t)) return new Date(t);
  // 中文日期：2026-12-05 / 2026年12月5日
  const m = String(s).match(/(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})/);
  if (m) return new Date(`${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}T00:00:00+08:00`);
  return null;
}

// ---------- 通用 HTML 抽取（只抓带标题的链接，抓不准就少给，不瞎补）----------
function parseHtmlLinks(html, baseUrl) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const href = unesc(m[1]);
    const text = stripTags(m[2]);
    if (!text || text.length < 8 || text.length > 120) continue; // 导航字太短，长句不是标题
    if (/^(更多|查看全文|阅读原文|登录|注册|首页|下一页|上一页|关于我们|联系我们)/.test(text)) continue;
    let url;
    try { url = new URL(href, baseUrl).href; } catch { continue; }
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ title: text, link: url, date: null, desc: '' });
  }
  return out;
}

// ---------- JSON API（有些站直接给 json）----------
function parseJsonFeed(txt) {
  let j;
  try { j = JSON.parse(txt); } catch { return []; }
  const arr = Array.isArray(j) ? j : (j.items || j.data || j.results || j.list || []);
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, 80).map((x) => ({
    title: stripTags(x.title || x.name || x.headline || ''),
    link: x.url || x.link || x.href || '',
    date: parseAnyDate(x.pubDate || x.published || x.date || x.created_at || x.time),
    desc: stripTags(x.description || x.summary || x.desc || x.abstract || ''),
  })).filter((x) => x.title);
}

// ---------- 打分 ----------
// 规则写在 sources.json：weight（源权重）、keys（命中即加分）、deny（命中即扣分）
//
// 标题命中和摘要命中不是一个价。2026-12-05 第一版把两者算成一个价，
// 结果「比特币跌至 5 万美元」那条因为摘要里提了一句 OpenAI 就进了「该看的」——
// 摘要里有 AI 这个词，和这条新闻讲的是 AI，是两回事。
function score(item, src, now, todo, dir, off, aiStrong, aiWeak) {
  let s = 0;
  const title = item.title || '';
  const body = item.desc || '';
  const hits = [];

  s += (src.weight ?? 5) * 2; // 源本身的底分：信任的源起手就高

  // AI 主筛（2026-12-05 14:32 老大原话：「行，现在主要还是爬关于 ai 的事情」）。
  // 方向词是从他七天原话里量出来的（记忆、桥、身体、时钟）——那是他手上的活；
  // AI 是领域。一条新闻得先过领域这道门，再看跟他的活近不近。
  // 一档 _AI：只有 AI 语境才会出现的词，标题 +4、摘要 +1
  // 二档 _AI弱：AI 常用但别的领域也常见（「模型」可以是金融模型），标题 +1.5、摘要 +0.5
  // 全都没命中 → −10，沉下去（2026-12-06 21:20 从 −40 降到 −10：他要的是 AI 的新闻，
  // 但一条真有技术内容的非 AI 新闻不该被判死——−40 时从 −28 起步，翻不过 35 分线）。
  let aiHit = 0;
  let strongTitle = 0; // 标题里有没有一档词——这是「领域」真正的判据
  if (Array.isArray(aiStrong) && aiStrong.length) {
    for (const w of aiStrong) {
      if (title.includes(w)) { aiHit += 4; s += 4; strongTitle++; hits.push(`◇${w}`); }
      else if (body.includes(w)) { aiHit += 1; s += 1; }
    }
  }
  if (Array.isArray(aiWeak) && aiWeak.length) {
    for (const w of aiWeak) {
      if (title.includes(w)) { aiHit += 1.5; s += 1.5; hits.push(`◇${w}`); }
      else if (body.includes(w)) { aiHit += 0.5; s += 0.5; }
    }
  }
  if (aiHit === 0) s -= 10; // 一点 AI 味都没有（2026-12-05 20:18 老大从 30 改成 40：只沾个 AI 字的不该进来，比如那条「英国 AI 大臣建议开两个银行账号」；2026-12-06 21:20 老大批「ai词的评分-10先看看吧」，从 40 降到 10——挡的是「不沾 AI」，不是「不沾我」）


  const keys = src.keys || [];
  let inTitle = 0;
  let inBody = 0;
  for (const k of keys) {
    if (title.includes(k)) { inTitle++; hits.push(k); }
    else if (body.includes(k)) { inBody++; hits.push(`~${k}`); } // 前面带 ~ 的是只在摘要里出现
  }
  // keys 从 9 分降到 5 分（2026-12-05）。不是新增一层加成，是让位：
  // 通用热词（AI、大模型、开源）挑出来的永远是同一类新闻，方向词挑出来的才贴着他的活。
  s += Math.min(inTitle, 5) * 5;
  s += Math.min(inBody, 4) * 2; // 摘要命中：只值 2 分，最多算 4 个

  // 方向词：sources.json 顶层的 `_方向`。命中标题 +6、摘要 +2。
  // 2026-12-05 14:32 老大把话说白了：「现在主要还是爬关于 ai 的事情」。
  // 从那以后 AI 是主筛（见上面那段），方向词从 +12 降到 +6，退回调味的位置。
  // 它跟 keys 的区别不是分值，是「能不能对到一件具体的活上」——
  // 「上下文」「检索」「本地部署」「爬虫」能对上；「AI」对不上任何一件。
  if (Array.isArray(dir) && dir.length) {
    for (const w of dir) {
      if (title.includes(w)) { s += 6; hits.push(`◆${w}`); }
      else if (body.includes(w)) { s += 2; hits.push(`◆~${w}`); }
    }
  }

  // 明显不相干的一律沉底。命中标题 −25，比 keys 能给的分都高，
  // 但**不是过滤**：真要紧的事带了个「融资」也还在文件里，只是进不了「该看的」。
  if (Array.isArray(off) && off.length) {
    for (const w of off) {
      if (title.includes(w)) { s -= 25; hits.push(`✕${w}`); }
      else if (body.includes(w)) { s -= 6; }
    }
  }

  const deny = src.deny || [];
  for (const d of deny) {
    if (title.includes(d) || body.includes(d)) { s -= 18; hits.push(`-${d}`); }
  }

  // 跟上他这几天的活。
  // `keys` 是死的（AI、Rust、大模型），它挑出来的永远是同一类新闻；`todo` 是活的，
  // 来自 在忙什么.json（认活.mjs 从 在场.md 认出来的）。命中只值 7 分，比通用 keys 的 9 分
  // 低一点——不是要它盖过一切，是要它在两条同分新闻之间把「跟他有关的那条」往前挪一格。
  // 命中词前面标 ★，这样看 md 的时候能一眼分出「因为你的活进来的」和「因为泛词进来的」。
  if (todo && todo.length) {
    for (const w of todo) {
      if (title.includes(w)) { s += 7; hits.push(`★${w}`); }
      else if (body.includes(w)) { s += 2; hits.push(`★~${w}`); }
    }
  }

  // 新鲜度：当天 +14，昨天 +7，两天前 +3，更早不给；一周以上倒扣
  if (item.date) {
    const age = (now - item.date) / 86400000;
    if (age < 1) s += 14;
    else if (age < 2) s += 7;
    else if (age < 3) s += 3;
    else if (age > 7) s -= 12;
  } else {
    s += 1; // 没有日期的不倒扣，但也不给新鲜分
  }

  // 标题长度：太短像标签，太长像标题里塞了摘要
  const L = title.length;
  if (L < 10) s -= 6;
  if (L > 90) s -= 4;

  // 标题里连一个一档 AI 词都没有的，一律压到门槛（32）以下。
  // **必须放在最后**：2026-12-05 14:36 我先把它插在中间，结果被后面的 keys / 方向 / 新鲜度
  // 又推回 32 以上，「比特币币值跌至 5 万美元」照样混进「该看的」——压分的地方得在加分之后。
  // 那条新闻摘要里确实有 AI、模型两个字（讲挖矿耗电），可它讲的不是 AI。
  // 这个区别我 13:48 就跟他口头认过一次，当时没落到代码里，所以它又回来了。
  if (!strongTitle) s = Math.min(s, 31); // 31 = LINE - 1，压在「该看的」下面一格。改线时这里要跟着改

  // ---------- 只是沾了个词 ----------
  // 命中了 AI 词，但标题里没有技术锚、却有非技术锚。
  // 典型：「英国 AI 大臣建议英国人开设两个银行账号」——AI 在那人的**头衔**里，不是在说技术。
  // 词表治不住这种事，靠读懂才治得住。所以不判它错，只把它挑出来放最前面给人看。
  // 2026-12-05 14:40 他说「嗯做出来吧」。
  const softHit = SOFT_ANCHOR.filter((w) => title.includes(w));
  const techHit = TECH_ANCHOR.filter((w) => title.includes(w));
  const ambiguous = softHit.length > 0 && techHit.length === 0;

  // 2026-12-05 20:22 老大说「嗯」，接着改第二处：光打 ⚠ 不顶用，得真扣。
  // 上一版 ambiguous 只负责标出来、一分不扣，所以「英国 AI 大臣」照样 35 分排在前排，
  // 老大自己点着这条说「这种对我有用的可能不多」。
  // **扣在 return 之前**：前面所有加分（源底分、AI 词、keys、方向、新鲜度）都算完了才扣，
  // 否则又被推回去——14:36 那次就是压分插在中间，比特币照样混进「该看的」。
  // 扣 25：35 → 10，沉出「该看的」；但它仍然留在「只是沾了个词」那一节里，人还看得见。
  // 沉下去不是藏起来。
  if (ambiguous) s -= 25;

  return { s, hits, ambiguous, softHit, techHit };
}

// 「技术锚」和「非技术锚」——只用来挑可疑的，不用来加减分。
const TECH_ANCHOR = ['模型','训练','推理','发布','开源','框架','算法','论文','参数','微调','数据集',
  '算力','芯片','GPU','部署','API','代码','架构','benchmark','性能','编译器','编程','开发者',
  '工具','插件','终端','服务器','显卡','显存','权重','量化','Agent','智能体','prompt','提示词'];
const SOFT_ANCHOR = ['大臣','部长','政府','总统','首相','议员','法案','监管','政策','规定','禁令',
  '银行','账号','股市','股价','市值','融资','估值','裁员','招聘','求职','诉讼','起诉','罚款',
  '垄断','补贴','关税','选举','玩具','父母','孩子','学校','医院','保险','房产','楼市'];

// 往在场.md 的「== 定论」之前插一行。
// 为什么是这儿：AGENT.md 里写着「开工先读在场.md」，这是唯一会被动看见的地方——
// 写进外面/告警.md 只有我主动去翻才看得见，那跟没写差不多。
// 格式照在场.md 已有的样子：时间 | 谁 | 干了什么 | 状态。
function appendOnsite(line) {
  const P = join(HERE, '..', '在场.md');
  try {
    let s = readFileSync(P, 'utf8');
    // 只认整行标题。原来用 indexOf('== 定论')，一条正文里带「== 定论 == 节」的
    // 记录行把锚点抢走，之后每一行都插进了上面的记录区（2026-12-06 修）。
    const m = /^==\s*定论[^=]*==[ \t]*$/m.exec(s);
    if (!m) return false;
    const i = m.index;
    s = s.slice(0, i) + line + '\n' + s.slice(i);
    writeFileSync(P, s, 'utf8');
    return true;
  } catch { return false; }
}

// ---------- 主流程 ----------
async function main() {
  if (!existsSync(SOURCES_FILE)) {
    console.error(`没找到源表：${SOURCES_FILE}`);
    process.exit(1);
  }
  const cfg = JSON.parse(readFileSync(SOURCES_FILE, 'utf8'));
  let sources = cfg.sources || [];
  if (ONLY) sources = sources.filter((s) => s.name.includes(ONLY));
  if (!sources.length) { console.error('没有要抓的源'); process.exit(1); }

  // 他这几天在忙什么——认活.mjs 写出来的词表。没有就用空数组，不影响跑。
  // 手工加成优先：在忙什么.json 的 by_hand 里写了词，就用它盖过自动认出来的那批。
  let todo = [];
  const TODO_FILE = join(HERE, '在忙什么.json');
  if (existsSync(TODO_FILE)) {
    try {
      const t = JSON.parse(readFileSync(TODO_FILE, 'utf8'));
      const hand = Array.isArray(t.by_hand) ? t.by_hand.filter(Boolean) : [];
      const auto = Array.isArray(t.words) ? t.words.map((x) => x.w).filter(Boolean) : [];
      todo = hand.length ? hand : auto;
      if (todo.length) process.stdout.write(`在忙：${todo.slice(0, 8).join('/')}${todo.length > 8 ? '…' : ''}（${todo.length} 个词，${hand.length ? '手工' : '自动'}）\n`);
    } catch (e) {
      process.stdout.write(`[在忙什么.json 读不了，跳过：${e.message}]\n`);
    }
  }

  // 方向词和不要的词是**顶层**的，不属于某一个源——所以在这里取一次，传进去。
  const DIR = Array.isArray(cfg._方向) ? cfg._方向 : [];
  const OFF = Array.isArray(cfg._不要的) ? cfg._不要的 : [];
  const AI = Array.isArray(cfg._AI) ? cfg._AI : [];
  const AIW = Array.isArray(cfg._AI弱) ? cfg._AI弱 : [];
  if (AI.length) process.stdout.write(`AI：${AI.length} 个强词 / ${AIW.length} 个弱词（不沾 AI 的 −10）\n`);
  if (DIR.length) process.stdout.write(`方向：${DIR.length} 个词 / 不要的：${OFF.length} 个\n`);

  const now = new Date();
  const cutoff = new Date(now.getTime() - DAYS * 86400000);
  const all = [];
  const fails = [];

  // 源状态：记每个源上次「有内容」是哪天、连着几次空手。
  // 为什么要有：0 条分不出「今天没发」和「源挂了」。arXiv 周末空手是正常的，
  // 但一个源改了地址、返回空 feed，看起来一模一样——它不会报错，只是从此消失。
  const SRC_STATE_FILE = join(HERE, '源状态.json');
  let srcState = {};
  try { srcState = JSON.parse(readFileSync(SRC_STATE_FILE, 'utf8')); } catch { srcState = {}; }

  for (const src of sources) {
    process.stdout.write(`抓 ${src.name} ... `);
    try {
      const txt = await fetchText(src.url);
      let items;
      if (src.type === 'json') items = parseJsonFeed(txt);
      else if (src.type === 'html') items = parseHtmlLinks(txt, src.url);
      else if (src.type === 'hn') items = await parseHnTop(txt); // Hacker News 走官方 API
      else items = parseFeed(txt); // 默认当 rss/atom
      // 每个源用自己的节奏算窗口：--days 是下限，源配置里的 everyDays 是它的呼吸。
      // 2026-12-06 实测：GitHub Blog 抓到 10 条但最新是 12-02、阮一峰 3 条最新 12-04，
      // 而 --days 默认 1 —— 周刊类的源永远只看得见一天，lastCount 一直是 0，
      // zeroStreak 涨到 13，报告里只写「这源没出货」，看不出是窗口算窄了。
      //
      // 2026-12-07 20:56 老大说「改公式吧」：原来写 everyDays + 1，等于「平均几天一条」
      // 被当成了「窗口刚好这么多天」——节奏一塌就滑出去。真事：GitHub Blog everyDays 3
      // → 窗口 4 天 → 起点 12-03，它最新一篇 12-02，差一天，连续两天 lastCount 0，
      // 而 feed 明明是好的（200 / rss+xml / 10 条 item）。改成 everyDays * 2 + 1，
      // 容错翻倍：它窗口 7 天能进来，阮一峰 everyDays 7 → 窗口 15 天，两周没写也不会误判成死源。
      // 代价是慢源会多带几条旧文进来，旧文有新鲜度扣分，压得住。
      const span = Math.max(DAYS, (src.everyDays || 1) * 2 + 1);
      const cut = new Date(now.getTime() - span * 86400000);
      const fresh = items.filter((x) => !x.date || x.date >= cut);
      for (const it of fresh) {
        const { s, hits, ambiguous, softHit, techHit } = score(it, src, now, todo, DIR, OFF, AI, AIW);
        all.push({
          ...it,
          src: src.name,
          srcUrl: src.url,
          score: s,
          hits,
          ambiguous,
          softHit,
          techHit,
        });
      }
      console.log(`${items.length} 条（${DAYS} 天内 ${fresh.length}）`);
      srcState[src.name] = srcState[src.name] || {};
      srcState[src.name].lastRun = dayKey(now);
      srcState[src.name].lastCount = fresh.length;
      srcState[src.name].lastError = '';
      if (!srcState[src.name].firstSeen) srcState[src.name].firstSeen = dayKey(now);
      if (fresh.length > 0) {
        srcState[src.name].lastNonEmpty = dayKey(now);
        srcState[src.name].zeroStreak = 0;
      } else {
        srcState[src.name].zeroStreak = (srcState[src.name].zeroStreak || 0) + 1;
      }
    } catch (e) {
      console.log(`失败：${e.message}`);
      fails.push(`${src.name} — ${e.message}`);
      srcState[src.name] = srcState[src.name] || {};
      srcState[src.name].lastRun = dayKey(now);
      srcState[src.name].lastError = String(e.message).slice(0, 120);
    }
  }

  // 跑完把源状态写回去
  try { writeFileSync(SRC_STATE_FILE, JSON.stringify(srcState, null, 2), 'utf8'); }
  catch (e) { console.log(`源状态没写成：${e.message}`); }

  // 去重：同一个链接只留一条；标题前 24 字相同也算同一条（不同站转载同一件事）
  const byLink = new Map();
  const byTitle = new Map();
  for (const it of all) {
    const key = it.link || `${it.src}:${it.title}`;
    const tkey = it.title.slice(0, 24);
    const prev = byLink.get(key) || byTitle.get(tkey);
    if (!prev) {
      byLink.set(key, it);
      byTitle.set(tkey, it);
    } else if (it.score > prev.score) {
      // 留分高的，但把第二个来源记下来——同一件事有几个源在报，本身就是个信号
      prev.also = [...(prev.also || []), it.src];
      byLink.set(key, prev);
    }
  }
  const uniq = [...new Set(byLink.values())].sort((a, b) => b.score - a.score);

  // ---------- 跨天去重 ----------
  // 2026-12-07 21:2x 老大说「行，那先做去重」。
  // 起因：第一轮.md 里记着两对重复（清单 4&39、17&41）——同一条新闻两天各出现一次，
  // 两天都算数。上面那段去重只管「这一次抓到的」，管不了隔天。
  //
  // 判据只有两条，都取最硬的：链接相同、标题完全相同。
  // **故意不做「标题前 24 字相同」**——那是上面同批去重在用的，跨天用它就会错杀：
  // 同一件事的后续报道，开头往往一字不差（「OpenAI 发布 GPT-5」→ 第二天的进展也是这么开头），
  // 那种不是重复，是进展。
  // 宁可漏判几条，不可把进展当重复吞掉。
  //
  // 今天自己记过的不算跨天重复：上午跑过一遍、下午手动补抓一次，
  // 不该因为「都是今天」就把下午的整页吞空。
  const normLink = (u) => {
    if (!u) return '';
    try {
      const x = new URL(u);
      return `${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, '')}`;
    } catch { return String(u).trim().toLowerCase(); }
  };
  const normTitle = (t) => String(t || '').replace(/[\s\u3000]+/g, ' ').trim().toLowerCase();

  let seen = {};
  try { seen = JSON.parse(readFileSync(SEEN_FILE, 'utf8')) || {}; } catch {}
  const todayKey = dayKey(now);
  const keepFrom = new Date(new Date(todayKey).getTime() - SEEN_KEEP_DAYS * 86400000);
  for (const k of Object.keys(seen)) {
    const d = new Date(seen[k]);
    if (isNaN(d) || d < keepFrom) delete seen[k];
  }

  const kept = [];
  const repeats = [];
  for (const it of uniq) {
    const kL = it.link ? `L:${normLink(it.link)}` : '';
    const kT = `T:${normTitle(it.title)}`;
    const hitL = kL && seen[kL] && seen[kL] !== todayKey ? seen[kL] : null;
    const hitT = seen[kT] && seen[kT] !== todayKey ? seen[kT] : null;
    const hit = hitL || hitT;
    if (hit) {
      it.firstSeen = hit;
      repeats.push(it);
    } else {
      kept.push(it);
    }
  }

  console.log(`\n合计 ${all.length} 条 → 去重后 ${uniq.length} 条`);
  if (repeats.length) {
    console.log(`跨天重复 ${repeats.length} 条（前几天报过，真跑时会被摘掉）：`);
    for (const it of repeats.slice(0, 10)) console.log(`  [${it.score}] ${it.firstSeen} 见过：${it.title.slice(0, 56)}`);
    if (repeats.length > 10) console.log(`  ……还有 ${repeats.length - 10} 条`);
  } else {
    console.log('跨天重复 0 条（这几天没报过重样的）');
  }
  if (fails.length) console.log(`失败的源 ${fails.length} 个：\n  ${fails.join('\n  ')}`);

  if (DRY) {
    console.log('\n--- 前 20 条（只打分，不写文件）---');
    for (const it of uniq.slice(0, 20)) {
      console.log(`[${String(it.score).padStart(3)}] ${it.src} | ${it.title.slice(0, 60)}`);
    }
    return;
  }

  // ---------- 写文件 ----------
  mkdirSync(OUT_DIR, { recursive: true });
  const day = dayKey(now);
  const path = join(OUT_DIR, `${day}.md`);

  // 重写整个 md 会把「今天这几条跟你有关」那节一起冲掉——那是 挑.mjs 写进去的。
  // 不保留它（数据变了，旧的结论就该作废），但要吭一声，不然手动只跑抓的时候，
  // 挑过的成果会安静地消失，看上去像是从来没挑过。
  try {
    const oldMd = readFileSync(join(HERE, '每天', `${dayKey(now)}.md`), 'utf8');
    if (oldMd.includes('## 今天这几条跟你有关')) console.log('[注意] 旧文件里有挑过的一节，这次重写会冲掉它；跑 每天.mjs 才是抓完接着挑。');
  } catch {}

  const L = [];
  L.push(`# ${day} 外面发生了什么`);
  L.push('');
  const crossNote = repeats.length ? ` → 跨天重复 ${repeats.length} 条` : '';
  L.push(`抓取时间 ${day} ${hm(now)}｜源 ${sources.length} 个（失败 ${fails.length}）｜原始 ${all.length} 条 → 去重 ${uniq.length} 条${crossNote}`);
  L.push('');
  L.push('**这份是机器按规则挑的，不是它读懂了。** 分数只说明「像要紧的」，不说明真的要紧。');
  L.push('规则全在 `sources.json`：`weight` 管源的分量，`_AI` 管是不是这个领域（不沾 AI 的 −10），`_方向` 是跟他手上的活相关的短语（+6），`keys` 是通用热词（+5），`_不要的` 沉底（−25），`deny` 也压分。改规则不用改代码。');
  L.push('');
  L.push('**顺序是有讲究的：先看是不是这个领域（AI），再看跟他手上的活近不近（`_方向`），最后才看新鲜度和通用热词。** 反过来做，就会出现「摘要里有个 AI 的词、其实讲的是比特币」那种笑话——2026-12-05 第一版就是这么错的。');
  L.push('');
  // 源状态：谁空手、谁挂了。只记事实，不解释。
  {
    const idle = [];
    const broken = [];
    for (const src of sources) {
      const st = srcState[src.name] || {};
      if (st.lastError) broken.push(`${src.name} — ${st.lastError}`);
      else {
        const every = src.everyDays || 1;
        const base = st.lastNonEmpty || st.firstSeen;
        if (base) {
          const days = Math.round((new Date(dayKey(now)) - new Date(base)) / 86400000);
          if (days > every * 2) idle.push(`${src.name}（${days} 天没出东西，这源平常 ${every} 天该有一条）`);
        }
      }
    }
    if (idle.length || broken.length) {
      L.push('## ⚠ 源状态');
      L.push('');
      if (broken.length) {
        L.push('**抓取失败**（连不上，或返回的不是 feed）：');
        for (const b of broken) L.push(`- ${b}`);
        L.push('');
      }
      if (idle.length) {
        L.push('**好几天没出东西**（可能只是没发，也可能地址变了）：');
        for (const s of idle) L.push(`- ${s}`);
        L.push('');
      }
      L.push('这条清单是机器记的，判据只看「上次有内容距今几天」，不看内容。真要判断还是点开网址。');
      L.push('');
    }
  }

  L.push('---');
  L.push('');

  // 分档：>=32 值得看，20-31 扫一眼，其余压到末尾
  // 2026-12-06 21:26 老大说「线调到32吧」。原来 35，是因为加完英文技术词之后
  // 「Agoda 模块化架构 API 评审」那条从 7 分涨到 34，就差 1 分进不来——
  // 说明卡住它的不是词表而是这条线。35 当初是拍的，没有依据；32 也是拍的，
  // 但至少它让「有技术含量、不沾 AI」的那类能过线。下次再调，得先看准/全怎么变。
  const LINE = 32;
  // 「扫一眼」的下界。2026-12-06 21:31 老大说「那下限提高28先试试」。
  // 原来 20，跟 35 那条线是同一批拍的。降到 32 之后「扫一眼」涨到 84 条——
  // 那已经不是「扫一眼」，是把压下去的全倒出来了。提到 28 先试，看落多少条。
  // 这个数和 LINE 不是一个东西：LINE 是「值得看」，WARM 是「够格进正文末尾」。
  const WARM = 28;
  // 单源配额：一个站最多占 hot 的 3 条。否则 InfoQ 一次进来 12 条全 38 分，
  // 整页就成它一家的目录了——不是那些条不重要，是要紧的东西得排在有位置的地方。
  const PER_SRC_HOT = 3;
  // 「扫一眼」也要有上限。2026-12-08 实测：arXiv 两个源一次各吐 40 条，
  // 51 条全落在 28–31 这一档——扫一眼 68 条里它一家占 75%。
  // 不是那些论文不重要，是「扫一眼」本身也是个位置；位置满了就是满了，
  // 跟该看的那 3 条一样，多出来的进压下去，报告里照样数得到。
  const PER_SRC_WARM = 6;
  const perSrc = new Map();
  const perSrcWarm = new Map();
  const hot = [], warm = [], rest = [];
  // 用 kept，不是 uniq：跨天重复的已经被摘出去了
  for (const it of kept) {
    const n = perSrc.get(it.src) || 0;
    if (it.score >= LINE && n < PER_SRC_HOT) {
      hot.push(it); perSrc.set(it.src, n + 1);
      continue;
    }
    if (it.score >= WARM) {
      const w = perSrcWarm.get(it.src) || 0;
      if (w < PER_SRC_WARM) {
        warm.push(it); perSrcWarm.set(it.src, w + 1);
        continue;
      }
    }
    rest.push(it);
  }

  const block = (it, i) => {
    const t = it.date ? hm(it.date) : '无时间';
    const hits = it.hits.length ? `｜命中：${it.hits.join(' ')}` : '';
    const also = it.also?.length ? `｜也在报：${[...new Set(it.also)].join('、')}` : '';
    const warn = it.ambiguous ? ' ⚠' : '';
    L.push(`### ${i}. ${it.title}${warn}`);
    L.push('');
    L.push(`- ${it.src}｜${t}｜分 ${it.score}${hits}${also}`);
    if (it.link) L.push(`- ${it.link}`);
    if (it.desc) L.push(`- ${it.desc.slice(0, 200)}`);
    L.push('');
  };

  // 只沾了个词的，单独挑出来放最前面。
  // 不判它错——它可能真是新闻，只是「AI」在那句话里说的不是技术。
  // 但这类条目混在「该看的」里最坏的地方不是错，是让人慢慢不信这份东西：
  // 连着几天看见「跟我没关系」的条目，以后就不点开了。挑出来摆清楚，比混在里面强。
  const sus = hot.filter((it) => it.ambiguous);
  if (sus.length) {
    L.push(`## ⚠ 只是沾了个词（${sus.length} 条，可能不是技术新闻）`);
    L.push('');
    L.push('> 标题里有 AI，但一个技术词都没有，却有政治 / 生意 / 生活类的词。');
    L.push('> 不是判它错——它可能是真新闻，只是 AI 在那句话里指的是别的。');
    L.push('> 词表治不住这种事，只能挑出来让你先知道一声。');
    L.push('');
    for (const it of sus) {
      L.push(`- **[${it.score}]** ${it.title} — ${it.src}`);
      L.push(`  - 命中的非技术词：${it.softHit.join(' ')}`);
      if (it.link) L.push(`  - ${it.link}`);
    }
    L.push('');
  }

  L.push(`## 该看的（${hot.length} 条，分 ≥ ${LINE}）`);
  L.push('');
  if (!hot.length) L.push('（没有。今天可能真的没什么，也可能是规则太紧——去 `sources.json` 调 `keys`。）');
  L.push('');
  hot.forEach((it, i) => block(it, i + 1));

  L.push(`## 扫一眼（${warm.length} 条，${WARM}–${LINE - 1} 分）`);
  L.push('');
  if (!warm.length) L.push('（没有）');
  for (const it of warm) {
    L.push(`- **[${it.score}]** ${it.title} — ${it.src}${it.link ? `　${it.link}` : ''}`);
  }
  L.push('');

  // 跨天重复的不进正文，但要报个数、留个影。
  // 不列会让人以为今天少抓了；列全了又变成另一份正文。
  // 所以：只报前 12 条，剩下的折成一句。
  if (repeats.length) {
    L.push(`## 前几天报过（${repeats.length} 条，跳过了）`);
    L.push('');
    L.push('> 同一个链接、或同一个标题，前面某天已经出现过。不重复占正文的位置。');
    L.push('> 括号里是它第一次出现的那天，要翻原文去 `每天/` 找那个日期的文件。');
    L.push('');
    for (const it of repeats.slice(0, 12)) {
      L.push(`- [${it.score}] ${it.title.slice(0, 60)} — ${it.src}（${it.firstSeen}）`);
    }
    if (repeats.length > 12) L.push(`- ……还有 ${repeats.length - 12} 条，都是报过的`);
    L.push('');
  }

  if (rest.length) {
    L.push(`## 压下去了（${rest.length} 条）`);
    L.push('');
    for (const it of rest.slice(0, 40)) {
      L.push(`- [${it.score}] ${it.title.slice(0, 70)} — ${it.src}`);
    }
    // 2026-12-08 加：原来列满 40 条就断了，剩下多少条不写。
    // 那天给「扫一眼」加单源配额之后，压下去的从 43 条涨到 90 条——
    // 配额把东西从正文挪走，报告里却连「挪走了多少」都不说，那配额就成了黑洞。
    // 只报告不列全，跟上面「前几天报过」那节一个待遇。
    if (rest.length > 40) L.push(`- ……还有 ${rest.length - 40} 条没列（分数更低）`);
    L.push('');
  }

  if (fails.length) {
    L.push('## 没抓到的源');
    L.push('');
    for (const f of fails) L.push(`- ${f}`);
    L.push('');
  }

  L.push('---');
  L.push('');
  L.push(`源表：\`sources.json\`｜每天一份：\`每天/${day}.md\``);

  writeFileSync(path, L.join('\r\n'), 'utf8');

  // 更新「见过.json」。放在写稿之后：稿子没写成就不记，免得下次以为自己发过了。
  //
  // 只记真正进正文的（该看的 + 扫一眼）。压下去的不记。
  // 2026-12-08 改的：原先是整批 uniq 全记，结果 12-07 晚上我做了一次验证跑，
  // 把当天 150 条连压下去的一起记成「12-07」；第二天 08:00 抓到的是同一批
  // （源一天没更新），126 条全被判跨天重复，正文只剩 2 条、70 分的都进了跳过栏。
  // 判据应该是「他看见过的」——压在「压下去了」里那些他没看见，不算报过。
  // 副作用只有一个：压下去的连着一周出现，每天都重新算一次分，不进账——
  // 那本来就是它该受的待遇（万一哪天分够了，它自己会进正文）。
  {
    for (const it of [...hot, ...warm]) {
      if (it.link) seen[`L:${normLink(it.link)}`] = todayKey;
      seen[`T:${normTitle(it.title)}`] = todayKey;
    }
    try { writeFileSync(SEEN_FILE, JSON.stringify(seen, null, 2), 'utf8'); }
    catch (e) { console.log(`见过.json 没写成：${e.message}`); }
  }
  // 抓取失败就落一份告警，并往在场.md 加一行。
  // 只在两个时刻写：这轮有失败的；上一轮有失败、这一轮全通了（写「恢复了」）。
  // 正常的日子一行都不写——天天来一行「都挺好」，那就没人看在场.md 了。
  const ALERT_FILE = join(HERE, '告警.md');
  const hadAlert = existsSync(ALERT_FILE);
  try {
    if (fails.length) {
      const body = [
        `# 抓取告警 ${day} ${hm(now)}`,
        '',
        `这一轮有 ${fails.length} 个源没抓到：`,
        '',
        ...fails.map((f) => `- ${f}`),
        '',
        '可能是地址变了、被墙了、或者对面临时挂了。点一下网址就知道。',
        '源表在 `sources.json`。',
      ].join('\n');
      writeFileSync(ALERT_FILE, body, 'utf8');
      appendOnsite(`${day} ${hm(now)} | 外面（抓取） | ⚠ ${fails.join('；')} | 需处理`);
    } else if (hadAlert) {
      try { rmSync(ALERT_FILE); } catch {}
      appendOnsite(`${day} ${hm(now)} | 外面（抓取） | 恢复了，${sources.length} 个源全通 | 已恢复`);
    }
  } catch (e) { console.log(`告警没写成：${e.message}`); }

  console.log(`\n写好了：${path}`);
}

main().catch((e) => {
  console.error('崩了：', e);
  process.exit(1);
});
