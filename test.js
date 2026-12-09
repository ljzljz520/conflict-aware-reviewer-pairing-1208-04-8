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

/* ---------- 异议材料转交 ---------- */
const os = require('os');
const CASE_F = '案(2026)异议第001号';
const desk1 = BD.createDesk();

check('转交：无回避时 12 人均可分件', BD.eligibleJudges(desk1.recusals, CASE_F).length === 12);
check('转交：新增有效回避', BD.addRecusal(desk1, CASE_F, 3) && BD.addRecusal(desk1, CASE_F, 7));
check('转交：重复新增同一回避无效', !BD.addRecusal(desk1, CASE_F, 3));
const elig1 = BD.eligibleJudges(desk1.recusals, CASE_F);
check('转交：回避者退出分件资格', elig1.length === 10 && elig1.indexOf(3) === -1 && elig1.indexOf(7) === -1);

const fSeed = 'fwdreplay:' + CASE_F;
const fCounts = BD.runForwardReplay(fSeed, BD.FWD_REPLAY_ROUNDS, elig1);
const fA = BD.assessForward(fCounts, BD.FWD_REPLAY_ROUNDS, desk1.recusals, CASE_F);
check('回放一万次匿名转交：回避组合收件数为零', fA.recusedReceived === 0);
check('回放一万次：同等资格者收件率距封存参照 <1pp', fA.maxDev < BD.FWD_TOLERANCE_PP,
  `最大偏差 ${fA.maxDev.toFixed(4)}pp，封存参照 ${(100 / elig1.length).toFixed(4)}%`);

const perm = [];
for (let i = 0; i < BD.JUDGE_COUNT; i++) perm.push(i);
const prng = BD.rngFor('seat:test');
for (let k = perm.length - 1; k > 0; k--) {
  const m = Math.floor(prng() * (k + 1));
  const t = perm[k]; perm[k] = perm[m]; perm[m] = t;
}
const recP = BD.permuteRecusals(desk1.recusals, perm);
const pCounts = BD.runForwardReplay(fSeed, BD.FWD_REPLAY_ROUNDS, BD.eligibleJudges(recP, CASE_F));
const pA = BD.assessForward(pCounts, BD.FWD_REPLAY_ROUNDS, recP, CASE_F);
let swapMax = 0;
for (let j = 0; j < BD.JUDGE_COUNT; j++) {
  const d = Math.abs(pCounts[perm.indexOf(j)] - fCounts[j]) / BD.FWD_REPLAY_ROUNDS * 100;
  if (d > swapMax) swapMax = d;
}
check('调换评审席号：回避组合仍零收件', pA.recusedReceived === 0);
check('调换评审席号不产生偏向', pA.maxDev < BD.FWD_TOLERANCE_PP,
  `调换后最大偏差 ${pA.maxDev.toFixed(4)}pp，同一评委调换前后最大相差 ${swapMax.toFixed(3)}pp`);

check('转交：再新增一名有效回避', BD.addRecusal(desk1, CASE_F, 5));
const fCounts2 = BD.runForwardReplay(fSeed, BD.FWD_REPLAY_ROUNDS, BD.eligibleJudges(desk1.recusals, CASE_F));
check('新增有效回避后该组合收件数归零', fCounts2[5] === 0 && fCounts2[3] === 0 && fCounts2[7] === 0);
check('转交：解除回避', BD.liftRecusal(desk1, CASE_F, 5));

const cfItems = BD.caseFileItems(CASE_F);
check('案卷入口：每卷三份第三方证词', cfItems.length === 3);
const sign1 = BD.signForward(desk1, '申诉专员', CASE_F, [cfItems[0], cfItems[2]], [0, 4, 8]);
check('案卷入口签发成功', sign1.ok);
const d1 = sign1.doc;
check('签发件声音、署名、附件与证词逐一相符',
  d1.views.length === 2 &&
  d1.views[0].voice === cfItems[0].voice && d1.views[0].signature === cfItems[0].signature &&
  d1.views[0].attachments.join('|') === cfItems[0].attachments.join('|') &&
  d1.views[1].voice === cfItems[2].voice && d1.views[1].signature === cfItems[2].signature &&
  d1.views[1].attachments.join('|') === cfItems[2].attachments.join('|'));
check('收件人收件箱可见签发件',
  desk1.inbox[0].indexOf(d1.id) !== -1 && desk1.inbox[4].indexOf(d1.id) !== -1 && desk1.inbox[8].indexOf(d1.id) !== -1);
