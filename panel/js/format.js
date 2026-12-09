/**
 * Number / percentage / latency / date formatting utilities
 * - cards and axes use abbreviations (two styles: wan / intl)
 * - tooltips and tables always show the full thousands-separated number
 */
(function () {
  'use strict';

  /** Full number with thousands separators, e.g. 2,453,824; invalid values return -- */
  function fullNumber(n) {
    if (n === null || n === undefined || !isFinite(Number(n))) return '--';
    return Number(n).toLocaleString('en-US');
  }

  /**
   * Large-number abbreviation
   * wan mode: <1 wan (10^4) the raw value with thousands separators; >=1 wan x.x wan; >=1 yi (10^8) x.xx yi
   * intl mode: K / M / B
   */
  function abbrev(n, style) {
    if (n === null || n === undefined || !isFinite(Number(n))) return '--';
    n = Number(n);
    var neg = n < 0 ? '-' : '';
    n = Math.abs(n);
    if (style === 'intl') {
      if (n >= 1e9) return neg + (n / 1e9).toFixed(2) + 'B';
      if (n >= 1e6) return neg + (n / 1e6).toFixed(1) + 'M';
      if (n >= 1e3) return neg + (n / 1e3).toFixed(1) + 'K';
      return neg + String(Math.round(n));
    }
    // default wan
    if (n >= 1e8) return neg + (n / 1e8).toFixed(2) + ' yi';
    if (n >= 1e4) return neg + (n / 1e4).toFixed(1) + ' wan';
    return neg + Number(n).toLocaleString('en-US');
  }

  /**
   * Cache hit rate: input ratio (0-1), output as a percentage with 1 decimal
   * When the denominator is 0 / empty, shows --
   */
  function hitRate(ratio) {
    if (ratio === null || ratio === undefined || !isFinite(Number(ratio))) return '--';
    return (Number(ratio) * 100).toFixed(1) + '%';
  }

  /** Compute the hit rate from numerator and denominator; returns -- when the denominator is 0 */
  function hitRateOf(cached, req) {
    if (!req || !isFinite(Number(req)) || Number(req) <= 0) return '--';
    return hitRate(Number(cached || 0) / Number(req));
  }

  /** TTFT: <1000ms shows xxx ms, >=1s shows x.xx s */
  function latency(ms) {
    if (ms === null || ms === undefined || !isFinite(Number(ms))) return '--';
    ms = Number(ms);
    if (ms < 1000) return Math.round(ms) + ' ms';
    return (ms / 1000).toFixed(2) + ' s';
  }

  /**
   * Credit usage (estimated value): 2 decimals with thousands separators; 0 < v < 0.01 shows <0.01
   * Credit = total Tokens / 1e6 x the model's Credit coefficient
   */
  function credit(v) {
    if (v === null || v === undefined || !isFinite(Number(v))) return '--';
    v = Number(v);
    if (v > 0 && v < 0.01) return '<0.01';
    return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  /** '2026-09-05' -> '09-05', used for the trend chart's x-axis */
  function shortDate(iso) {
    if (!iso || typeof iso !== 'string') return '';
    var m = iso.match(/^\d{4}-(\d{2}-\d{2})/);
    return m ? m[1] : iso;
  }

  /** Seconds timestamp -> 'HH:MM:SS' */
  function timeOfDay(epochSec) {
    if (!epochSec || !isFinite(Number(epochSec))) return '--';
    var d = new Date(Number(epochSec) * 1000);
    function p(x) { return (x < 10 ? '0' : '') + x; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  /** Date -> 'YYYY-MM-DD', used for CSV file names */
  function todayStr(d) {
    d = d || new Date();
    function p(x) { return (x < 10 ? '0' : '') + x; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /** Seconds timestamp -> 'HH:00', used for the hourly chart's x-axis */
  function hourLabel(epochSec) {
    if (!epochSec || !isFinite(Number(epochSec))) return '';
    var d = new Date(Number(epochSec) * 1000);
    return (d.getHours() < 10 ? '0' : '') + d.getHours() + ':00';
  }

  /**
   * Period-over-period change (ratio): compares the current value with the previous period's value, returning { text, dir }
   * dir: 1 up / -1 down / 0 flat; returns null (not shown) when the baseline is 0 or empty
   */
  function pctChange(cur, prev) {
    cur = Number(cur); prev = Number(prev);
    if (!isFinite(cur) || !isFinite(prev) || prev <= 0) return null;
    var d = (cur - prev) / prev;
    var dir = d > 0.0005 ? 1 : (d < -0.0005 ? -1 : 0);
    return { text: (d >= 0 ? '+' : '') + (d * 100).toFixed(1) + '%', dir: dir };
  }

  /** Rate period-over-period (percentage-point difference): e.g. hit rate 32.1% vs 30.0% -> '+2.1pp' */
  function ppChange(cur, prev) {
    cur = Number(cur); prev = Number(prev);
    if (!isFinite(cur) || !isFinite(prev)) return null;
    var d = (cur - prev) * 100;
    var dir = d > 0.05 ? 1 : (d < -0.05 ? -1 : 0);
    return { text: (d >= 0 ? '+' : '') + d.toFixed(1) + 'pp', dir: dir };
  }

  /** API Key masking: keep the first 11 and last 2 characters, e.g. api-key-t006••••56 */
  function maskKey(key) {
    if (!key) return '';
    key = String(key);
    if (key.length <= 6) return key.charAt(0) + '••••';
    if (key.length <= 13) return key.slice(0, 4) + '••••' + key.slice(-2);
    return key.slice(0, 11) + '••••' + key.slice(-2);
  }

  /** Date -> 'YYYY-MM-DD HH:MM', used for the model catalog cache sync time */
  function dateTime(d) {
    if (!d || !(d instanceof Date) || isNaN(d.getTime())) return '--';
    function p(x) { return (x < 10 ? '0' : '') + x; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  window.BRU = window.BRU || {};
  window.BRU.format = {
    fullNumber: fullNumber,
    abbrev: abbrev,
    hitRate: hitRate,
    hitRateOf: hitRateOf,
    latency: latency,
    credit: credit,
    shortDate: shortDate,
    timeOfDay: timeOfDay,
    todayStr: todayStr,
    dateTime: dateTime,
    hourLabel: hourLabel,
    pctChange: pctChange,
    ppChange: ppChange,
    maskKey: maskKey
  };
})();
