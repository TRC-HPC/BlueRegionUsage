/**
 * Local cache layer (localStorage)
 * ===============================================================
 * Purpose: when the gateway returns 403 (the Key is temporarily banned for overuse) or similar, the panel can still show
 * the data from the last successful fetch (catalog / consumer / per-endpoint usage snapshots),
 * annotated with the snapshot time; when online it serves as the persistence point for request results, at almost zero cost.
 *
 * Structure (isolated per gateway URL, automatically invalidated when the gateway changes):
 *   catalog  model catalog [{id, name, credit, creditHistory}] (no TTL, valid long-term; credit is only used for the legacy metering fallback)
 *   consumer consumer ID (no TTL)
 *   usage    per-endpoint response snapshots { <key>: { at, data } } (key = period:endpoint)
 *
 * Reads and writes are both fault tolerant: when localStorage is unavailable/corrupt, null is returned silently.
 */
(function () {
  'use strict';

  var STORE_KEY = 'blueregion-usage.snapshot.v1';
  var MAX_AGE_DAYS = 30; // snapshots older than 30 days are considered stale and no longer used for degraded display

  /** Read the raw store (checking that the gateway matches); returns null if corrupt/mismatched */
  function readStore(gatewayBaseUrl) {
    try {
      var raw = window.localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object' || obj.gatewayBaseUrl !== gatewayBaseUrl) return null;
      return obj;
    } catch (e) { return null; }
  }

  /** Modify and persist (the mutator receives the store reference and modifies it in place; failures are silent) */
  function updateStore(gatewayBaseUrl, mutator) {
    try {
      var store = readStore(gatewayBaseUrl) || {
        gatewayBaseUrl: gatewayBaseUrl,
        catalog: null,
        consumer: '',
        usage: {}
      };
      mutator(store);
      window.localStorage.setItem(STORE_KEY, JSON.stringify(store));
    } catch (e) { /* skip silently when localStorage is unavailable */ }
  }

  // ---- Model catalog ----
  function saveCatalog(gatewayBaseUrl, models) {
    updateStore(gatewayBaseUrl, function (s) {
      s.catalog = { models: models, at: Date.now() };
    });
  }

  function readCatalog(gatewayBaseUrl) {
    var c = readStore(gatewayBaseUrl) && readStore(gatewayBaseUrl).catalog;
    return c ? { models: c.models, syncedAt: c.at } : null;
  }

  // ---- consumer ----
  function saveConsumer(gatewayBaseUrl, consumer) {
    if (!consumer) return;
    updateStore(gatewayBaseUrl, function (s) { s.consumer = consumer; });
  }

  function readConsumer(gatewayBaseUrl) {
    var s = readStore(gatewayBaseUrl);
    return (s && s.consumer) || '';
  }

  // ---- Usage snapshots (per period) ----
  /** Save the response of an endpoint for a period. kind = 'usage' fixed prefix, key = period:endpoint */
  function saveUsage(gatewayBaseUrl, period, endpoint, data) {
    updateStore(gatewayBaseUrl, function (s) {
      s.usage = s.usage || {};
      s.usage[period + ':' + endpoint] = { at: Date.now(), data: data };
    });
  }

  /** Read the snapshot of an endpoint for a period, returning { data, at } | null; dropped if older than MAX_AGE_DAYS */
  function readUsage(gatewayBaseUrl, period, endpoint) {
    var s = readStore(gatewayBaseUrl);
    var snap = s && s.usage && s.usage[period + ':' + endpoint];
    if (!snap) return null;
    if (Date.now() - snap.at > MAX_AGE_DAYS * 86400 * 1000) return null;
    return { data: snap.data, at: snap.at };
  }

  /** Clear all the cache of a gateway (used when switching gateways/logging out) */
  function clear(gatewayBaseUrl) {
    try {
      var store = readStore(gatewayBaseUrl);
      if (!store) return;
      window.localStorage.removeItem(STORE_KEY);
    } catch (e) { /* ignore */ }
  }

  window.BRU = window.BRU || {};
  window.BRU.cache = {
    saveCatalog: saveCatalog,
    readCatalog: readCatalog,
    saveConsumer: saveConsumer,
    readConsumer: readConsumer,
    saveUsage: saveUsage,
    readUsage: readUsage,
    clear: clear,
    MAX_AGE_DAYS: MAX_AGE_DAYS
  };
})();
