/**
 * 视图切换、数据编排、手动刷新
 * 视图：#view-onboarding（引导）/ #view-panel（面板）
 * token 口径：req_tokens 含缓存命中（OpenAI 规范），展示拆分为
 *   输入（缓存未命中）= req_tokens - cached_tokens、输入（缓存命中）、输出
 * Credit 口径：服务端计量 —— by-model 行级 credit 直读（折后单价×分类 token，
 *   按日生效价分段求和，价目/折扣不出服务端）；趋势图优先用 daily-credit 的逐日值
 *   （与横轴同范围），旧后端无该端点时回退本月 by-model 的 daily[].credit；
 *   行无 credit（旧后端）时回退逐日分段：每日总 Tokens × 当日生效系数 ÷ 百万，
 *   系数版本历史来自 /v1/models 的 credit_history（[from, 下一条 from) 区间生效）；
 *   再无历史（旧目录）时回退 总量 × 当前系数；均无返回 null（展示 --）
 */
(function () {
  'use strict';

  var C = window.BRU.config;
  var F = window.BRU.format;
  var API = window.BRU.api;
  var CH = window.BRU.charts;

  // Promise.allSettled 兜底（ES2020 特性，老内核降级为等价实现）
  // 注意: 原生方法必须保持 this=Promise 调用，不能直接解构引用
  var allSettled = Promise.allSettled
    ? function (arr) { return Promise.allSettled(arr); }
    : function (arr) {
    return Promise.all(arr.map(function (p) {
      return p.then(
        function (v) { return { status: 'fulfilled', value: v }; },
        function (e) { return { status: 'rejected', reason: e }; }
      );
    }));
  };

  // 周期语义：今日/本周/本月均为日历对齐（后端按 UTC+8 切分）。
  // KPI 用 summary(window)（含环比 compare）；daily 供趋势图（本周=周一至今、本月=1日至今）；
  // performance 的 hours = 周期起点至今的小时数（向上取整）；今日额外拉 hourly 分时
  function periodParams(key) {
    var now = new Date();
    if (key === 'week') {
      var wd = (now.getDay() + 6) % 7;  // 周一=0 … 周日=6
      return { window: 'week', days: wd + 1, hours: wd * 24 + now.getHours() + 1 };
    }
    if (key === 'month') {
      var dom = now.getDate();
      return { window: 'month', days: dom, hours: (dom - 1) * 24 + now.getHours() + 1 };
    }
    return { window: 'today', days: null, hours: 24 };
  }

  // 后端 compare.window -> 展示文案
  var COMPARE_LABELS = { yesterday: '较昨日', prev_week: '较上周', prev_month: '较上月' };

  var state = {
    cfg: null,              // 生效配置
    consumer: '',           // 网关注入的消费者 ID（/v1/models 回显）
    modelCatalog: [],       // 网关可用模型列表 [{id, credit, creditHistory}]（系数仅旧计量回退用）
    creditMap: {},          // 模型 id -> 当前生效 Credit 系数（旧后端回退计量用；null = 未提供）
    creditHistMap: {},      // 模型 id -> [{from, credit}] 系数版本历史（旧后端回退计量用）
    catalogSyncedAt: null,  // 模型目录最近一次成功同步时间（Date，来自缓存或本次请求）
    catalogSort: 'credit-asc', // 可用模型目录排序三态（none / model-asc / model-desc / credit-asc / credit-desc）
    period: 'today',
    cooldownTimer: null,
    cooldownLeft: 0,
    consecutiveFails: 0,    // 连续失败次数
    inFlight: false,
    tableRows: [],          // 明细表当前数据
    tableSort: { key: 'total_tokens', dir: -1 },
    cache: { trend: null, trendPeriod: null, creditTrend: null, creditTrendPeriod: null, hourly: null, hourlyCredit: null, model: null, provider: null, byModelMonth: null } // 主题切换重建图表用
  };

  // ---------- 本地缓存（window.BRU.cache）----------
  // 网关 403（Key 超量临时封禁）等异常时回退最近一次成功快照：
  // 目录/.consumer 无 TTL 长期有效；用量快照按 period:endpoint 存储，超 30 天丢弃。
  var CACHE = window.BRU.cache;

  // ---------- DOM 工具 ----------
  function $(id) { return document.getElementById(id); }
  function show(el) { el.classList.remove('hidden'); }
  function hide(el) { el.classList.add('hidden'); }

  /** 卡片状态层：loading / empty / error / ready */
  function setCardState(cardEl, st, msg, retryFn) {
    var layer = cardEl.querySelector('.card-state');
    if (!layer) return;
    layer.className = 'card-state state-' + st;
    if (st === 'ready') { layer.innerHTML = ''; hide(layer); return; }
    show(layer);
    if (st === 'loading') {
      layer.innerHTML = '<div class="skeleton"></div><div class="skeleton sk-60"></div><div class="skeleton sk-40"></div>';
    } else if (st === 'empty') {
      layer.innerHTML = '<div class="state-text">该周期暂无调用记录</div>';
    } else if (st === 'error') {
      layer.innerHTML = '';
      var div = document.createElement('div');
      div.className = 'state-text state-error-text';
      div.textContent = msg || '加载失败';
      var btn = document.createElement('button');
      btn.className = 'btn btn-sm';
      btn.textContent = '重试';
      btn.addEventListener('click', retryFn || loadAll);
      layer.appendChild(div);
      layer.appendChild(btn);
    }
  }

  // ---------- 主题 ----------
  var mediaDark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function resolveTheme() {
    var t = (state.cfg && state.cfg.theme) || 'auto';
    if (t === 'auto') return (mediaDark && mediaDark.matches) ? 'dark' : 'light';
    return t;
  }

  function applyTheme(rebuild) {
    document.documentElement.setAttribute('data-theme', resolveTheme());
    // 同步主题切换按钮高亮
    var cur = (state.cfg && state.cfg.theme) || 'auto';
    ['light', 'dark', 'auto'].forEach(function (t) {
      var b = $('theme-' + t);
      if (b) b.classList.toggle('active', t === cur);
    });
    if (rebuild) {
      // 主题变化：销毁重建图表（ECharts 主题只能 init 时指定）
      CH.disposeAll();
      renderCachedCharts();
    }
  }

  if (mediaDark && mediaDark.addEventListener) {
    mediaDark.addEventListener('change', function () {
      if ((state.cfg && state.cfg.theme || 'auto') === 'auto') applyTheme(true);
    });
  }

  function setTheme(t) {
    state.cfg.theme = t;
    applyTheme(true);
  }

  // ---------- 视图切换 ----------
  function switchView(name) {
    if (name === 'panel') { hide($('view-onboarding')); show($('view-panel')); }
    else { hide($('view-panel')); show($('view-onboarding')); }
  }

  /** 401：整页退回引导视图并红字提示 */
  function backToOnboarding(msg) {
    switchView('onboarding');
    var err = $('onboard-error');
    err.textContent = msg;
    show(err);
  }

  // ---------- KPI 渲染 ----------
  /** 环比徽章：升红降绿（A 股风格），无基准时留空 */
  function setDelta(id, change, label) {
    var el = $(id);
    if (!change) { el.textContent = ''; el.className = 'kpi-delta'; return; }
    var arrow = change.dir > 0 ? '▲' : (change.dir < 0 ? '▼' : '—');
    el.textContent = arrow + ' ' + change.text + ' ' + label;
    el.className = 'kpi-delta ' + (change.dir > 0 ? 'delta-up' : (change.dir < 0 ? 'delta-down' : 'delta-flat'));
  }

  function renderKpis(kpi) {
    $('kpi-requests').textContent = F.fullNumber(kpi.requestCount);
    $('kpi-total-tokens').textContent = F.abbrev(kpi.totalTokens, state.cfg.numberStyle);
    $('kpi-uncached-tokens').textContent = F.abbrev(kpi.uncachedTokens, state.cfg.numberStyle);
    $('kpi-cached-tokens').textContent = F.abbrev(kpi.cachedTokens, state.cfg.numberStyle);
    $('kpi-rsp-tokens').textContent = F.abbrev(kpi.rspTokens, state.cfg.numberStyle);
    $('kpi-cache-rate').textContent = kpi.cacheRateText;
    $('kpi-ttft').textContent = F.latency(kpi.ttftMs);
    // 悬停显示完整值
    $('kpi-total-tokens').title = F.fullNumber(kpi.totalTokens);
    $('kpi-uncached-tokens').title = F.fullNumber(kpi.uncachedTokens);
    $('kpi-cached-tokens').title = F.fullNumber(kpi.cachedTokens);
    $('kpi-rsp-tokens').title = F.fullNumber(kpi.rspTokens);
    // 环比徽章（基准 = 上一等长周期）
    var cmp = kpi.compare, label = kpi.compareLabel;
    setDelta('kpi-requests-delta', cmp && F.pctChange(kpi.requestCount, cmp.request_count), label);
    setDelta('kpi-total-delta', cmp && F.pctChange(kpi.totalTokens, (cmp.req_tokens || 0) + (cmp.rsp_tokens || 0)), label);
    setDelta('kpi-uncached-delta', cmp && F.pctChange(kpi.uncachedTokens, Math.max(cmp.req_tokens - cmp.cached_tokens, 0)), label);
    setDelta('kpi-cached-delta', cmp && F.pctChange(kpi.cachedTokens, cmp.cached_tokens), label);
    setDelta('kpi-rsp-delta', cmp && F.pctChange(kpi.rspTokens, cmp.rsp_tokens), label);
    setDelta('kpi-cache-rate-delta',
      cmp && cmp.req_tokens > 0 && kpi.cacheHitRate !== null
        ? F.ppChange(kpi.cacheHitRate, cmp.cached_tokens / cmp.req_tokens) : null, label);
  }

  /** 某天 (YYYY-MM-DD) 生效的系数：版本历史最后一条 from <= 当天；无历史回退当前系数 */
  function creditOn(modelId, dateStr) {
    var hist = state.creditHistMap[modelId];
    if (hist && hist.length && dateStr) {
      var v = null;  // 日期早于首条历史（如 08-01 前）= 无生效系数，当天不计
      for (var i = 0; i < hist.length; i++) {
        if (hist[i].from <= dateStr) v = hist[i].credit; else break;
      }
      return v;
    }
    var cur = state.creditMap[modelId];
    return (cur === null || cur === undefined) ? null : cur;
  }

  /**
   * 单行 by-model 的 Credit 用量（三级回退）：
   * 1) 行级 credit（新后端：服务端按日生效折后价算好的窗口用量）→ 直读；
   * 2) 行无 credit 但有 daily 明细 + 目录系数 → Σ 当日总Tokens × 当日生效系数 ÷ 百万（旧后端兼容）；
   * 3) 无 daily（旧后端）→ 窗口总量 × 当前系数 ÷ 百万；无系数返回 null（展示 --）
   */
  function modelCreditUsage(r) {
    if (typeof r.credit === 'number') return r.credit;
    var i, c, sum = 0, has = false;
    if (r.daily && r.daily.length) {
      for (i = 0; i < r.daily.length; i++) {
        c = creditOn(r.model, r.daily[i].date);
        if (c !== null) { has = true; sum += (r.daily[i].total_tokens || 0) * c / 1e6; }
      }
      return has ? sum : null;
    }
    c = creditOn(r.model, null);
    return c !== null ? (r.total_tokens || 0) * c / 1e6 : null;
  }

  /** 列表内 ∑ 各模型逐日分段 Credit 估算用量；无任何有效系数返回 null（展示 --） */
  function sumCredit(list) {
    var sum = 0, has = false;
    (list || []).forEach(function (r) {
      var v = modelCreditUsage(r);
      if (v !== null) { has = true; sum += v; }
    });
    return has ? sum : null;
  }

  /**
   * 本月 by-model 逐日 Credit 聚合：date -> Credit 合计（趋势图 Credit 折线数据源）。
   * 1) 新后端：daily[].credit 为服务端按当日生效价目/折扣算好的值，直接累加；
   * 2) daily[].credit === null：服务端明确该日无价目/折扣，断线且不回退旧系数；
   * 3) 行有窗口 credit 但逐日字段缺失（旧缓存）：按当日 tokens 占比分摊，保证每日合计 = 窗口 credit；
   * 4) 旧后端（行无 credit）：当日总 Tokens × 当日生效系数 ÷ 百万（与 modelCreditUsage 回退一致）。
   */
  function buildDailyCreditMap(list) {
    var byDate = {};
    (list || []).forEach(function (r) {
      var days = r.daily || [];
      if (!days.length) return;
      var dayTotal = 0;
      days.forEach(function (d) { dayTotal += (d.total_tokens || 0); });
      var hasServerDaily = days.some(function (d) { return typeof d.credit === 'number'; });
      days.forEach(function (d) {
        var v = null;
        if (typeof d.credit === 'number') {
          v = d.credit;
        } else if (d.credit === null) {
          v = null;
        } else if (typeof r.credit === 'number' && !hasServerDaily) {
          v = dayTotal > 0 ? r.credit * (d.total_tokens || 0) / dayTotal : null;
        } else if (!hasServerDaily) {
          var c = creditOn(r.model, d.date);
          v = c !== null ? (d.total_tokens || 0) * c / 1e6 : null;
        }
        if (v !== null) byDate[d.date] = (byDate[d.date] || 0) + v;
      });
    });
    return byDate;
  }

  /** 归一化限额配置：空/非法/负数 -> null（未配置） */
  function toNum(v) {
    if (v === undefined || v === null || v === '') return null;
    var n = Number(v);
    return (!isFinite(n) || n < 0) ? null : n;
  }

  /** 限额紧凑显示：整数不带小数点，其余最多 2 位小数（如 500 -> "500"、0.5 -> "0.5"） */
  function compactCredit(v) {
    var n = Number(v);
    if (!isFinite(n)) return '';
    return n.toFixed(2).replace(/\.?0+$/, '');
  }

  var LIMIT_LABELS = { today: '每日限额', week: '每周限额', month: '每月限额' };
  var LIMIT_KEYS = { today: 'dailyCreditLimit', week: 'weeklyCreditLimit', month: 'monthlyCreditLimit' };

  /** 当前分页对应的 Credit 限额（未配置返回 null） */
  function periodLimit() {
    return toNum((state.cfg || {})[LIMIT_KEYS[state.period]]);
  }

  /** Credit 估算用量卡：Σ 各模型逐日分段用量；目录未提供系数时降级 -- */
  function renderCreditKpi(list) {
    var sum = sumCredit(list);
    var el = $('kpi-credit');
    var valText = sum === null ? '--' : F.credit(sum);
    var limit = periodLimit();
    if (sum !== null && limit !== null) {
      el.innerHTML = valText + '<span class="kpi-credit-limit">/' + compactCredit(limit) + '</span>';
    } else {
      el.textContent = valText;
    }
    var bdTip = '';
    if (sum !== null) {
      var bd = { input: 0, cached: 0, output: 0 };
      var hasBd = false;
      list.forEach(function (r) {
        if (r.credit_breakdown) {
          hasBd = true;
          bd.input += r.credit_breakdown.input;
          bd.cached += r.credit_breakdown.cached;
          bd.output += r.credit_breakdown.output;
        }
      });
      if (hasBd) {
        bdTip = '\n输入未命中 ' + bd.input.toFixed(4) + ' · 缓存命中 ' + bd.cached.toFixed(4) +
                ' · 输出 ' + bd.output.toFixed(4);
      }
    }
    el.title = sum === null ? '后端未提供计量数据（价目缺失且目录无系数）'
      : '服务端按日生效价目与折扣计量：Σ 逐日（未命中×输入价 + 命中×缓存价 + 输出×输出价），单价单位 Credit/百万 Tokens' + bdTip;
    renderCreditRemain(sum);
  }

  /** Credit 卡剩余额度子行：按分页匹配 每日/每周/每月限额，未超过绿、超过红 */
  function renderCreditRemain(used) {
    var box = $('kpi-credit-remain');
    if (!box) return;
    var limit = periodLimit();
    var label = LIMIT_LABELS[state.period] || '限额';
    box.className = 'kpi-remain';
    if (limit === null || used === null) { box.textContent = ''; return; }
    var diff = limit - used;
    if (diff >= 0) {
      box.textContent = '离' + label + '还差 ' + F.credit(diff);
      box.className = 'kpi-remain kpi-remain-ok';
    } else {
      box.textContent = '已超出' + label + ' ' + F.credit(-diff);
      box.className = 'kpi-remain kpi-remain-over';
    }
  }

  /** 本月用量（进度条用）：空列表视为 0；有记录但系数缺失返回 null */
  function monthCreditOrZero(list) {
    list = list || [];
    if (!list.length) return 0;
    return sumCredit(list);
  }

  /**
   * 本月 Credit 消耗速度（pacing，独立于分页）：
   * 轨道满格 = 月限额；实心 = 已用占月限额比例；竖线 = 匀速基准（月限额 ÷ 当月天数 × 本月第几天）；
   * 主句给出「按当前日均速度的月底预估」，高出基准的部分单独着橙色，超出月限额时橙色闪烁。
   */
  function renderQuotaBar(monthList) {
    var monthly = toNum((state.cfg || {}).monthlyCreditLimit);
    var used = monthCreditOrZero(monthList);
    var meta = $('quota-meta'), note = $('quota-note'), fill = $('quota-fill');
    var hint = $('quota-hint'), marker = $('quota-marker');
    var scale = $('quota-scale'), scaleMax = $('quota-scale-max');
    if (!meta || !fill) return;

    /** 无月限额 / 无系数：隐藏进度条基准与刻度，只留说明文案 */
    function degrade(text, showHint) {
      if (hint) { if (showHint) show(hint); else hide(hint); }
      meta.textContent = text;
      meta.className = 'quota-meta';
      note.textContent = '';
      note.className = 'quota-note';
      fill.style.width = '0';
      fill.className = 'quota-fill';
      if (marker) hide(marker);
      if (scale) hide(scale);
    }

    if (monthly === null) {
      degrade('尚未配置每月 Credit 限额', true);
      return;
    }
    if (hint) hide(hint);

    if (monthly === 0) {
      degrade('月限额配置为 0，本月任何 Credit 消耗都会超出', false);
      return;
    }

    if (used === null) {
      // 文案取 HEAD(新计量体系口径), 形式取 pr-3 的 degrade() 收敛
      degrade('本月有调用记录，但后端未提供计量数据（价目缺失且目录无系数），无法统计本月用量', false);
      return;
    }

    var now = new Date();
    var day = now.getDate();
    var dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    var expected = monthly * day / dim;             // 匀速基准：到今天应该花到哪
    var usedPct = used / monthly * 100;
    var projected = used / day * dim;               // 按当前日均速度估算的月底用量
    var ratio = projected / monthly * 100;
    var ahead = used > expected;       // 等价于「按当前日均速度月底会超月限额」
    var overLimit = used > monthly;    // 本月已实际超出月限额

    if (scale) show(scale);
    if (scaleMax) scaleMax.textContent = '月限额 ' + F.credit(monthly);
    if (marker) {
      show(marker);
      // 100% 会被轨道圆角裁掉，月末收进一点保证竖线可见
      marker.style.left = Math.min(day / dim * 100, 99.5) + '%';
      marker.title = '匀速基准：第 ' + day + '/' + dim + ' 天应花到 ' + F.credit(expected) + ' Credit';
    }

    fill.style.width = Math.min(Math.max(usedPct, 0), 100) + '%';
    // 高出匀速基准的一段单独着色，分界正好落在基准竖线上
    fill.style.setProperty('--split', (ahead && used > 0 ? expected / used * 100 : 100) + '%');
    fill.className = 'quota-fill' + (overLimit ? ' over' : (ahead ? ' ahead' : ''));

    meta.className = 'quota-meta' + (ahead ? ' quota-meta-over' : '');
    if (used === 0) {
      meta.textContent = '本月暂无 Credit 消耗';
    } else if (ahead) {
      meta.textContent = '按当前日均速度，月底预计用 ' + F.credit(projected) + ' Credit，将超月限额 ' +
        F.credit(projected - monthly) + '（' + ratio.toFixed(1) + '%）';
    } else {
      meta.textContent = '按当前日均速度，月底预计用 ' + F.credit(projected) +
        ' Credit，占月限额 ' + ratio.toFixed(1) + '%';
    }

    var cmp = '与匀速基准持平';
    if (ahead) cmp = '比匀速基准多 ' + F.credit(used - expected);
    else if (used < expected) cmp = '比匀速基准少 ' + F.credit(expected - used);
    note.innerHTML = '已用 ' + F.credit(used) + ' Credit（月限额的 ' + usedPct.toFixed(1) + '%）· ' +
      '<span class="quota-pace-chip"></span>匀速基准 ' + F.credit(expected) +
      ' Credit（第 ' + day + '/' + dim + ' 天）· ' + cmp;
    note.className = 'quota-note ' + (overLimit || ahead ? 'quota-note-over' : 'quota-note-ok');
  }

  /** 将三类限额写回 state.cfg 并持久化到 localStorage（不覆盖 gatewayBaseUrl/apiKey），随后重渲染 */
  function applyLimits(daily, weekly, monthly) {
    var cfg = Object.assign({}, state.cfg, {
      dailyCreditLimit: toNum(daily),
      weeklyCreditLimit: toNum(weekly),
      monthlyCreditLimit: toNum(monthly)
    });
    state.cfg = cfg;
    var stored = C.readLocal() || {};
    C.saveLocal(Object.assign({}, stored, {
      dailyCreditLimit: cfg.dailyCreditLimit,
      weeklyCreditLimit: cfg.weeklyCreditLimit,
      monthlyCreditLimit: cfg.monthlyCreditLimit
    }));
    if (state.cache.model) renderCreditKpi(state.cache.model);
    if (state.cache.byModelMonth) renderQuotaBar(state.cache.byModelMonth);
  }

  /** 进度条卡片的「配置限额」小菜单：展开三段输入并写入配置 */
  function initQuotaCard() {
    var btn = $('btn-quota-config'), form = $('quota-form'), msg = $('q-msg');
    function closeForm() {
      hide(form);
      btn.textContent = '配置限额';
      if (msg) hide(msg);
    }
    btn.addEventListener('click', function () {
      if (form.classList.contains('hidden')) {
        var cfg = state.cfg || {};
        $('q-daily-limit').value = cfg.dailyCreditLimit == null ? '' : cfg.dailyCreditLimit;
        $('q-weekly-limit').value = cfg.weeklyCreditLimit == null ? '' : cfg.weeklyCreditLimit;
        $('q-monthly-limit').value = cfg.monthlyCreditLimit == null ? '' : cfg.monthlyCreditLimit;
        if (msg) hide(msg);
        show(form);
        btn.textContent = '收起';
      } else {
        closeForm();
      }
    });
    $('q-cancel').addEventListener('click', closeForm);
    $('q-save').addEventListener('click', function () {
      var daily = numField($('q-daily-limit'));
      var weekly = numField($('q-weekly-limit'));
      var monthly = numField($('q-monthly-limit'));
      var v = C.validate(Object.assign({}, state.cfg, {
        dailyCreditLimit: daily, weeklyCreditLimit: weekly, monthlyCreditLimit: monthly
      }));
      if (!v.ok) {
        if (msg) { msg.textContent = v.errors[0]; show(msg); }
        return;
      }
      applyLimits(daily, weekly, monthly);
      closeForm();
    });
  }

  var KPI_IDS = ['kpi-requests', 'kpi-total-tokens', 'kpi-uncached-tokens', 'kpi-cached-tokens', 'kpi-rsp-tokens', 'kpi-credit', 'kpi-cache-rate', 'kpi-ttft'];
  var KPI_DELTA_IDS = ['kpi-requests-delta', 'kpi-total-delta', 'kpi-uncached-delta', 'kpi-cached-delta', 'kpi-rsp-delta', 'kpi-cache-rate-delta'];

  function setKpiState(st, msg) {
    KPI_IDS.forEach(function (id) {
      var el = $(id);
      if (st === 'loading') { el.textContent = '…'; el.classList.add('kpi-loading'); }
      else if (st === 'error') { el.textContent = '--'; el.classList.remove('kpi-loading'); }
      else el.classList.remove('kpi-loading');
    });
    if (st !== 'ready') {
      KPI_DELTA_IDS.forEach(function (id) { $(id).textContent = ''; $(id).className = 'kpi-delta'; });
      var remain = $('kpi-credit-remain');
      if (remain) { remain.textContent = ''; remain.className = 'kpi-remain'; }
    }
  }

  // ---------- 数据编排 ----------
  /** 统一取数：summary(window) 供 KPI+环比；by-*(window)；performance；daily 供趋势；今日加 hourly 分时；非本月额外取 byModel(month) 供月进度条 */
  function fetchAll(cfg) {
    var p = periodParams(state.period);
    var trendDays = p.days || cfg.trendDays || 14;
    var jobs = {
      summary: API.summary(cfg, p.window),
      byModel: API.byModel(cfg, p.window),
      byProvider: API.byProvider(cfg, p.window),
      perf: API.performance(cfg, p.hours, 'model'),
      daily: API.daily(cfg, trendDays),
      // 与 daily 同日期范围的逐日 Credit（含跨月日期）；旧后端无此端点时静默回退
      dailyCredit: API.dailyCredit(cfg, trendDays)
    };
    if (state.period === 'today') {
      jobs.hourly = API.hourly(cfg);
      jobs.hourlyCredit = API.hourlyCredit(cfg);
    }
    if (state.period !== 'month') jobs.byModelMonth = API.byModel(cfg, 'month');
    var names = Object.keys(jobs);
    return allSettled(names.map(function (n) { return jobs[n]; })).then(function (r) {
      var out = {};
      names.forEach(function (n, i) { out[n] = r[i]; });
      return out;
    });
  }

  /** performance 数据中取第一个模型的 ttft_avg_ms 作为整体均值（接口已按窗口聚合） */
  function extractTtft(perfData) {
    if (!perfData || !perfData.data || !perfData.data.length) return null;
    // 样本数加权平均
    var sumW = 0, sum = 0;
    perfData.data.forEach(function (d) {
      var w = d.samples_min || 1;
      sum += (d.ttft_avg_ms || 0) * w;
      sumW += w;
    });
    return sumW ? sum / sumW : null;
  }

  function loadAll() {
    if (state.inFlight) return Promise.resolve();
    state.inFlight = true;
    var period = state.period; // 本次请求绑定的周期：在途期间用户切周期则结果整批过期（见 then 开头）
    var isToday = period === 'today';
    // 布局先行：先切 grid 布局（趋势通铺/分时占位），再渲染内容，避免预载异常时布局错乱
    var chartsGrid = document.querySelector('.charts-grid');
    if (isToday) {
      chartsGrid.classList.remove('no-hourly');
      show($('card-hourly'));
    } else {
      chartsGrid.classList.add('no-hourly');
      hide($('card-hourly'));
    }
    // 网格重排后画布跟随主要靠 ResizeObserver；rAF 再兜底一次，覆盖不支持 RO 的老浏览器
    requestAnimationFrame(function () { CH.resizeAll(); });
    // 离线优先：先渲染当前周期缓存快照（无骨架屏等待，秒开），后台请求成功后覆盖
    var preloaded = false;
    try { preloaded = renderCurrentPeriodFromCache(); } catch (e) { /* 缓存数据异常时降级骨架屏 */ }
    setKpiState(preloaded ? 'ready' : 'loading');
    setCardState($('card-trend'), preloaded ? 'ready' : 'loading');
    setCardState($('card-model'), preloaded ? 'ready' : 'loading');
    setCardState($('card-provider'), preloaded ? 'ready' : 'loading');
    setCardState($('card-table'), preloaded ? 'ready' : 'loading');
    if (isToday) {
      if (!preloaded || CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourly')) {
        setCardState($('card-hourly'), 'ready');
      } else {
        setCardState($('card-hourly'), 'loading');
      }
    }

    return fetchAll(state.cfg).then(function (res) {
      state.inFlight = false;

      // 请求在途期间用户切换了周期：旧周期结果整批丢弃（不渲染、不落缓存），
      // 按新周期补跑——防止旧数据渲染进新视图、写错缓存键（离线回退时串数据）
      if (state.period !== period) { loadAll(); return; }

      // 任一接口 401 → 整页退回引导
      var results = [res.summary, res.daily, res.dailyCredit, res.byModel, res.byProvider, res.perf, res.hourly, res.hourlyCredit, res.byModelMonth].filter(Boolean);
      var unauthorized = results.some(function (r) {
        return r.status === 'rejected' && r.reason && r.reason.code === 'unauthorized';
      });
      if (unauthorized) {
        backToOnboarding('API Key 无效或已过期，请重新输入');
        return;
      }

      var anyFail = false;
      var restrictedFail = false; // 是否因 403 受限（封禁）失败 → 回退缓存展示

      // --- KPI（全周期统一走 summary，自带环比 compare） ---
      if (res.summary.status === 'fulfilled') {
        var v = res.summary.value;
        var d = v.data;
        // consumer 回显落缓存（403 时徽标可能拿不到，这里是最可靠的来源）
        if (v.consumer) {
          state.consumer = v.consumer;
          CACHE.saveConsumer(state.cfg.gatewayBaseUrl, v.consumer);
        }
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'summary', v);
        renderKpis({
          requestCount: d.request_count,
          totalTokens: (d.req_tokens || 0) + (d.rsp_tokens || 0),
          uncachedTokens: Math.max((d.req_tokens || 0) - (d.cached_tokens || 0), 0),
          cachedTokens: d.cached_tokens || 0,
          rspTokens: d.rsp_tokens,
          cacheHitRate: d.cache_hit_rate,
          cacheRateText: F.hitRate(d.cache_hit_rate),
          ttftMs: res.perf.status === 'fulfilled' ? extractTtft(res.perf.value) : null,
          compare: v.compare || null,
          compareLabel: COMPARE_LABELS[(v.compare || {}).window] || '环比'
        });
        setKpiState('ready');
        $('last-updated').textContent = '更新于 ' + F.timeOfDay(v.as_of);
      } else {
        anyFail = true;
        restrictedFail = restrictedFail || (res.summary.reason && res.summary.reason.code === 'restricted');
        // 403/网络失败 → 回退缓存渲染 KPI（若有快照）
        if (!renderSummaryFromCache()) {
          setKpiState('error', res.summary.reason && res.summary.reason.message);
        }
      }

      // --- 每日 Credit（与趋势横轴同日期范围；旧后端 404 静默回退本月 by-model） ---
      if (res.dailyCredit && res.dailyCredit.status === 'fulfilled') {
        state.cache.creditTrend = res.dailyCredit.value.data || [];
        state.cache.creditTrendPeriod = state.period;
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit', res.dailyCredit.value);
      } else {
        state.cache.creditTrend = null;
        state.cache.creditTrendPeriod = null;
        // 网络失败/旧后端 404：回退当前周期的 dailyCredit 快照；没有快照则用本月 by-model 兜底
        var creditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit');
        if (creditSnap) {
          state.cache.creditTrend = creditSnap.data.data || [];
          state.cache.creditTrendPeriod = state.period;
        }
      }

      // --- 每日趋势 ---
      handleTrend(res.daily);

      // --- 今日分时（含逐时 Credit；旧后端 404 时仅少一条线，不影响分时图） ---
      if (isToday) {
        if (res.hourlyCredit && res.hourlyCredit.status === 'fulfilled') {
          state.cache.hourlyCredit = res.hourlyCredit.value.data || [];
          CACHE.saveUsage(state.cfg.gatewayBaseUrl, 'today', 'hourlyCredit', res.hourlyCredit.value);
        } else {
          state.cache.hourlyCredit = null;
          var hourlyCreditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourlyCredit');
          if (hourlyCreditSnap) state.cache.hourlyCredit = hourlyCreditSnap.data.data || [];
        }
        handleHourly(res.hourly);
      }

      // --- 模型分布 / 明细表（共用 by-model） ---
      if (res.byModel.status === 'fulfilled') {
        var list = res.byModel.value.data || [];
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel', res.byModel.value);
        state.cache.model = list;
        state.tableRows = list;
        renderModelChart(list);
        renderTable(list);
        renderCreditKpi(list);
      } else {
        anyFail = true;
        restrictedFail = restrictedFail || (res.byModel.reason && res.byModel.reason.code === 'restricted');
        var byModelSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel');
        if (byModelSnap) {
          state.cache.model = byModelSnap.data.data || [];
          state.tableRows = state.cache.model;
          renderModelChart(state.cache.model);
          renderTable(state.cache.model);
          renderCreditKpi(state.cache.model);
        } else {
          setCardState($('card-model'), 'error', res.byModel.reason && res.byModel.reason.message);
          setCardState($('card-table'), 'error', res.byModel.reason && res.byModel.reason.message);
        }
      }

      // --- 供应商分布 ---
      if (res.byProvider.status === 'fulfilled') {
        var plist = res.byProvider.value.data || [];
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider', res.byProvider.value);
        state.cache.provider = plist;
        renderProviderChart(plist);
      } else {
        anyFail = true;
        restrictedFail = restrictedFail || (res.byProvider.reason && res.byProvider.reason.code === 'restricted');
        var byProviderSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider');
        if (byProviderSnap) {
          state.cache.provider = byProviderSnap.data.data || [];
          renderProviderChart(state.cache.provider);
        } else {
          setCardState($('card-provider'), 'error', res.byProvider.reason && res.byProvider.reason.message);
        }
      }

      // --- 本月 Credit 消耗速度（pacing，独立于分页） ---
      if (state.period === 'month') {
        state.cache.byModelMonth = res.byModel.status === 'fulfilled' ? (res.byModel.value.data || []) : null;
      } else if (res.byModelMonth && res.byModelMonth.status === 'fulfilled') {
        state.cache.byModelMonth = res.byModelMonth.value.data || [];
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, 'month', 'byModelMonth', res.byModelMonth.value);
      } else {
        state.cache.byModelMonth = null;
      }
      // 非本月分页且本月拉取失败 → 回退缓存月度快照
      if (state.period !== 'month' && !state.cache.byModelMonth) {
        var monthSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModelMonth');
        if (monthSnap) state.cache.byModelMonth = monthSnap.data.data || [];
      }
      if (state.period === 'month' && !state.cache.byModelMonth) {
        var monthSnap2 = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModel');
        if (monthSnap2) state.cache.byModelMonth = monthSnap2.data.data || [];
      }
      // 本月逐日 Credit 晚于趋势图数据到达：补渲染一次，让 Credit 折线接上
      rerenderTrendWithCredit();
      renderQuotaBar(state.cache.byModelMonth);

      // --- 失败 Header 提示 ---
      if (anyFail) {
        state.consecutiveFails++;
        if (restrictedFail) {
          var allFromCache = renderStatusFromCache();
          showHeaderNotice('API Key 被限制访问（403，可能因超量被临时封禁）' +
            (allFromCache ? '，当前展示最近一次成功获取的缓存数据' : ''), 'warn');
        } else {
          showHeaderNotice('部分数据加载失败，将在下次刷新时重试', 'warn');
        }
      } else {
        state.consecutiveFails = 0;
        hideHeaderNotice();
      }
    }).catch(function (err) {
      // 编排层异常兜底
      state.inFlight = false;
      // 在途期间切换过周期：本次失败同样过期，直接补跑新周期
      if (state.period !== period) { loadAll(); return; }
      state.consecutiveFails++;
      showHeaderNotice('刷新失败：' + ((err && err.message) || '未知错误'), 'warn');
    });
  }

  /** summary 快照回退渲染；成功返回 true（有快照且渲染了 KPI） */
  function renderSummaryFromCache() {
    var snap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'summary');
    if (!snap) return false;
    var v = snap.data, d = v.data;
    renderKpis({
      requestCount: d.request_count,
      totalTokens: (d.req_tokens || 0) + (d.rsp_tokens || 0),
      uncachedTokens: Math.max((d.req_tokens || 0) - (d.cached_tokens || 0), 0),
      cachedTokens: d.cached_tokens || 0,
      rspTokens: d.rsp_tokens,
      cacheHitRate: d.cache_hit_rate,
      cacheRateText: F.hitRate(d.cache_hit_rate),
      ttftMs: null,
      compare: v.compare || null,
      compareLabel: COMPARE_LABELS[(v.compare || {}).window] || '环比'
    });
    setKpiState('ready');
    $('last-updated').textContent = '更新于 ' + F.timeOfDay(v.as_of) + '（缓存 ' + F.dateTime(new Date(snap.at)) + '）';
    return true;
  }

  /**
   * 离线优先：用当前周期的缓存快照渲染全部数据区（KPI/趋势/分布/明细/月进度条）。
   * 返回是否有任一快照被渲染。后台请求完成后 loadAll 的 then 分支会覆盖为最新数据。
   */
  function renderCurrentPeriodFromCache() {
    var any = false;
    var trendFromCache = false;
    // KPI（summary 快照，含环比）
    if (renderSummaryFromCache()) any = true;
    // 每日 Credit（与 daily 同范围）快照；无快照时 renderTrendChart 回退本月 by-model
    var creditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit');
    if (creditSnap) {
      state.cache.creditTrend = creditSnap.data.data || [];
      state.cache.creditTrendPeriod = state.period;
    } else {
      state.cache.creditTrend = null;
      state.cache.creditTrendPeriod = null;
    }
    // 趋势图（daily 快照）
    var trendSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'daily');
    if (trendSnap) {
      state.cache.trend = trendSnap.data.data || [];
      renderTrendChart(state.cache.trend);
      trendFromCache = true;
      any = true;
    }
    // 分时图（hourly 仅今日周期）
    if (state.period === 'today') {
      var hourlyCreditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourlyCredit');
      state.cache.hourlyCredit = hourlyCreditSnap ? (hourlyCreditSnap.data.data || []) : null;
      var hourlySnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourly');
      if (hourlySnap) {
        state.cache.hourly = hourlySnap.data.data || [];
        renderHourlyChart(state.cache.hourly);
        any = true;
      }
    }
    // 模型分布 + 明细表（byModel 快照）
    var byModelSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel');
    if (byModelSnap) {
      state.cache.model = byModelSnap.data.data || [];
      state.tableRows = state.cache.model;
      renderModelChart(state.cache.model);
      renderTable(state.cache.model);
      renderCreditKpi(state.cache.model);
      any = true;
    }
    // 供应商分布
    var byProviderSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider');
    if (byProviderSnap) {
      state.cache.provider = byProviderSnap.data.data || [];
      renderProviderChart(state.cache.provider);
      any = true;
    }
    // 月进度条（byModelMonth 或月周期 byModel 快照）
    var monthSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModelMonth') ||
      CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModel');
    if (monthSnap) {
      state.cache.byModelMonth = monthSnap.data.data || [];
      renderQuotaBar(state.cache.byModelMonth);
      // 趋势图可能已先用 daily 快照渲染，本月逐日 Credit 到达后补一次折线
      if (trendFromCache) renderTrendChart(state.cache.trend);
      any = true;
    }
    return any;
  }

  /** 受限/失败时标注数据来源为缓存：所有卡片若为快照渲染，在 Header 时间处汇总标注 */
  function renderStatusFromCache() {
    var parts = [];
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'summary')) parts.push('KPI');
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel')) parts.push('明细');
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider')) parts.push('分布');
    return parts.length > 0;
  }

  function handleTrend(dailyResult) {
    if (dailyResult.status === 'fulfilled') {
      var rows = dailyResult.value.data || [];
      CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'daily', dailyResult.value);
      state.cache.trend = rows;
      renderTrendChart(rows);
    } else {
      var snap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'daily');
      if (snap) {
        state.cache.trend = snap.data.data || [];
        renderTrendChart(state.cache.trend);
      } else {
        // 无当前周期快照：清空趋势缓存，避免后续 Credit 补渲染把上一周期数据画回来
        state.cache.trend = null;
        setCardState($('card-trend'), 'error', dailyResult.reason && dailyResult.reason.message);
      }
    }
  }

  function handleHourly(hourlyResult) {
    if (hourlyResult && hourlyResult.status === 'fulfilled') {
      var rows = hourlyResult.value.data || [];
      CACHE.saveUsage(state.cfg.gatewayBaseUrl, 'today', 'hourly', hourlyResult.value);
      state.cache.hourly = rows;
      renderHourlyChart(rows);
    } else {
      var snap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourly');
      if (snap) {
        state.cache.hourly = snap.data.data || [];
        renderHourlyChart(state.cache.hourly);
      } else {
        setCardState($('card-hourly'), 'error', hourlyResult && hourlyResult.reason && hourlyResult.reason.message);
      }
    }
  }

  // ---------- 图表渲染 ----------
  function fmt() {
    return {
      abbrev: function (v) { return F.abbrev(v, state.cfg.numberStyle); },
      fullNumber: F.fullNumber, shortDate: F.shortDate, hourLabel: F.hourLabel,
      hitRate: F.hitRate, credit: F.credit
    };
  }

  function renderTrendChart(rows) {
    var card = $('card-trend');
    if (!rows.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    state.cache.trendPeriod = state.period;
    // 优先用 daily-credit（与横轴同日期范围，含跨月日期）；旧后端/请求失败时回退本月 by-model
    var creditReady = state.cache.creditTrend !== null && state.cache.creditTrendPeriod === state.period;
    var creditByDate;
    if (creditReady) {
      creditByDate = {};
      state.cache.creditTrend.forEach(function (d) {
        if (d && typeof d.credit === 'number') creditByDate[d.date] = d.credit;
      });
    } else {
      creditByDate = buildDailyCreditMap(state.cache.byModelMonth);
    }
    var sub = $('trend-sub');
    if (sub) sub.textContent = creditReady ? 'Credit 与横轴同范围' : 'Credit 本月 1 日至今（回退）';
    CH.setOption('trend', $('chart-trend'), CH.trendOption(rows, fmt(), creditByDate));
  }

  /** 逐日 Credit / 目录系数晚到后补画趋势图；只补当前周期，避免把上一周期缓存画回来 */
  function rerenderTrendWithCredit() {
    if (state.cache.trend && state.cache.trendPeriod === state.period) {
      renderTrendChart(state.cache.trend);
    }
  }

  function renderHourlyChart(rows) {
    var card = $('card-hourly');
    if (!rows.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    var creditByTs = null, hasCredit = false;
    if (state.cache.hourlyCredit) {
      creditByTs = {};
      state.cache.hourlyCredit.forEach(function (d) {
        if (d && typeof d.credit === 'number') {
          creditByTs[d.ts] = d.credit;
          hasCredit = true;
        }
      });
    }
    var sub = $('hourly-sub');
    if (sub) {
      sub.textContent = hasCredit ? 'Credit 逐时' : '';
      if (hasCredit) show(sub); else hide(sub);
    }
    CH.setOption('hourly', $('chart-hourly'), CH.hourlyOption(rows, fmt(), creditByTs));
  }

  function renderModelChart(list) {
    var card = $('card-model');
    if (!list.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    CH.setOption('model', $('chart-model'), CH.modelBarOption(list, fmt()));
  }

  function renderProviderChart(list) {
    var card = $('card-provider');
    if (!list.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    CH.setOption('provider', $('chart-provider'), CH.providerDonutOption(list, fmt()));
  }

  /** 主题切换后用缓存数据重建图表 */
  function renderCachedCharts() {
    if (state.cache.trend) renderTrendChart(state.cache.trend);
    if (state.cache.hourly && state.period === 'today') renderHourlyChart(state.cache.hourly);
    if (state.cache.model) renderModelChart(state.cache.model);
    if (state.cache.provider) renderProviderChart(state.cache.provider);
  }

  // ---------- 可用模型目录（/v1/models） ----------
  /** 当前 state.modelCatalog 是否来自本次会话成功同步（而非 403 回退缓存） */
  function isFreshCatalog() {
    return state.catalogSyncedAt && (Date.now() - state.catalogSyncedAt.getTime()) < 5 * 60 * 1000;
  }

  /** 落库模型目录并构建 Credit 映射（models: [{id, credit, creditHistory}]） */
  function setModelCatalog(models) {
    state.modelCatalog = models;
    var cur = {}, hist = {};
    models.forEach(function (m) {
      if (m && m.id) { cur[m.id] = m.credit; hist[m.id] = m.creditHistory || []; }
    });
    state.creditMap = cur;
    state.creditHistMap = hist;
  }

  // ---------- 目录排序（模型 / Credit 系数，各自三态：不排序 → 正序 → 倒序） ----------
  // 两个维度互斥：同一时刻只有一个维度参与排序，另一个回到「不排序」；
  // 同维度内正/倒序也互斥，一个按钮循环三态。取值：none / model-asc / model-desc / credit-asc / credit-desc
  var CATALOG_SORT_STORE = 'blueregion-usage.catalog-sort.v1';
  var CATALOG_SORT_STATES = ['none', 'model-asc', 'model-desc', 'credit-asc', 'credit-desc'];
  // 旧版本（四按钮独立正/倒序）的存储值迁移，避免升级后丢失用户选择
  var CATALOG_SORT_LEGACY = { 'name-asc': 'model-asc', 'name-desc': 'model-desc' };
  var CATALOG_SORT_NAMES = { model: '模型', credit: 'Credit 系数' };
  var CATALOG_SORT_LABELS = {
    'none': '不排序（网关返回的原始顺序）',
    'model-asc': '模型名称正序（A→Z）',
    'model-desc': '模型名称倒序（Z→A）',
    'credit-asc': 'Credit 系数正序（便宜在前）',
    'credit-desc': 'Credit 系数倒序（贵在前）'
  };

  /** 读取上次选择的排序状态；localStorage 不可用或值非法时回落「Credit 系数正序」（便宜在前） */
  function readCatalogSort() {
    try {
      var v = window.localStorage.getItem(CATALOG_SORT_STORE);
      if (CATALOG_SORT_LEGACY[v]) v = CATALOG_SORT_LEGACY[v];
      if (v && CATALOG_SORT_STATES.indexOf(v) >= 0) return v;
    } catch (e) { /* localStorage 不可用：用默认值 */ }
    return 'credit-asc';
  }

  /** 记住排序状态（失败静默：仅本次会话有效） */
  function saveCatalogSort(v) {
    try { window.localStorage.setItem(CATALOG_SORT_STORE, v); } catch (e) { /* ignore */ }
  }

  /** 解析排序状态为 { key, dir }（key: model/credit，dir: 1 正序 / -1 倒序；不排序时 key=null） */
  function parseCatalogSort(v) {
    if (v !== 'none' && CATALOG_SORT_STATES.indexOf(v) >= 0) {
      return { key: v.slice(0, v.indexOf('-')), dir: v.slice(-3) === 'asc' ? 1 : -1 };
    }
    return { key: null, dir: 0 };
  }

  /** 三态循环：切到另一维度 → 该维度正序；同维度 正序 → 倒序 → 不排序 → 正序 */
  function nextCatalogSort(key) {
    var cur = parseCatalogSort(state.catalogSort);
    if (cur.key !== key) return key + '-asc';
    if (cur.dir === 1) return key + '-desc';
    return 'none';
  }

  /** 模型名比较：大小写不敏感；同名不同大小写时按原串定序，保证结果稳定 */
  function compareCatalogName(a, b) {
    var ka = a.id.toLowerCase(), kb = b.id.toLowerCase();
    return ka > kb ? 1 : ka < kb ? -1 : (a.id > b.id ? 1 : -1);
  }

  /** 模型当前生效 Credit 系数（无则 null） */
  function catalogCredit(m) {
    return (m && typeof m.credit === 'number') ? m.credit : null;
  }

  /** 按排序状态比较两个模型：同值/无系数时以模型名正序兜底，
   *  系数缺失的模型恒排末尾（不随正/倒序翻转） */
  function compareCatalog(a, b, sortState) {
    var s = parseCatalogSort(sortState);
    if (!s.key) return 0;
    if (s.key === 'model') return compareCatalogName(a, b) * s.dir;
    var va = catalogCredit(a), vb = catalogCredit(b);
    if (va === null) return vb === null ? compareCatalogName(a, b) : 1;
    if (vb === null) return -1;
    return (va === vb) ? compareCatalogName(a, b) : (va - vb) * s.dir;
  }

  /** 同步两列表头（三态按钮）的箭头/高亮/title，以及网格悬停说明 */
  function syncCatalogSortUI() {
    var cur = parseCatalogSort(state.catalogSort);
    Array.prototype.forEach.call(document.querySelectorAll('#catalog-list .catalog-list-head .cat-col'), function (b) {
      var key = b.getAttribute('data-cat-sort');
      var dir = (cur.key === key) ? cur.dir : 0;
      var arrow = b.querySelector('.cat-sort-dir');
      if (arrow) arrow.textContent = dir === 1 ? '↑' : dir === -1 ? '↓' : '↕';
      b.classList.toggle('active', dir !== 0);
      b.setAttribute('aria-pressed', dir !== 0 ? 'true' : 'false');
      b.setAttribute('aria-label', CATALOG_SORT_NAMES[key] + '，当前' +
        (dir === 1 ? '正序' : dir === -1 ? '倒序' : '未排序') + '，点击切换排序');
      b.title = (dir === 1 ? '当前：正序，点击切为倒序' : dir === -1 ? '当前：倒序，点击切为不排序'
        : '当前：不排序，点击切为正序') + '（按' + CATALOG_SORT_NAMES[key] + '排序）';
    });
    var grid = $('catalog-grid');
    if (grid) {
      grid.title = '当前排序：' + (CATALOG_SORT_LABELS[state.catalogSort] || CATALOG_SORT_LABELS['credit-asc']) +
        '；系数颜色越暖表示越贵（青绿=便宜 → 橙红=贵），悬停系数查看生效历史';
    }
  }

  // ---------- 可用模型栏：展开 / 收起到侧边 ----------
  var CATALOG_RAIL_STORE = 'blueregion-usage.catalog-rail.v1';
  // 与 CSS 断点一致：<1200px 侧栏改为通铺在内容上方，默认收起
  var CATALOG_RAIL_NARROW = '(max-width: 1199px)';
  var railResizeTimer = null;
  var headerResizeObserver = null;

  /** 页头是 sticky 的：把页头高度写进 CSS 变量 --panel-header-h，
   *  侧栏 sticky 时停靠在页头下方（否则滚动后会被页头盖住） */
  function watchHeaderHeight() {
    var header = document.querySelector('.panel-header');
    if (!header) return;
    var apply = function () {
      document.documentElement.style.setProperty('--panel-header-h', header.offsetHeight + 'px');
    };
    apply();
    if (headerResizeObserver) headerResizeObserver.disconnect();
    if (window.ResizeObserver) {
      headerResizeObserver = new ResizeObserver(apply);
      headerResizeObserver.observe(header);
    } else {
      window.addEventListener('resize', apply);
    }
  }

  /** 读取侧栏展开状态；没存过时桌面默认展开、窄屏默认收起（窄屏侧栏会挤占主内容） */
  function readRailCollapsed() {
    try {
      var v = window.localStorage.getItem(CATALOG_RAIL_STORE);
      if (v === 'collapsed') return true;
      if (v === 'open') return false;
    } catch (e) { /* localStorage 不可用：用默认值 */ }
    return window.matchMedia ? window.matchMedia(CATALOG_RAIL_NARROW).matches : false;
  }

  /** 应用侧栏展开/收起；persist=true 时记住选择（按钮文案、aria 与图表重排一并处理） */
  function applyRailState(collapsed, persist) {
    var rail = $('card-catalog');
    if (!rail) return;
    rail.classList.toggle('collapsed', collapsed);
    // 内容居中补偿按侧栏实际占宽计算，收起时同步给 CSS 变量
    var shell = document.querySelector('.panel-shell');
    if (shell) shell.classList.toggle('rail-collapsed', collapsed);
    var btn = $('catalog-toggle');
    if (btn) {
      btn.textContent = collapsed ? '»' : '«';
      btn.title = collapsed ? '展开可用模型栏' : '收起到侧边';
      btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    }
    if (persist) {
      try {
        window.localStorage.setItem(CATALOG_RAIL_STORE, collapsed ? 'collapsed' : 'open');
      } catch (e) { /* ignore */ }
    }
    // 主内容宽度变了：ResizeObserver 通常已触发重排，这里在宽度动画结束后再兜底一次
    clearTimeout(railResizeTimer);
    railResizeTimer = setTimeout(function () {
      if (window.BRU && window.BRU.charts) window.BRU.charts.resizeAll();
    }, 220);
  }

  function initCatalogRail() {
    applyRailState(readRailCollapsed(), false);
    var btn = $('catalog-toggle');
    if (btn) {
      btn.addEventListener('click', function () {
        applyRailState(!$('card-catalog').classList.contains('collapsed'), true);
      });
    }
  }

  /** 左侧可用模型栏：两列纵向列表（模型名 / 当前生效 Credit 系数，两位小数），
   *  排序由 state.catalogSort 决定（模型 / Credit 系数，各自 不排序 / 正序 / 倒序 三态，互斥）；
   *  系数色阶呈现贵贱（青绿=便宜 → 橙红=贵），悬停系数看生效历史；
   *  使用缓存目录时标题标记最近同步时间 */
  function renderModelCatalog(models) {
    var note = $('catalog-sync-note');
    if (note) {
      if (state.catalogSyncedAt && !isFreshCatalog()) {
        note.textContent = '（缓存 · 同步于 ' + F.dateTime(state.catalogSyncedAt) + '）';
        note.title = '当前为最近一次成功同步的模型目录缓存（/v1/models 暂不可用）';
        show(note);
      } else {
        note.textContent = '';
        note.title = '';
        hide(note);
      }
    }
    $('catalog-count').textContent = models.length ? '（' + models.length + ' 个）' : '';
    var box = $('catalog-grid');
    box.innerHTML = '';
    syncCatalogSortUI();
    if (!models.length) {
      var empty = document.createElement('div');
      empty.className = 'catalog-empty';
      empty.textContent = '暂无可用模型';
      box.appendChild(empty);
      return;
    }
    // 两列纵向列表：每行 = 模型名（左，超长省略）+ 当前生效 Credit 系数（右），表头在 HTML 里固定一行
    var items = models.slice();
    if (state.catalogSort !== 'none') {
      items.sort(function (a, b) { return compareCatalog(a, b, state.catalogSort); });
    }
    var val = catalogCredit;
    var nums = items.map(val).filter(function (v) { return v !== null; });
    var lo = Math.min.apply(null, nums), hi = Math.max.apply(null, nums);
    var colorOf = function (v) {
      if (v === null) return '';
      var t = hi > lo ? (v - lo) / (hi - lo) : 0;
      return 'hsl(' + (155 - t * 125).toFixed(0) + ', 62%, 38%)';  // 155 青绿 -> 30 橙红
    };
    items.forEach(function (m) {
      var item = document.createElement('div');
      item.className = 'cat-item';
      var idEl = document.createElement('span');
      idEl.className = 'cat-id mono';
      idEl.textContent = m.id;
      idEl.title = m.id;
      var v = val(m);
      var cEl = document.createElement('span');
      cEl.className = 'cat-credit';
      cEl.textContent = v === null ? '--' : v.toFixed(2);
      cEl.style.color = colorOf(v);
      var hist = state.creditHistMap[m.id] || [];
      if (hist.length) {
        cEl.title = '系数生效历史：' + hist.map(function (h) {
          return h.from + ' 起 ' + Number(h.credit).toFixed(2);
        }).join(' → ');
      } else if (v !== null) {
        cEl.title = '当前生效 Credit 系数';
      }
      item.appendChild(idEl);
      item.appendChild(cEl);
      box.appendChild(item);
    });
  }

  // ---------- 明细表 ----------
  var SORT_KEYS = {
    model: function (r) { return r.model; },
    request_count: function (r) { return r.request_count; },
    input_uncached: function (r) { return r._uncached; },
    cached_tokens: function (r) { return r.cached_tokens; },
    rsp_tokens: function (r) { return r.rsp_tokens; },
    total_tokens: function (r) { return r.total_tokens; },
    cache_hit_rate: function (r) { return r._cacheRate; },
    credit: function (r) { return r._credit; },
    credit_input: function (r) { return r._creditInput; },
    credit_cached: function (r) { return r._creditCached; },
    credit_output: function (r) { return r._creditOutput; },
    share: function (r) { return r.share }
  };

  function renderTable(list) {
    var card = $('card-table');
    if (!list.length) { setCardState(card, 'empty'); renderTbody([]); return; }
    setCardState(card, 'ready');
    // by-model 已返回 cached_tokens：拆 输入(未命中) = req - cached，命中率逐模型可算；
    // Credit 按日分段：Σ 当日总Tokens × 当日生效系数 ÷ 1e6（无 daily/系数时降级，见 modelCreditUsage）
    var rows = list.map(function (r) {
      var c = Object.assign({}, r);
      var cached = r.cached_tokens || 0;
      c._uncached = Math.max((r.req_tokens || 0) - cached, 0);
      c._cacheRate = r.req_tokens > 0 ? cached / r.req_tokens : null;
      c._credit = modelCreditUsage(r);
      c._creditBreakdown = r.credit_breakdown || null;
      c._creditInput = r.credit_breakdown ? r.credit_breakdown.input : null;
      c._creditCached = r.credit_breakdown ? r.credit_breakdown.cached : null;
      c._creditOutput = r.credit_breakdown ? r.credit_breakdown.output : null;
      return c;
    });
    state.tableRows = rows;
    sortAndRender();
  }

  function sortAndRender() {
    var key = state.tableSort.key, dir = state.tableSort.dir;
    var getter = SORT_KEYS[key] || SORT_KEYS.total_tokens;
    var rows = state.tableRows.slice().sort(function (a, b) {
      var va = getter(a), vb = getter(b);
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (typeof va === 'string') return va.localeCompare(vb) * dir;
      return (va - vb) * dir;
    });
    renderTbody(rows);
    // 更新列头排序指示
    var ths = document.querySelectorAll('#model-table th[data-key]');
    Array.prototype.forEach.call(ths, function (th) {
      th.classList.remove('sort-asc', 'sort-desc');
      if (th.getAttribute('data-key') === key) {
        th.classList.add(dir === 1 ? 'sort-asc' : 'sort-desc');
      }
    });
  }

  function renderTbody(rows) {
    var tbody = $('model-tbody');
    tbody.innerHTML = '';
    rows.forEach(function (r) {
      var tr = document.createElement('tr');
      tr.appendChild(td(r.model));
      tr.appendChild(td(F.fullNumber(r.request_count), 'num'));
      tr.appendChild(td(F.fullNumber(r._uncached), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.cached_tokens || 0), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.rsp_tokens), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.total_tokens), 'num col-tokens'));
      var cTd = td(F.credit(r._credit), 'num col-credit');
      if (r._creditBreakdown) {
        var b = r._creditBreakdown;
        cTd.title = '输入未命中 ' + b.input.toFixed(4) + ' · 缓存命中 ' + b.cached.toFixed(4) +
                    ' · 输出 ' + b.output.toFixed(4) + ' Credit';
      } else if (r._credit === null) {
        cTd.title = '后端未提供计量数据（目录外模型 / 价目或折扣缺失）';
      }
      tr.appendChild(td(F.credit(r._creditInput), 'num col-credit'));
      tr.appendChild(td(F.credit(r._creditCached), 'num col-credit'));
      tr.appendChild(td(F.credit(r._creditOutput), 'num col-credit'));
      tr.appendChild(cTd);
      tr.appendChild(td(r._cacheRate === null ? '--' : F.hitRate(r._cacheRate), 'num'));
      tr.appendChild(td(F.hitRate(r.share), 'num'));
      tbody.appendChild(tr);
    });
  }

  function td(text, cls) {
    var el = document.createElement('td');
    el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }

  // ---------- CSV 导出 ----------
  function exportCsv() {
    if (!state.tableRows.length) return;
    var header = ['模型', '请求数', '输入 Tokens（缓存未命中）', '输入 Tokens（缓存命中）', '输出 Tokens', 'Tokens 合计', 'Credit 输入（缓存未命中）', 'Credit 输入（缓存命中）', 'Credit 输出', 'Credit 合计', '缓存命中率', '占比'];
    var key = state.tableSort.key, dir = state.tableSort.dir;
    var getter = SORT_KEYS[key] || SORT_KEYS.total_tokens;
    var rows = state.tableRows.slice().sort(function (a, b) {
      var va = getter(a), vb = getter(b);
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (typeof va === 'string') return va.localeCompare(vb) * dir;
      return (va - vb) * dir;
    });
    var lines = [header.join(',')];
    rows.forEach(function (r) {
      lines.push([
        csvEscape(r.model),
        r.request_count,
        r._uncached,
        r.cached_tokens || 0,
        r.rsp_tokens,
        r.total_tokens,
        r._creditInput === null ? '--' : r._creditInput.toFixed(4),
        r._creditCached === null ? '--' : r._creditCached.toFixed(4),
        r._creditOutput === null ? '--' : r._creditOutput.toFixed(4),
        r._credit === null ? '--' : r._credit.toFixed(4),
        r._cacheRate === null ? '--' : F.hitRate(r._cacheRate),
        F.hitRate(r.share)
      ].join(','));
    });
    // UTF-8 BOM 保证 Excel 打开中文不乱码
    var blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'usage-models-' + state.period + '-' + F.todayStr() + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  function csvEscape(s) {
    s = String(s == null ? '' : s);
    if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  // ---------- 手动刷新（10 秒冷却） ----------
  function manualRefresh() {
    if (state.cooldownLeft > 0) return;
    // 请求在途时点击不生效（loadAll 会早退），也不启动冷却，避免白锁 10 秒
    if (state.inFlight) return;
    loadAll();
    state.cooldownLeft = 10;
    var btn = $('btn-refresh');
    btn.disabled = true;
    tickCooldown();
  }

  function tickCooldown() {
    var btn = $('btn-refresh');
    if (state.cooldownLeft <= 0) {
      btn.disabled = false;
      btn.textContent = '刷新';
      return;
    }
    btn.textContent = '刷新(' + state.cooldownLeft + 's)';
    state.cooldownLeft--;
    state.cooldownTimer = setTimeout(tickCooldown, 1000);
  }

  // ---------- Header 提示 ----------
  function showHeaderNotice(msg, kind) {
    var el = $('header-notice');
    el.textContent = msg;
    el.className = 'header-notice notice-' + (kind || 'info');
    show(el);
  }
  function hideHeaderNotice() { hide($('header-notice')); }

  // ---------- 连通徽标 ----------
  /**
   * 调稳定的 /v1/models 探测连通性：
   * 成功 → 绿勾 + 消费者 ID，落库目录并写缓存；403（超量封禁等）→ 橙色受限徽标，
   * 目录回退 localStorage 缓存（无缓存则空目录），仍然进面板查用量；
   * 其他失败 → 红叉 + 未连接
   */
  function refreshConnBadge() {
    var badge = $('header-conn'), label = $('header-consumer');
    if (!badge || !state.cfg) return;
    badge.className = 'conn-badge conn-pending';
    label.textContent = '连接中…';
    badge.title = '正在调用 /v1/models 检测网关连通性…';
    API.testConnection(state.cfg).then(function (r) {
      if (r.ok && !r.restricted) {
        state.consumer = r.consumer;
        CACHE.saveConsumer(state.cfg.gatewayBaseUrl, r.consumer);
        setModelCatalog(r.models);
        state.catalogSyncedAt = new Date();
        CACHE.saveCatalog(state.cfg.gatewayBaseUrl, r.models);
        badge.className = 'conn-badge conn-ok';
        label.textContent = r.consumer || '已连接';
        badge.title = '已连接网关，鉴权通过\n消费者：' + (r.consumer || '-') +
          '\n可用模型 ' + r.models.length + ' 个：' + r.modelIds.join('、');
        renderModelCatalog(r.models);
        // 目录载入后 Credit 系数才可用，补渲染用量卡/趋势 Credit 折线/月进度条（消除与 by-model 的竞态）
        if (state.cache.model) renderCreditKpi(state.cache.model);
        rerenderTrendWithCredit();
        if (state.cache.byModelMonth) renderQuotaBar(state.cache.byModelMonth);
      } else if (r.ok && r.restricted) {
        // Key 有效但被限制（如超量临时封禁）：consumer/目录回退缓存，用量接口照常尝试
        var cached = CACHE.readCatalog(state.cfg.gatewayBaseUrl);
        state.consumer = CACHE.readConsumer(state.cfg.gatewayBaseUrl) || '';
        if (cached) {
          setModelCatalog(cached.models);
          state.catalogSyncedAt = new Date(cached.syncedAt);
          renderModelCatalog(cached.models);
        } else {
          setModelCatalog([]);
          state.catalogSyncedAt = null;
          renderModelCatalog([]);
        }
        badge.className = 'conn-badge conn-restricted';
        label.textContent = state.consumer || '受限访问';
        badge.title = '网关鉴权通过，但 /v1/models 返回 403（Key 可能因超量被临时封禁）\n' +
          '消费者：' + (state.consumer || '未知（无缓存）') +
          '\n模型目录' + (cached ? '来自缓存（同步于 ' + F.dateTime(state.catalogSyncedAt) + '）' : '暂无缓存可用') +
          '\n用量数据若拉取失败将展示最近缓存';
        if (state.cache.model) renderCreditKpi(state.cache.model);
        rerenderTrendWithCredit();
        if (state.cache.byModelMonth) renderQuotaBar(state.cache.byModelMonth);
      } else {
        badge.className = 'conn-badge conn-fail';
        label.textContent = '未连接';
        badge.title = '网关连通性检测失败：' + ((r.error && r.error.message) || '未知错误');
      }
    });
  }

  // ---------- 引导视图 ----------
  function initOnboarding() {
    var keyInput = $('onboard-key');
    $('onboard-toggle-key').addEventListener('click', function () {
      var isPwd = keyInput.type === 'password';
      keyInput.type = isPwd ? 'text' : 'password';
      this.textContent = isPwd ? '隐藏' : '显示';
    });

    $('onboard-test').addEventListener('click', function () {
      var btn = this;
      var err = $('onboard-error');
      hide(err);
      var cfg = Object.assign({}, C.DEFAULTS, {
        gatewayBaseUrl: $('onboard-url').value.trim(),
        apiKey: keyInput.value.trim(),
        dailyCreditLimit: numField($('onboard-daily-limit')),
        weeklyCreditLimit: numField($('onboard-weekly-limit')),
        monthlyCreditLimit: numField($('onboard-monthly-limit'))
      });
      var v = C.validate(cfg);
      if (!v.ok) { err.textContent = v.errors[0]; show(err); return; }

      btn.disabled = true;
      btn.textContent = '测试中…';
      API.testConnection(cfg).then(function (r) {
        btn.disabled = false;
        btn.textContent = '测试连接';
        if (r.ok && !r.restricted) {
          state.cfg = cfg;
          state.consumer = r.consumer;
          setModelCatalog(r.models);
          // 询问是否记住到 localStorage
          if (confirm('连接成功！网关鉴权通过\n消费者：' + (r.consumer || '-') +
            '\n可用模型 ' + r.models.length + ' 个：' + r.modelIds.join('、') +
            '\n\n是否将配置保存到浏览器 localStorage？\n（下次打开免输入；选择"取消"则仅本次会话生效）')) {
            C.saveLocal(cfg);
          }
          enterPanel();
        } else if (r.ok && r.restricted) {
          // 403：Key 有效但被限制（如超量临时封禁），放行进面板；consumer/目录回退缓存
          state.cfg = cfg;
          var cached = CACHE.readCatalog(cfg.gatewayBaseUrl);
          state.consumer = CACHE.readConsumer(cfg.gatewayBaseUrl) || '';
          if (cached) {
            setModelCatalog(cached.models);
            state.catalogSyncedAt = new Date(cached.syncedAt);
          } else {
            setModelCatalog([]);
            state.catalogSyncedAt = null;
          }
          enterPanel();
        } else {
          var e = r.error || {};
          if (e.code === 'unauthorized') {
            err.textContent = 'API Key 无效（401），请检查后重试';
          } else if (e.code === 'network' || e.code === 'timeout') {
            err.textContent = e.message + '。若通过 file:// 打开，请确认网关已放行 CORS（Access-Control-Allow-Origin: *）';
          } else {
            err.textContent = e.message || '连接失败';
          }
          show(err);
        }
      });
    });
  }

  function enterPanel() {
    switchView('panel');
    applyTheme(false);
    watchHeaderHeight(); // 面板刚可见时页头高度才可测，进入面板后再量一次
    preloadFromCache();
    refreshConnBadge();
    loadAll();
  }

  /** 离线优先：进面板同步预载缓存 consumer/目录（testConnection 未返回时也能渲染 Credit 与目录表） */
  function preloadFromCache() {
    if (!state.cfg) return;
    if (!state.consumer) state.consumer = CACHE.readConsumer(state.cfg.gatewayBaseUrl) || '';
    if (!state.modelCatalog.length) {
      var cat = CACHE.readCatalog(state.cfg.gatewayBaseUrl);
      if (cat) {
        setModelCatalog(cat.models);
        state.catalogSyncedAt = new Date(cat.syncedAt);
        renderModelCatalog(cat.models);
      }
    }
  }

  // ---------- 设置抽屉 ----------
  function openDrawer() {
    var cfg = state.cfg || C.load();
    $('set-url').value = cfg.gatewayBaseUrl || '';
    $('set-key').value = cfg.apiKey || '';
    $('set-trenddays').value = cfg.trendDays || 14;
    $('set-theme').value = cfg.theme || 'auto';
    $('set-numstyle').value = cfg.numberStyle || 'wan';
    $('set-daily-limit').value = cfg.dailyCreditLimit == null ? '' : cfg.dailyCreditLimit;
    $('set-weekly-limit').value = cfg.weeklyCreditLimit == null ? '' : cfg.weeklyCreditLimit;
    $('set-monthly-limit').value = cfg.monthlyCreditLimit == null ? '' : cfg.monthlyCreditLimit;
    $('set-masked').textContent = cfg.apiKey ? '当前 Key：' + F.maskKey(cfg.apiKey) : '';
    hide($('set-message'));
    show($('drawer-mask'));
    show($('drawer'));
  }

  function closeDrawer() {
    hide($('drawer-mask'));
    hide($('drawer'));
  }

  /** 数字输入读取：空串返回 ''（语义=不限），否则返回 Number（负数交由校验层拦截） */
  function numField(input) {
    var v = String(input.value || '').trim();
    if (v === '') return '';
    return Number(v);
  }

  function drawerCollect() {
    return {
      gatewayBaseUrl: $('set-url').value.trim(),
      apiKey: $('set-key').value.trim(),
      trendDays: Number($('set-trenddays').value),
      theme: $('set-theme').value,
      numberStyle: $('set-numstyle').value,
      dailyCreditLimit: numField($('set-daily-limit')),
      weeklyCreditLimit: numField($('set-weekly-limit')),
      monthlyCreditLimit: numField($('set-monthly-limit'))
    };
  }

  function drawerMessage(msg, ok) {
    var el = $('set-message');
    el.textContent = msg;
    el.className = 'drawer-message ' + (ok ? 'msg-ok' : 'msg-error');
    show(el);
  }

  function initDrawer() {
    $('btn-settings').addEventListener('click', openDrawer);
    $('drawer-close').addEventListener('click', closeDrawer);
    $('drawer-mask').addEventListener('click', closeDrawer);

    var keyInput = $('set-key');
    $('set-toggle-key').addEventListener('click', function () {
      var isPwd = keyInput.type === 'password';
      keyInput.type = isPwd ? 'text' : 'password';
      this.textContent = isPwd ? '隐藏' : '显示';
    });

    $('set-test').addEventListener('click', function () {
      var cfg = drawerCollect();
      var v = C.validate(cfg);
      if (!v.ok) { drawerMessage(v.errors[0]); return; }
      var btn = this;
      btn.disabled = true;
      btn.textContent = '测试中…';
      API.testConnection(cfg).then(function (r) {
        btn.disabled = false;
        btn.textContent = '测试连接';
        if (r.ok && !r.restricted) {
          drawerMessage('连接成功 · 消费者 ' + (r.consumer || '-') +
            ' · 可用模型 ' + r.models.length + ' 个：' + r.modelIds.join('、'), true);
        } else if (r.ok && r.restricted) {
          drawerMessage('鉴权通过，但 /v1/models 返回 403（Key 可能因超量被临时封禁）；用量查询不受影响', true);
        } else {
          drawerMessage((r.error && r.error.message) || '连接失败');
        }
      });
    });

    $('set-save').addEventListener('click', function () {
      var cfg = drawerCollect();
      var v = C.validate(cfg);
      if (!v.ok) { drawerMessage(v.errors[0]); return; }
      C.saveLocal(cfg);
      state.cfg = cfg;
      applyTheme(true);
      refreshConnBadge();
      drawerMessage('已保存到浏览器 localStorage', true);
      setTimeout(function () { closeDrawer(); loadAll(); }, 600);
    });

    $('set-clear').addEventListener('click', function () {
      C.clearLocal();
      drawerMessage('已清除浏览器中保存的配置（config.js 仍生效）', true);
    });
  }
  // ---------- 启动 ----------
  function init() {
    // http:// 协议打开的黄色警告横幅（file:// 与 https:// 不提示）
    if (location.protocol === 'http:') show($('insecure-banner'));

    // Credit 计量口径升级公告：点击关闭并记忆（一次性提示）
    var up = $('upgrade-notice');
    if (up && !localStorage.getItem('notice-credit-v2-dismissed')) {
      up.title = '点击关闭且不再提示';
      up.addEventListener('click', function () {
        localStorage.setItem('notice-credit-v2-dismissed', '1');
        hide(up);
      });
      show(up);
    }

    // 周期切换
    Array.prototype.forEach.call(document.querySelectorAll('#period-seg button'), function (btn) {
      btn.addEventListener('click', function () {
        var p = this.getAttribute('data-period');
        if (p === state.period) return;
        state.period = p;
        Array.prototype.forEach.call(document.querySelectorAll('#period-seg button'), function (b) {
          b.classList.toggle('active', b.getAttribute('data-period') === p);
        });
        loadAll();
      });
    });

    // 主题切换
    ['light', 'dark', 'auto'].forEach(function (t) {
      $('theme-' + t).addEventListener('click', function () { setTheme(t); });
    });

    $('btn-refresh').addEventListener('click', manualRefresh);
    $('btn-export').addEventListener('click', exportCsv);

    // 表格排序
    Array.prototype.forEach.call(document.querySelectorAll('#model-table th[data-key]'), function (th) {
      th.addEventListener('click', function () {
        var key = this.getAttribute('data-key');
        if (state.tableSort.key === key) state.tableSort.dir *= -1;
        else state.tableSort = { key: key, dir: key === 'model' ? 1 : -1 };
        sortAndRender();
      });
    });

    // 可用模型目录排序：直接点列头（模型 / Credit 系数），每个列头三态循环（不排序 → 正序 → 倒序），
    // 两列互斥；记住上次选择，切换即本地重排（无需重新请求）
    state.catalogSort = readCatalogSort();
    syncCatalogSortUI();
    Array.prototype.forEach.call(document.querySelectorAll('#catalog-list .catalog-list-head .cat-col'), function (btn) {
      btn.addEventListener('click', function () {
        var key = this.getAttribute('data-cat-sort');
        if (!CATALOG_SORT_NAMES[key]) return;
        var next = nextCatalogSort(key);
        if (next === state.catalogSort) return;
        state.catalogSort = next;
        saveCatalogSort(next);
        if (state.modelCatalog.length) renderModelCatalog(state.modelCatalog);
        else syncCatalogSortUI();
      });
    });

    initOnboarding();
    initDrawer();
    initQuotaCard();
    initCatalogRail();
    watchHeaderHeight();
    applyTheme(false);

    // 配置加载与校验：localStorage > config.js
    var cfg = C.load();
    var v = C.validate(cfg);
    if (v.ok) {
      state.cfg = {
        gatewayBaseUrl: cfg.gatewayBaseUrl.trim().replace(/\/+$/, ''),
        apiKey: cfg.apiKey.trim(),
        trendDays: cfg.trendDays !== undefined ? Number(cfg.trendDays) : 14,
        theme: cfg.theme || 'auto',
        numberStyle: cfg.numberStyle || 'wan',
        dailyCreditLimit: toNum(cfg.dailyCreditLimit),
        weeklyCreditLimit: toNum(cfg.weeklyCreditLimit),
        monthlyCreditLimit: toNum(cfg.monthlyCreditLimit)
      };
      enterPanel();
    } else {
      // 预填已有值，展示首个错误原因
      $('onboard-url').value = cfg.gatewayBaseUrl || '';
      $('onboard-key').value = cfg.apiKey || '';
      if (cfg.gatewayBaseUrl || cfg.apiKey) {
        var err = $('onboard-error');
        err.textContent = '配置校验未通过：' + v.errors[0];
        show(err);
      }
      switchView('onboarding');
    }
  }

  // ECharts 未加载成功时进入面板会报错，这里兜底提示
  if (!window.echarts) {
    window.addEventListener('load', function () {
      if (!window.echarts) {
        var err = $('onboard-error');
        if (err) { err.textContent = 'ECharts 加载失败（CDN 不可达），图表将无法显示'; }
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
