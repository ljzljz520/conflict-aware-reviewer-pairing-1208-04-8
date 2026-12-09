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
    workerSource: workerSource
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.BlindDraw = api;
})(typeof window !== 'undefined' ? window : globalThis);
