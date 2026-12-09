/* 双人盲审席位抽取 —— 核心逻辑（浏览器与 Node 共用，不依赖 DOM） */
(function (global) {
  'use strict';

  var JUDGE_COUNT = 12;
  var PAIR_CELLS = JUDGE_COUNT * JUDGE_COUNT;
  var REPLAY_ROUNDS = 60000;
  var TOLERANCE_PP = 0.3;
  var BATCH_LIMIT_MS = 3000;
  var WORKER_COUNT = 3;

  function xmur3(str) {
    var h = 1779033703 ^ str.length;
    for (var i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    return function () {
      h = Math.imul(h ^ (h >>> 16), 2246822507);
      h = Math.imul(h ^ (h >>> 13), 3266489909);
      h ^= h >>> 16;
      return h >>> 0;
    };
  }

  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function rngFor(seedText) {
    return mulberry32(xmur3(String(seedText))());
  }

  var DEFAULT_JUDGES = [
    { id: 'J01', name: '王芳' },
    { id: 'J02', name: '王强' },
    { id: 'J03', name: '李静' },
    { id: 'J04', name: '陈明' },
    { id: 'J05', name: '刘洋' },
    { id: 'J06', name: '赵磊' },
    { id: 'J07', name: '孙丽' },
    { id: 'J08', name: '周杰' },
    { id: 'J09', name: '吴霞' },
    { id: 'J10', name: '郑浩' },
    { id: 'J11', name: '冯远' },
    { id: 'J12', name: '何萍' }
  ];

  // 同组内两两禁配；成员用评委序号（0-11）表示
  var DEFAULT_GROUPS = [
    { name: '回避组一', members: [0, 2, 3] },
    { name: '回避组二', members: [4, 5] },
    { name: '回避组三', members: [6, 7, 8, 9] }
  ];

  function defaultConfig() {
    return JSON.parse(JSON.stringify({ judges: DEFAULT_JUDGES, groups: DEFAULT_GROUPS }));
  }

  function validateConfig(cfg) {
    if (!cfg || !Array.isArray(cfg.judges) || cfg.judges.length !== JUDGE_COUNT) {
      return { ok: false, message: '评委必须恰好 12 名' };
    }
    for (var i = 0; i < JUDGE_COUNT; i++) {
      var j = cfg.judges[i];
      if (!j || typeof j.name !== 'string' || !j.name.trim()) {
        return { ok: false, message: '第 ' + (i + 1) + ' 名评委姓名为空' };
      }
    }
    if (!Array.isArray(cfg.groups) || cfg.groups.length !== 3) {
      return { ok: false, message: '回避关系必须恰好三组' };
    }
    for (var g = 0; g < 3; g++) {
      var grp = cfg.groups[g];
      if (!grp || !Array.isArray(grp.members)) return { ok: false, message: '回避组 ' + (g + 1) + ' 数据异常' };
      for (var k = 0; k < grp.members.length; k++) {
        var m = grp.members[k];
        if (!Number.isInteger(m) || m < 0 || m >= JUDGE_COUNT) {
          return { ok: false, message: '回避组 ' + (g + 1) + ' 含非法成员序号' };
        }
      }
    }
    var pairs = listPairs(buildForbidden(cfg.groups));
    if (pairs.allowed.length === 0) {
      return { ok: false, message: '当前回避设置下不存在任何允许组合，无法抽席' };
    }
    return { ok: true, message: '' };
  }

  function pairKey(i, j) {
    return i * JUDGE_COUNT + j;
  }

  function buildForbidden(groups) {
    var forbidden = new Uint8Array(PAIR_CELLS);
    for (var g = 0; g < groups.length; g++) {
      var members = groups[g].members;
      for (var a = 0; a < members.length; a++) {
        for (var b = a + 1; b < members.length; b++) {
          var i = Math.min(members[a], members[b]);
          var j = Math.max(members[a], members[b]);
          if (i !== j) forbidden[pairKey(i, j)] = 1;
        }
      }
    }
    return forbidden;
  }

  function listPairs(forbidden) {
    var allowed = [];
    var blocked = [];
    for (var i = 0; i < JUDGE_COUNT; i++) {
      for (var j = i + 1; j < JUDGE_COUNT; j++) {
        if (forbidden[pairKey(i, j)]) blocked.push([i, j]);
        else allowed.push([i, j]);
      }
    }
    return { allowed: allowed, blocked: blocked };
  }

  function drawPair(rng, allowed) {
    return allowed[Math.floor(rng() * allowed.length)];
  }

  function drawForCase(caseId, allowed) {
    return drawPair(rngFor('case:' + caseId), allowed);
  }

  function runBatch(caseIds, allowed) {
    var counts = new Uint32Array(PAIR_CELLS);
    var pairs = new Uint16Array(caseIds.length);
    for (var k = 0; k < caseIds.length; k++) {
      var p = drawForCase(caseIds[k], allowed);
      var key = pairKey(p[0], p[1]);
      pairs[k] = key;
      counts[key]++;
    }
    return { pairs: pairs, counts: counts };
  }

  function runReplay(seed, from, to, allowed) {
    var counts = new Uint32Array(PAIR_CELLS);
    for (var r = from; r < to; r++) {
      var p = drawPair(rngFor(seed + ':' + r), allowed);
      counts[pairKey(p[0], p[1])]++;
    }
    return counts;
  }

  function judgeTotals(counts) {
    var totals = new Uint32Array(JUDGE_COUNT);
    for (var i = 0; i < JUDGE_COUNT; i++) {
      for (var j = i + 1; j < JUDGE_COUNT; j++) {
        var c = counts[pairKey(i, j)];
        totals[i] += c;
        totals[j] += c;
      }
    }
    return totals;
  }

  function partnerCounts(forbidden) {
    var partners = new Uint32Array(JUDGE_COUNT);
    for (var i = 0; i < JUDGE_COUNT; i++) {
      for (var j = 0; j < JUDGE_COUNT; j++) {
        if (i === j) continue;
        var a = Math.min(i, j);
        var b = Math.max(i, j);
        if (!forbidden[pairKey(a, b)]) partners[i]++;
      }
    }
    return partners;
  }

  function avoidList(groups) {
    var out = [];
    for (var i = 0; i < JUDGE_COUNT; i++) out.push([]);
    for (var g = 0; g < groups.length; g++) {
      var members = groups[g].members;
      for (var a = 0; a < members.length; a++) {
        for (var b = 0; b < members.length; b++) {
          if (a === b) continue;
          if (out[members[a]].indexOf(members[b]) === -1) out[members[a]].push(members[b]);
        }
      }
    }
    return out;
  }

  function assess(counts, total, forbidden) {
    var pairs = listPairs(forbidden);
    var refPct = 100 / pairs.allowed.length;
    var maxDev = 0;
    var worstKey = -1;
    var forbiddenSeated = 0;
    var bands = [0, 0, 0, 0]; // |Δ|≤0.1 / ≤0.2 / ≤0.3 / >0.3 个百分点
    for (var k = 0; k < pairs.allowed.length; k++) {
      var p = pairs.allowed[k];
      var dev = Math.abs((counts[pairKey(p[0], p[1])] / total) * 100 - refPct);
      if (dev <= 0.1) bands[0]++;
      else if (dev <= 0.2) bands[1]++;
      else if (dev <= TOLERANCE_PP) bands[2]++;
      else bands[3]++;
      if (dev > maxDev) {
        maxDev = dev;
        worstKey = pairKey(p[0], p[1]);
      }
    }
    for (var q = 0; q < pairs.blocked.length; q++) {
      forbiddenSeated += counts[pairKey(pairs.blocked[q][0], pairs.blocked[q][1])];
    }
    return {
      refPct: refPct,
      maxDev: maxDev,
      worstKey: worstKey,
      forbiddenSeated: forbiddenSeated,
      bands: bands,
      allowedCount: pairs.allowed.length,
      blockedCount: pairs.blocked.length,
      pass: forbiddenSeated === 0 && maxDev <= TOLERANCE_PP
    };
  }

  function sameSurname(judges, idx) {
    var out = [];
    var surname = judges[idx].name.trim().charAt(0);
    for (var i = 0; i < judges.length; i++) {
      if (i !== idx && judges[i].name.trim().charAt(0) === surname) out.push(i);
    }
    return out;
  }

  /* ---------- 异议材料转交 ---------- */

  var FWD_REPLAY_ROUNDS = 10000;  // 回放一万次匿名转交
  var FWD_TOLERANCE_PP = 1.0;     // 同等资格者收件率距封存参照须小于 1 个百分点
  var APPROVED_LIST_COUNT = 30;   // 已批准的收件清单份数
  var OPERATOR_COUNT = 4;         // 交错操作的申诉专员人数
  var INTERLEAVE_OPS = 20000;     // 交错操作总次数
  var VIEW_P95_LIMIT_MS = 85;     // 确认正确收件视图 P95 上限（四核）

  // 案卷回避关系：recusals[案号] = [评委序号…]（当前有效）
  function eligibleJudges(recusals, caseId) {
    var recused = recusals[caseId] || [];
    var out = [];
    for (var k = 0; k < JUDGE_COUNT; k++) {
      if (recused.indexOf(k) === -1) out.push(k);
    }
    return out;
  }

  // 封存参照：回避关系确定后封存的各评委收件率（%），回避者为 0，其余均分
  function sealedReference(recusals, caseId) {
    var eligible = eligibleJudges(recusals, caseId);
    var ref = new Float64Array(JUDGE_COUNT);
    if (eligible.length) {
      var pct = 100 / eligible.length;
      for (var i = 0; i < eligible.length; i++) ref[eligible[i]] = pct;
    }
    return ref;
  }

  function drawRecipient(seedText, eligible) {
    return eligible[Math.floor(rngFor(seedText)() * eligible.length)];
  }

  function runForwardReplay(seed, rounds, eligible) {
    var counts = new Uint32Array(JUDGE_COUNT);
    for (var r = 0; r < rounds; r++) counts[drawRecipient(seed + ':' + r, eligible)]++;
    return counts;
  }

  function assessForward(counts, rounds, recusals, caseId) {
    var ref = sealedReference(recusals, caseId);
    var maxDev = 0;
    var recusedReceived = 0;
    for (var k = 0; k < JUDGE_COUNT; k++) {
      if (ref[k] === 0) {
        recusedReceived += counts[k];
      } else {
        var dev = Math.abs((counts[k] / rounds) * 100 - ref[k]);
        if (dev > maxDev) maxDev = dev;
      }
    }
    return {
      ref: ref,
      maxDev: maxDev,
      recusedReceived: recusedReceived,
      pass: recusedReceived === 0 && maxDev < FWD_TOLERANCE_PP
    };
  }

  // 席号调换：perm[新席号] = 原席号，回避表随之改写
  function permuteRecusals(recusals, perm) {
    var inv = new Array(JUDGE_COUNT);
    for (var s = 0; s < JUDGE_COUNT; s++) inv[perm[s]] = s;
    var out = {};
    for (var caseId in recusals) {
      if (Object.prototype.hasOwnProperty.call(recusals, caseId)) {
        out[caseId] = recusals[caseId].map(function (j) { return inv[j]; });
      }
    }
    return out;
  }

  function fnv1a(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return ('0000000' + (h >>> 0).toString(16)).slice(-8);
  }

  function createDesk() {
    var inbox = [];
    for (var k = 0; k < JUDGE_COUNT; k++) inbox.push([]);
    return { recusals: {}, recusalLog: [], docs: [], ledger: [], inbox: inbox, seq: 0, tick: 0 };
  }

  function deskTick(desk) { return ++desk.tick; }

  function addRecusal(desk, caseId, judge) {
    var list = desk.recusals[caseId] || (desk.recusals[caseId] = []);
    if (list.indexOf(judge) !== -1) return false;
    list.push(judge);
    list.sort(function (a, b) { return a - b; });
    desk.recusalLog.push({ tick: deskTick(desk), caseId: caseId, judge: judge, action: 'add' });
    return true;
  }

  function liftRecusal(desk, caseId, judge) {
    var list = desk.recusals[caseId];
    if (!list) return false;
    var at = list.indexOf(judge);
    if (at === -1) return false;
    list.splice(at, 1);
    if (!list.length) delete desk.recusals[caseId];
    desk.recusalLog.push({ tick: deskTick(desk), caseId: caseId, judge: judge, action: 'lift' });
    return true;
  }

  var WITNESS_SURNAMES = '赵钱孙李周吴郑王冯陈蒋沈韩杨';
  var WITNESS_GIVENS = ['岚', '彬', '蔚', '珂', '昀', '澄', '屹', '澜', '铮', '荞', '劭', '芃'];
  var ATTACH_KINDS = ['书证', '照片', '勘验笔录', '转账凭证'];

  // 每卷三份第三方证词，由案号确定性生成，界面与校验共用
  function caseFileItems(caseId) {
    var out = [];
    for (var n = 1; n <= 3; n++) {
      var id = 'CF|' + caseId + '|' + n;
      var rng = rngFor('item:' + id);
      var secs = 30 + Math.floor(rng() * 570);
      var atts = [];
      var attCount = 1 + Math.floor(rng() * 3);
      for (var a = 0; a < attCount; a++) {
        atts.push(ATTACH_KINDS[Math.floor(rng() * ATTACH_KINDS.length)] + '-' + (1000 + Math.floor(rng() * 9000)));
      }
      out.push({
        id: id,
        caseId: caseId,
        origin: 'caseFile',
        voice: '录音' + ('00' + n).slice(-2) + '·时长' + secs + '秒',
        signature: '证人 ' + WITNESS_SURNAMES.charAt(Math.floor(rng() * WITNESS_SURNAMES.length)) + WITNESS_GIVENS[Math.floor(rng() * WITNESS_GIVENS.length)],
        attachments: atts
      });
    }
    return out;
  }

  // 评委收件箱入口：该评委与本案有回避关系时入口关闭
  function inboxItems(desk, caseId, judge) {
    if (eligibleJudges(desk.recusals, caseId).indexOf(judge) === -1) return [];
    var out = [];
    var box = desk.inbox[judge] || [];
    for (var i = 0; i < box.length; i++) {
      var doc = desk.docs[box[i]];
      if (!doc) continue;
      for (var v = 0; v < doc.views.length; v++) {
        out.push({
          id: 'IB|' + doc.id + '|' + v,
          caseId: caseId,
          origin: 'inbox',
          originJudge: judge,
          originDoc: doc.id,
          voice: doc.views[v].voice,
          signature: doc.views[v].signature,
          attachments: doc.views[v].attachments.slice()
        });
      }
    }
    return out;
  }

  function docCanonical(doc) {
    return [doc.id, doc.caseId, doc.operator, doc.recipients.join(','), doc.recusalSnapshot.join(','), JSON.stringify(doc.views)].join('|');
  }

  function docHash(doc) { return fnv1a(docCanonical(doc)); }

  function signForward(desk, operator, caseId, items, recipients) {
    if (!items || !items.length) return { ok: false, message: '未选择第三方证词' };
    if (!recipients || !recipients.length) return { ok: false, message: '未选择转交人选' };
    var eligible = eligibleJudges(desk.recusals, caseId);
    var uniq = [];
    for (var i = 0; i < recipients.length; i++) {
      var r = recipients[i];
      if (!Number.isInteger(r) || r < 0 || r >= JUDGE_COUNT) return { ok: false, message: '收件人序号非法' };
      if (eligible.indexOf(r) === -1) return { ok: false, message: '评委 J' + ('0' + (r + 1)).slice(-2) + ' 与本案存在回避关系，不得列入' };
      if (uniq.indexOf(r) === -1) uniq.push(r);
    }
    uniq.sort(function (a, b) { return a - b; });
    var views = [];
    for (var m = 0; m < items.length; m++) {
      views.push({ voice: items[m].voice, signature: items[m].signature, attachments: items[m].attachments.slice() });
    }
    var doc = {
      id: desk.seq++,
      tick: deskTick(desk),
      caseId: caseId,
      operator: operator,
      recipients: uniq,
      views: views,
      recusalSnapshot: (desk.recusals[caseId] || []).slice(),
      itemRefs: items.map(function (it) { return it.id; })
    };
    doc.hash = docHash(doc);
    desk.docs[doc.id] = doc;
    var prev = desk.ledger.length ? desk.ledger[desk.ledger.length - 1].chain : 'GENESIS';
    desk.ledger.push({ docId: doc.id, hash: doc.hash, chain: fnv1a(prev + '|' + doc.hash) });
    for (var q = 0; q < uniq.length; q++) desk.inbox[uniq[q]].push(doc.id);
    return { ok: true, doc: doc };
  }

  // 核回原样：以台账封存指纹为准，回避关系后续变动不影响已签件
  function verifyDoc(desk, docId) {
    var doc = desk.docs[docId];
    var entry = desk.ledger[docId];
    if (!doc || !entry) return { ok: false, message: '签件不存在' };
    if (entry.hash !== docHash(doc)) return { ok: false, message: '内容与签发时不一致' };
    return { ok: true, message: '核回原样一致' };
  }

  function verifyLedger(desk) {
    var prev = 'GENESIS';
    for (var i = 0; i < desk.ledger.length; i++) {
      var e = desk.ledger[i];
      if (e.docId !== i) return { ok: false, message: '台账序号断裂于#' + i };
      if (e.hash !== docHash(desk.docs[i])) return { ok: false, message: '签件#' + i + '内容指纹不符' };
      var chain = fnv1a(prev + '|' + e.hash);
      if (chain !== e.chain) return { ok: false, message: '台账链断裂于#' + i };
      prev = chain;
    }
    return { ok: true, message: '' };
  }

  function correctInbox(desk, judge) {
    var out = [];
    for (var d = 0; d < desk.docs.length; d++) {
      if (desk.docs[d] && desk.docs[d].recipients.indexOf(judge) !== -1) out.push(d);
    }
    return out;
  }

  function confirmInboxView(desk, judge) {
    var expect = correctInbox(desk, judge);
    var actual = desk.inbox[judge] || [];
    if (expect.length !== actual.length) {
      return { ok: false, judge: judge, message: '收件数量不符：应为 ' + expect.length + '，实为 ' + actual.length, docs: [] };
    }
    var docs = [];
    for (var i = 0; i < actual.length; i++) {
      if (actual[i] !== expect[i]) return { ok: false, judge: judge, message: '收件序列不符#' + i, docs: [] };
      var doc = desk.docs[actual[i]];
      if (!verifyDoc(desk, actual[i]).ok) return { ok: false, judge: judge, message: '签件#' + actual[i] + ' 核回失败', docs: [] };
      docs.push({ docId: doc.id, caseId: doc.caseId, operator: doc.operator, views: doc.views, hash: doc.hash });
    }
    return { ok: true, judge: judge, docs: docs, message: '' };
  }

  // 30 份已批准的收件清单：案号、批准时回避状态、收件人与证词三项均确定性封存
  function approvedLists() {
    var lists = [];
    for (var i = 1; i <= APPROVED_LIST_COUNT; i++) {
      var caseId = '案(2026)异议第' + ('00' + i).slice(-3) + '号';
      var rng = rngFor('approved:' + i);
      var recused = [];
      var recusedCount = Math.floor(rng() * 3);
      while (recused.length < recusedCount) {
        var j = Math.floor(rng() * JUDGE_COUNT);
        if (recused.indexOf(j) === -1) recused.push(j);
      }
      recused.sort(function (a, b) { return a - b; });
      var recusals = {};
      if (recused.length) recusals[caseId] = recused;
      var pool = eligibleJudges(recusals, caseId);
      var recipients = [];
      var rCount = 2 + Math.floor(rng() * 3);
      while (recipients.length < rCount) recipients.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]);
      recipients.sort(function (a, b) { return a - b; });
      var cf = caseFileItems(caseId);
      var items = cf.slice(0, 1 + Math.floor(rng() * 2)).map(function (it) {
        return { id: it.id, caseId: caseId, origin: 'caseFile', voice: it.voice, signature: it.signature, attachments: it.attachments.slice() };
      });
      lists.push({ no: i, caseId: caseId, recusals: recused, recipients: recipients, items: items });
    }
    return lists;
  }

  function nowMs() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  // 四人交错操作仿真：新增/解除回避、签发、确认收件视图，统计确认延迟
  function simulateInterleaved(seedText, ops) {
    var desk = createDesk();
    var rng = rngFor(seedText);
    var casePool = [];
    for (var c = 1; c <= 40; c++) casePool.push('案(2026)交错第' + ('00' + c).slice(-3) + '号');
    var latencies = [];
    var errors = [];
    var signed = 0, added = 0, lifted = 0, confirmed = 0;
    for (var t = 0; t < ops; t++) {
      var operator = t % OPERATOR_COUNT;
      var caseId = casePool[Math.floor(rng() * casePool.length)];
      var roll = rng();
      if (roll < 0.10) {
        if (addRecusal(desk, caseId, Math.floor(rng() * JUDGE_COUNT))) added++;
      } else if (roll < 0.20) {
        var list = desk.recusals[caseId];
        if (list && list.length && liftRecusal(desk, caseId, list[Math.floor(rng() * list.length)])) lifted++;
      } else if (roll < 0.40) {
        var eligible = eligibleJudges(desk.recusals, caseId);
        if (eligible.length) {
          var pool = eligible.slice();
          var n = 1 + Math.floor(rng() * Math.min(3, pool.length));
          var recips = [];
          while (recips.length < n) recips.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]);
          var cf = caseFileItems(caseId);
          var res = signForward(desk, '专员' + (operator + 1), caseId, [cf[Math.floor(rng() * cf.length)]], recips);
          if (res.ok) signed++;
          else errors.push('签发失败：' + res.message);
        }
      } else {
        var judge = Math.floor(rng() * JUDGE_COUNT);
        var t0 = nowMs();
        var view = confirmInboxView(desk, judge);
        latencies.push(nowMs() - t0);
        confirmed++;
        if (!view.ok) errors.push('评委 J' + ('0' + (judge + 1)).slice(-2) + ' ' + view.message);
      }
    }
    latencies.sort(function (a, b) { return a - b; });
    var p95 = latencies.length ? latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)] : 0;
    var verifyBad = 0;
    for (var d = 0; d < desk.docs.length; d++) if (!verifyDoc(desk, d).ok) verifyBad++;
    return {
      desk: desk, ops: ops, signed: signed, added: added, lifted: lifted, confirmed: confirmed,
      latencies: latencies, p95: p95, errors: errors, verifyBad: verifyBad
    };
  }

  // 把核心函数序列化进 Web Worker，单文件部署（file://）也能用
  function workerSource() {
    return [
      '"use strict";',
      'var JUDGE_COUNT = 12, PAIR_CELLS = 144;',
      'var xmur3 = ' + xmur3.toString() + ';',
      'var mulberry32 = ' + mulberry32.toString() + ';',
      'var rngFor = ' + rngFor.toString() + ';',
      'var pairKey = ' + pairKey.toString() + ';',
      'var buildForbidden = ' + buildForbidden.toString() + ';',
      'var listPairs = ' + listPairs.toString() + ';',
      'var drawPair = ' + drawPair.toString() + ';',
      'var drawForCase = ' + drawForCase.toString() + ';',
      'var runBatch = ' + runBatch.toString() + ';',
      'var runReplay = ' + runReplay.toString() + ';',
      'self.onmessage = function (e) {',
      '  var m = e.data;',
      '  var allowed = listPairs(buildForbidden(m.groups)).allowed;',
      '  if (m.type === "batch") {',
      '    var out = runBatch(m.caseIds, allowed);',
      '    self.postMessage({ type: "batch", pairs: out.pairs, counts: out.counts });',
      '  } else if (m.type === "replay") {',
      '    var counts = runReplay(m.seed, m.from, m.to, allowed);',
      '    self.postMessage({ type: "replay", counts: counts });',
      '  }',
      '};'
    ].join('\n');
  }

  var api = {
    JUDGE_COUNT: JUDGE_COUNT,
    PAIR_CELLS: PAIR_CELLS,
    REPLAY_ROUNDS: REPLAY_ROUNDS,
    TOLERANCE_PP: TOLERANCE_PP,
    BATCH_LIMIT_MS: BATCH_LIMIT_MS,
    WORKER_COUNT: WORKER_COUNT,
    DEFAULT_JUDGES: DEFAULT_JUDGES,
    DEFAULT_GROUPS: DEFAULT_GROUPS,
    defaultConfig: defaultConfig,
    validateConfig: validateConfig,
    pairKey: pairKey,
    buildForbidden: buildForbidden,
    listPairs: listPairs,
    drawPair: drawPair,
    drawForCase: drawForCase,
    runBatch: runBatch,
    runReplay: runReplay,
    judgeTotals: judgeTotals,
    partnerCounts: partnerCounts,
    avoidList: avoidList,
    assess: assess,
    sameSurname: sameSurname,
    rngFor: rngFor,
    workerSource: workerSource,
    FWD_REPLAY_ROUNDS: FWD_REPLAY_ROUNDS,
    FWD_TOLERANCE_PP: FWD_TOLERANCE_PP,
    APPROVED_LIST_COUNT: APPROVED_LIST_COUNT,
    OPERATOR_COUNT: OPERATOR_COUNT,
    INTERLEAVE_OPS: INTERLEAVE_OPS,
    VIEW_P95_LIMIT_MS: VIEW_P95_LIMIT_MS,
    eligibleJudges: eligibleJudges,
    sealedReference: sealedReference,
    drawRecipient: drawRecipient,
    runForwardReplay: runForwardReplay,
    assessForward: assessForward,
    permuteRecusals: permuteRecusals,
    fnv1a: fnv1a,
    createDesk: createDesk,
    addRecusal: addRecusal,
    liftRecusal: liftRecusal,
    caseFileItems: caseFileItems,
    inboxItems: inboxItems,
    docHash: docHash,
    signForward: signForward,
    verifyDoc: verifyDoc,
    verifyLedger: verifyLedger,
    correctInbox: correctInbox,
    confirmInboxView: confirmInboxView,
    approvedLists: approvedLists,
    simulateInterleaved: simulateInterleaved
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.BlindDraw = api;
})(typeof window !== 'undefined' ? window : globalThis);
