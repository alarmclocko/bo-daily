// 换行体检 / 修复
//   node 换行.mjs          只看，不写
//   node 换行.mjs --fix    把有问题的改成 CRLF、去掉 BOM
//
// 背景：2026-12-07、12-09 两次出现「日报被改成纯 CR + 带 BOM」，
// 内容一个字没丢，但只认 \n 的解析器会把整份文件当成一行。
// 这里只负责看和修，不负责猜是谁改的。

import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, '每天');
const FIX = process.argv.includes('--fix');
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function 体检(buf) {
  let cr = 0, lf = 0, crlf = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 13) { cr++; if (buf[i + 1] === 10) crlf++; }
    if (buf[i] === 10) lf++;
  }
  const bom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const 孤立CR = cr - crlf;
  const 孤立LF = lf - crlf;
  const 毛病 = [];
  if (bom) 毛病.push('BOM');
  if (孤立CR > 0) 毛病.push(`纯CR×${孤立CR}`);
  // 纯 LF 不算毛病：月索引.mjs 就用 \n 写，解析器都认。
  if (crlf > 0 && (孤立CR > 0 || 孤立LF > 0)) 毛病.push('混用');
  return { cr, lf, crlf, bom, 毛病, 正常: 毛病.length === 0 };
}

function 修(buf) {
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // 先全部归一成 \n，再统一成 \r\n
  const out = text.replace(/\r\n|\r|\n/g, '\n').replace(/\n/g, '\r\n');
  return Buffer.from(out, 'utf8');
}

const rows = [];
let 坏 = 0;
for (const f of readdirSync(DIR).filter((x) => x.endsWith('.md')).sort()) {
  const p = join(DIR, f);
  const buf = readFileSync(p);
  const r = 体检(buf);
  let 动作 = '';
  if (!r.正常) {
    坏++;
    if (FIX) {
      writeFileSync(p, 修(buf), 'utf8');
      const 后 = 体检(readFileSync(p));
      动作 = 后.正常 ? ' → 已修' : ' → 修完仍不对！';
    }
  }
  rows.push({ f, size: buf.length, r, 动作, p });
}

for (const { f, size, r, 动作 } of rows) {
  const 状态 = r.正常 ? '正常' : r.毛病.join(' ');
  console.log(`${f.padEnd(16)} ${String(size).padStart(6)} 字节  CRLF ${String(r.crlf).padStart(3)}  ${状态}${动作}`);
}

if (坏 === 0) {
  console.log('\n每天/ 下所有 md 换行都正常。');
  process.exit(0);
}
if (!FIX) {
  console.log(`\n有 ${坏} 个文件换行不正常。加 --fix 修。`);
  process.exit(1);
}
// 修完再验一遍，别报了「修了」其实没修好
let 还坏 = 0;
for (const f of readdirSync(DIR).filter((x) => x.endsWith('.md')).sort()) {
  if (!体检(readFileSync(join(DIR, f))).正常) 还坏++;
}
console.log(`\n修了 ${坏} 个${还坏 ? `，还有 ${还坏} 个没好` : '，复查全正常'}。`);
process.exit(还坏 ? 1 : 0);
