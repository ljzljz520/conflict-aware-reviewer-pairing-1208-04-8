'use strict';
const BD = require('./core.js');

let failures = 0;
function check(name, cond, detail) {
  const mark = cond ? 'PASS' : 'FAIL';
  if (!cond) failures++;
  console.log(`[${mark}] ${name}${detail ? ' —— ' + detail : ''}`);
}

const cfg = BD.defaultConfig();
const forbidden = BD.buildForbidden(cfg.groups);
const pairs = BD.listPairs(forbidden);

check('组合总数 66', pairs.allowed.length + pairs.blocked.length === 66,
  `允许 ${pairs.allowed.length} / 禁配 ${pairs.blocked.length}`);
check('禁配 10 对', pairs.blocked.length === 10);
check('允许 56 对', pairs.allowed.length === 56);

const a1 = BD.drawForCase('(2026)京01民初0001号', pairs.allowed);
const a2 = BD.drawForCase('(2026)京01民初0001号', pairs.allowed);
check('同案号抽取结果可复现', a1[0] === a2[0] && a1[1] === a2[1], `J${a1[0] + 1} & J${a1[1] + 1}`);

const t0 = Date.now();
const replayCounts = BD.runReplay('replay:single:(2026)京01民初0001号', 0, BD.REPLAY_ROUNDS, pairs.allowed);
const replayMs = Date.now() - t0;
const r1 = BD.assess(replayCounts, BD.REPLAY_ROUNDS, forbidden);
check('单案回放 6 万轮：禁配零入席', r1.forbiddenSeated === 0);
check('单案回放 6 万轮：允许组合偏差 ≤0.3pp', r1.maxDev <= BD.TOLERANCE_PP,
  `最大偏差 ${r1.maxDev.toFixed(4)}pp，参考占比 ${r1.refPct.toFixed(4)}%，耗时 ${replayMs}ms`);
console.log(`       偏差分档 ≤0.1/≤0.2/≤0.3/>0.3：${r1.bands.join(' / ')}`);

const caseIds = [];
for (let i = 1; i <= 60000; i++) caseIds.push('案(2026)盲审第' + String(i).padStart(6, '0') + '号');
const t1 = Date.now();
const batch = BD.runBatch(caseIds, pairs.allowed);
const batchMs = Date.now() - t1;
const r2 = BD.assess(batch.counts, caseIds.length, forbidden);
check('整批 6 万卷：禁配零入席', r2.forbiddenSeated === 0);
check('整批 6 万卷：允许组合偏差 ≤0.3pp', r2.maxDev <= BD.TOLERANCE_PP,
  `最大偏差 ${r2.maxDev.toFixed(4)}pp`);
check('整批单线程耗时远低于 3 秒（浏览器端再三核分摊）', batchMs < 3000, `${batchMs}ms`);

const probe = 12345;
const pk = batch.pairs[probe];
const pOne = BD.drawForCase(caseIds[probe], pairs.allowed);
check('单案页与整批页结果一致', pk === BD.pairKey(pOne[0], pOne[1]),
  `${caseIds[probe]} → ${cfg.judges[pOne[0]].name} & ${cfg.judges[pOne[1]].name}`);

const totals = BD.judgeTotals(batch.counts);
const partners = BD.partnerCounts(forbidden);
let maxJudgeDev = 0;
for (let k = 0; k < 12; k++) {
  const dev = Math.abs(totals[k] / caseIds.length - partners[k] / pairs.allowed.length) * 100;
  if (dev > maxJudgeDev) maxJudgeDev = dev;
}
check('评委个人入选频次接近期望（搭档数/56）', maxJudgeDev <= 0.35, `最大偏差 ${maxJudgeDev.toFixed(4)}pp`);

check('J01/J02 同姓但身份独立',
  cfg.judges[0].name.charAt(0) === '王' && cfg.judges[1].name.charAt(0) === '王' && cfg.judges[0].id !== cfg.judges[1].id,
  `${cfg.judges[0].name}(${cfg.judges[0].id}) / ${cfg.judges[1].name}(${cfg.judges[1].id})`);
check('同姓评委记录各自独立累计', totals[0] !== totals[1],
  `王芳 ${totals[0]} 次 / 王强 ${totals[1]} 次`);
check('sameSurname 互查', BD.sameSurname(cfg.judges, 0)[0] === 1 && BD.sameSurname(cfg.judges, 1)[0] === 0);

const src = BD.workerSource();
const fakeSelf = {};
new Function('self', src)(fakeSelf);
let posted = null;
fakeSelf.postMessage = (m) => { posted = m; };
fakeSelf.onmessage({ data: { type: 'replay', seed: 'replay:batch', from: 0, to: 20000, groups: cfg.groups } });
const direct = BD.runReplay('replay:batch', 0, 20000, pairs.allowed);
let workerMatch = posted && posted.counts.length === direct.length;
if (workerMatch) for (let i = 0; i < direct.length; i++) if (posted.counts[i] !== direct[i]) { workerMatch = false; break; }
check('Worker 代码与主线程结果一致', !!workerMatch);

fakeSelf.onmessage({ data: { type: 'batch', caseIds: caseIds.slice(0, 100), groups: cfg.groups } });
check('Worker 整批模式返回 100 条结果', posted && posted.pairs.length === 100);

console.log(failures === 0 ? '\n全部校验通过' : `\n${failures} 项未通过`);
process.exit(failures === 0 ? 0 : 1);
