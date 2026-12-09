/* 双人盲审席位抽取 —— 界面逻辑 */
(function () {
  'use strict';
  var BD = window.BlindDraw;
  var LS_KEY = 'blinddraw.config.v1';

  var config = loadConfig();
  var lastRun = null;    // {sourceLabel, seedLabel, total, counts, judges, groups, elapsedMs, workers, limitMs}
  var batchResult = null; // {caseIds, pairs}
  var selectedJudge = 0;
  var draft = null;       // 设置页编辑草稿

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function loadConfig() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (raw) {
        var cfg = JSON.parse(raw);
        if (BD.validateConfig(cfg).ok) return cfg;
      }
    } catch (e) { /* 忽略损坏的本地配置 */ }
    return BD.defaultConfig();
  }

  function saveConfig() {
    localStorage.setItem(LS_KEY, JSON.stringify(config));
  }

  function judgeLabel(j) { return j.name + ' ' + j.id; }

  function pairName(judges, i, j) {
    return judges[i].name + '（' + judges[i].id + '） × ' + judges[j].name + '（' + judges[j].id + '）';
  }

  function updateFoot() {
    var pairs = BD.listPairs(BD.buildForbidden(config.groups));
    var ref = (100 / pairs.allowed.length).toFixed(4);
    document.getElementById('footRule').textContent =
      '校验标准：禁配组合（同组两两）' + pairs.blocked.length + ' 对，从不入席；' +
      '允许组合 ' + pairs.allowed.length + ' 对，公开样例参考占比 = 1/' + pairs.allowed.length + ' ≈ ' + ref + '%（均匀分布），' +
      '每对偏差 ≤ ±' + BD.TOLERANCE_PP + ' 个百分点；两个入口各回放 ' + BD.REPLAY_ROUNDS / 10000 + ' 万轮；' +
      '三核并行，整批限 ' + BD.BATCH_LIMIT_MS / 1000 + ' 秒；同一案号结果可复现。' +
      '异议转交：回避关系决定分件机会，回放一万次匿名转交，同等资格者收件率距封存参照 <1 个百分点；调换评审席号不产生偏向；' +
      '新增有效回避的组合收件数归零；四人交错二万次，确认正确收件视图 P95 <85 毫秒，已签旧件可核回原样。';
  }

  /* ---------- 三核并行 ---------- */

  var pool = null;
  function ensurePool() {
    if (pool) return pool;
    var url = URL.createObjectURL(new Blob([BD.workerSource()], { type: 'text/javascript' }));
    pool = [];
    for (var i = 0; i < BD.WORKER_COUNT; i++) pool.push(new Worker(url));
    return pool;
  }

  function runReplayParallel(seed, rounds, done) {
    var t0 = performance.now();
    var workers;
    try { workers = ensurePool(); } catch (e) { workers = null; }
    var counts = new Uint32Array(BD.PAIR_CELLS);
    var allowed = BD.listPairs(BD.buildForbidden(config.groups)).allowed;
    if (!workers) {
      counts.set(BD.runReplay(seed, 0, rounds, allowed));
      done({ counts: counts, elapsed: performance.now() - t0, workers: 1 });
      return;
    }
    var per = Math.ceil(rounds / workers.length);
    var finished = 0;
    var failed = false;
    workers.forEach(function (w, idx) {
      var from = idx * per;
      var to = Math.min(rounds, from + per);
      w.onerror = function () {
        if (failed) return;
        failed = true;
        counts.set(BD.runReplay(seed, 0, rounds, allowed));
        done({ counts: counts, elapsed: performance.now() - t0, workers: 1 });
      };
      w.onmessage = function (e) {
        if (failed) return;
        var c = e.data.counts;
        for (var k = 0; k < counts.length; k++) counts[k] += c[k];
        if (++finished === workers.length) {
          done({ counts: counts, elapsed: performance.now() - t0, workers: workers.length });
        }
      };
      w.postMessage({ type: 'replay', seed: seed, from: from, to: to, groups: config.groups });
    });
  }

  function runBatchParallel(caseIds, done) {
    var t0 = performance.now();
    var workers;
    try { workers = ensurePool(); } catch (e) { workers = null; }
    var counts = new Uint32Array(BD.PAIR_CELLS);
    var allowed = BD.listPairs(BD.buildForbidden(config.groups)).allowed;
    if (!workers) {
      var out = BD.runBatch(caseIds, allowed);
      done({ counts: out.counts, pairs: out.pairs, elapsed: performance.now() - t0, workers: 1 });
      return;
    }
    var per = Math.ceil(caseIds.length / workers.length);
    var pairsAll = new Uint16Array(caseIds.length);
    var finished = 0;
    var failed = false;
    workers.forEach(function (w, idx) {
      var from = idx * per;
      var slice = caseIds.slice(from, from + per);
      w.onerror = function () {
        if (failed) return;
        failed = true;
        var out = BD.runBatch(caseIds, allowed);
        done({ counts: out.counts, pairs: out.pairs, elapsed: performance.now() - t0, workers: 1 });
      };
      w.onmessage = function (e) {
        if (failed) return;
        pairsAll.set(e.data.pairs, from);
        var c = e.data.counts;
        for (var k = 0; k < counts.length; k++) counts[k] += c[k];
        if (++finished === workers.length) {
          done({ counts: counts, pairs: pairsAll, elapsed: performance.now() - t0, workers: workers.length });
        }
      };
      w.postMessage({ type: 'batch', caseIds: slice, groups: config.groups });
    });
  }

  /* ---------- 组合图与统计 ---------- */

  function devColor(dev) {
    var r = Math.min(dev / BD.TOLERANCE_PP, 1);
    return 'hsl(' + Math.round(120 * (1 - r)) + ', 70%, 40%)';
  }

  function statsHtml(run) {
    var forbidden = BD.buildForbidden(run.groups);
    var a = BD.assess(run.counts, run.total, forbidden);
    var judges = run.judges;
    var html = '';

    var stale = JSON.stringify({ j: run.judges, g: run.groups }) !== JSON.stringify({ j: config.judges, g: config.groups });
    if (stale) {
      html += '<div class="banner info">以下统计基于运行时的配置快照，与当前设置不一致；重新运行后可刷新。</div>';
    }

    var parts = [];
    parts.push('禁配组合入席 <b>' + a.forbiddenSeated + '</b> 次（须为 0）');
    parts.push('允许组合 ' + a.allowedCount + ' 对，最大偏差 <b>' + a.maxDev.toFixed(4) + '</b> 个百分点（容差 ±' + BD.TOLERANCE_PP + '）');
    if (run.limitMs) {
      parts.push('三核耗时 <b>' + run.elapsedMs.toFixed(0) + '</b> ms（限 ' + run.limitMs + ' ms）');
    }
    var timeOk = !run.limitMs || run.elapsedMs <= run.limitMs;
    var pass = a.pass && timeOk;
    html += '<div class="banner ' + (pass ? 'ok' : 'bad') + '"><b>' + (pass ? '校验通过' : '校验未通过') + '</b>：' + parts.join('；') + '。</div>';

    html += '<div class="kv">' +
      '<div class="cell"><div class="k">统计来源</div><div class="v">' + esc(run.sourceLabel) + '</div></div>' +
      '<div class="cell"><div class="k">总轮次</div><div class="v">' + run.total.toLocaleString() + '</div></div>' +
      '<div class="cell"><div class="k">并行核数</div><div class="v">' + run.workers + '</div></div>' +
      '<div class="cell"><div class="k">耗时</div><div class="v">' + run.elapsedMs.toFixed(0) + ' ms</div></div>' +
      '<div class="cell"><div class="k">参考占比（公开样例）</div><div class="v">1/' + a.allowedCount + ' ≈ ' + a.refPct.toFixed(4) + '%</div></div>' +
      '<div class="cell"><div class="k">种子</div><div class="v" style="font-size:12px;word-break:break-all">' + esc(run.seedLabel) + '</div></div>' +
      '</div>';

    html += '<div class="legend">' +
      '<span><span class="sw" style="background:hsl(120,70%,40%)"></span>偏差 ≈0</span>' +
      '<span><span class="sw" style="background:hsl(60,70%,40%)"></span>偏差 ≈0.15pp</span>' +
      '<span><span class="sw" style="background:hsl(0,70%,40%)"></span>偏差 ≥0.3pp</span>' +
      '<span><span class="sw" style="background:#374151"></span>禁配组合</span>' +
      '<span><span class="sw" style="background:#e5e7eb"></span>自身（无组合）</span>' +
      '</div>';
    html += '<div class="scroll"><canvas id="heatmap" class="heatmap"></canvas></div>';

    html += '<p class="muted">偏差分档（允许组合 ' + a.allowedCount + ' 对）：' +
      '|Δ|≤0.1pp <b>' + a.bands[0] + '</b> 对 · 0.1–0.2pp <b>' + a.bands[1] + '</b> 对 · 0.2–0.3pp <b>' + a.bands[2] + '</b> 对 · 超差 <b>' + a.bands[3] + '</b> 对</p>';

    html += pairTableHtml(run, forbidden, a);
    html += judgeTotalsHtml(run, forbidden);
    return html;
  }

  function pairTableHtml(run, forbidden, a) {
    var judges = run.judges;
    var pairs = BD.listPairs(forbidden);
    var rows = '';
    pairs.allowed.forEach(function (p) {
      var key = BD.pairKey(p[0], p[1]);
      var c = run.counts[key];
      var pct = (c / run.total) * 100;
      var dev = pct - a.refPct;
      var absDev = Math.abs(dev);
      var band = absDev <= 0.1 ? '① ≤0.1' : absDev <= 0.2 ? '② ≤0.2' : absDev <= BD.TOLERANCE_PP ? '③ ≤0.3' : '④ 超差';
      var ok = absDev <= BD.TOLERANCE_PP;
      rows += '<tr' + (key === a.worstKey ? ' class="worst-row"' : '') + '>' +
        '<td class="l">' + esc(pairName(judges, p[0], p[1])) + '</td>' +
        '<td>' + c.toLocaleString() + '</td>' +
        '<td>' + pct.toFixed(4) + '%</td>' +
        '<td>' + a.refPct.toFixed(4) + '%</td>' +
        '<td>' + (dev >= 0 ? '+' : '') + dev.toFixed(4) + '</td>' +
        '<td>' + band + '</td>' +
        '<td style="color:' + (ok ? 'var(--ok)' : 'var(--bad)') + '">' + (ok ? '✓' : '✗') + '</td></tr>';
    });
    pairs.blocked.forEach(function (p) {
      var c = run.counts[BD.pairKey(p[0], p[1])];
      rows += '<tr class="blocked-row">' +
        '<td class="l">' + esc(pairName(judges, p[0], p[1])) + ' <span class="tag">禁配</span></td>' +
        '<td>' + c.toLocaleString() + '</td><td>—</td><td>0%</td><td>—</td><td>禁配</td>' +
        '<td style="color:' + (c === 0 ? 'var(--ok)' : 'var(--bad)') + '">' + (c === 0 ? '✓ 未入席' : '✗ 入席') + '</td></tr>';
    });
    return '<h3>各对评委入选频次（' + pairs.allowed.length + ' 对允许 + ' + pairs.blocked.length + ' 对禁配）</h3>' +
      '<div class="scroll"><table class="grid"><thead><tr>' +
      '<th class="l">组合</th><th>入选次数</th><th>占比</th><th>参考占比</th><th>偏差(pp)</th><th>偏差档</th><th>判定</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function judgeTotalsHtml(run, forbidden) {
    var totals = BD.judgeTotals(run.counts);
    var partners = BD.partnerCounts(forbidden);
    var pairs = BD.listPairs(forbidden);
    var max = 0;
    for (var k = 0; k < BD.JUDGE_COUNT; k++) max = Math.max(max, totals[k]);
    var rows = '';
    for (var i = 0; i < BD.JUDGE_COUNT; i++) {
      var expPct = (partners[i] / pairs.allowed.length) * 100;
      var obsPct = (totals[i] / run.total) * 100;
      rows += '<div class="bar-row">' +
        '<span>' + esc(judgeLabel(run.judges[i])) + '</span>' +
        '<div class="bar-track"><div class="bar-fill" style="width:' + (max ? (totals[i] / max) * 100 : 0) + '%"></div></div>' +
        '<span>' + totals[i].toLocaleString() + ' 次</span></div>' +
        '<div class="bar-row" style="margin-top:-4px"><span></span>' +
        '<span class="muted" style="font-size:11.5px">实际 ' + obsPct.toFixed(2) + '% · 期望 ' + expPct.toFixed(2) + '%（可搭档 ' + partners[i] + ' 人）</span><span></span></div>';
    }
    return '<h3>评委个人入选频次</h3><div class="bars">' + rows + '</div>';
  }

  function drawHeatmap(canvas, run) {
    var judges = run.judges;
    var forbidden = BD.buildForbidden(run.groups);
    var a = BD.assess(run.counts, run.total, forbidden);
    var left = 100, top = 108, cell = 42;
    var W = left + cell * 12 + 4, H = top + cell * 12 + 4;
    var dpr = window.devicePixelRatio || 1;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    var ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.font = '12px sans-serif';
    ctx.fillStyle = '#374151';
    var k, label;
    for (k = 0; k < 12; k++) {
      label = judgeLabel(judges[k]);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, left - 8, top + k * cell + cell / 2);
      ctx.save();
      ctx.translate(left + k * cell + cell / 2, top - 8);
      ctx.rotate(-Math.PI / 3.4);
      ctx.textAlign = 'right';
      ctx.fillText(label, 0, 0);
      ctx.restore();
    }
    for (var i = 0; i < 12; i++) {
      for (var j = 0; j < 12; j++) {
        var x = left + j * cell, y = top + i * cell;
        if (i === j) {
          ctx.fillStyle = '#e5e7eb';
          ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);
        } else if (i > j) {
          ctx.fillStyle = '#f9fafb';
          ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);
        } else if (forbidden[BD.pairKey(i, j)]) {
          ctx.fillStyle = '#374151';
          ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);
          ctx.fillStyle = '#f9fafb';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.font = '13px sans-serif';
          ctx.fillText('✕', x + cell / 2, y + cell / 2);
        } else {
          var c = run.counts[BD.pairKey(i, j)];
          var dev = Math.abs((c / run.total) * 100 - a.refPct);
          ctx.fillStyle = devColor(dev);
          ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);
          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.font = '10.5px ui-monospace, monospace';
          ctx.fillText(String(c), x + cell / 2, y + cell / 2);
        }
      }
    }

    var tip = document.getElementById('tip');
    canvas.onmousemove = function (ev) {
      var rect = canvas.getBoundingClientRect();
      var cj = Math.floor((ev.clientX - rect.left - left) / cell);
      var ci = Math.floor((ev.clientY - rect.top - top) / cell);
      if (ci < 0 || cj < 0 || ci >= 12 || cj >= 12 || ci >= cj) {
        tip.hidden = true;
        return;
      }
      var key = BD.pairKey(ci, cj);
      var cnt = run.counts[key];
      var txt;
      if (forbidden[key]) {
        txt = '<b>' + esc(pairName(judges, ci, cj)) + '</b><br>禁配组合 · 入席 ' + cnt + ' 次（须为 0）';
      } else {
        var pct = (cnt / run.total) * 100;
        var dev = pct - a.refPct;
        txt = '<b>' + esc(pairName(judges, ci, cj)) + '</b><br>入席 ' + cnt.toLocaleString() + ' 次 · 占比 ' + pct.toFixed(4) + '%' +
          '<br>参考 ' + a.refPct.toFixed(4) + '% · 偏差 ' + (dev >= 0 ? '+' : '') + dev.toFixed(4) + 'pp';
      }
      tip.innerHTML = txt;
      tip.hidden = false;
      tip.style.left = Math.min(ev.clientX + 14, window.innerWidth - 310) + 'px';
      tip.style.top = (ev.clientY + 14) + 'px';
    };
    canvas.onmouseleave = function () { tip.hidden = true; };
  }

  function mountStats() {
    var host = document.getElementById('statsMount');
    if (!host) return;
    if (!lastRun) {
      host.innerHTML = '<p class="muted">尚未运行。抽取或回放后，此处显示组合图与各对评委入选频次。</p>';
      return;
    }
    host.innerHTML = '<h3>组合图（' + esc(lastRun.sourceLabel) + '）</h3>' + statsHtml(lastRun);
    drawHeatmap(document.getElementById('heatmap'), lastRun);
  }

  /* ---------- 单案页 ---------- */

  function renderSingle() {
    var view = document.getElementById('view');
    view.innerHTML =
      '<h2>单案抽取</h2>' +
      '<p class="muted">按案号确定性抽取两名评委：同一案号任何时候结果一致，可复核、可回放。</p>' +
      '<div class="panel"><div class="row">' +
      '<label>案号 <input type="text" id="caseId" class="case-id" value="(2026)京01民初0001号"></label>' +
      '<button id="btnDraw">抽取两人</button>' +
      '<button id="btnReplay" class="ghost">回放 6 万轮</button>' +
      '<span id="singleStatus" class="muted"></span>' +
      '</div></div>' +
      '<div id="drawResult"></div>' +
      '<div id="statsMount"></div>';

    document.getElementById('btnDraw').onclick = function () {
      var caseId = document.getElementById('caseId').value.trim() || '(2026)京01民初0001号';
      var allowed = BD.listPairs(BD.buildForbidden(config.groups)).allowed;
      var p = BD.drawForCase(caseId, allowed);
      var cards = '';
      [p[0], p[1]].forEach(function (k) {
        var j = config.judges[k];
        var same = BD.sameSurname(config.judges, k);
        cards += '<div class="judge-card" data-j="' + k + '" role="button" tabindex="0">' +
          '<div class="nm">' + esc(j.name) + (same.length ? '<span class="tag">同姓 ' + esc(config.judges[same[0]].name) + '</span>' : '') + '</div>' +
          '<div class="id">编号 ' + esc(j.id) + ' · 点击查看记录</div></div>';
      });
      document.getElementById('drawResult').innerHTML =
        '<h3>抽取结果 · ' + esc(caseId) + '</h3><div class="cards">' + cards + '</div>';
      Array.prototype.forEach.call(document.querySelectorAll('#drawResult .judge-card'), function (el) {
        el.onclick = function () { location.hash = '#/judges/' + el.getAttribute('data-j'); };
      });
    };

    document.getElementById('btnReplay').onclick = function () {
      var caseId = document.getElementById('caseId').value.trim() || '(2026)京01民初0001号';
      var btn = this;
      var status = document.getElementById('singleStatus');
      btn.disabled = true;
      status.textContent = '回放中…';
      var seed = 'replay:single:' + caseId;
      runReplayParallel(seed, BD.REPLAY_ROUNDS, function (res) {
        lastRun = {
          sourceLabel: '单案回放 · ' + caseId,
          seedLabel: seed,
          total: BD.REPLAY_ROUNDS,
          counts: res.counts,
          judges: JSON.parse(JSON.stringify(config.judges)),
          groups: JSON.parse(JSON.stringify(config.groups)),
          elapsedMs: res.elapsed,
          workers: res.workers,
          limitMs: 0
        };
        btn.disabled = false;
        status.textContent = '';
        mountStats();
      });
    };

    mountStats();
  }

  /* ---------- 整批页 ---------- */

  function renderBatch() {
    var view = document.getElementById('view');
    view.innerHTML =
      '<h2>整批抽取</h2>' +
      '<p class="muted">三核并行处理全部案卷，每卷抽两人；限 3 秒。同一案号在单案页可复现同一结果。</p>' +
      '<div class="panel"><div class="row">' +
      '<label>案卷数 <input type="number" id="caseCount" class="num" value="60000" min="1" max="2000000"></label>' +
      '<button id="btnGen" class="ghost">生成案卷清单</button>' +
      '<span class="muted">或在下方直接粘贴案号（每行一个）</span>' +
      '</div>' +
      '<div style="margin-top:10px"><textarea id="caseList" rows="7" placeholder="案(2026)盲审第000001号&#10;案(2026)盲审第000002号&#10;…"></textarea></div>' +
      '<div class="row" style="margin-top:10px">' +
      '<button id="btnRunBatch">三核整批抽取</button>' +
      '<button id="btnReplayBatch" class="ghost">回放 6 万轮</button>' +
      '<button id="btnCsv" class="ghost" disabled>下载结果 CSV</button>' +
      '<span id="batchStatus" class="muted"></span>' +
      '</div></div>' +
      '<div id="batchSummary"></div>' +
      '<div id="statsMount"></div>';

    document.getElementById('btnGen').onclick = function () {
      var n = Math.max(1, Math.min(2000000, parseInt(document.getElementById('caseCount').value, 10) || 0));
      var lines = new Array(n);
      for (var i = 1; i <= n; i++) lines[i - 1] = '案(2026)盲审第' + ('000000' + i).slice(-6) + '号';
      document.getElementById('caseList').value = lines.join('\n');
      document.getElementById('batchStatus').textContent = '已生成 ' + n.toLocaleString() + ' 个案卷';
    };

    document.getElementById('btnRunBatch').onclick = function () {
      var caseIds = document.getElementById('caseList').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
      var status = document.getElementById('batchStatus');
      if (!caseIds.length) {
        status.textContent = '请先生成或粘贴案卷清单';
        return;
      }
      var btn = this;
      btn.disabled = true;
      status.textContent = '三核运行中…';
      runBatchParallel(caseIds, function (res) {
        batchResult = { caseIds: caseIds, pairs: res.pairs };
        lastRun = {
          sourceLabel: '整批抽取 · ' + caseIds.length.toLocaleString() + ' 卷',
          seedLabel: 'case:<案号>（逐卷确定性）',
          total: caseIds.length,
          counts: res.counts,
          judges: JSON.parse(JSON.stringify(config.judges)),
          groups: JSON.parse(JSON.stringify(config.groups)),
          elapsedMs: res.elapsed,
          workers: res.workers,
          limitMs: BD.BATCH_LIMIT_MS
        };
        btn.disabled = false;
        status.textContent = '';
        renderBatchSummary();
        mountStats();
        document.getElementById('btnCsv').disabled = false;
      });
    };

    document.getElementById('btnReplayBatch').onclick = function () {
      var btn = this;
      var status = document.getElementById('batchStatus');
      btn.disabled = true;
      status.textContent = '回放中…';
      runReplayParallel('replay:batch', BD.REPLAY_ROUNDS, function (res) {
        lastRun = {
          sourceLabel: '整批入口回放',
          seedLabel: 'replay:batch',
          total: BD.REPLAY_ROUNDS,
          counts: res.counts,
          judges: JSON.parse(JSON.stringify(config.judges)),
          groups: JSON.parse(JSON.stringify(config.groups)),
          elapsedMs: res.elapsed,
          workers: res.workers,
          limitMs: 0
        };
        btn.disabled = false;
        status.textContent = '';
        document.getElementById('batchSummary').innerHTML = '';
        mountStats();
      });
    };

    document.getElementById('btnCsv').onclick = function () {
      if (!batchResult) return;
      var judges = lastRun.judges;
      var lines = ['案号,评委一,评委二'];
      for (var k = 0; k < batchResult.caseIds.length; k++) {
        var key = batchResult.pairs[k];
        var i = Math.floor(key / BD.JUDGE_COUNT);
        var j = key % BD.JUDGE_COUNT;
        lines.push(csvCell(batchResult.caseIds[k]) + ',' + csvCell(judgeLabel(judges[i])) + ',' + csvCell(judgeLabel(judges[j])));
      }
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['﻿' + lines.join('\n')], { type: 'text/csv;charset=utf-8' }));
      a.download = '整批抽取结果.csv';
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    };

    mountStats();
  }

  function csvCell(s) {
    s = String(s);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function renderBatchSummary() {
    if (!batchResult || !lastRun) return;
    var judges = lastRun.judges;
    var rows = '';
    var n = Math.min(300, batchResult.caseIds.length);
    for (var k = 0; k < n; k++) {
      var key = batchResult.pairs[k];
      var i = Math.floor(key / BD.JUDGE_COUNT);
      var j = key % BD.JUDGE_COUNT;
      rows += '<tr><td class="l">' + esc(batchResult.caseIds[k]) + '</td>' +
        '<td class="l">' + esc(judgeLabel(judges[i])) + '</td>' +
        '<td class="l">' + esc(judgeLabel(judges[j])) + '</td></tr>';
    }
    document.getElementById('batchSummary').innerHTML =
      '<h3>抽取明细（前 ' + n + ' 卷' + (batchResult.caseIds.length > n ? '，共 ' + batchResult.caseIds.length.toLocaleString() + ' 卷，完整结果请下载 CSV' : '') + '）</h3>' +
      '<div class="scroll"><table class="grid"><thead><tr><th class="l">案号</th><th class="l">评委一</th><th class="l">评委二</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>';
  }

  /* ---------- 评委与回避设置页 ---------- */

  function renderJudges(arg) {
    if (arg !== undefined && arg !== '') selectedJudge = Math.max(0, Math.min(11, parseInt(arg, 10) || 0));
    draft = JSON.parse(JSON.stringify(config));
    var view = document.getElementById('view');
    var judgeRows = '';
    draft.judges.forEach(function (j, k) {
      var same = BD.sameSurname(draft.judges, k);
      judgeRows += '<div class="row" style="margin-bottom:6px">' +
        '<span class="muted" style="width:44px">' + esc(j.id) + '</span>' +
        '<input type="text" class="judge-name" data-k="' + k + '" value="' + esc(j.name) + '" maxlength="12">' +
        (same.length ? '<span class="tag">与 ' + esc(draft.judges[same[0]].name) + '（' + esc(draft.judges[same[0]].id) + '）同姓</span>' : '') +
        '</div>';
    });
    var groupBoxes = '';
    draft.groups.forEach(function (g, gi) {
      var chips = '';
      draft.judges.forEach(function (j, k) {
        chips += '<button type="button" class="chip' + (g.members.indexOf(k) !== -1 ? ' in-group' : '') + '" data-g="' + gi + '" data-k="' + k + '">' + esc(judgeLabel(j)) + '</button>';
      });
      groupBoxes += '<div class="group-box"><div class="grow">' +
        '<b>回避组 ' + (gi + 1) + '</b>' +
        '<input type="text" class="group-name" data-g="' + gi + '" value="' + esc(g.name) + '" maxlength="16">' +
        '<span class="muted">同组内两两禁配，点击评委加入/移出</span>' +
        '</div><div class="chips">' + chips + '</div></div>';
    });

    view.innerHTML =
      '<h2>评委与回避设置</h2>' +
      '<div class="panel"><h3>12 名评委（编号固定，姓名可改）</h3>' + judgeRows + '</div>' +
      '<div class="panel"><h3>三组回避关系</h3>' + groupBoxes +
      '<div class="row"><button id="btnSaveCfg">保存设置</button>' +
      '<button id="btnResetCfg" class="ghost">恢复默认</button>' +
      '<span id="cfgMsg"></span></div></div>' +
      '<div class="panel"><h3>评委记录</h3><div id="judgeChips" class="chips"></div>' +
      '<div id="judgeRecord" style="margin-top:12px"></div></div>';

    Array.prototype.forEach.call(document.querySelectorAll('.judge-name'), function (inp) {
      inp.oninput = function () { draft.judges[parseInt(inp.getAttribute('data-k'), 10)].name = inp.value; };
    });
    Array.prototype.forEach.call(document.querySelectorAll('.group-name'), function (inp) {
      inp.oninput = function () { draft.groups[parseInt(inp.getAttribute('data-g'), 10)].name = inp.value; };
    });
    Array.prototype.forEach.call(document.querySelectorAll('.group-box .chip'), function (chip) {
      chip.onclick = function () {
        var gi = parseInt(chip.getAttribute('data-g'), 10);
        var k = parseInt(chip.getAttribute('data-k'), 10);
        var members = draft.groups[gi].members;
        var at = members.indexOf(k);
        if (at === -1) members.push(k); else members.splice(at, 1);
        chip.classList.toggle('in-group');
      };
    });

    document.getElementById('btnSaveCfg').onclick = function () {
      var msg = document.getElementById('cfgMsg');
      var v = BD.validateConfig(draft);
      if (!v.ok) {
        msg.textContent = '保存失败：' + v.message;
        msg.style.color = 'var(--bad)';
        return;
      }
      config = JSON.parse(JSON.stringify(draft));
      saveConfig();
      updateFoot();
      renderJudges(String(selectedJudge));
      var msg2 = document.getElementById('cfgMsg');
      msg2.textContent = '已保存。允许组合 ' + BD.listPairs(BD.buildForbidden(config.groups)).allowed.length + ' 对。';
      msg2.style.color = 'var(--ok)';
    };
    document.getElementById('btnResetCfg').onclick = function () {
      config = BD.defaultConfig();
      saveConfig();
      updateFoot();
      renderJudges(String(selectedJudge));
    };

    renderRecords();
  }

  function renderRecords() {
    var chipsHost = document.getElementById('judgeChips');
    var recHost = document.getElementById('judgeRecord');
    if (!chipsHost || !recHost) return;
    var chips = '';
    config.judges.forEach(function (j, k) {
      var same = BD.sameSurname(config.judges, k);
      chips += '<button type="button" class="chip' + (k === selectedJudge ? ' sel' : '') + (same.length ? ' same-surname' : '') + '" data-k="' + k + '">' +
        esc(judgeLabel(j)) + (same.length ? ' ·同姓' : '') + '</button>';
    });
    chipsHost.innerHTML = chips;
    Array.prototype.forEach.call(chipsHost.querySelectorAll('.chip'), function (chip) {
      chip.onclick = function () {
        selectedJudge = parseInt(chip.getAttribute('data-k'), 10);
        renderRecords();
      };
    });

    var k = selectedJudge;
    var j = config.judges[k];
    var same = BD.sameSurname(config.judges, k);
    var groupsOf = [];
    config.groups.forEach(function (g) {
      if (g.members.indexOf(k) !== -1) groupsOf.push(g.name);
    });
    var avoid = BD.avoidList(config.groups)[k];
    var avoidChips = avoid.length
      ? avoid.map(function (m) { return '<span class="chip" style="cursor:default">' + esc(judgeLabel(config.judges[m])) + '</span>'; }).join('')
      : '<span class="muted">无</span>';

    var html = '<div class="record-head"><span class="nm">' + esc(j.name) + '</span>' +
      '<span class="muted">编号 ' + esc(j.id) + '</span>';
    if (same.length) {
      html += '<span class="tag">同姓评委：<a href="javascript:void 0" id="sameLink">' +
        esc(config.judges[same[0]].name) + '（' + esc(config.judges[same[0]].id) + '）</a> —— 两人身份与记录各自独立</span>';
    }
    html += '</div>' +
      '<p class="muted">所属回避组：' + (groupsOf.length ? esc(groupsOf.join('、')) : '无') + ' · 回避对象：</p>' +
      '<div class="chips">' + avoidChips + '</div>';

    if (lastRun) {
      var forbidden = BD.buildForbidden(lastRun.groups);
      var partners = BD.partnerCounts(forbidden);
      var pairs = BD.listPairs(forbidden);
      var totals = BD.judgeTotals(lastRun.counts);
      var expPct = (partners[k] / pairs.allowed.length) * 100;
      var obsPct = (totals[k] / lastRun.total) * 100;
      html += '<div class="kv">' +
        '<div class="cell"><div class="k">入选次数（' + esc(lastRun.sourceLabel) + '）</div><div class="v">' + totals[k].toLocaleString() + '</div></div>' +
        '<div class="cell"><div class="k">实际占比</div><div class="v">' + obsPct.toFixed(3) + '%</div></div>' +
        '<div class="cell"><div class="k">期望占比</div><div class="v">' + expPct.toFixed(3) + '%</div></div>' +
        '<div class="cell"><div class="k">偏差</div><div class="v">' + (obsPct - expPct >= 0 ? '+' : '') + (obsPct - expPct).toFixed(3) + ' pp</div></div>' +
        '</div>';
      var rows = [];
      for (var m = 0; m < BD.JUDGE_COUNT; m++) {
        if (m === k) continue;
        var a2 = Math.min(k, m), b2 = Math.max(k, m);
        if (forbidden[BD.pairKey(a2, b2)]) continue;
        rows.push({ m: m, c: lastRun.counts[BD.pairKey(a2, b2)] });
      }
      rows.sort(function (x, y) { return y.c - x.c; });
      var max = rows.length ? rows[0].c : 1;
      var bars = '';
      rows.forEach(function (r) {
        bars += '<div class="bar-row"><span>' + esc(judgeLabel(lastRun.judges[r.m])) + '</span>' +
          '<div class="bar-track"><div class="bar-fill" style="width:' + (max ? (r.c / max) * 100 : 0) + '%"></div></div>' +
          '<span>' + r.c.toLocaleString() + ' 次</span></div>';
      });
      html += '<h3>搭档分布</h3><div class="bars">' + bars + '</div>';
    } else {
      html += '<p class="muted">尚无运行统计。请先在单案页或整批页执行抽取 / 回放。</p>';
    }
    recHost.innerHTML = html;

    var sameLink = document.getElementById('sameLink');
    if (sameLink) {
      sameLink.onclick = function () {
        selectedJudge = same[0];
        renderRecords();
      };
    }
  }

  /* ---------- 异议材料转交 ---------- */

  var LS_DESK = 'blinddraw.objection.v1';
  var desk = loadDesk();
  var fwdCase = '案(2026)异议第001号';
  var fwdTab = 'caseFile';   // 证词来源：案卷 / 评委收件箱
  var fwdSrcJudge = 0;
  var fwdPicked = {};        // itemId → 证词
  var fwdRecips = {};        // 评委序号 → true
  var fwdInboxJudge = 0;
  var fwdItemsCache = [];
  var fwdFlash = null;

  function loadDesk() {
    try {
      var raw = localStorage.getItem(LS_DESK);
      if (raw) {
        var d = JSON.parse(raw);
        if (d && Array.isArray(d.docs) && Array.isArray(d.inbox) && d.recusals) return d;
      }
    } catch (e) { /* 忽略损坏的本地台账 */ }
    return BD.createDesk();
  }

  function saveDesk() {
    localStorage.setItem(LS_DESK, JSON.stringify(desk));
  }

  function fwdEligibleList() { return BD.eligibleJudges(desk.recusals, fwdCase); }

  function judgeTag(k) { return esc(judgeLabel(config.judges[k])); }

  function renderForward() {
    var view = document.getElementById('view');
    view.innerHTML =
      '<h2>异议材料转交</h2>' +
      '<p class="muted">申诉专员从案卷或评委收件箱挑选第三方证词，预览收件人可见的声音、署名与附件后签发；两处入口均遵守本案回避关系，转交人选由回避关系下的分件机会决定。</p>' +
      '<div class="panel"><h3>本案回避关系</h3>' +
      '<div class="row"><label>案号 <input type="text" id="fwdCaseIn" class="case-id" value="' + esc(fwdCase) + '"></label>' +
      '<span id="fwdEligNote" class="muted"></span></div>' +
      '<p class="muted" style="margin:8px 0 6px">点击评委：新增有效回避 / 解除回避。新增有效回避后该组合收件数必须归零；解除回避的评委只能列入新签。</p>' +
      '<div id="recusalChips" class="chips"></div>' +
      '<div id="recusalLog" style="margin-top:8px"></div></div>' +
      '<div class="panel"><h3>匿名转交回放（一万次）</h3>' +
      '<div class="row"><button id="btnFwdReplay">回放一万次</button>' +
      '<button id="btnSeatSwap" class="ghost">调换评审席号复测</button>' +
      '<span class="muted">同等资格者收件率距封存参照须小于 1 个百分点</span></div>' +
      '<div id="fwdReplayOut"></div></div>' +
      '<div class="panel"><h3>申诉专员签发</h3>' +
      '<div class="row"><span class="muted">证词来源</span>' +
      '<button type="button" class="chip" id="tabCaseFile">案卷</button>' +
      '<button type="button" class="chip" id="tabInbox">评委收件箱</button>' +
      '<span id="srcJudgeWrap"></span></div>' +
      '<div id="itemList" style="margin-top:8px"></div>' +
      '<h3>收件人可见预览（声音 · 署名 · 附件）</h3><div id="fwdPreview"></div>' +
      '<h3>转交人选</h3><div id="recipChips" class="chips"></div>' +
      '<div class="row" style="margin-top:10px"><button id="btnSign">签发</button><span id="signMsg"></span></div></div>' +
      '<div class="panel"><h3>评委收件箱与核回</h3>' +
      '<div id="inboxJudgeChips" class="chips"></div>' +
      '<div id="inboxList" style="margin-top:10px"></div></div>';

    document.getElementById('fwdCaseIn').onchange = function () {
      var v = this.value.trim();
      if (v && v !== fwdCase) {
        fwdCase = v;
        fwdPicked = {};
        fwdRecips = {};
        renderForward();
      }
    };
    document.getElementById('tabCaseFile').onclick = function () { fwdTab = 'caseFile'; fwdPicked = {}; renderForward(); };
    document.getElementById('tabInbox').onclick = function () { fwdTab = 'inbox'; fwdPicked = {}; renderForward(); };
    document.getElementById('btnFwdReplay').onclick = runFwdReplay;
    document.getElementById('btnSeatSwap').onclick = runSeatSwap;
    document.getElementById('btnSign').onclick = doSign;

    renderRecusalPanel();
    renderSourcePanel();
    renderPreview();
    renderRecipChips();
    renderInboxPanel();
    if (fwdFlash) {
      var msg = document.getElementById('signMsg');
      msg.textContent = fwdFlash.text;
      msg.style.color = fwdFlash.ok ? 'var(--ok)' : 'var(--bad)';
      fwdFlash = null;
    }
  }

  function renderRecusalPanel() {
    var eligible = fwdEligibleList();
    document.getElementById('fwdEligNote').textContent =
      '可收件 ' + eligible.length + ' 人 · 封存参照每人 ≈ ' + (eligible.length ? (100 / eligible.length).toFixed(4) : '0') + '%';
    var chips = '';
    for (var k = 0; k < BD.JUDGE_COUNT; k++) {
      var recused = eligible.indexOf(k) === -1;
      chips += '<button type="button" class="chip' + (recused ? ' off' : '') + '" data-k="' + k + '">' +
        judgeTag(k) + (recused ? ' ·回避' : '') + '</button>';
    }
    var host = document.getElementById('recusalChips');
    host.innerHTML = chips;
    Array.prototype.forEach.call(host.querySelectorAll('.chip'), function (chip) {
      chip.onclick = function () {
        var k = parseInt(chip.getAttribute('data-k'), 10);
        if (fwdEligibleList().indexOf(k) === -1) BD.liftRecusal(desk, fwdCase, k);
        else BD.addRecusal(desk, fwdCase, k);
        saveDesk();
        renderForward();
      };
    });
    var log = desk.recusalLog.filter(function (e) { return e.caseId === fwdCase; }).slice(-5);
    document.getElementById('recusalLog').innerHTML = log.length
      ? '<span class="muted">最近回避变动：</span>' + log.map(function (e) {
          return '<span class="tag">#' + e.tick + ' ' + (e.action === 'add' ? '新增有效回避' : '解除回避') + ' ' + judgeTag(e.judge) + '</span>';
        }).join(' ')
      : '<span class="muted">本案尚无回避变动记录。</span>';
  }

  function renderSourcePanel() {
    document.getElementById('tabCaseFile').classList.toggle('sel', fwdTab === 'caseFile');
    document.getElementById('tabInbox').classList.toggle('sel', fwdTab === 'inbox');
    var wrap = document.getElementById('srcJudgeWrap');
    var listHost = document.getElementById('itemList');
    if (fwdTab === 'caseFile') {
      wrap.innerHTML = '';
      fwdItemsCache = BD.caseFileItems(fwdCase);
    } else {
      var eligible = fwdEligibleList();
      if (eligible.length && eligible.indexOf(fwdSrcJudge) === -1) fwdSrcJudge = eligible[0];
      var opts = '';
      for (var k = 0; k < BD.JUDGE_COUNT; k++) {
        var ok = eligible.indexOf(k) !== -1;
        opts += '<option value="' + k + '"' + (k === fwdSrcJudge ? ' selected' : '') + (ok ? '' : ' disabled') + '>' +
          judgeTag(k) + (ok ? '' : '（回避，入口关闭）') + '</option>';
      }
      wrap.innerHTML = '<span class="muted">收件箱所属评委</span><select id="srcJudgeSel">' + opts + '</select>';
      document.getElementById('srcJudgeSel').onchange = function () {
        fwdSrcJudge = parseInt(this.value, 10);
        fwdPicked = {};
        renderForward();
      };
      fwdItemsCache = BD.inboxItems(desk, fwdCase, fwdSrcJudge);
    }
    if (!fwdItemsCache.length) {
      listHost.innerHTML = fwdTab === 'inbox'
        ? '<p class="muted">该评委收件箱暂无第三方证词；若评委与本案存在回避关系，此入口关闭。</p>'
        : '<p class="muted">本案卷暂无第三方证词。</p>';
      return;
    }
    var html = '';
    fwdItemsCache.forEach(function (it, idx) {
      html += '<label class="view-item" style="display:block;cursor:pointer">' +
        '<input type="checkbox" data-i="' + idx + '"' + (fwdPicked[it.id] ? ' checked' : '') + '> ' +
        '<b>声音</b> ' + esc(it.voice) + ' · <b>署名</b> ' + esc(it.signature) +
        ' · <b>附件</b> ' + esc(it.attachments.join('、')) +
        ' <span class="tag">' + (it.origin === 'caseFile' ? '案卷' : '收件箱·' + judgeTag(it.originJudge)) + '</span></label>';
    });
    listHost.innerHTML = html;
    Array.prototype.forEach.call(listHost.querySelectorAll('input[type=checkbox]'), function (box) {
      box.onchange = function () {
        var it = fwdItemsCache[parseInt(box.getAttribute('data-i'), 10)];
        if (box.checked) fwdPicked[it.id] = it;
        else delete fwdPicked[it.id];
        renderPreview();
      };
    });
  }

  function renderPreview() {
    var host = document.getElementById('fwdPreview');
    if (!host) return;
    var items = fwdItemsCache.filter(function (it) { return fwdPicked[it.id]; });
    if (!items.length) {
      host.innerHTML = '<p class="muted">尚未挑选证词。签发前请在此核对收件人可见的声音、署名与附件。</p>';
      return;
    }
    host.innerHTML = items.map(function (it) {
      return '<div class="view-item"><b>声音</b> ' + esc(it.voice) + '<br><b>署名</b> ' + esc(it.signature) +
        '<br><b>附件</b> ' + it.attachments.map(function (a) { return '<span class="att">' + esc(a) + '</span>'; }).join('') + '</div>';
    }).join('');
  }

  function renderRecipChips() {
    var eligible = fwdEligibleList();
    var html = '';
    for (var k = 0; k < BD.JUDGE_COUNT; k++) {
      var ok = eligible.indexOf(k) !== -1;
      html += '<button type="button" class="chip' + (ok ? (fwdRecips[k] ? ' sel' : '') : ' off') + '" data-k="' + k + '"' + (ok ? '' : ' disabled') + '>' +
        judgeTag(k) + (ok ? '' : ' ·回避') + '</button>';
    }
    var host = document.getElementById('recipChips');
    host.innerHTML = html;
    Array.prototype.forEach.call(host.querySelectorAll('.chip:not(.off)'), function (chip) {
      chip.onclick = function () {
        var k = parseInt(chip.getAttribute('data-k'), 10);
        if (fwdRecips[k]) delete fwdRecips[k];
        else fwdRecips[k] = true;
        renderRecipChips();
      };
    });
  }

  function doSign() {
    var items = fwdItemsCache.filter(function (it) { return fwdPicked[it.id]; });
    var recips = [];
    for (var k in fwdRecips) if (fwdRecips[k]) recips.push(parseInt(k, 10));
    var res = BD.signForward(desk, '申诉专员', fwdCase, items, recips);
    if (!res.ok) {
      fwdFlash = { ok: false, text: '签发失败：' + res.message };
    } else {
      saveDesk();
      fwdPicked = {};
      fwdRecips = {};
      fwdFlash = { ok: true, text: '已签发 D' + ('00000' + res.doc.id).slice(-5) + ' · 内容指纹 ' + res.doc.hash + ' · 收件 ' + res.doc.recipients.length + ' 人' };
    }
    renderForward();
  }

  function fwdReplayTable(label, counts, a) {
    var html = '<div class="banner ' + (a.pass ? 'ok' : 'bad') + '"><b>' + esc(label) + (a.pass ? '：校验通过' : '：校验未通过') + '</b>——同等资格者收件率距封存参照最大偏差 ' +
      a.maxDev.toFixed(4) + ' pp（须 <1pp）；回避者收件 ' + a.recusedReceived + ' 次（须为 0）。</div>';
    var rows = '';
    for (var k = 0; k < BD.JUDGE_COUNT; k++) {
      var pct = (counts[k] / BD.FWD_REPLAY_ROUNDS) * 100;
      var ref = a.ref[k];
      if (ref === 0) {
        rows += '<tr class="blocked-row"><td class="l">' + judgeTag(k) + ' <span class="tag">回避</span></td>' +
          '<td>' + counts[k].toLocaleString() + '</td><td>—</td><td>0%</td><td>—</td>' +
          '<td style="color:' + (counts[k] === 0 ? 'var(--ok)' : 'var(--bad)') + '">' + (counts[k] === 0 ? '✓ 零收件' : '✗ 有收件') + '</td></tr>';
      } else {
        var dev = pct - ref;
        var ok = Math.abs(dev) < BD.FWD_TOLERANCE_PP;
        rows += '<tr><td class="l">' + judgeTag(k) + '</td><td>' + counts[k].toLocaleString() + '</td>' +
          '<td>' + pct.toFixed(3) + '%</td><td>' + ref.toFixed(3) + '%</td>' +
          '<td>' + (dev >= 0 ? '+' : '') + dev.toFixed(3) + '</td>' +
          '<td style="color:' + (ok ? 'var(--ok)' : 'var(--bad)') + '">' + (ok ? '✓' : '✗') + '</td></tr>';
      }
    }
    return html + '<div class="scroll"><table class="grid"><thead><tr><th class="l">评委</th><th>收件数</th><th>收件率</th><th>封存参照</th><th>偏差(pp)</th><th>判定</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function runFwdReplay() {
    var eligible = fwdEligibleList();
    var out = document.getElementById('fwdReplayOut');
    if (!eligible.length) {
      out.innerHTML = '<div class="banner bad">本案全员回避，不存在可分件的评委。</div>';
      return;
    }
    var counts = BD.runForwardReplay('fwdreplay:' + fwdCase, BD.FWD_REPLAY_ROUNDS, eligible);
    var a = BD.assessForward(counts, BD.FWD_REPLAY_ROUNDS, desk.recusals, fwdCase);
    out.innerHTML = fwdReplayTable('回放一万次', counts, a);
  }

  function runSeatSwap() {
    var eligible = fwdEligibleList();
    var out = document.getElementById('fwdReplayOut');
    if (!eligible.length) {
      out.innerHTML = '<div class="banner bad">本案全员回避，不存在可分件的评委。</div>';
      return;
    }
    var seed = 'fwdreplay:' + fwdCase;
    var c0 = BD.runForwardReplay(seed, BD.FWD_REPLAY_ROUNDS, eligible);
    var a0 = BD.assessForward(c0, BD.FWD_REPLAY_ROUNDS, desk.recusals, fwdCase);
    var perm = [];
    for (var i = 0; i < BD.JUDGE_COUNT; i++) perm.push(i);
    var rng = BD.rngFor('seat:' + fwdCase);
    for (var k = perm.length - 1; k > 0; k--) {
      var m = Math.floor(rng() * (k + 1));
      var t = perm[k]; perm[k] = perm[m]; perm[m] = t;
    }
    var recP = BD.permuteRecusals(desk.recusals, perm);
    var c1 = BD.runForwardReplay(seed, BD.FWD_REPLAY_ROUNDS, BD.eligibleJudges(recP, fwdCase));
    var a1 = BD.assessForward(c1, BD.FWD_REPLAY_ROUNDS, recP, fwdCase);
    var maxSwap = 0;
    for (var j = 0; j < BD.JUDGE_COUNT; j++) {
      var d = Math.abs(c1[perm.indexOf(j)] - c0[j]) / BD.FWD_REPLAY_ROUNDS * 100;
      if (d > maxSwap) maxSwap = d;
    }
    out.innerHTML = fwdReplayTable('调换前', c0, a0) +
      fwdReplayTable('调换评审席号后', c1, a1) +
      '<p class="muted">席号映射（原→新）：' + perm.map(function (o, n) { return 'J' + ('0' + (o + 1)).slice(-2) + '→J' + ('0' + (n + 1)).slice(-2); }).join(' ') +
      '；同一评委调换前后收件率最大相差 ' + maxSwap.toFixed(3) + ' pp。</p>';
  }

  function renderInboxPanel() {
    var chipsHost = document.getElementById('inboxJudgeChips');
    var chips = '';
    for (var k = 0; k < BD.JUDGE_COUNT; k++) {
      chips += '<button type="button" class="chip' + (k === fwdInboxJudge ? ' sel' : '') + '" data-k="' + k + '">' + judgeTag(k) +
        ' <span class="muted">' + (desk.inbox[k] ? desk.inbox[k].length : 0) + '</span></button>';
    }
    chipsHost.innerHTML = chips;
    Array.prototype.forEach.call(chipsHost.querySelectorAll('.chip'), function (chip) {
      chip.onclick = function () {
        fwdInboxJudge = parseInt(chip.getAttribute('data-k'), 10);
        renderInboxPanel();
      };
    });
    var host = document.getElementById('inboxList');
    var box = desk.inbox[fwdInboxJudge] || [];
    if (!box.length) {
      host.innerHTML = '<p class="muted">该评委收件箱为空。</p>';
      return;
    }
    var html = '';
    for (var i = box.length - 1; i >= 0; i--) {
      var docId = box[i];
      var doc = desk.docs[docId];
      var v = BD.verifyDoc(desk, docId);
      var views = doc.views.map(function (vw) {
        return '<div class="view-item"><b>声音</b> ' + esc(vw.voice) + '<br><b>署名</b> ' + esc(vw.signature) +
          '<br><b>附件</b> ' + vw.attachments.map(function (a) { return '<span class="att">' + esc(a) + '</span>'; }).join('') + '</div>';
      }).join('');
      html += '<div class="doc-card"><div class="row"><b>签件 D' + ('00000' + doc.id).slice(-5) + '</b>' +
        '<span class="muted">' + esc(doc.caseId) + ' · ' + esc(doc.operator) + ' · 台账序号 #' + doc.tick + '</span>' +
        '<span style="color:' + (v.ok ? 'var(--ok)' : 'var(--bad)') + '">' + (v.ok ? '✓ 核回原样一致' : '✗ ' + esc(v.message)) + '</span></div>' +
        views +
        '<div class="hash">内容指纹 ' + doc.hash + ' · 台账链 ' + desk.ledger[docId].chain + ' · 签发时本案回避 ' +
        (doc.recusalSnapshot.length ? doc.recusalSnapshot.map(function (r) { return 'J' + ('0' + (r + 1)).slice(-2); }).join('、') : '无') + '</div></div>';
    }
    host.innerHTML = html;
  }

  /* ---------- 路由 ---------- */

  function render() {
    var h = (location.hash || '#/single').replace(/^#\//, '');
    var parts = h.split('/');
    var name = parts[0] || 'single';
    Array.prototype.forEach.call(document.querySelectorAll('#nav a'), function (a) {
      a.classList.toggle('active', a.getAttribute('data-route') === name);
    });
    if (name === 'batch') renderBatch();
    else if (name === 'judges') renderJudges(parts[1]);
    else if (name === 'forward') renderForward();
    else renderSingle();
  }

  window.addEventListener('hashchange', render);
  updateFoot();
  render();
})();
