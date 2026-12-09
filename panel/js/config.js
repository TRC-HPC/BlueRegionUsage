/**
 * Config reading / validation / localStorage override
 * Priority: localStorage > config.js (window.APP_CONFIG)
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'blueregion-usage.config.v1';

  var DEFAULTS = {
    trendDays: 14,
    theme: 'auto',
    numberStyle: 'wan',
    dailyCreditLimit: null,
    weeklyCreditLimit: null,
    monthlyCreditLimit: null
  };

  /** Read the override config from localStorage (returns null if none) */
  function readLocal() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      return (obj && typeof obj === 'object') ? obj : null;
    } catch (e) {
      return null; // degrade silently when localStorage is unavailable or its content is corrupt
    }
  }

  /** Merge config: localStorage overrides config.js, then fill in defaults */
  function load() {
    var fileCfg = (typeof window.APP_CONFIG === 'object' && window.APP_CONFIG) || {};
    var localCfg = readLocal() || {};
    var merged = {};
    var keys = ['gatewayBaseUrl', 'apiKey', 'trendDays', 'theme', 'numberStyle',
      'dailyCreditLimit', 'weeklyCreditLimit', 'monthlyCreditLimit'];
    keys.forEach(function (k) {
      if (localCfg[k] !== undefined && localCfg[k] !== null && localCfg[k] !== '') merged[k] = localCfg[k];
      else if (fileCfg[k] !== undefined && fileCfg[k] !== null && fileCfg[k] !== '') merged[k] = fileCfg[k];
      else if (DEFAULTS[k] !== undefined) merged[k] = DEFAULTS[k];
    });
    return merged;
  }

  /**
   * Validate the config, returning { ok, errors: string[], cfg }
   * gatewayBaseUrl must be a valid http(s) URL; apiKey is required
   */
  function validate(cfg) {
    var errors = [];
    cfg = cfg || {};

    var base = (cfg.gatewayBaseUrl || '').trim();
    if (!base) {
      errors.push('Gateway URL (gatewayBaseUrl) is required');
    } else {
      try {
        var u = new URL(base);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          errors.push('The gateway URL must be an http(s) URL');
        }
      } catch (e) {
        errors.push('The gateway URL is not a valid URL');
      }
    }

    if (!(cfg.apiKey || '').trim()) {
      errors.push('API Key (apiKey) is required');
    }

    var days = Number(cfg.trendDays);
    if (cfg.trendDays !== undefined && cfg.trendDays !== '') {
      if (!isFinite(days) || days < 1 || days > 15) errors.push('trendDays must be between 1 and 15');
    }

    if (cfg.theme && ['auto', 'light', 'dark'].indexOf(cfg.theme) < 0) {
      errors.push('theme must be one of auto / light / dark');
    }
    if (cfg.numberStyle && ['wan', 'intl'].indexOf(cfg.numberStyle) < 0) {
      errors.push('numberStyle must be one of wan / intl');
    }

    // limit fields: empty means unlimited, otherwise it must be a non-negative number
    ['dailyCreditLimit', 'weeklyCreditLimit', 'monthlyCreditLimit'].forEach(function (k) {
      var raw = cfg[k];
      if (raw === undefined || raw === null || raw === '') return;
      var n = Number(raw);
      if (!isFinite(n) || n < 0) errors.push(k + ' must be a non-negative number');
    });

    return { ok: errors.length === 0, errors: errors, cfg: cfg };
  }

  /** Save to localStorage (remember the config) */
  function saveLocal(cfg) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
      return true;
    } catch (e) {
      return false;
    }
  }

  /** Clear the localStorage override config */
  function clearLocal() {
    try { window.localStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
  }

  /** Whether a localStorage override config exists */
  function hasLocal() {
    return readLocal() !== null;
  }

  window.BRU = window.BRU || {};
  window.BRU.config = {
    load: load,
    validate: validate,
    saveLocal: saveLocal,
    clearLocal: clearLocal,
    hasLocal: hasLocal,
    readLocal: readLocal,
    DEFAULTS: DEFAULTS
  };
})();
