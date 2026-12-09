/**
 * ECharts wrapper: init, light/dark themes, resize, destroy and rebuild
 * Dark uses ECharts' built-in dark theme; on theme switch, dispose and then init again
 */
(function () {
  'use strict';

  var instances = {}; // name -> echarts instance
  var observers = {}; // name -> ResizeObserver (auto-resize when the container size changes, e.g. grid reflow on a period switch)

  function isDark() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
  }

  /**
   * Get a chart instance: reuse it if it exists (only a setOption data transition, no repeated entry animation),
   * init and create only if it does not exist. On a theme switch, disposeAll clears everything first and the create path is taken.
   */
  function init(name, el) {
    if (!el) return null;
    if (instances[name] && !instances[name].isDisposed()) return instances[name];
    var chart = window.echarts.init(el, isDark() ? 'dark' : null, { renderer: 'canvas' });
    instances[name] = chart;
    // auto-resize the canvas when the container size changes (grid full-width on a period switch / window resize / card show-hide)
    if (window.ResizeObserver && !observers[name]) {
      observers[name] = new ResizeObserver(function () {
        // a hidden card (display:none, e.g. the hourly card on non-today periods) has size 0; skip to avoid a 0x0 resize
        if (el.clientWidth > 0 && instances[name] && !instances[name].isDisposed()) instances[name].resize();
      });
      observers[name].observe(el);
    }
    return chart;
  }

  /** Update data: play the entry animation on first render; updates of a reused instance (cache preload -> network overwrite) turn animation off and finish instantly */
  function setOption(name, el, option) {
    var chart = init(name, el);
    if (!chart) return;
    if (!chart.__rendered) {
      chart.__rendered = true;
      chart.setOption(option);
    } else {
      // replaceMerge: when data degrades (e.g. an old backend without daily/hourly-credit) the new option lacks one Credit
      // series/secondary axis/legend entry, and the default merge would leave the old components on the chart, so they must be replaced wholesale by component type
      chart.setOption(Object.assign({ animation: false }, option), {
        lazyUpdate: true,
        replaceMerge: ['series', 'yAxis', 'legend']
      });
    }
  }

  function dispose(name) {
    if (instances[name]) {
      instances[name].dispose();
      delete instances[name];
    }
    if (observers[name]) {
      observers[name].disconnect();
      delete observers[name];
    }
  }

  /** Destroy all charts (called on theme switch) */
  function disposeAll() {
    Object.keys(instances).forEach(dispose);
  }

  function resizeAll() {
    Object.keys(instances).forEach(function (k) {
      var inst = instances[k];
      if (!inst || inst.isDisposed()) return;
      var dom = inst.getDom();
      if (dom && dom.clientWidth === 0) return; // skip hidden cards
      inst.resize();
    });
  }

  // Resize uniformly when the window size changes (debounced)
  var resizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(resizeAll, 150);
  });

  // ---- Shared colors (clearly readable in both themes) ----
  var COLOR_UNCACHED = '#4c9aff';  // input · cache miss
  var COLOR_CACHED = '#9254de';    // input · cache hit
  var COLOR_RSP = '#36cfc9';       // output tokens
  var COLOR_LINE = '#f7b500';      // request-count line
  var COLOR_CREDIT = '#eb2f96';    // daily Credit line (magenta, distinct from the gold request-count line)
  var PALETTE = ['#4c9aff', '#36cfc9', '#f7b500', '#ff7a45', '#9254de', '#73d13d', '#ff85c0', '#40a9ff'];

  /** Credit secondary-axis ticks: small values keep two decimals with trailing zeros stripped, large values collapse to k, to avoid overly wide axis labels */
  function creditAxisLabel(v) {
    if (v === null || v === undefined || !isFinite(Number(v))) return '';
    v = Number(v);
    if (Math.abs(v) >= 1000) return (v / 1000).toFixed(1) + 'k';
    return String(Number(v.toFixed(2)));
  }

  /** Rough pixel width of tick text (12px font: ASCII about 6.5px, CJK 11px), used to adapt the right-axis spacing */
  function approxWidth(s) {
    var w = 0;
    s = String(s);
    for (var i = 0; i < s.length; i++) w += s.charCodeAt(i) > 0xFF ? 11 : 6.5;
    return w;
  }

  function baseTooltip() {
    return {
      trigger: 'axis',
      backgroundColor: isDark() ? '#2b2f36' : '#fff',
      borderColor: isDark() ? '#444' : '#ddd',
      textStyle: { color: isDark() ? '#e8e8e8' : '#333', fontSize: 12 }
    };
  }

  /**
   * Common option for the token three-category stacked bars + the request-count line (secondary axis)
   * items: [{ label, tipTitle, uncached, cached, rsp, cnt, complete }]
   * opts.credit: a daily Credit array of equal length to items (passed only for the trend chart, not the hourly chart; use null for no value to break the line)
   * Incomplete buckets (complete=false) get reduced bar opacity
   */
  function stackOption(items, fmt, opts) {
    opts = opts || {};
    var creditSrc = opts.credit || [];
    var labels = [], uncached = [], cached = [], rsp = [], cnt = [], credit = [];
    var hasCredit = false;
    var maxCnt = 0;
    items.forEach(function (it, idx) {
      labels.push(it.label);
      var barStyle = it.complete === false ? { opacity: 0.45 } : undefined;
      uncached.push({ value: it.uncached, itemStyle: barStyle });
      cached.push({ value: it.cached, itemStyle: barStyle });
      rsp.push({ value: it.rsp, itemStyle: barStyle });
      cnt.push(it.cnt);
      if (it.cnt > maxCnt) maxCnt = it.cnt;
      var cv = creditSrc[idx];
      if (typeof cv === 'number' && isFinite(cv)) {
        hasCredit = true;
        credit.push(cv);
      } else {
        credit.push(null);
      }
    });
    var legendData = ['Input (cache miss)', 'Input (cache hit)', 'Output Tokens', 'Requests'];
    var colors = [COLOR_UNCACHED, COLOR_CACHED, COLOR_RSP, COLOR_LINE];
    // the third axis (Credit) spacing adapts to the request-count tick width: 4 digits keep 42px, and when 5 digits appear it moves outward
    var rightOffset = Math.max(42, Math.ceil(approxWidth(fmt.abbrev(maxCnt)) + 12));
    var yAxis = [
      { type: 'value', axisLabel: { formatter: function (v) { return fmt.abbrev(v); } } },
      // color the request-count ticks the gold of the line, symmetric with the Credit axis (magenta ticks), so the two right axes can be told apart
      {
        type: 'value',
        splitLine: { show: false },
        axisLabel: { color: COLOR_LINE, formatter: function (v) { return fmt.abbrev(v); } }
      }
    ];
    var series = [
      { name: 'Input (cache miss)', type: 'bar', stack: 'tokens', data: uncached, barMaxWidth: 32 },
      { name: 'Input (cache hit)', type: 'bar', stack: 'tokens', data: cached, barMaxWidth: 32 },
      { name: 'Output Tokens', type: 'bar', stack: 'tokens', data: rsp, barMaxWidth: 32 },
      { name: 'Requests', type: 'line', yAxisIndex: 1, data: cnt, smooth: true, symbolSize: 6, lineStyle: { width: 2 } }
    ];
    if (hasCredit) {
      legendData.push('Credit');
      colors.push(COLOR_CREDIT);
      yAxis.push({
        type: 'value',
        position: 'right',
        offset: rightOffset,
        splitLine: { show: false },
        axisLabel: { color: COLOR_CREDIT, formatter: creditAxisLabel }
      });
      series.push({
        name: 'Credit',
        type: 'line',
        yAxisIndex: 2,
        data: credit,
        smooth: true,
        symbolSize: 6,
        lineStyle: { width: 2.5 },
        itemStyle: { color: COLOR_CREDIT },
        // dates outside this month / days with no effective price keep a break, they must not be drawn as 0
        connectNulls: false
      });
    }
    // the legend uses short names so the 5 items fit on one screen in a half-width card, keeping Credit from wrapping onto page 2; the tooltip still shows the full names
    var SHORT_LEGEND = {
      'Input (cache miss)': 'Miss',
      'Input (cache hit)': 'Hit',
      'Output Tokens': 'Output'
    };
    var legend = {
      data: legendData,
      top: 0,
      itemGap: 12,
      textStyle: { fontSize: 12 },
      formatter: function (name) { return SHORT_LEGEND[name] || name; }
    };
    // when it still does not fit on very narrow screens, keep a scrolling legend as a fallback, without squeezing the plot area
    if (hasCredit) legend.type = 'scroll';
    return {
      color: colors,
      tooltip: Object.assign(baseTooltip(), {
        formatter: function (params) {
          var idx = params[0].dataIndex;
          var it = items[idx];
          var html = it.tipTitle + (it.complete === false ? ' (in progress)' : '') + '<br/>';
          params.forEach(function (p) {
            var isCredit = p.seriesName === 'Credit';
            var text = isCredit
              ? (p.value === null || p.value === undefined ? '--' : fmt.credit(p.value))
              : fmt.fullNumber(p.value);
            html += p.marker + p.seriesName + ': ' + text + '<br/>';
          });
          var totalIn = it.uncached + it.cached;
          html += 'Total input: ' + fmt.fullNumber(totalIn)
            + ' (cache hit ' + fmt.hitRate(totalIn > 0 ? it.cached / totalIn : null) + ')';
          return html;
        }
      }),
      legend: legend,
      // the right margin adapts to the third axis offset, holding both the request-count and the Credit tick columns
      grid: {
        left: 8,
        right: hasCredit ? Math.ceil(rightOffset) + 26 : 16,
        top: 40,
        bottom: 28,
        containLabel: true
      },
      // hideOverlap: automatically thin out labels when they are dense (31 days in the month view / 24 hours in the hourly view), so axisLabel entries do not overlap
      xAxis: { type: 'category', data: labels, axisTick: { alignWithLabel: true }, axisLabel: { hideOverlap: true } },
      yAxis: yAxis,
      series: series
    };
  }

  /**
   * Daily usage trend: input is split into cache miss/cache hit (OpenAI convention: req includes hits),
   * stacked with output in three categories + the request-count line; when creditByDate (date -> Credit) is non-empty a daily Credit line is overlaid.
   * Credit covers only the current calendar month (1st to today); dates in the trend window beyond this month are left blank with a broken line.
   */
  function trendOption(rows, fmt, creditByDate) {
    var items = rows.map(function (r) {
      var cached = r.cached_tokens || 0;
      return {
        label: fmt.shortDate(r.date),
        tipTitle: r.date,
        uncached: Math.max((r.req_tokens || 0) - cached, 0),
        cached: cached,
        rsp: r.rsp_tokens || 0,
        cnt: r.request_count || 0,
        complete: r.complete
      };
    });
    var credit = rows.map(function (r) {
      return creditByDate ? creditByDate[r.date] : null;
    });
    return stackOption(items, fmt, { credit: credit });
  }

  /** Hourly today: whole-hour buckets, the current incomplete hour gets reduced opacity; when creditByTs (ts -> Credit) is non-empty the hourly Credit is overlaid */
  function hourlyOption(rows, fmt, creditByTs) {
    var items = rows.map(function (r) {
      var cached = r.cached_tokens || 0;
      return {
        label: fmt.hourLabel(r.ts),
        tipTitle: fmt.hourLabel(r.ts) + ' - ' + fmt.hourLabel(r.ts + 3600),
        uncached: Math.max((r.req_tokens || 0) - cached, 0),
        cached: cached,
        rsp: r.rsp_tokens || 0,
        cnt: r.request_count || 0,
        complete: r.complete
      };
    });
    var credit = rows.map(function (r) {
      return creditByTs ? creditByTs[r.ts] : null;
    });
    return stackOption(items, fmt, { credit: credit });
  }

  /** Model distribution: horizontal bar chart, Top 10, the rest merged into "Other"; sorted by total_tokens descending */
  /** Use canvas to measure the widest pixel width of this batch of model names at that font size, to adapt the y-axis label area:
   *  short names -> narrow label area, long bars; long names -> wide label area, truncating as little as possible.
   *  maxWidth also limits it so the bar plot area is not squeezed (especially important on narrow screens). Falls back to maxWidth when it cannot be measured. */
  function measureLabelWidth(names, fontSize, maxWidth) {
    var w = 0;
    try {
      var ctx = document.createElement('canvas').getContext('2d');
      ctx.font = fontSize + 'px sans-serif';
      names.forEach(function (n) { w = Math.max(w, ctx.measureText(String(n)).width); });
      w = Math.ceil(w) + 8;   // leave a little padding to avoid truncation at the edge
    } catch (e) {
      w = maxWidth;
    }
    return Math.max(56, Math.min(Math.round(w), maxWidth));
  }

  function modelBarOption(list, fmt, chartWidth) {
    var sorted = list.slice().sort(function (a, b) { return b.total_tokens - a.total_tokens; });
    var top = sorted.slice(0, 10);
    var rest = sorted.slice(10);
    if (rest.length) {
      top.push({
        model: 'Other (' + rest.length + ' models)',
        total_tokens: rest.reduce(function (s, r) { return s + r.total_tokens; }, 0),
        req_tokens: rest.reduce(function (s, r) { return s + (r.req_tokens || 0); }, 0),
        rsp_tokens: rest.reduce(function (s, r) { return s + (r.rsp_tokens || 0); }, 0),
        cached_tokens: rest.reduce(function (s, r) { return s + (r.cached_tokens || 0); }, 0),
        request_count: rest.reduce(function (s, r) { return s + r.request_count; }, 0)
      });
    }
    var names = top.map(function (r) { return r.model; }).reverse();
    var values = top.map(function (r) { return r.total_tokens; }).reverse();
    // label font size and label area width: the width adapts to the longest name, capped at 42% of the chart width (falls back to 190px when the chart width is unknown)
    var LABEL_FONT = 10.5;
    var maxLabelW = chartWidth > 0 ? Math.max(80, Math.min(200, Math.round(chartWidth * 0.42))) : 190;
    var labelW = measureLabelWidth(names, LABEL_FONT, maxLabelW);
    return {
      color: [COLOR_UNCACHED],
      tooltip: {
        trigger: 'item',
        backgroundColor: isDark() ? '#2b2f36' : '#fff',
        borderColor: isDark() ? '#444' : '#ddd',
        textStyle: { color: isDark() ? '#e8e8e8' : '#333', fontSize: 12 },
        formatter: function (p) {
          var d = top[top.length - 1 - p.dataIndex];
          var cached = d.cached_tokens || 0;
          return p.name
            + '<br/>Input (cache miss): ' + fmt.fullNumber(Math.max((d.req_tokens || 0) - cached, 0))
            + '<br/>Input (cache hit): ' + fmt.fullNumber(cached)
            + '<br/>Output: ' + fmt.fullNumber(d.rsp_tokens || 0)
            + '<br/>Requests: ' + fmt.fullNumber(d.request_count || 0);
        }
      },
      grid: { left: 8, right: 52, top: 8, bottom: 8, containLabel: true },
      xAxis: { type: 'value', axisLabel: { formatter: function (v) { return fmt.abbrev(v); } } },
      // names are longer than ids: the label area adapts to the actual longest name (capped at 42% of the chart width, to avoid squeezing the bar area),
      // interval:0 guarantees every model gets a label; those still too long are shown in full by the tooltip as a fallback
      yAxis: {
        type: 'category', data: names,
        axisLabel: {
          width: labelW, overflow: 'truncate', fontSize: LABEL_FONT,
          interval: 0, margin: 8
        }
      },
      series: [{
        type: 'bar', data: values, barMaxWidth: 18,
        label: { show: true, position: 'right', formatter: function (p) { return fmt.abbrev(p.value); } },
        itemStyle: { borderRadius: [0, 4, 4, 0] }
      }]
    };
  }

  /** Provider distribution: donut chart, with the total request count in the center */
  function providerDonutOption(list, fmt) {
    var totalReq = list.reduce(function (s, r) { return s + (r.request_count || 0); }, 0);
    var data = list.map(function (r) {
      return { name: r.provider, value: r.total_tokens, requestCount: r.request_count, share: r.share };
    });
    return {
      color: PALETTE,
      tooltip: {
        trigger: 'item',
        backgroundColor: isDark() ? '#2b2f36' : '#fff',
        borderColor: isDark() ? '#444' : '#ddd',
        textStyle: { color: isDark() ? '#e8e8e8' : '#333', fontSize: 12 },
        formatter: function (p) {
          var d = p.data;
          return d.name + '<br/>Tokens: ' + fmt.fullNumber(d.value)
            + '<br/>Requests: ' + fmt.fullNumber(d.requestCount)
            + '<br/>Share: ' + fmt.hitRate(d.share);
        }
      },
      legend: { bottom: 0, type: 'scroll' },
      title: {
        text: fmt.fullNumber(totalReq),
        subtext: 'Total requests',
        left: 'center', top: '38%',
        textStyle: { fontSize: 20, fontWeight: 600, color: isDark() ? '#e8e8e8' : '#222' },
        subtextStyle: { fontSize: 12, color: isDark() ? '#999' : '#888' }
      },
      series: [{
        type: 'pie', radius: ['52%', '72%'], center: ['50%', '46%'],
        avoidLabelOverlap: true,
        label: { show: false },
        emphasis: { label: { show: true, formatter: '{b}\n{d}%', fontSize: 13 } },
        data: data
      }]
    };
  }

  window.BRU = window.BRU || {};
  window.BRU.charts = {
    init: init,
    setOption: setOption,
    dispose: dispose,
    disposeAll: disposeAll,
    resizeAll: resizeAll,
    trendOption: trendOption,
    hourlyOption: hourlyOption,
    modelBarOption: modelBarOption,
    providerDonutOption: providerDonutOption,
    isDark: isDark
  };
})();
