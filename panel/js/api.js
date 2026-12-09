/**
 * fetch wrapper: auth header, 10s timeout (AbortController), error normalization
 * Normalized error shape: { status: Number|null, code: string, message: string }
 *   code: 'unauthorized' | 'http' | 'timeout' | 'network' | 'bad_response'
 */
(function () {
  'use strict';

  var TIMEOUT_MS = 10000;
  var PROBE_TIMEOUT_MS = 5000;
  var PROBE_CACHE_MS = 5000;

  // short cache for the no-cors reachability probe result: when several endpoints fail concurrently they share one probe, no re-probing within 5s
  var probeCache = { key: '', at: 0, promise: null };

  /**
   * Probe gateway reachability in no-cors mode. no-cors does not check CORS headers; as long as the network layer connects,
   * any response from the server (including a 401 blocked by CORS) resolves (opaque);
   * it rejects only on DNS failure / connection refused. This distinguishes "address unreachable" from "response blocked by CORS".
   */
  function probeGateway(base) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, PROBE_TIMEOUT_MS);
    return fetch(base + '/v1/models', { method: 'GET', mode: 'no-cors', signal: ctrl.signal })
      .then(function () { clearTimeout(timer); return true; })
      .catch(function () { clearTimeout(timer); return false; });
  }

  function probeCached(base) {
    var now = Date.now();
    if (probeCache.key === base && (now - probeCache.at) < PROBE_CACHE_MS && probeCache.promise) {
      return probeCache.promise;
    }
    probeCache.key = base;
    probeCache.at = now;
    probeCache.promise = probeGateway(base).catch(function () { return false; });
    return probeCache.promise;
  }

  function normalizeError(err, status) {
    if (err && err.name === 'AbortError') {
      return { status: null, code: 'timeout', message: 'Request timed out (no response within 10 seconds)' };
    }
    if (status === 401) {
      return { status: 401, code: 'unauthorized', message: 'API Key is invalid or expired (401)' };
    }
    if (status === 403) {
      // 403 = the Key is valid but restricted (e.g. temporarily banned for overuse): authentication passed, only the resource is inaccessible
      return { status: 403, code: 'restricted', message: 'API Key is valid but access is restricted (403); it may have been temporarily banned' };
    }
    if (status === 404) {
      // 404 is mostly a gateway address configuration problem (e.g. an extra /v1 suffix); give an actionable troubleshooting direction
      return { status: 404, code: 'http', message: 'Gateway returned an error (HTTP 404): please check the gateway address configuration (is there an extra /v1 suffix?)' };
    }
    if (typeof status === 'number') {
      return { status: status, code: 'http', message: 'Gateway returned an error (HTTP ' + status + ')' };
    }
    return { status: null, code: 'network', message: 'Network failure: the address is unreachable, CORS is not allowed, or the gateway address is wrong' };
  }

  /**
   * Issue a GET request
   * @param {Object} cfg  contains gatewayBaseUrl / apiKey
   * @param {string} path e.g. /v1/usage/summary
   * @param {Object} [params] query parameters
   * @returns {Promise<Object>} resolves with the response JSON on success, rejects with a normalized error on failure
   */
  function get(cfg, path, params) {
    return new Promise(function (resolve, reject) {
      // normalize the gateway address: strip the trailing slash, and tolerate a mistakenly entered /v1 version suffix
      // (the paths the panel requests already carry the /v1 prefix; if the base also has /v1 it would form /v1/v1/... and the gateway would return 404)
      var base = String(cfg.gatewayBaseUrl || '').replace(/\/+$/, '').replace(/\/v\d+(\.\d+)?$/, '');
      var url;
      try {
        url = new URL(base + path);
        if (params) {
          Object.keys(params).forEach(function (k) {
            if (params[k] !== undefined && params[k] !== null) {
              url.searchParams.set(k, params[k]);
            }
          });
        }
      } catch (e) {
        reject({ status: null, code: 'bad_response', message: 'Invalid gateway address: ' + e.message });
        return;
      }

      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS);

      fetch(url.toString(), {
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + cfg.apiKey },
        signal: ctrl.signal
      }).then(function (resp) {
        clearTimeout(timer);
        return resp.text().then(function (text) {
          var body = null;
          try { body = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
          if (!resp.ok) {
            var nerr = normalizeError(null, resp.status);
            // prefer the message from the gateway's unified error format
            if (body && body.error && body.error.message) nerr.message = body.error.message;
            reject(nerr);
            return;
          }
          if (body === null || typeof body !== 'object') {
            reject({ status: resp.status, code: 'bad_response', message: 'The response is not valid JSON' });
            return;
          }
          resolve(body);
        });
      }).catch(function (err) {
        clearTimeout(timer);
        var nerr = normalizeError(err);
        if (nerr.code !== 'network') { reject(nerr); return; }
        // a fetch TypeError has two possible causes: network layer unreachable / response blocked by CORS (the real status code is masked by the browser).
        // The gateway does not attach cross-origin response headers to a 401 for failed authentication, so a wrong Key shows up in the browser as a CORS error rather than a 401 —
        // distinguish them with the no-cors probe (see probeGateway), pointing "gateway reachable but blocked" at the Key/CORS configuration rather than a vague unreachable address
        probeCached(base).then(function (reachable) {
          if (reachable) {
            reject({
              status: null, code: 'network',
              message: 'The gateway is reachable, but the request was blocked by the browser\'s cross-origin policy (the response carried no CORS headers). The most common cause is an invalid API Key — the gateway does not attach cross-origin headers to a 401 for failed authentication, so the browser misreports it as a network error. Please check the API Key; if the Key is confirmed correct, check the cross-origin policy of the gateway route'
            });
          } else {
            reject({
              status: null, code: 'network',
              message: 'Network failure: the gateway address is unreachable (the domain cannot be resolved or the connection was refused), please check the gateway address'
            });
          }
        });
      });
    });
  }

  // ---- Business endpoints ----
  function summary(cfg, window_) { return get(cfg, '/v1/usage/summary', { window: window_ || 'today' }); }
  function daily(cfg, days) { return get(cfg, '/v1/usage/daily', { days: days }); }
  // daily-credit: per-day Credit over the same date range as daily (metered server-side by the model+provider price list of that day);
  // when an old backend lacks this endpoint (404) the panel silently falls back to this month's by-model, not treated as a load failure
  function dailyCredit(cfg, days) { return get(cfg, '/v1/usage/daily-credit', { days: days }); }
  function hourly(cfg) { return get(cfg, '/v1/usage/hourly'); }
  // hourly-credit: hourly Credit over the same ts series as hourly; on an old backend's 404 the panel does not show the Credit line
  function hourlyCredit(cfg) { return get(cfg, '/v1/usage/hourly-credit'); }
  function byModel(cfg, window_) { return get(cfg, '/v1/usage/by-model', { window: window_ }); }
  // by-model row contract: credit = window total metered server-side at the discounted price in effect each day (null = model outside the catalog / price or discount missing),
  // credit_breakdown={input, cached, output} Credit in three categories (also null when credit is null);
  // daily[{date,...,credit}] per-day details: credit = that day's Credit (null = no effective price/discount that day;
  // field absent = old backend), shared by the panel trend chart's Daily Credit line and the old panel's own per-day coefficient calculation
  function byProvider(cfg, window_) { return get(cfg, '/v1/usage/by-provider', { window: window_ }); }
  function performance(cfg, hours, groupBy) {
    return get(cfg, '/v1/usage/performance', { hours: hours, group_by: groupBy || 'model' });
  }
  /** Model catalog: the gateway injects the identity after key-auth and the function echoes the consumer, so it can serve as a connectivity probe */
  function models(cfg) { return get(cfg, '/v1/models'); }

  // Fields of each /v1/models record that the panel already maps separately; the remaining fields are passed through as "other fields" to the details popover
  var MODEL_KNOWN_KEYS = {
    id: 1, name: 1, object: 1, created: 1, owned_by: 1,
    credit: 1, credit_history: 1, creditHistory: 1
  };

  /**
   * Pass through extra fields returned by the API: custom gateways often add context_length / description / pricing etc.,
   * which are "use it if present" information, and discarding them outright would be a waste. Only values that can be safely shown as text are kept —
   * scalars are kept as-is, objects/arrays are collapsed into JSON text (not kept beyond 400 characters, so the details popover does not get stuffed)
   */
  function pickModelExtras(raw) {
    var extras = null;
    Object.keys(raw).forEach(function (k) {
      if (MODEL_KNOWN_KEYS[k]) return;
      var v = raw[k];
      if (v === null || v === undefined || v === '') return;
      var t = typeof v;
      if (t === 'string' || t === 'number' || t === 'boolean') {
        (extras = extras || {})[k] = v;
      } else if (t === 'object') {
        try {
          var json = JSON.stringify(v);
          if (json && json.length <= 400) (extras = extras || {})[k] = json;
        } catch (e) { /* values that cannot be serialized, such as circular references, are skipped */ }
      }
    });
    return extras;
  }

  /**
   * Connection test: call the stable /v1/models
   * On success returns { ok:true, consumer, models:[{id, name, object, created, ownedBy, credit, creditHistory, extras}...], modelIds:[id...] }
   * On 403 returns { ok:true, restricted:true, models:[], modelIds:[] } — the Key is valid but only restricted (e.g. overuse ban),
   * treated as a successful login so usage queries proceed; the model catalog cannot be fetched then, and the caller falls back to the local cache
   * In the new backend Credit is sent at the by-model row level; the credit/creditHistory of models is only used for legacy-backend fallback metering,
   * still parsed tolerantly (when an old version of the function has no credit_history it is an empty array, and the panel falls back to the flat "total x current coefficient" algorithm)
   */
  function testConnection(cfg) {
    return models(cfg).then(
      function (data) {
        var list = (data && data.data) || [];
        var models = list.map(function (m) {
          var hist = [];
          if (Array.isArray(m.credit_history)) {
            m.credit_history.forEach(function (e) {
              if (e && typeof e.from === 'string' && typeof e.credit === 'number') {
                hist.push({ from: e.from, credit: e.credit });
              }
            });
            hist.sort(function (a, b) { return a.from < b.from ? -1 : (a.from > b.from ? 1 : 0); });
          }
          return {
            id: m.id,
            // display name: the name of /v1/models (an extension field of the OpenAI spec); left empty when missing, and the render layer falls back to the id
            name: (typeof m.name === 'string') ? m.name.trim() : '',
            // the following are for the details popover (OpenAI-compatible fields; if missing, "Not provided" is shown)
            object: (typeof m.object === 'string') ? m.object : '',
            created: (typeof m.created === 'number') ? m.created : null,
            ownedBy: (typeof m.owned_by === 'string') ? m.owned_by : '',
            credit: (typeof m.credit === 'number') ? m.credit : null,
            creditHistory: hist,
            extras: pickModelExtras(m)
          };
        });
        return {
          ok: true,
          consumer: (data && data.consumer) || '',
          models: models,
          modelIds: models.map(function (m) { return m.id; })
        };
      },
      function (err) {
        if (err && err.code === 'restricted') {
          return { ok: true, restricted: true, consumer: '', models: [], modelIds: [], error: err };
        }
        return { ok: false, error: err };
      }
    );
  }

  window.BRU = window.BRU || {};
  window.BRU.api = {
    get: get,
    summary: summary,
    daily: daily,
    dailyCredit: dailyCredit,
    hourly: hourly,
    hourlyCredit: hourlyCredit,
    byModel: byModel,
    byProvider: byProvider,
    performance: performance,
    models: models,
    testConnection: testConnection,
    TIMEOUT_MS: TIMEOUT_MS
  };
})();
