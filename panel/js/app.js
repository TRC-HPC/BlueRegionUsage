/**
 * View switching, data orchestration, manual refresh
 * Views: #view-onboarding (onboarding) / #view-panel (panel)
 * Token accounting: req_tokens includes cache hits (OpenAI convention); the display splits it into
 *   input (cache miss) = req_tokens - cached_tokens, input (cache hit), output
 * Credit accounting: metered server-side — the per-row credit of by-model is read directly (discounted unit price x categorized tokens,
 *   summed in segments by the price in effect each day; price list/discounts never leave the server); the trend chart prefers the per-day values of daily-credit
 *   (same range as the x-axis), falling back to daily[].credit of this month's by-model when an old backend lacks that endpoint;
 *   when a row has no credit (old backend), fall back to per-day segments: daily total Tokens x that day's effective coefficient / 1 million,
 *   the coefficient history comes from credit_history of /v1/models (effective over [from, next from));
 *   with no history either (old catalog), fall back to total x current coefficient; if none apply, return null (shown as --)
 */
(function () {
  'use strict';

  var C = window.BRU.config;
  var F = window.BRU.format;
  var API = window.BRU.api;
  var CH = window.BRU.charts;

  // Promise.allSettled fallback (ES2020 feature; older engines degrade to an equivalent implementation)
  // Note: the native method must be called with this=Promise; it cannot be destructured directly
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

  // Period semantics: today/week/month are all calendar-aligned (the backend splits on UTC+8).
  // KPIs use summary(window) (with the compare period); daily feeds the trend chart (week = Monday to today, month = 1st to today);
  // performance's hours = hours from the period start to now (rounded up); today additionally fetches hourly buckets
  function periodParams(key) {
    var now = new Date();
    if (key === 'week') {
      var wd = (now.getDay() + 6) % 7;  // Monday=0 ... Sunday=6
      return { window: 'week', days: wd + 1, hours: wd * 24 + now.getHours() + 1 };
    }
    if (key === 'month') {
      var dom = now.getDate();
      return { window: 'month', days: dom, hours: (dom - 1) * 24 + now.getHours() + 1 };
    }
    return { window: 'today', days: null, hours: 24 };
  }

  // Backend compare.window -> display text
  var COMPARE_LABELS = { yesterday: 'vs yesterday', prev_week: 'vs last week', prev_month: 'vs last month' };

  var state = {
    cfg: null,              // effective config
    consumer: '',           // consumer ID injected by the gateway (echoed by /v1/models)
    modelCatalog: [],       // list of models available on the gateway [{id, name, credit, creditHistory}] (coefficients only used for legacy metering fallback)
    creditMap: {},          // model id -> currently effective Credit coefficient (legacy-backend fallback metering; null = not provided)
    creditHistMap: {},      // model id -> [{from, credit}] coefficient version history (legacy-backend fallback metering)
    catalogSyncedAt: null,  // time of the last successful model catalog sync (Date, from cache or this request)
    catalogSort: 'credit-asc', // available-model catalog sort, tri-state (none / model-asc / model-desc / credit-asc / credit-desc)
    catalogQuery: '',       // local fuzzy-search keyword for the available-model catalog (frontend filter only, no request)
    period: 'today',
    cooldownTimer: null,
    cooldownLeft: 0,
    consecutiveFails: 0,    // consecutive failure count
    inFlight: false,
    tableRows: [],          // current data of the detail table
    tableSort: { key: 'total_tokens', dir: -1 },
    cache: { trend: null, trendPeriod: null, creditTrend: null, creditTrendPeriod: null, hourly: null, hourlyCredit: null, model: null, provider: null, byModelMonth: null } // used to rebuild charts on theme switch
  };

  // ---------- Local cache (window.BRU.cache) ----------
  // When the gateway returns 403 (key temporarily banned for overuse) or similar, fall back to the last successful snapshot:
  // catalog/.consumer have no TTL and stay valid long-term; usage snapshots are stored per period:endpoint and dropped after 30 days.
  var CACHE = window.BRU.cache;

  // ---------- DOM helpers ----------
  function $(id) { return document.getElementById(id); }
  function show(el) { el.classList.remove('hidden'); }
  function hide(el) { el.classList.add('hidden'); }

  /** Card state layer: loading / empty / error / ready */
  function setCardState(cardEl, st, msg, retryFn) {
    var layer = cardEl.querySelector('.card-state');
    if (!layer) return;
    layer.className = 'card-state state-' + st;
    if (st === 'ready') { layer.innerHTML = ''; hide(layer); return; }
    show(layer);
    if (st === 'loading') {
      layer.innerHTML = '<div class="skeleton"></div><div class="skeleton sk-60"></div><div class="skeleton sk-40"></div>';
    } else if (st === 'empty') {
      layer.innerHTML = '<div class="state-text">No calls in this period</div>';
    } else if (st === 'error') {
      layer.innerHTML = '';
      var div = document.createElement('div');
      div.className = 'state-text state-error-text';
      div.textContent = msg || 'Failed to load';
      var btn = document.createElement('button');
      btn.className = 'btn btn-sm';
      btn.textContent = 'Retry';
      btn.addEventListener('click', retryFn || loadAll);
      layer.appendChild(div);
      layer.appendChild(btn);
    }
  }

  // ---------- Theme ----------
  var mediaDark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function resolveTheme() {
    var t = (state.cfg && state.cfg.theme) || 'auto';
    if (t === 'auto') return (mediaDark && mediaDark.matches) ? 'dark' : 'light';
    return t;
  }

  function applyTheme(rebuild) {
    document.documentElement.setAttribute('data-theme', resolveTheme());
    // sync the highlight of the theme toggle buttons
    var cur = (state.cfg && state.cfg.theme) || 'auto';
    ['light', 'dark', 'auto'].forEach(function (t) {
      var b = $('theme-' + t);
      if (b) b.classList.toggle('active', t === cur);
    });
    if (rebuild) {
      // Theme changed: destroy and rebuild the charts (an ECharts theme can only be set at init)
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

  // ---------- View switching ----------
  function switchView(name) {
    if (name === 'panel') { hide($('view-onboarding')); show($('view-panel')); }
    else { hide($('view-panel')); show($('view-onboarding')); }
  }

  /** 401: send the whole page back to the onboarding view with a red message */
  function backToOnboarding(msg) {
    switchView('onboarding');
    var err = $('onboard-error');
    err.textContent = msg;
    show(err);
  }

  // ---------- KPI rendering ----------
  /** Period-over-period badge: up = red, down = green (China A-share convention); left empty when there is no baseline */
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
    // show the full value on hover
    $('kpi-total-tokens').title = F.fullNumber(kpi.totalTokens);
    $('kpi-uncached-tokens').title = F.fullNumber(kpi.uncachedTokens);
    $('kpi-cached-tokens').title = F.fullNumber(kpi.cachedTokens);
    $('kpi-rsp-tokens').title = F.fullNumber(kpi.rspTokens);
    // period-over-period badge (baseline = the previous period of equal length)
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

  /** Coefficient in effect on a given day (YYYY-MM-DD): the last history entry with from <= that day; with no history, fall back to the current coefficient */
  function creditOn(modelId, dateStr) {
    var hist = state.creditHistMap[modelId];
    if (hist && hist.length && dateStr) {
      var v = null;  // date earlier than the first history entry (e.g. before 08-01) = no effective coefficient, not counted that day
      for (var i = 0; i < hist.length; i++) {
        if (hist[i].from <= dateStr) v = hist[i].credit; else break;
      }
      return v;
    }
    var cur = state.creditMap[modelId];
    return (cur === null || cur === undefined) ? null : cur;
  }

  /**
   * Credit usage of a single by-model row (three-level fallback):
   * 1) row-level credit (new backend: window usage computed server-side at the discounted price in effect each day) -> read directly;
   * 2) no row credit but daily details + catalog coefficients -> sum of daily total Tokens x that day's effective coefficient / 1 million (legacy backend compatibility);
   * 3) no daily (legacy backend) -> window total x current coefficient / 1 million; with no coefficient return null (shown as --)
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

  /** Estimated usage across the list: sum of each model's per-day segmented Credit; returns null with no valid coefficient (shown as --) */
  function sumCredit(list) {
    var sum = 0, has = false;
    (list || []).forEach(function (r) {
      var v = modelCreditUsage(r);
      if (v !== null) { has = true; sum += v; }
    });
    return has ? sum : null;
  }

  /**
   * Per-day Credit aggregated from this month's by-model: date -> total Credit (data source of the trend chart's Credit line).
   * 1) new backend: daily[].credit is computed server-side from the price list/discount in effect that day, just accumulate it;
   * 2) daily[].credit === null: the server states explicitly that the day has no price/discount; break the line, no fallback to legacy coefficients;
   * 3) the row has a window credit but the per-day field is missing (old cache): apportion by each day's token share so the daily total = window credit;
   * 4) legacy backend (row without credit): daily total Tokens x that day's effective coefficient / 1 million (same as the modelCreditUsage fallback).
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

  /** Normalize the limit config: empty/invalid/negative -> null (not configured) */
  function toNum(v) {
    if (v === undefined || v === null || v === '') return null;
    var n = Number(v);
    return (!isFinite(n) || n < 0) ? null : n;
  }

  /** Compact limit display: integers without a decimal point, otherwise at most 2 decimals (e.g. 500 -> "500", 0.5 -> "0.5") */
  function compactCredit(v) {
    var n = Number(v);
    if (!isFinite(n)) return '';
    return n.toFixed(2).replace(/\.?0+$/, '');
  }

  var LIMIT_LABELS = { today: 'Daily limit', week: 'Weekly limit', month: 'Monthly limit' };
  var LIMIT_KEYS = { today: 'dailyCreditLimit', week: 'weeklyCreditLimit', month: 'monthlyCreditLimit' };

  /** Credit limit for the current tab (null if not configured) */
  function periodLimit() {
    return toNum((state.cfg || {})[LIMIT_KEYS[state.period]]);
  }

  /** Estimated Credit usage card: sum of each model's per-day segmented usage; degrades to -- when the catalog provides no coefficients */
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
        bdTip = '\nInput (cache miss) ' + bd.input.toFixed(4) + ' · cache hit ' + bd.cached.toFixed(4) +
                ' · output ' + bd.output.toFixed(4);
      }
    }
    el.title = sum === null ? 'The backend provided no metering data (price missing and no coefficient in the catalog)'
      : 'Metered server-side by the price list and discount in effect each day: sum over days of (miss x input price + hit x cached price + output x output price), unit price in Credit per million Tokens' + bdTip;
    renderCreditRemain(sum);
  }

  /** Remaining-quota sub-row of the Credit card: matches the daily/weekly/monthly limit to the tab; green under the limit, red over it */
  function renderCreditRemain(used) {
    var box = $('kpi-credit-remain');
    if (!box) return;
    var limit = periodLimit();
    var label = LIMIT_LABELS[state.period] || 'limit';
    box.className = 'kpi-remain';
    if (limit === null || used === null) { box.textContent = ''; return; }
    var diff = limit - used;
    if (diff >= 0) {
      box.textContent = F.credit(diff) + ' left until the ' + label.toLowerCase();
      box.className = 'kpi-remain kpi-remain-ok';
    } else {
      box.textContent = 'Over the ' + label.toLowerCase() + ' by ' + F.credit(-diff);
      box.className = 'kpi-remain kpi-remain-over';
    }
  }

  /** This month's usage (for the progress bar): an empty list counts as 0; returns null when there are records but coefficients are missing */
  function monthCreditOrZero(list) {
    list = list || [];
    if (!list.length) return 0;
    return sumCredit(list);
  }

  /**
   * Monthly Credit burn rate (pacing, independent of the tab):
   * full track = monthly limit; solid fill = share of the monthly limit used; vertical line = even-pace baseline (monthly limit / days in month x day of month);
   * the main sentence gives "projected month-end at the current daily average"; the part above the baseline is orange, and flashes orange once the monthly limit is exceeded.
   */
  function renderQuotaBar(monthList) {
    var monthly = toNum((state.cfg || {}).monthlyCreditLimit);
    var used = monthCreditOrZero(monthList);
    var meta = $('quota-meta'), note = $('quota-note'), fill = $('quota-fill');
    var hint = $('quota-hint'), marker = $('quota-marker');
    var scale = $('quota-scale'), scaleMax = $('quota-scale-max');
    if (!meta || !fill) return;

    /** No monthly limit / no coefficient: hide the progress bar baseline and scale, leaving only the explanatory text */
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
      degrade('No monthly Credit limit configured yet', true);
      return;
    }
    if (hint) hide(hint);

    if (monthly === 0) {
      degrade('The monthly limit is set to 0, so any Credit spend this month exceeds it', false);
      return;
    }

    if (used === null) {
      // wording follows HEAD (new metering scheme), shape follows pr-3's degrade() convergence
      degrade('There are calls this month, but the backend provided no metering data (price missing and no coefficient in the catalog), so this month\'s usage cannot be computed', false);
      return;
    }

    var now = new Date();
    var day = now.getDate();
    var dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    var expected = monthly * day / dim;             // even-pace baseline: what should have been spent by today
    var usedPct = used / monthly * 100;
    var projected = used / day * dim;               // projected month-end usage at the current daily average
    var ratio = projected / monthly * 100;
    var ahead = used > expected;       // equivalent to "at the current daily average the month will exceed the monthly limit"
    var overLimit = used > monthly;    // the monthly limit has actually been exceeded this month

    if (scale) show(scale);
    if (scaleMax) scaleMax.textContent = 'Monthly limit ' + F.credit(monthly);
    if (marker) {
      show(marker);
      // 100% would be clipped by the track's rounded corner; pull it in slightly at month end so the vertical line stays visible
      marker.style.left = Math.min(day / dim * 100, 99.5) + '%';
      marker.title = 'Even-pace baseline: by day ' + day + '/' + dim + ' you should have spent ' + F.credit(expected) + ' Credit';
    }

    fill.style.width = Math.min(Math.max(usedPct, 0), 100) + '%';
    // the part above the even-pace baseline gets its own color, splitting exactly at the baseline marker
    fill.style.setProperty('--split', (ahead && used > 0 ? expected / used * 100 : 100) + '%');
    fill.className = 'quota-fill' + (overLimit ? ' over' : (ahead ? ' ahead' : ''));

    meta.className = 'quota-meta' + (ahead ? ' quota-meta-over' : '');
    if (used === 0) {
      meta.textContent = 'No Credit spent this month';
    } else if (ahead) {
      meta.textContent = 'At the current daily average, projected month-end usage is ' + F.credit(projected) + ' Credit, exceeding the monthly limit by ' +
        F.credit(projected - monthly) + ' (' + ratio.toFixed(1) + '%)';
    } else {
      meta.textContent = 'At the current daily average, projected month-end usage is ' + F.credit(projected) +
        ' Credit, ' + ratio.toFixed(1) + '% of the monthly limit';
    }

    var cmp = 'on par with the even-pace baseline';
    if (ahead) cmp = F.credit(used - expected) + ' above the even-pace baseline';
    else if (used < expected) cmp = F.credit(expected - used) + ' below the even-pace baseline';
    note.innerHTML = 'Used ' + F.credit(used) + ' Credit (' + usedPct.toFixed(1) + '% of the monthly limit) · ' +
      '<span class="quota-pace-chip"></span>Even-pace baseline ' + F.credit(expected) +
      ' Credit (day ' + day + '/' + dim + ') · ' + cmp;
    note.className = 'quota-note ' + (overLimit || ahead ? 'quota-note-over' : 'quota-note-ok');
  }

  /** Write the three limits back to state.cfg and persist them to localStorage (without overwriting gatewayBaseUrl/apiKey), then re-render */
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

  /** The "Configure limits" mini menu on the progress-bar card: expands three inputs and writes them to the config */
  function initQuotaCard() {
    var btn = $('btn-quota-config'), form = $('quota-form'), msg = $('q-msg');
    function closeForm() {
      hide(form);
      btn.textContent = 'Configure limits';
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
        btn.textContent = 'Collapse';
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

  // ---------- Data orchestration ----------
  /** Unified fetching: summary(window) for KPIs + period-over-period; by-*(window); performance; daily for the trend; today adds hourly buckets; non-month tabs additionally fetch byModel(month) for the monthly progress bar */
  function fetchAll(cfg) {
    var p = periodParams(state.period);
    var trendDays = p.days || cfg.trendDays || 14;
    var jobs = {
      summary: API.summary(cfg, p.window),
      byModel: API.byModel(cfg, p.window),
      byProvider: API.byProvider(cfg, p.window),
      perf: API.performance(cfg, p.hours, 'model'),
      daily: API.daily(cfg, trendDays),
      // per-day Credit over the same date range as daily (including dates across months); silently falls back when an old backend lacks this endpoint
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

  /** Take the first model's ttft_avg_ms from the performance data as the overall mean (the API already aggregates by window) */
  function extractTtft(perfData) {
    if (!perfData || !perfData.data || !perfData.data.length) return null;
    // sample-weighted average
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
    var period = state.period; // period bound to this request: if the user switches tabs while it is in flight, the whole result is stale (see the start of then)
    var isToday = period === 'today';
    // layout first: switch the grid layout (trend full width / hourly placeholder) before rendering content, to avoid a broken layout if preloading throws
    var chartsGrid = document.querySelector('.charts-grid');
    if (isToday) {
      chartsGrid.classList.remove('no-hourly');
      show($('card-hourly'));
    } else {
      chartsGrid.classList.add('no-hourly');
      hide($('card-hourly'));
    }
    // after the grid reflows the canvas mostly follows via ResizeObserver; rAF is a second safety net for older browsers without RO
    requestAnimationFrame(function () { CH.resizeAll(); });
    // offline first: render the current period's cached snapshot first (no skeleton wait, opens instantly); the background request overwrites it on success
    var preloaded = false;
    try { preloaded = renderCurrentPeriodFromCache(); } catch (e) { /* corrupt cache data: degrade to the skeleton */ }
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

      // the user switched periods while the request was in flight: discard the old period's result wholesale (no rendering, no caching),
      // and re-run for the new period — prevents old data rendering into the new view and writing the wrong cache key (data mix-up on offline fallback)
      if (state.period !== period) { loadAll(); return; }

      // any endpoint returning 401 -> send the whole page back to onboarding
      var results = [res.summary, res.daily, res.dailyCredit, res.byModel, res.byProvider, res.perf, res.hourly, res.hourlyCredit, res.byModelMonth].filter(Boolean);
      var unauthorized = results.some(function (r) {
        return r.status === 'rejected' && r.reason && r.reason.code === 'unauthorized';
      });
      if (unauthorized) {
        backToOnboarding('API Key is invalid or expired, please enter it again');
        return;
      }

      var anyFail = false;
      var restrictedFail = false; // whether a 403 restriction (ban) caused a failure -> fall back to cached display

      // --- KPIs (all periods go through summary, which carries its own compare) ---
      if (res.summary.status === 'fulfilled') {
        var v = res.summary.value;
        var d = v.data;
        // write the consumer echo to the cache (the badge may not get it on 403; this is the most reliable source)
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
          compareLabel: COMPARE_LABELS[(v.compare || {}).window] || 'vs previous'
        });
        setKpiState('ready');
        $('last-updated').textContent = 'Updated at ' + F.timeOfDay(v.as_of);
      } else {
        anyFail = true;
        restrictedFail = restrictedFail || (res.summary.reason && res.summary.reason.code === 'restricted');
        // 403/network failure -> fall back to cached KPI rendering (if a snapshot exists)
        if (!renderSummaryFromCache()) {
          setKpiState('error', res.summary.reason && res.summary.reason.message);
        }
      }

      // --- Daily Credit (same date range as the trend x-axis; an old backend's 404 silently falls back to this month's by-model) ---
      if (res.dailyCredit && res.dailyCredit.status === 'fulfilled') {
        state.cache.creditTrend = res.dailyCredit.value.data || [];
        state.cache.creditTrendPeriod = state.period;
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit', res.dailyCredit.value);
      } else {
        state.cache.creditTrend = null;
        state.cache.creditTrendPeriod = null;
        // network failure/old-backend 404: fall back to the current period's dailyCredit snapshot; with no snapshot, use this month's by-model
        var creditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit');
        if (creditSnap) {
          state.cache.creditTrend = creditSnap.data.data || [];
          state.cache.creditTrendPeriod = state.period;
        }
      }

      // --- Daily trend ---
      handleTrend(res.daily);

      // --- Hourly today (with hourly Credit; on an old backend's 404 only one line is missing, the hourly chart is unaffected) ---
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

      // --- Model distribution / detail table (share by-model) ---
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

      // --- Provider distribution ---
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

      // --- This month's Credit burn rate (pacing, independent of the tab) ---
      if (state.period === 'month') {
        state.cache.byModelMonth = res.byModel.status === 'fulfilled' ? (res.byModel.value.data || []) : null;
      } else if (res.byModelMonth && res.byModelMonth.status === 'fulfilled') {
        state.cache.byModelMonth = res.byModelMonth.value.data || [];
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, 'month', 'byModelMonth', res.byModelMonth.value);
      } else {
        state.cache.byModelMonth = null;
      }
      // non-month tab and the month fetch failed -> fall back to the cached monthly snapshot
      if (state.period !== 'month' && !state.cache.byModelMonth) {
        var monthSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModelMonth');
        if (monthSnap) state.cache.byModelMonth = monthSnap.data.data || [];
      }
      if (state.period === 'month' && !state.cache.byModelMonth) {
        var monthSnap2 = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModel');
        if (monthSnap2) state.cache.byModelMonth = monthSnap2.data.data || [];
      }
      // this month's daily Credit arrives later than the trend chart data: re-render once so the Credit line connects
      rerenderTrendWithCredit();
      renderQuotaBar(state.cache.byModelMonth);

      // --- Failure header notice ---
      if (anyFail) {
        state.consecutiveFails++;
        if (restrictedFail) {
          var allFromCache = renderStatusFromCache();
          showHeaderNotice('API Key access is restricted (403, possibly temporarily banned for overuse)' +
            (allFromCache ? ', currently showing the cached data from the last successful fetch' : ''), 'warn');
        } else {
          showHeaderNotice('Some data failed to load and will be retried on the next refresh', 'warn');
        }
      } else {
        state.consecutiveFails = 0;
        hideHeaderNotice();
      }
    }).catch(function (err) {
      // orchestration-layer exception fallback
      state.inFlight = false;
      // the period was switched while in flight: this failure is stale too, just re-run for the new period
      if (state.period !== period) { loadAll(); return; }
      state.consecutiveFails++;
      showHeaderNotice('Refresh failed: ' + ((err && err.message) || 'unknown error'), 'warn');
    });
  }

  /** Fallback rendering from the summary snapshot; returns true on success (a snapshot existed and the KPIs were rendered) */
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
      compareLabel: COMPARE_LABELS[(v.compare || {}).window] || 'vs previous'
    });
    setKpiState('ready');
    $('last-updated').textContent = 'Updated at ' + F.timeOfDay(v.as_of) + ' (cached ' + F.dateTime(new Date(snap.at)) + ')';
    return true;
  }

  /**
   * Offline first: render every data area (KPIs/trend/distribution/detail/monthly progress bar) from the current period's cached snapshots.
   * Returns whether any snapshot was rendered. When the background request finishes, the then branch of loadAll overwrites it with fresh data.
   */
  function renderCurrentPeriodFromCache() {
    var any = false;
    var trendFromCache = false;
    // KPIs (summary snapshot, including period-over-period)
    if (renderSummaryFromCache()) any = true;
    // daily Credit (same range as daily) snapshot; with no snapshot renderTrendChart falls back to this month's by-model
    var creditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit');
    if (creditSnap) {
      state.cache.creditTrend = creditSnap.data.data || [];
      state.cache.creditTrendPeriod = state.period;
    } else {
      state.cache.creditTrend = null;
      state.cache.creditTrendPeriod = null;
    }
    // trend chart (daily snapshot)
    var trendSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'daily');
    if (trendSnap) {
      state.cache.trend = trendSnap.data.data || [];
      renderTrendChart(state.cache.trend);
      trendFromCache = true;
      any = true;
    }
    // hourly chart (hourly exists only for the today period)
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
    // model distribution + detail table (byModel snapshot)
    var byModelSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel');
    if (byModelSnap) {
      state.cache.model = byModelSnap.data.data || [];
      state.tableRows = state.cache.model;
      renderModelChart(state.cache.model);
      renderTable(state.cache.model);
      renderCreditKpi(state.cache.model);
      any = true;
    }
    // provider distribution
    var byProviderSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider');
    if (byProviderSnap) {
      state.cache.provider = byProviderSnap.data.data || [];
      renderProviderChart(state.cache.provider);
      any = true;
    }
    // monthly progress bar (byModelMonth or the month period's byModel snapshot)
    var monthSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModelMonth') ||
      CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModel');
    if (monthSnap) {
      state.cache.byModelMonth = monthSnap.data.data || [];
      renderQuotaBar(state.cache.byModelMonth);
      // the trend chart may already have rendered from the daily snapshot; add the line once this month's daily Credit arrives
      if (trendFromCache) renderTrendChart(state.cache.trend);
      any = true;
    }
    return any;
  }

  /** When restricted/failed, mark the data source as cache: if any card rendered from a snapshot, annotate it collectively at the header time */
  function renderStatusFromCache() {
    var parts = [];
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'summary')) parts.push('KPI');
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel')) parts.push('details');
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider')) parts.push('distribution');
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
        // no snapshot for the current period: clear the trend cache so a later Credit re-render does not paint the previous period's data back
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

  // ---------- Chart rendering ----------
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
    // prefer daily-credit (same date range as the x-axis, including dates across months); fall back to this month's by-model when the old backend/request fails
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
    CH.setOption('trend', $('chart-trend'), CH.trendOption(rows, fmt(), creditByDate));
  }

  /** Re-draw the trend chart once per-day Credit / catalog coefficients arrive late; only for the current period, to avoid painting the previous period's cache back */
  function rerenderTrendWithCredit() {
    if (state.cache.trend && state.cache.trendPeriod === state.period) {
      renderTrendChart(state.cache.trend);
    }
  }

  function renderHourlyChart(rows) {
    var card = $('card-hourly');
    if (!rows.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    var creditByTs = null;
    if (state.cache.hourlyCredit) {
      creditByTs = {};
      state.cache.hourlyCredit.forEach(function (d) {
        if (d && typeof d.credit === 'number') {
          creditByTs[d.ts] = d.credit;
        }
      });
    }
    CH.setOption('hourly', $('chart-hourly'), CH.hourlyOption(rows, fmt(), creditByTs));
  }

  function renderModelChart(list) {
    var card = $('card-model');
    if (!list.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    // legend/axis also use display names (aggregate items like 'Other (N models)' carry no id, so they stay as-is after mapping);
    // pass in the chart width so the y-axis label area adapts, avoiding truncated long names or a squeezed bar area
    var el = $('chart-model');
    CH.setOption('model', el, CH.modelBarOption(withDisplayNames(list), fmt(), el ? el.clientWidth : 0));
  }

  function renderProviderChart(list) {
    var card = $('card-provider');
    if (!list.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    CH.setOption('provider', $('chart-provider'), CH.providerDonutOption(list, fmt()));
  }

  /** Rebuild charts from cached data after a theme switch */
  function renderCachedCharts() {
    if (state.cache.trend) renderTrendChart(state.cache.trend);
    if (state.cache.hourly && state.period === 'today') renderHourlyChart(state.cache.hourly);
    if (state.cache.model) renderModelChart(state.cache.model);
    if (state.cache.provider) renderProviderChart(state.cache.provider);
  }

  // ---------- Available model catalog (/v1/models) ----------
  /** Whether the current state.modelCatalog came from a successful sync in this session (rather than a 403 fallback cache) */
  function isFreshCatalog() {
    return state.catalogSyncedAt && (Date.now() - state.catalogSyncedAt.getTime()) < 5 * 60 * 1000;
  }

  /** Persist the model catalog and build the Credit maps (models: [{id, name, credit, creditHistory}]) */
  function setModelCatalog(models) {
    state.modelCatalog = models;
    var cur = {}, hist = {};
    models.forEach(function (m) {
      if (m && m.id) { cur[m.id] = m.credit; hist[m.id] = m.creditHistory || []; }
    });
    state.creditMap = cur;
    state.creditHistMap = hist;
  }

  // ---------- Model id -> display name (the main area and the sidebar show the same name) ----------
  /** Normalize a model identifier: strip the vendor prefix (`vendor/`) and separators, then lowercase,
   *  to tolerate naming differences between the two gateway sides (case, `-`/`_`/`.`/spaces, prefix direction) */
  function normModelKey(s) {
    if (!s) return '';
    s = String(s).toLowerCase();
    var slash = s.lastIndexOf('/');
    if (slash >= 0) s = s.slice(slash + 1);
    return s.replace(/[\s\-_.]+/g, '');
  }

  /**
   * Look up the model label used by by-model/charts in the catalog, matching in four steps from strict to loose:
   * 1) case-insensitive exact match;
   * 2) the label carries a vendor prefix (`vendor/catalog-id`, the form the README describes);
   * 3) the reverse: the catalog id carries a vendor prefix but the label does not (the gateway has been seen using both forms);
   * 4) strip the vendor prefix and - _ . spaces on both sides, then compare (last resort, tolerating naming style differences).
   * If none match (a model outside the catalog) return null.
   */
  function findCatalogModel(label) {
    var list = state.modelCatalog || [];
    if (!label) return null;
    var lower = String(label).toLowerCase();
    var i, m, id, idLower;
    for (i = 0; i < list.length; i++) {
      m = list[i];
      if (m && m.id && String(m.id).toLowerCase() === lower) return m;
    }
    for (i = 0; i < list.length; i++) {
      m = list[i];
      if (!m || !m.id) continue;
      idLower = String(m.id).toLowerCase();
      if (lower.length > idLower.length && lower.slice(-idLower.length) === idLower &&
          lower.charAt(lower.length - idLower.length - 1) === '/') {
        return m;  // label = vendor/catalog-id
      }
      if (idLower.length > lower.length && idLower.slice(-lower.length) === lower &&
          idLower.charAt(idLower.length - lower.length - 1) === '/') {
        return m;  // catalog id = vendor/label
      }
    }
    var key = normModelKey(label);
    if (!key) return null;
    for (i = 0; i < list.length; i++) {
      m = list[i];
      if (m && m.id && normModelKey(m.id) === key) return m;
    }
    return null;
  }

  /** Model label -> display name: when it hits the catalog and the model has a name, use the name;
   *  for models outside the catalog or without a name, return the label as-is (degrades to the id, same as before the change) */
  function modelDisplayName(label) {
    if (!label) return label;
    var m = findCatalogModel(label);
    if (!m) return label;
    var name = catalogLabel(m);
    return name || label;
  }

  // Troubleshooting: run __BRU_DEBUG_MODELS() in the browser console to see "catalog id / label in usage / match result",
  // to locate naming mismatches such as "left shows the name, right still shows the id" (does not affect normal rendering)
  window.__BRU_DEBUG_MODELS = function () {
    var list = state.cache.model || [];
    var catalogIds = (state.modelCatalog || []).map(function (m) { return m.id; });
    return {
      catalogSize: catalogIds.length,
      catalogIds: catalogIds,
      rows: list.map(function (r) {
        var hit = findCatalogModel(r.model);
        return {
          usageLabel: r.model,
          matchedCatalogId: hit ? hit.id : null,
          displayName: hit ? catalogLabel(hit) : null
        };
      })
    };
  };

  /** Batch display-name lookup: the same model can be split into several rows by different vendor prefixes (volcengine/x vs x),
   *  and after mapping they would share a name and be indistinguishable — such conflicts keep the name and add the vendor prefix to disambiguate (X (volcengine)),
   *  satisfying "show names uniformly" without producing two identical-looking rows */
  function displayNamesFor(list) {
    var names = list.map(function (r) { return modelDisplayName(r.model); });
    // labels that fail to match although the catalog is non-empty: most likely a naming difference between the two sides; log to the console for troubleshooting (does not affect display)
    if (state.modelCatalog && state.modelCatalog.length) {
      var unmatched = list.filter(function (r) { return !findCatalogModel(r.model); });
      if (unmatched.length) {
        console.warn('[BRU] The following models could not be matched to the /v1/models catalog; showing the raw id for now:',
          unmatched.map(function (r) { return r.model; }),
          'Catalog id examples:', state.modelCatalog.slice(0, 5).map(function (m) { return m.id; }));
      }
    }
    var counts = {};
    names.forEach(function (n) { counts[n] = (counts[n] || 0) + 1; });
    return names.map(function (n, i) {
      if (counts[n] <= 1) return n;
      var label = String(list[i].model || '');
      var slash = label.indexOf('/');
      return slash > 0 ? n + ' (' + label.slice(0, slash) + ')' : n;
    });
  }

  /** For charts: replace each record's model in list with its display name (other fields untouched) */
  function withDisplayNames(list) {
    var names = displayNamesFor(list);
    return list.map(function (r, i) {
      var copy = Object.assign({}, r);
      copy.model = names[i];
      return copy;
    });
  }

  // ---------- Catalog sorting (model / Credit coefficient, each tri-state: unsorted -> ascending -> descending) ----------
  // The two dimensions are mutually exclusive: only one dimension sorts at a time, the other returns to "unsorted";
  // within one dimension ascending/descending are exclusive too, one button cycles the three states. Values: none / model-asc / model-desc / credit-asc / credit-desc
  var CATALOG_SORT_STORE = 'blueregion-usage.catalog-sort.v1';
  var CATALOG_SORT_STATES = ['none', 'model-asc', 'model-desc', 'credit-asc', 'credit-desc'];
  // migrate the stored values of the old version (four independent ascending/descending buttons) so users do not lose their choice after upgrading
  var CATALOG_SORT_LEGACY = { 'name-asc': 'model-asc', 'name-desc': 'model-desc' };
  var CATALOG_SORT_NAMES = { model: 'Model', credit: 'Credit coefficient' };

  /** Read the last chosen sort state; when localStorage is unavailable or the value is invalid, fall back to "Credit coefficient ascending" (cheapest first) */
  function readCatalogSort() {
    try {
      var v = window.localStorage.getItem(CATALOG_SORT_STORE);
      if (CATALOG_SORT_LEGACY[v]) v = CATALOG_SORT_LEGACY[v];
      if (v && CATALOG_SORT_STATES.indexOf(v) >= 0) return v;
    } catch (e) { /* localStorage unavailable: use the default */ }
    return 'credit-asc';
  }

  /** Remember the sort state (failures are silent: it then lasts only for this session) */
  function saveCatalogSort(v) {
    try { window.localStorage.setItem(CATALOG_SORT_STORE, v); } catch (e) { /* ignore */ }
  }

  /** Parse the sort state into { key, dir } (key: model/credit, dir: 1 ascending / -1 descending; key=null when unsorted) */
  function parseCatalogSort(v) {
    if (v !== 'none' && CATALOG_SORT_STATES.indexOf(v) >= 0) {
      return { key: v.slice(0, v.indexOf('-')), dir: v.slice(-3) === 'asc' ? 1 : -1 };
    }
    return { key: null, dir: 0 };
  }

  /** Tri-state cycle: switching to the other dimension -> that dimension ascending; within the same dimension ascending -> descending -> unsorted -> ascending */
  function nextCatalogSort(key) {
    var cur = parseCatalogSort(state.catalogSort);
    if (cur.key !== key) return key + '-asc';
    if (cur.dir === 1) return key + '-desc';
    return 'none';
  }

  /** Model display name: prefer the name from /v1/models, falling back to the id when missing (legacy backend did not send it) */
  function catalogLabel(m) {
    if (!m) return '';
    var n = (typeof m.name === 'string') ? m.name.trim() : '';
    return n || m.id || '';
  }

  /** The effective start date of a model's "currently effective coefficient" (last credit_history entry with from <= today);
   *  returns an empty string when there is no history/the first entry is not yet effective (the render layer then shows no parentheses) */
  function currentCreditFrom(modelId) {
    var hist = state.creditHistMap[modelId];
    if (!hist || !hist.length) return '';
    var today = F.todayStr();
    var from = '';
    for (var i = 0; i < hist.length; i++) {
      if (hist[i].from <= today) from = hist[i].from; else break;  // history is in ascending order of from
    }
    return from;
  }

  /** Model name comparison: by display name (matching what the list shows), case-insensitive;
   *  names that differ only in case are ordered by the original string, keeping the result stable */
  function compareCatalogName(a, b) {
    var na = catalogLabel(a), nb = catalogLabel(b);
    var ka = na.toLowerCase(), kb = nb.toLowerCase();
    return ka > kb ? 1 : ka < kb ? -1 : (na > nb ? 1 : -1);
  }

  /** The model's currently effective Credit coefficient (null if none) */
  function catalogCredit(m) {
    return (m && typeof m.credit === 'number') ? m.credit : null;
  }

  /** Compare two models by the sort state: equal values/no coefficient fall back to ascending model name,
   *  models missing a coefficient always sort last (not flipped by ascending/descending) */
  function compareCatalog(a, b, sortState) {
    var s = parseCatalogSort(sortState);
    if (!s.key) return 0;
    if (s.key === 'model') return compareCatalogName(a, b) * s.dir;
    var va = catalogCredit(a), vb = catalogCredit(b);
    if (va === null) return vb === null ? compareCatalogName(a, b) : 1;
    if (vb === null) return -1;
    return (va === vb) ? compareCatalogName(a, b) : (va - vb) * s.dir;
  }

  /** Sync the arrows/highlight/title of the two column headers (tri-state buttons), and the grid hover hint */
  function syncCatalogSortUI() {
    var cur = parseCatalogSort(state.catalogSort);
    Array.prototype.forEach.call(document.querySelectorAll('#catalog-list .catalog-list-head .cat-col'), function (b) {
      var key = b.getAttribute('data-cat-sort');
      var dir = (cur.key === key) ? cur.dir : 0;
      var arrow = b.querySelector('.cat-sort-dir');
      if (arrow) arrow.textContent = dir === 1 ? '↑' : dir === -1 ? '↓' : '↕';
      b.classList.toggle('active', dir !== 0);
      b.setAttribute('aria-pressed', dir !== 0 ? 'true' : 'false');
      b.setAttribute('aria-label', CATALOG_SORT_NAMES[key] + ', currently ' +
        (dir === 1 ? 'ascending' : dir === -1 ? 'descending' : 'unsorted') + ', click to change sorting');
      b.title = (dir === 1 ? 'Current: ascending, click for descending' : dir === -1 ? 'Current: descending, click for unsorted'
        : 'Current: unsorted, click for ascending') + ' (sort by ' + CATALOG_SORT_NAMES[key].toLowerCase() + ')';
    });
    // no longer put a title on the list container: hovering a model name would pop it up together with the detail popover (the native tooltip stacking on the custom layer)
  }

  // ---------- Available-models bar: expand / collapse to the side ----------
  var CATALOG_RAIL_STORE = 'blueregion-usage.catalog-rail.v1';
  // matches the CSS breakpoint: below 1200px the sidebar spans above the content and is collapsed by default
  var CATALOG_RAIL_NARROW = '(max-width: 1199px)';
  var railResizeTimer = null;
  var headerResizeObserver = null;

  /** The page header is sticky: write its height into the CSS variable --panel-header-h,
   *  so the sticky sidebar docks below the header (otherwise it would be covered after scrolling) */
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

  /** Read the sidebar expanded state; when never saved, expanded by default on desktop and collapsed on narrow screens (a narrow-screen sidebar would crowd the main content) */
  function readRailCollapsed() {
    try {
      var v = window.localStorage.getItem(CATALOG_RAIL_STORE);
      if (v === 'collapsed') return true;
      if (v === 'open') return false;
    } catch (e) { /* localStorage unavailable: use the default */ }
    return window.matchMedia ? window.matchMedia(CATALOG_RAIL_NARROW).matches : false;
  }

  /** Apply sidebar expand/collapse; with persist=true remember the choice (button text, aria and chart reflow are handled together) */
  function applyRailState(collapsed, persist) {
    var rail = $('card-catalog');
    if (!rail) return;
    rail.classList.toggle('collapsed', collapsed);
    // content centering compensation is computed from the sidebar's actual width, synced to a CSS variable when collapsed
    var shell = document.querySelector('.panel-shell');
    if (shell) shell.classList.toggle('rail-collapsed', collapsed);
    var btn = $('catalog-toggle');
    if (btn) {
      btn.textContent = collapsed ? '»' : '«';
      btn.title = collapsed ? 'Expand the available-models bar' : 'Collapse to the side';
      btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    }
    if (persist) {
      try {
        window.localStorage.setItem(CATALOG_RAIL_STORE, collapsed ? 'collapsed' : 'open');
      } catch (e) { /* ignore */ }
    }
    // the main content width changed: ResizeObserver usually already triggered a reflow; this is a second safety net after the width animation ends;
    // after expanding, the available width for names is back, so font sizes must be recomputed (onCatalogResize skips this internally when collapsed)
    clearTimeout(railResizeTimer);
    railResizeTimer = setTimeout(function () {
      if (window.BRU && window.BRU.charts) window.BRU.charts.resizeAll();
      onCatalogResize();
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
    // sidebar expand/collapse and window resizing change the available name width, so re-run the font-size fitting
    window.addEventListener('resize', onCatalogResize);
  }

  // ---------- Model details (building the popover content) ----------

  /** One "label + value" row in the details: an empty value shows —, mono is for monospaced content such as ids */
  function mdlRow(label, value, opts) {
    var row = document.createElement('div');
    row.className = 'mdl-row';
    var dt = document.createElement('dt');
    dt.textContent = label;
    var dd = document.createElement('dd');
    var empty = (value === null || value === undefined || value === '');
    dd.textContent = empty ? '—' : String(value);
    var cls = [];
    if (empty) cls.push('mdl-muted');
    if (opts && opts.mono) cls.push('mono');
    if (cls.length) dd.className = cls.join(' ');
    row.appendChild(dt);
    row.appendChild(dd);
    return row;
  }

  function mdlSubTitle(text) {
    var el = document.createElement('div');
    el.className = 'mdl-sub';
    el.textContent = text;
    return el;
  }

  /** Seconds timestamp -> 'YYYY-MM-DD HH:MM' (the API's created field); returns an empty string if invalid */
  function epochToDateTime(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec <= 0) return '';
    return F.dateTime(new Date(sec * 1000));
  }

  // ---------- Model details popover (appears on hovering a model name; touch/keyboard users get it via click or focus) ----------
  // The details popover appears on hovering a model name (click/focus also show it); the panel itself receives mouse events,
  // so moving the mouse from the name into the panel does not collapse it immediately (standard hover card behavior)
  var catTipEl = null;
  var catTipShowTimer = null;
  var catTipHideTimer = null;
  var catTipAnchor = null;         // the model-name element the popover is currently anchored to
  var CAT_TIP_DELAY = 140;         // hover delay before showing: avoids flicker when the mouse sweeps over the list
  var CAT_TIP_HIDE_DELAY = 120;    // delay before hiding after leaving: leaves time to move into the panel
  function ensureCatTip() {
    if (catTipEl) return catTipEl;
    catTipEl = document.createElement('div');
    catTipEl.className = 'cat-tip hidden';
    catTipEl.setAttribute('role', 'dialog');
    catTipEl.setAttribute('aria-label', 'Model details');
    // keep showing while the mouse is in the panel; hide after a delay once it leaves the panel
    catTipEl.addEventListener('mouseenter', function () {
      clearTimeout(catTipHideTimer);
      clearTimeout(catTipShowTimer);
    });
    catTipEl.addEventListener('mouseleave', function () {
      clearTimeout(catTipHideTimer);
      catTipHideTimer = setTimeout(hideCatTip, CAT_TIP_HIDE_DELAY);
    });
    document.body.appendChild(catTipEl);
    return catTipEl;
  }

  /** Popover positioning: horizontally prefer landing outside the sidebar's right edge (not covering the coefficient column in the list), flipping to the left if it does not fit;
   *  vertically aligned with the anchor row, moved up when it overflows, always staying inside the viewport */
  function positionCatTip(anchorEl) {
    var tip = catTipEl;
    var a = anchorEl.getBoundingClientRect();
    var t = tip.getBoundingClientRect();
    var gap = 10, edge = 8;
    var rail = $('card-catalog');
    var railRight = rail ? rail.getBoundingClientRect().right : a.right;
    var left = Math.max(a.right + gap, railRight + gap);
    if (left + t.width > window.innerWidth - edge) {
      left = a.left - t.width - gap;   // not enough room on the right: flip to the left of the name
    }
    if (left < edge) left = edge;
    var top = a.top;
    if (top + t.height > window.innerHeight - edge) {
      top = Math.max(edge, window.innerHeight - t.height - edge);
    }
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
  }

  /** Show a model's details popover (content = all /v1/models fields + coefficient history) */
  function showCatTip(model, anchorEl) {
    clearTimeout(catTipHideTimer);
    clearTimeout(catTipShowTimer);
    var tip = ensureCatTip();
    catTipAnchor = anchorEl;
    tip.innerHTML = '';
    tip.appendChild(buildModelDetailPanel(model));
    tip.scrollTop = 0;
    tip.classList.remove('hidden');
    positionCatTip(anchorEl);   // must be visible first so its size can be measured
    // the popover height is limited by the viewport; reposition once more (content may trigger a scrollbar and change the width)
    positionCatTip(anchorEl);
  }

  function hideCatTip() {
    clearTimeout(catTipShowTimer);
    clearTimeout(catTipHideTimer);
    catTipAnchor = null;
    if (catTipEl) catTipEl.classList.add('hidden');
  }

  /** Bind hover/focus interaction to a model name (click does not toggle: hover already shows it, and a click toggling would flicker) */
  /** One hover event for the whole row: entering anywhere in the row (name or coefficient area) shows the details, leaving hides them after a delay;
   *  keyboardEl (the model name) additionally handles focus/blur for keyboard users, without introducing any other hover behavior */
  function bindCatTip(rowEl, model, keyboardEl) {
    rowEl.addEventListener('mouseenter', function () {
      clearTimeout(catTipShowTimer);
      clearTimeout(catTipHideTimer);
      catTipShowTimer = setTimeout(function () { showCatTip(model, rowEl); }, CAT_TIP_DELAY);
    });
    rowEl.addEventListener('mouseleave', function () {
      clearTimeout(catTipShowTimer);
      clearTimeout(catTipHideTimer);
      catTipHideTimer = setTimeout(hideCatTip, CAT_TIP_HIDE_DELAY);
    });
    if (keyboardEl) {
      keyboardEl.addEventListener('focus', function () { showCatTip(model, rowEl); });
      keyboardEl.addEventListener('blur', hideCatTip);
    }
  }

  function initCatTip() {
    // inner list scrolling, page scrolling and zooming all misplace the popover, so just hide it
    window.addEventListener('scroll', hideCatTip, true);
    window.addEventListener('resize', hideCatTip);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) hideCatTip();
    });
  }

  /** Local search box under the column headers: filters as you type (local, no request), Esc or clicking ✕ clears it */
  function initCatSearch() {
    var input = $('cat-search');
    var clearBtn = $('cat-search-clear');
    if (!input) return;
    function apply() {
      state.catalogQuery = input.value.trim();
      if (clearBtn) clearBtn.classList.toggle('hidden', !state.catalogQuery);
      hideCatTip();  // row positions change after filtering, so hide the popover first
      renderModelCatalog(state.modelCatalog);
    }
    input.addEventListener('input', apply);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) {
        e.stopPropagation();  // only clear the search, do not trigger the global Esc logic
        input.value = '';
        apply();
        input.blur();
      }
    });
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        input.value = '';
        apply();
        input.focus();
      });
    }
  }

  /** Coefficient version history table: effective start date / coefficient / status, with the currently effective interval highlighted */
  function buildCreditHistTable(hist) {
    var today = F.todayStr();
    var curIdx = -1;
    for (var i = 0; i < hist.length; i++) {
      if (hist[i].from <= today) curIdx = i; else break;  // history is in ascending order of from
    }
    var table = document.createElement('table');
    table.className = 'mdl-hist';
    var thead = document.createElement('thead');
    var hr = document.createElement('tr');
    ['Effective from', 'Credit coefficient', 'Status'].forEach(function (t) {
      var th = document.createElement('th');
      th.textContent = t;
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    var tbody = document.createElement('tbody');
    hist.forEach(function (h, i) {
      var tr = document.createElement('tr');
      if (i === curIdx) tr.className = 'is-current';
      var tdFrom = document.createElement('td');
      tdFrom.textContent = h.from;
      var tdCredit = document.createElement('td');
      tdCredit.textContent = Number(h.credit).toFixed(2);
      var tdState = document.createElement('td');
      if (i === curIdx) {
        tdState.textContent = 'Current';
      } else if (curIdx >= 0 && i < curIdx) {
        tdState.textContent = 'Expired';
        tdState.className = 'mdl-muted';
      } else if (curIdx < 0) {
        tdState.textContent = 'Not yet effective';
        tdState.className = 'mdl-muted';
      } else {
        tdState.textContent = 'Not yet effective';
        tdState.className = 'mdl-muted';
      }
      tr.appendChild(tdFrom);
      tr.appendChild(tdCredit);
      tr.appendChild(tdState);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    return table;
  }

  /** Details body: render all fields returned by /v1/models in full (missing shows —) + coefficient history + other pass-through fields */
  function buildModelDetail(m) {
    var frag = document.createDocumentFragment();
    var fields = document.createElement('dl');
    fields.className = 'mdl-fields';

    fields.appendChild(mdlRow('Model ID', m.id, { mono: true }));
    // when the API sent no name the list falls back to showing the id; mark — honestly here to avoid repeating the previous row
    fields.appendChild(mdlRow('Display name', m.name || ''));
    fields.appendChild(mdlRow('Owned by', m.ownedBy || ''));
    fields.appendChild(mdlRow('Object type', m.object || ''));

    var createdText = '';
    if (m.created) {
      var dt = epochToDateTime(m.created);
      createdText = dt ? dt + ' (' + m.created + ')' : String(m.created);
    }
    fields.appendChild(mdlRow('Created at', createdText));

    var cur = catalogCredit(m);
    var from = currentCreditFrom(m.id);
    fields.appendChild(mdlRow('Credit coefficient',
      cur === null ? 'Not provided (the backend did not send a coefficient for this model)'
        : cur.toFixed(2) + (from ? ' (effective from ' + from + ')' : '')));
    frag.appendChild(fields);

    var hist = state.creditHistMap[m.id] || [];
    if (hist.length) {
      frag.appendChild(mdlSubTitle('Credit coefficient history'));
      frag.appendChild(buildCreditHistTable(hist));
    }

    var extras = m.extras || null;
    var keys = extras ? Object.keys(extras) : [];
    if (keys.length) {
      frag.appendChild(mdlSubTitle('Other fields returned by the API'));
      var dl = document.createElement('dl');
      dl.className = 'mdl-fields';
      keys.forEach(function (k) {
        dl.appendChild(mdlRow(k, extras[k]));
      });
      frag.appendChild(dl);
    }
    return frag;
  }

  /** Overall rendering of the hover details panel: title + all fields (same as the original dialog content) */
  function buildModelDetailPanel(m) {
    var frag = document.createDocumentFragment();
    var title = document.createElement('div');
    title.className = 'cat-tip-title';
    title.textContent = catalogLabel(m) || 'Model details';
    frag.appendChild(title);
    frag.appendChild(buildModelDetail(m));
    return frag;
  }

  // ---------- Local fuzzy search of the catalog (no request, pure frontend filtering) ----------
  /** Subsequence match: the characters of needle only need to appear in order (e.g. "dsv41" hits "deepseek-v4.1-flash") */
  function isSubsequence(hay, needle) {
    var j = 0;
    for (var i = 0; i < hay.length && j < needle.length; i++) {
      if (hay.charAt(i) === needle.charAt(j)) j++;
    }
    return j === needle.length;
  }

  /** Whether a single model matches the query: contiguous substring first, then fuzzy subsequence;
   *  the query is split on spaces with AND between words; case and the - _ . space separators are ignored ("deepseek flash" can also hit a model-id) */
  function catSearchMatch(m, query) {
    var hay = ((catalogLabel(m) || '') + ' ' + (m.id || '') + ' ' + (m.ownedBy || '')).toLowerCase();
    var compact = hay.replace(/[\s\-_.]+/g, '');
    var parts = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    return parts.every(function (p) {
      var pc = p.replace(/[\s\-_.]+/g, '');
      if (hay.indexOf(p) >= 0) return true;
      if (pc && compact.indexOf(pc) >= 0) return true;
      if (isSubsequence(hay, p)) return true;
      return !!(pc && isSubsequence(compact, pc));
    });
  }

  /** Left available-models bar: a two-column vertical list (model display name / currently effective Credit coefficient + (effective start date)),
   *  sorting is decided by state.catalogSort (model / Credit coefficient, each with three states unsorted / ascending / descending, mutually exclusive);
   *  there is a local fuzzy search under the column headers (state.catalogQuery) that only filters the catalog already fetched, with no request;
   *  the coefficient color scale shows cheap vs expensive (teal = cheap -> orange-red = expensive); hover the whole row for details; when using the cached catalog the title marks the last sync time */
  function renderModelCatalog(models) {
    var note = $('catalog-sync-note');
    if (note) {
      if (state.catalogSyncedAt && !isFreshCatalog()) {
        note.textContent = '(cached · synced at ' + F.dateTime(state.catalogSyncedAt) + ')';
        note.title = 'This is the cache of the last successfully synced model catalog (/v1/models is currently unavailable)';
        show(note);
      } else {
        note.textContent = '';
        note.title = '';
        hide(note);
      }
    }
    var q = state.catalogQuery || '';
    var all = models.slice();
    // search only filters the display, it does not affect the cache or the accounting basis
    var items = q ? all.filter(function (m) { return catSearchMatch(m, q); }) : all;
    $('catalog-count').textContent = all.length
      ? (q ? '(' + items.length + ' / ' + all.length + ')' : '(' + all.length + ')')
      : '';
    var box = $('catalog-grid');
    box.innerHTML = '';
    syncCatalogSortUI();
    if (!all.length) {
      var empty = document.createElement('div');
      empty.className = 'catalog-empty';
      empty.textContent = 'No models available';
      box.appendChild(empty);
      return;
    }
    if (!items.length) {
      var noMatch = document.createElement('div');
      noMatch.className = 'catalog-empty';
      noMatch.textContent = 'No models match "' + q + '"';
      box.appendChild(noMatch);
      return;
    }
    // two-column vertical list: each row = model display name (left) + currently effective Credit coefficient and its effective date (right)
    if (state.catalogSort !== 'none') {
      items.sort(function (a, b) { return compareCatalog(a, b, state.catalogSort); });
    }
    var val = catalogCredit;
    var nums = items.map(val).filter(function (v) { return v !== null; });
    var lo = Math.min.apply(null, nums), hi = Math.max.apply(null, nums);
    var colorOf = function (v) {
      if (v === null) return '';
      var t = hi > lo ? (v - lo) / (hi - lo) : 0;
      return 'hsl(' + (155 - t * 125).toFixed(0) + ', 62%, 38%)';  // 155 teal -> 30 orange-red
    };
    items.forEach(function (m) {
      var item = document.createElement('div');
      item.className = 'cat-item';
      var idEl = document.createElement('span');
      idEl.className = 'cat-id';
      idEl.textContent = catalogLabel(m);
      // no native title on rows: the whole row has just one interaction, "hover for details"
      idEl.tabIndex = 0;
      var v = val(m);
      var cEl = document.createElement('span');
      cEl.className = 'cat-credit';
      cEl.style.color = colorOf(v);
      cEl.textContent = v === null ? '--' : v.toFixed(2);
      // the parentheses hold "the day this coefficient took effect" (start of the current credit_history interval), to judge how fresh the price is
      var from = currentCreditFrom(m.id);
      if (v !== null && from) {
        var fromEl = document.createElement('span');
        fromEl.className = 'cat-credit-from';
        fromEl.textContent = '(' + from + ')';
        cEl.appendChild(fromEl);
      }
      item.appendChild(idEl);
      item.appendChild(cEl);
      // the hover events are bound to the whole row: entering anywhere in the name or coefficient area shows the same details
      bindCatTip(item, m, idEl);
      box.appendChild(item);
    });
    fitCatalogCreditCol();  // set the column width first, then fit the name font size to the remaining width
    fitCatalogNames();
  }

  // ---------- Credit column width auto-fit: hug the actual content, leave no large blank ----------
  /** The column width is the widest of "the header text (including the sort arrow)" and "coefficient + effective date in all rows", plus 2px slack,
   *  written to --cat-credit-col for the header and data rows to share; follows content changes automatically (with/without an effective date, number of digits).
   *  Note: do not measure with scrollWidth — it is held up by the current column width floor, so the measurement is never less than the current value;
   *  here the width is first set to max-content so the column grows to its content, and the real width is measured and written back in pixels */
  function fitCatalogCreditCol() {
    var list = $('catalog-list');
    var box = $('catalog-grid');
    if (!list || !box) return;
    if (!box.clientWidth) return;  // the list is hidden when collapsed so no width can be measured; skip (recomputed after expanding)
    list.style.setProperty('--cat-credit-col', 'max-content');
    var max = 0;
    var head = list.querySelector('.catalog-list-head .cat-col[data-cat-sort="credit"]');
    if (head) max = Math.max(max, head.getBoundingClientRect().width);  // the header must not be clipped
    Array.prototype.forEach.call(box.querySelectorAll('.cat-credit'), function (el) {
      max = Math.max(max, el.getBoundingClientRect().width);            // under max-content this is the content width
    });
    if (max > 0) list.style.setProperty('--cat-credit-col', Math.ceil(max) + 2 + 'px');
  }

  // ---------- Name font-size fitting: stay on one line if possible, wrap only when it really does not fit ----------
  // Default 11px (see .cat-id); wrapped names shrink step by step to these values; if it still does not fit after trying all, keep the wrap (full display, never truncate)
  var CATALOG_NAME_STEPS = [10.5, 10, 9.5, 9];
  var catalogFitTimer = null;

  /** Whether the name has wrapped: the content height clearly exceeds a single line height (line-height is given by .cat-id) */
  function catIdWrapped(el) {
    var lh = parseFloat(window.getComputedStyle(el).lineHeight);
    return lh > 0 && el.getBoundingClientRect().height > lh * 1.2;
  }

  /** Keep available model names on one line where possible: first return to the CSS default font size and re-measure, then shrink step by step as needed.
   *  Needs re-running after width changes (window resize, sidebar expand/collapse), so it is also hooked on resize (debounced) */
  function fitCatalogNames() {
    var box = $('catalog-grid');
    if (!box) return;
    Array.prototype.forEach.call(box.querySelectorAll('.cat-id'), function (el) {
      el.style.fontSize = '';  // reset to the CSS default, to avoid carrying over the previous round's shrinking
      for (var i = 0; i < CATALOG_NAME_STEPS.length && catIdWrapped(el); i++) {
        el.style.fontSize = CATALOG_NAME_STEPS[i] + 'px';
      }
    });
  }

  function onCatalogResize() {
    clearTimeout(catalogFitTimer);
    catalogFitTimer = setTimeout(function () {
      var rail = $('card-catalog');
      // when collapsed the list is display:none and the measured height of 0 would be misjudged, so skip it (recomputed after expanding)
      if (!rail || rail.classList.contains('collapsed')) return;
      fitCatalogCreditCol();
      fitCatalogNames();
    }, 150);
  }

  // ---------- Detail table ----------
  var SORT_KEYS = {
    // sort by the "displayed name", to keep the visual order consistent with the result of clicking the column header
    model: function (r) { return r._displayName || r.model; },    request_count: function (r) { return r.request_count; },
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

  /** Once the catalog (id -> name mapping) is ready, re-draw the views that depend on it: the model distribution chart + detail table.
   *  /v1/models often returns later than by-model, so both are first rendered with ids; if they are not redrawn when the catalog arrives, the
   *  inconsistency "left list already shows names, right still shows ids" appears (previously only the Credit-related views were redrawn) */
  function refreshNameDependentViews() {
    var list = state.cache.model;
    if (!list || !list.length) return;
    renderModelChart(list);
    renderTable(list);   // renderTable recomputes _displayName from the current catalog
  }

  function renderTable(list) {
    var card = $('card-table');
    if (!list.length) { setCardState(card, 'empty'); renderTbody([]); return; }
    setCardState(card, 'ready');
    // by-model already returns cached_tokens: split input (miss) = req - cached, and the hit rate can be computed per model;
    // Credit in daily segments: sum of daily total Tokens x that day's effective coefficient / 1e6 (degrades when there is no daily/coefficient, see modelCreditUsage)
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
    // display names are computed once across the whole table (same-name conflicts get a vendor prefix); the table / sorting / CSV share the same copy,
    // guaranteeing that "the order you see" = "the basis for sorting by column header"
    var names = displayNamesFor(rows);
    rows.forEach(function (r, i) { r._displayName = names[i]; });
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
    // update the column header sort indicators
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
      // _displayName is computed by renderTable from the current catalog; compute it on the spot if missing, to avoid falling back to the id
      var nameTd = td(r._displayName || modelDisplayName(r.model));
      if (nameTd.textContent !== r.model) nameTd.title = r.model;
      tr.appendChild(nameTd);
      tr.appendChild(td(F.fullNumber(r.request_count), 'num'));
      tr.appendChild(td(F.fullNumber(r._uncached), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.cached_tokens || 0), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.rsp_tokens), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.total_tokens), 'num col-tokens'));
      var cTd = td(F.credit(r._credit), 'num col-credit');
      if (r._creditBreakdown) {
        var b = r._creditBreakdown;
        cTd.title = 'Input (cache miss) ' + b.input.toFixed(4) + ' · cache hit ' + b.cached.toFixed(4) +
                    ' · output ' + b.output.toFixed(4) + ' Credit';
      } else if (r._credit === null) {
        cTd.title = 'The backend provided no metering data (model outside the catalog / price or discount missing)';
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

  // ---------- CSV export ----------
  function exportCsv() {
    if (!state.tableRows.length) return;
    // consistent with the page: the name first; the model ID right after the name, easy to cross-check and to trace back to the real id
    var header = ['Model name', 'Model ID', 'Requests', 'Input Tokens (cache miss)', 'Input Tokens (cache hit)', 'Output Tokens', 'Total Tokens', 'Credit input (cache miss)', 'Credit input (cache hit)', 'Credit output', 'Credit total', 'Cache hit rate', 'Share'];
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
        csvEscape(r._displayName || r.model),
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
    // the UTF-8 BOM makes Excel detect the encoding correctly, so non-ASCII text does not turn into garbage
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

  // ---------- Manual refresh (10-second cooldown) ----------
  function manualRefresh() {
    if (state.cooldownLeft > 0) return;
    // a click while a request is in flight has no effect (loadAll returns early) and does not start the cooldown, to avoid locking for 10 seconds for nothing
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
      btn.textContent = 'Refresh';
      return;
    }
    btn.textContent = 'Refresh (' + state.cooldownLeft + 's)';
    state.cooldownLeft--;
    state.cooldownTimer = setTimeout(tickCooldown, 1000);
  }

  // ---------- Header notice ----------
  function showHeaderNotice(msg, kind) {
    var el = $('header-notice');
    el.textContent = msg;
    el.className = 'header-notice notice-' + (kind || 'info');
    show(el);
  }
  function hideHeaderNotice() { hide($('header-notice')); }

  // ---------- Connectivity badge ----------
  /**
   * Probe connectivity via the stable /v1/models:
   * success -> green check + consumer ID, persist the catalog and write the cache; 403 (overuse ban etc.) -> orange restricted badge,
   * the catalog falls back to the localStorage cache (an empty catalog if none), and the panel is still entered to query usage;
   * other failures -> red cross + not connected
   */
  function refreshConnBadge() {
    var badge = $('header-conn'), label = $('header-consumer');
    if (!badge || !state.cfg) return;
    badge.className = 'conn-badge conn-pending';
    label.textContent = 'Connecting…';
    badge.title = 'Calling /v1/models to check gateway connectivity…';
    API.testConnection(state.cfg).then(function (r) {
      if (r.ok && !r.restricted) {
        state.consumer = r.consumer;
        CACHE.saveConsumer(state.cfg.gatewayBaseUrl, r.consumer);
        setModelCatalog(r.models);
        state.catalogSyncedAt = new Date();
        CACHE.saveCatalog(state.cfg.gatewayBaseUrl, r.models);
        badge.className = 'conn-badge conn-ok';
        label.textContent = r.consumer || 'Connected';
        badge.title = 'Connected to the gateway, authentication passed\nConsumer: ' + (r.consumer || '-') +
          '\n' + r.models.length + ' models available: ' + r.modelIds.join(', ');
        renderModelCatalog(r.models);
        // Credit coefficients are only usable once the catalog is loaded; re-render the usage card/trend Credit line/monthly progress bar (removes the race with by-model)
        refreshNameDependentViews();
        if (state.cache.model) renderCreditKpi(state.cache.model);
        rerenderTrendWithCredit();
        if (state.cache.byModelMonth) renderQuotaBar(state.cache.byModelMonth);
      } else if (r.ok && r.restricted) {
        // Key is valid but restricted (e.g. temporarily banned for overuse): consumer/catalog fall back to the cache, usage endpoints are still tried as usual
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
        label.textContent = state.consumer || 'Restricted access';
        badge.title = 'Gateway authentication passed, but /v1/models returned 403 (the Key may be temporarily banned for overuse)\n' +
          'Consumer: ' + (state.consumer || 'unknown (no cache)') +
          '\nModel catalog ' + (cached ? 'from cache (synced at ' + F.dateTime(state.catalogSyncedAt) + ')' : 'no cache available') +
          '\nIf fetching usage data fails, the latest cache will be shown';
        refreshNameDependentViews();  // the cached catalog must also make the table/charts redraw by name
        if (state.cache.model) renderCreditKpi(state.cache.model);
        rerenderTrendWithCredit();
        if (state.cache.byModelMonth) renderQuotaBar(state.cache.byModelMonth);
      } else {
        badge.className = 'conn-badge conn-fail';
        label.textContent = 'Not connected';
        badge.title = 'Gateway connectivity check failed: ' + ((r.error && r.error.message) || 'unknown error');
      }
    });
  }

  // ---------- Onboarding view ----------
  function initOnboarding() {
    var keyInput = $('onboard-key');
    $('onboard-toggle-key').addEventListener('click', function () {
      var isPwd = keyInput.type === 'password';
      keyInput.type = isPwd ? 'text' : 'password';
      this.textContent = isPwd ? 'Hide' : 'Show';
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
      btn.textContent = 'Testing…';
      API.testConnection(cfg).then(function (r) {
        btn.disabled = false;
        btn.textContent = 'Test connection';
        if (r.ok && !r.restricted) {
          state.cfg = cfg;
          state.consumer = r.consumer;
          setModelCatalog(r.models);
          // ask whether to remember it in localStorage
          if (confirm('Connected! Gateway authentication passed\nConsumer: ' + (r.consumer || '-') +
            '\n' + r.models.length + ' models available: ' + r.modelIds.join(', ') +
            '\n\nSave the config to the browser localStorage?\n(No re-entry next time; choose "Cancel" to apply it for this session only)')) {
            C.saveLocal(cfg);
          }
          enterPanel();
        } else if (r.ok && r.restricted) {
          // 403: the Key is valid but restricted (e.g. temporarily banned for overuse); let it into the panel; consumer/catalog fall back to the cache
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
            err.textContent = 'API Key is invalid (401), please check and try again';
          } else if (e.code === 'network' || e.code === 'timeout') {
            err.textContent = e.message + '. If opened via file://, make sure the gateway allows CORS (Access-Control-Allow-Origin: *)';
          } else {
            err.textContent = e.message || 'Connection failed';
          }
          show(err);
        }
      });
    });
  }

  function enterPanel() {
    switchView('panel');
    applyTheme(false);
    watchHeaderHeight(); // the header height is only measurable once the panel is visible, so measure again after entering the panel
    preloadFromCache();
    refreshConnBadge();
    loadAll();
  }

  /** Offline first: synchronously preload the cached consumer/catalog on entering the panel (so Credit and the catalog table can render even before testConnection returns) */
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

  // ---------- Settings drawer ----------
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
    $('set-masked').textContent = cfg.apiKey ? 'Current Key: ' + F.maskKey(cfg.apiKey) : '';
    hide($('set-message'));
    show($('drawer-mask'));
    show($('drawer'));
  }

  function closeDrawer() {
    hide($('drawer-mask'));
    hide($('drawer'));
  }

  /** Numeric input reader: an empty string returns '' (meaning unlimited), otherwise returns Number (negatives are rejected by the validation layer) */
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
      this.textContent = isPwd ? 'Hide' : 'Show';
    });

    $('set-test').addEventListener('click', function () {
      var cfg = drawerCollect();
      var v = C.validate(cfg);
      if (!v.ok) { drawerMessage(v.errors[0]); return; }
      var btn = this;
      btn.disabled = true;
      btn.textContent = 'Testing…';
      API.testConnection(cfg).then(function (r) {
        btn.disabled = false;
        btn.textContent = 'Test connection';
        if (r.ok && !r.restricted) {
          drawerMessage('Connected · consumer ' + (r.consumer || '-') +
            ' · ' + r.models.length + ' models available: ' + r.modelIds.join(', '), true);
        } else if (r.ok && r.restricted) {
          drawerMessage('Authentication passed, but /v1/models returned 403 (the Key may be temporarily banned for overuse); usage queries are unaffected', true);
        } else {
          drawerMessage((r.error && r.error.message) || 'Connection failed');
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
      drawerMessage('Saved to the browser localStorage', true);
      setTimeout(function () { closeDrawer(); loadAll(); }, 600);
    });

    $('set-clear').addEventListener('click', function () {
      C.clearLocal();
      drawerMessage('Cleared the config saved in the browser (config.js still applies)', true);
    });
  }
  // ---------- Startup ----------
  function init() {
    // yellow warning banner when opened over the http:// protocol (not shown for file:// and https://)
    if (location.protocol === 'http:') show($('insecure-banner'));

    // Credit metering upgrade notice: click to dismiss and remember (one-time notice)
    var up = $('upgrade-notice');
    if (up && !localStorage.getItem('notice-credit-v2-dismissed')) {
      up.title = 'Click to dismiss and not show again';
      up.addEventListener('click', function () {
        localStorage.setItem('notice-credit-v2-dismissed', '1');
        hide(up);
      });
      show(up);
    }

    // period switching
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

    // theme switching
    ['light', 'dark', 'auto'].forEach(function (t) {
      $('theme-' + t).addEventListener('click', function () { setTheme(t); });
    });

    $('btn-refresh').addEventListener('click', manualRefresh);
    $('btn-export').addEventListener('click', exportCsv);

    // table sorting
    Array.prototype.forEach.call(document.querySelectorAll('#model-table th[data-key]'), function (th) {
      th.addEventListener('click', function () {
        var key = this.getAttribute('data-key');
        if (state.tableSort.key === key) state.tableSort.dir *= -1;
        else state.tableSort = { key: key, dir: key === 'model' ? 1 : -1 };
        sortAndRender();
      });
    });

    // available-model catalog sorting: click a column header directly (model / Credit coefficient); each header cycles three states (unsorted -> ascending -> descending),
    // the two columns are mutually exclusive; the last choice is remembered, and switching re-sorts locally (no new request)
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
    initCatTip();
    initCatSearch();
    watchHeaderHeight();
    applyTheme(false);

    // config loading and validation: localStorage > config.js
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
      // prefill existing values and show the first error reason
      $('onboard-url').value = cfg.gatewayBaseUrl || '';
      $('onboard-key').value = cfg.apiKey || '';
      if (cfg.gatewayBaseUrl || cfg.apiKey) {
        var err = $('onboard-error');
        err.textContent = 'Config validation failed: ' + v.errors[0];
        show(err);
      }
      switchView('onboarding');
    }
  }

  // ECharts failing to load would error on entering the panel, so a fallback notice is shown here
  if (!window.echarts) {
    window.addEventListener('load', function () {
      if (!window.echarts) {
        var err = $('onboard-error');
        if (err) { err.textContent = 'ECharts failed to load (CDN unreachable), charts will not be displayed'; }
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