check('回避关系中的评委不得列入转交人选', !BD.signForward(desk1, '申诉专员', CASE_F, [cfItems[1]], [3]).ok);

const ibItems = BD.inboxItems(desk1, CASE_F, 0);
check('评委收件箱入口可挑选第三方证词', ibItems.length >= 2, `J01 收件箱可挑 ${ibItems.length} 份`);
check('回避评委的收件箱入口关闭', BD.inboxItems(desk1, CASE_F, 3).length === 0);
const sign2 = BD.signForward(desk1, '申诉专员', CASE_F, [ibItems[0]], [1, 2]);
check('收件箱入口签发成功且内容随件一致',
  sign2.ok && sign2.doc.views[0].voice === ibItems[0].voice &&
  sign2.doc.views[0].signature === ibItems[0].signature &&
  sign2.doc.views[0].attachments.join('|') === ibItems[0].attachments.join('|'));
check('两处入口均遵守该案回避关系', !BD.signForward(desk1, '申诉专员', CASE_F, [ibItems[0]], [7]).ok);

const lists = BD.approvedLists();
check('已批准的收件清单恰为 30 份', lists.length === BD.APPROVED_LIST_COUNT);
const deskA = BD.createDesk();
let match30 = true, mmDetail = '';
for (const L of lists) {
  for (const j of L.recusals) BD.addRecusal(deskA, L.caseId, j);
  const r = BD.signForward(deskA, '申诉专员', L.caseId, L.items, L.recipients);
  if (!r.ok) { match30 = false; mmDetail = `${L.caseId} 签发被拒：${r.message}`; break; }
  if (r.doc.recipients.join(',') !== L.recipients.join(',')) { match30 = false; mmDetail = `${L.caseId} 收件清单不符`; break; }
  for (let i = 0; i < L.items.length; i++) {
    const v = r.doc.views[i], it = L.items[i];
    if (v.voice !== it.voice || v.signature !== it.signature || v.attachments.join('|') !== it.attachments.join('|')) {
      match30 = false; mmDetail = `${L.caseId} 第${i + 1}项声音/署名/附件不符`; break;
    }
  }
  if (!match30) break;
}
check('30 份已批准清单：声音、署名、附件三项逐一相符', match30, mmDetail);

const L0 = lists[0];
const target = L0.recipients[0];
BD.addRecusal(deskA, L0.caseId, target);
check('有效回避中的收件人不得列入', !BD.signForward(deskA, '申诉专员', L0.caseId, L0.items, L0.recipients).ok);
BD.liftRecusal(deskA, L0.caseId, target);
const newSign = BD.signForward(deskA, '申诉专员', L0.caseId, L0.items, L0.recipients);
check('解除回避关系的收件人只能列入新签', newSign.ok && newSign.doc.recipients.indexOf(target) !== -1);
let oldOk = true;
for (let d = 0; d < deskA.docs.length; d++) if (!BD.verifyDoc(deskA, d).ok) oldOk = false;
check('回避变动后已签旧件仍可核回原样', oldOk && BD.verifyLedger(deskA).ok);

const deskT = BD.createDesk();
const tSign = BD.signForward(deskT, '申诉专员', CASE_F, [BD.caseFileItems(CASE_F)[0]], [1]);
deskT.docs[tSign.doc.id].views[0].signature = '证人 篡改';
check('篡改署名后核回即失败', !BD.verifyDoc(deskT, tSign.doc.id).ok);

const tS = Date.now();
const sim = BD.simulateInterleaved('interleave:2026', BD.INTERLEAVE_OPS);
const simMs = Date.now() - tS;
check('四人交错二万次：操作无失败', sim.errors.length === 0,
  sim.errors[0] || `签发 ${sim.signed} 件 · 新增回避 ${sim.added} · 解除 ${sim.lifted} · 确认视图 ${sim.confirmed} 次 · 耗时 ${simMs}ms`);
check(`四人交错二万次：确认正确收件视图 P95 < 85ms（本机 ${os.cpus().length} 核）`,
  sim.p95 < BD.VIEW_P95_LIMIT_MS,
  `P95=${sim.p95.toFixed(3)}ms · 峰值=${sim.latencies[sim.latencies.length - 1].toFixed(3)}ms`);
check('交错二万次后全部已签件核回原样', sim.verifyBad === 0 && BD.verifyLedger(sim.desk).ok,
  `签件 ${sim.desk.docs.length} 件`);

console.log(failures === 0 ? '\n全部校验通过' : `\n${failures} 项未通过`);
process.exit(failures === 0 ? 0 : 1);
