"""
VeFaaS web application function: BlueRegion Usage personal usage query API (/v1/usage/*)

Request path and authentication (confirmed by measurement via /v1/echo on 2026-09-05):
  user request → APIG (key-auth validation, injects the X-Forward-Consumer identity header) → this function → VMP
  - No Key / wrong Key: the gateway returns 401 directly and the request never reaches the function;
  - X-Forward-Consumer is injected by the gateway; a header of the same name forged by the client is overwritten with the real identity, so it can be trusted;
  - Authorization is passed through to the function, but on the gateway the Key is in UUID form, which does not equal the consumer name, so it cannot be used as the identity;
    (only for local development can "Authorization: Bearer api-key-xxxxxx" be used to connect to the function directly and simulate an identity)
  - The function reaches VMP through platform inter-service authorization (the platform automatically injects temporary X-Faas-* credentials), so no fixed AK/SK needs to be configured.
  The function reads only X-Forward-Consumer as the consumer filter value of PromQL, so users can naturally only query their own data.

VMP metric semantics (metrics are aggregated every minute from gateway access logs by a scheduled SQL in the log service TLS and written in):
  - 6 Gauges: req_tokens / rsp_tokens / req_cached_tokens / request_count / ttft_avg_ms / tpot_avg_ms,
    each point is the aggregated increment of that minute window, carrying three labels: consumer / provider / model;
  - Totals must be queried with sum_over_time(), not increase()/rate();
  - Day-level aggregation must use an instant query (/api/v1/query) + sum_over_time(metric[1d]) + the time parameter,
    do not use query_range + step=1d (VMP's downsampling with a large step loses data);
  - The provider label is directly the Chinese name (火山 Volcano Engine / 智谱 Zhipu / 百炼 Bailian / 稀宇 MiniMax / 腾讯 Tencent / 百度 Baidu), no function-side mapping needed;
  - ttft_avg_ms is a per-minute mean, and window aggregation is an equal-weight average over minutes (avg_over_time);
    request-weighted aggregation needs a VMP recording rule (phase 2); tpot_avg_ms is currently all 0 (not recorded by WASM).

Response shapes are aligned with the panel (panel/) contract:
  summary     {object:"usage_summary", date, timezone, consumer,
               data:{req_tokens,rsp_tokens,total_tokens,cached_tokens,cache_hit_rate,request_count},
               compare:{window:"yesterday"|"prev_week"|"prev_month", req_tokens,rsp_tokens,cached_tokens,request_count},
               as_of, data_freshness_sec}
  daily       {object:"list", timezone, retention_days,
               data:[{date,req_tokens,rsp_tokens,cached_tokens,cache_hit_rate,request_count,complete}]}
  daily-credit {object:"list", timezone, retention_days,
               data:[{date, credit}]}
               (per-day Credit for the last N local days, with exactly the same date range as daily; metered by model+provider
                at the catalog price in effect that day x vendor discount; an empty day is 0.0 (aligned with token 0),
                null when there is traffic but no priceable group; used by the panel's daily trend chart Credit line,
                when an old backend lacks this endpoint the panel falls back to this month's by-model)
  hourly      {object:"list", hours, timezone,
               data:[{ts,req_tokens,rsp_tokens,cached_tokens,request_count,complete}]}
               (whole-hour buckets, by default today 00:00 (UTC+8) -> the current hour, zero-filled bucket by bucket; hours=N is a rolling window of the last N hours)
  hourly-credit {object:"list", hours, timezone,
               data:[{ts, credit}]}
               (hourly Credit with the same ts series as hourly; metered by model+provider at the catalog price in effect on the local day of that hour
                x vendor discount; an empty bucket is 0.0, null when there is traffic but no priceable group)
  by-model    {object:"list", window, data:[{model,req_tokens,rsp_tokens,cached_tokens,total_tokens,request_count,share,credit,
               daily:[{date,req_tokens,rsp_tokens,cached_tokens,total_tokens,credit}]}]}
               (credit = the window Credit usage computed server-side in per-day segments (catalog price x vendor discount x categorized tokens),
               null when there is no catalog price / no discount / unknown vendor attribution;
               the per-day daily details are kept for old-panel compatibility: the old panel computes by itself from them x catalog coefficients;
               daily[].credit = that day's Credit breakdown, used by the panel trend chart to overlay the daily Credit line;
               null when that day has no effective price/discount, and the field is absent when the model has no price at all (old backend shape, for the panel's coefficient fallback))
  by-provider {object:"list", window, data:[{provider,req_tokens,rsp_tokens,cached_tokens,total_tokens,request_count,share}]}
  performance {object:"list", hours, data:[{model,ttft_avg_ms,samples_min}]}
  token semantics: req_tokens is the total input (OpenAI convention, including cache hits), and the panel splits it into
              input (cache miss) = req_tokens - cached_tokens, input (cache hit) = cached_tokens,
              output = rsp_tokens, the three metered separately;
  In mock mode every response additionally carries "mock": true, to confirm which environment is connected.

Environment variables:
  VEFAAS_PORT           listening port (default 8000)
  OPS_CONSUMER_HEADER   header name in which the gateway injects the consumer ID (default X-Forward-Consumer, falling back to Authorization)
  VMP_QUERY_URL         VMP query address, of the form https://<query-host>/workspaces/<id> (required unless mock;
                        internal addresses must never be committed, configure them only in the function-side environment variables)
  VMP_BASIC_AUTH_USER   VMP Basic Auth user name (optional, only a fallback for local development;
                        no configuration needed in production: once the function is bound to an IAM role (the VMPQueryAccess permission is required)
                        the platform automatically injects the temporary credentials X-Faas-Access-Key-Id / -Secret-Access-Key /
                        -Session-Token, and the function accesses VMP with a V4 signature (service=vmp))
  VMP_BASIC_AUTH_PASS   VMP Basic Auth password (optional, same as above)
  VEFAAS_OPS_CACHE_TTL  query result cache in seconds (default 60, 0 disables)
  OPS_CORS_ORIGIN       allowed CORS origin (default *)
  VEFAAS_OPS_MOCK       set to 1 to enable the built-in mock data, for local development without a VMP environment
                        (mock mode additionally provides GET /v1/models, simulating the models function, including credit_history)
  PRICING_FILE          [deprecated, see DISCOUNT_FILE]
  DISCOUNT_FILE         path of the vendor x model discount table (default discount.json in the same directory as this draft; the file contains
                        commercial discounts, must never be committed, is injected by the deployment package, see discount.example.json for the template).
                        When missing, credit is null for all models (the panel shows --, no error)
                        structure: {"<provider>": {"<catalog model>": [{"from": "YYYY-MM-DD",
                        "factor": coefficient}, ...]}} in ascending order of effective date, interval semantics [from, next from);
                        provider is the Chinese name of the VMP provider label (火山/智谱/...), and the catalog model is
                        the model name without the vendor prefix (same as the CATALOG_PRICES key)

Endpoints:
  GET /v1/usage/summary?window=today|week|month      (the period parameter is a synonym, default today; all calendar-aligned in UTC+8)
  GET /v1/usage/daily?days=1..31                     (default 7)
  GET /v1/usage/daily-credit?days=1..31              (default 7; the date range is the same as daily)
  GET /v1/usage/hourly[?hours=1..72]                 (default today 00:00 -> whole-hour buckets of the current hour)
  GET /v1/usage/hourly-credit[?hours=1..72]          (hourly Credit with the same ts series as hourly)
  GET /v1/usage/by-model?window=today|week|month     (default today; each data row contains the per-day daily details)
  GET /v1/usage/by-provider?window=today|week|month  (default today)
  GET /v1/usage/performance?hours=1..744&group_by=model|provider (default 24/model)
"""

import hashlib
import hmac
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from base64 import b64encode
from calendar import monthrange
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer

TZ = timezone(timedelta(hours=8))  # every "day" is split on UTC+8
TZ_NAME = "Asia/Shanghai"

CONSUMER_PATTERN = re.compile(r"^api-key-[A-Za-z0-9]{6,32}$")  # measured to include uppercase (e.g. the zWX segment)
# Candidate identity headers injected by the gateway. Note: only put in headers that are "injected by the gateway and overwritten when forged by the client";
# ordinary custom headers (such as X-Consumer-Id) are passed through verbatim on Volcano APIG, are not trustworthy, and must not be added.
# Measured on Volcano APIG (2026-09-05): X-Forward-Consumer is injected by the key-auth plugin and a forged value is overwritten.
CONSUMER_HEADER_CANDIDATES = [
    "X-Forward-Consumer",
]

VMP_TIMEOUT_SEC = 6
STALE_TOLERANCE_SEC = 300  # when VMP is down, tolerate returning a cache up to 5 minutes old
RETENTION_DAYS = 31  # the maximum number of days the daily endpoint returns (the month view needs at most 31 days; if VMP actually retains less, the earlier days are 0)
WINDOW_CHOICES = ("today", "week", "month")
MAX_PERFORMANCE_HOURS = 744  # the longest TTFT window of the month view, 31*24
DAILY_QUERY_WORKERS = 8  # the daily endpoint queries VMP concurrently per (day x metric)

VMP_QUERY_URL = os.environ.get("VMP_QUERY_URL", "").rstrip("/")
BASIC_USER = os.environ.get("VMP_BASIC_AUTH_USER", "")
BASIC_PASS = os.environ.get("VMP_BASIC_AUTH_PASS", "")
CACHE_TTL = int(os.environ.get("VEFAAS_OPS_CACHE_TTL", "60"))
CORS_ORIGIN = os.environ.get("OPS_CORS_ORIGIN", "*")
MOCK_MODE = os.environ.get("VEFAAS_OPS_MOCK", "") == "1"

# Response field name -> VMP Gauge metric name (whitelist; semantics see the module docstring)
METRICS = [
    ("req_tokens", "req_tokens"),
    ("rsp_tokens", "rsp_tokens"),
    ("cached_tokens", "req_cached_tokens"),
    ("request_count", "request_count"),
]
TTFT_METRIC = "ttft_avg_ms"


class ApiError(Exception):
    def __init__(self, status, message, code, err_type="invalid_request_error"):
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code
        self.err_type = err_type


# ---------------------------------------------------------------- Utility functions


def now_ts():
    return int(time.time())


def esc(value):
    """PromQL label value escaping (consumer has already passed the regex whitelist; this is a double safeguard)"""
    return value.replace("\\", "\\\\").replace('"', '\\"')


def today_start_ts(ts=None):
    """UTC+8 midnight of today (epoch seconds)"""
    d = datetime.fromtimestamp(ts or now_ts(), tz=TZ)
    return int(datetime(d.year, d.month, d.day, tzinfo=TZ).timestamp())


def fmt_date(ts):
    return datetime.fromtimestamp(ts, TZ).strftime("%Y-%m-%d")


def _span_since(start_ts):
    """start_ts -> dynamic PromQL duration up to the current moment, in a format like 2d17h30m; lower bound 1m"""
    minutes = max((now_ts() - start_ts) // 60, 1)
    d, rem = divmod(minutes, 1440)
    h, m = divmod(rem, 60)
    out = ""
    if d:
        out += f"{d}d"
    if h:
        out += f"{h}h"
    if m or not out:
        out += f"{m}m"
    return out


def today_span():
    """Dynamic window of the current day: 0:00 of the day -> the current moment, in a format like 9h30m; lower bound 1m right after midnight"""
    return _span_since(today_start_ts())


def week_start_ts(ts=None):
    """UTC+8 midnight of this week's Monday (epoch seconds)"""
    d0 = today_start_ts(ts)
    return d0 - datetime.fromtimestamp(d0, tz=TZ).weekday() * 86400


def month_start_ts(ts=None):
    """UTC+8 midnight of the 1st of this month (epoch seconds)"""
    d = datetime.fromtimestamp(ts or now_ts(), tz=TZ)
    return int(datetime(d.year, d.month, 1, tzinfo=TZ).timestamp())


def window_span(window):
    """Window -> PromQL duration. today/week/month are all UTC+8 calendar-aligned dynamic windows"""
    if window == "today":
        return today_span()
    if window == "week":
        return _span_since(week_start_ts())
    if window == "month":
        return _span_since(month_start_ts())
    raise ApiError(400, "window must be one of: today, week, month", "invalid_window")


def window_day_starts(window):
    """Series of local day midnights covered by the window (ascending, including today): today = the current day; week = Monday to today; month = the 1st to today"""
    today0 = today_start_ts()
    if window == "today":
        start0 = today0
    elif window == "week":
        start0 = week_start_ts()
    elif window == "month":
        start0 = month_start_ts()
    else:
        raise ApiError(400, "window must be one of: today, week, month", "invalid_window")
    days = []
    d = start0
    while d <= today0:
        days.append(d)
        d += 86400
    return days


def get_window(params, default="today"):
    """The window / period parameters are synonyms"""
    raw = params.get("window", params.get("period", [default]))
    value = (raw[0] or default).strip()
    return value or default


def parse_int(params, name, default, low, high):
    raw = params.get(name, [str(default)])[0]
    try:
        value = int(raw)
    except (ValueError, TypeError):
        raise ApiError(400, f"{name} must be an integer", f"invalid_{name}")
    if not low <= value <= high:
        raise ApiError(400, f"{name} must be between {low} and {high}", f"invalid_{name}")
    return value


def mask_consumer(consumer):
    """Log masking: api-key-abcd1234 -> api-k...d1234"""
    if len(consumer) <= 10:
        return "***"
    return f"{consumer[:5]}...{consumer[-5:]}"


# ---------------------------------------------------------------- Identity resolution


def normalize_consumer(raw):
    """Strip the Bearer prefix/whitespace/trailing comma and validate the format; returns None if invalid"""
    if not raw:
        return None
    candidate = raw.strip().split(",")[0].strip()
    if candidate.lower().startswith("bearer "):
        candidate = candidate[7:].strip()
    return candidate if CONSUMER_PATTERN.match(candidate) else None


def resolve_consumer(handler):
    """Identity resolution, fail-closed: returns None when no valid identity can be obtained (the caller replies 401)"""
    forced = os.environ.get("OPS_CONSUMER_HEADER", "").strip()
    if forced:
        cid = normalize_consumer(handler.headers.get(forced))
        if cid:
            return cid
        # a header was explicitly specified but could not be read: no more fallback, to prevent silent degradation on misconfiguration
        return None

    for header in CONSUMER_HEADER_CANDIDATES:
        cid = normalize_consumer(handler.headers.get(header))
        if cid:
            return cid

    # Local development fallback: when connecting directly to the function, simulate an identity with Bearer api-key-xxx.
    # On the gateway this header is a UUID-form Key, which cannot pass CONSUMER_PATTERN and will not be mistaken.
    auth = handler.headers.get("Authorization", "")
    if auth:
        return normalize_consumer(auth)
    return None


# ---------------------------------------------------------------- VMP client


def sts_credentials_from_headers(handler):
    """STS temporary credentials injected by the platform according to the IAM role (a web application receives them as request headers, see the Volcano Engine docs:
    the function service accesses other cloud services by calling an IAM role). Returns {'ak','sk','token'} or None.
    The credentials are only used for V4-signed access to VMP and must never be written to logs/responses."""
    ak = handler.headers.get("X-Faas-Access-Key-Id", "").strip()
    sk = handler.headers.get("X-Faas-Secret-Access-Key", "").strip()
    token = handler.headers.get("X-Faas-Session-Token", "").strip()
    if not (ak and sk):
        return None
    return {"ak": ak, "sk": sk, "token": token}


def _v4_quote(value):
    return urllib.parse.quote(str(value), safe="")


def _vmp_region():
    m = re.search(r"prometheus-([a-z0-9-]+)\.", VMP_QUERY_URL)
    return m.group(1) if m else "cn-beijing"


def _sign_v4_get(full_path, params, creds):
    """Volcano Engine V4 (HMAC-SHA256) signed GET request, returning (url, headers).
    The AK/SK authentication method of the VMP query endpoint (service=vmp), officially supporting temporary credentials:
    the sessionToken goes into the X-Security-Token header and takes part in the signature. Permanent credentials take the same path (without a token)."""
    parts = urllib.parse.urlsplit(VMP_QUERY_URL)
    host = parts.netloc
    region = _vmp_region()
    now = time.gmtime()
    x_date = time.strftime("%Y%m%dT%H%M%SZ", now)
    scope = f"{x_date[:8]}/{region}/vmp/request"
    # canonical query: RFC3986 encoding + ASCII sorting, exactly identical to the bytes actually sent
    qs = "&".join(f"{_v4_quote(k)}={_v4_quote(v)}" for k, v in sorted(params.items()))
    headers = {"host": host, "x-date": x_date}
    if creds["token"]:
        headers["x-security-token"] = creds["token"]
    signed_headers = ";".join(sorted(headers))
    canonical_headers = "".join(f"{k}:{headers[k]}\n" for k in sorted(headers))
    canonical_request = "\n".join([
        "GET", full_path, qs, canonical_headers, signed_headers,
        hashlib.sha256(b"").hexdigest(),
    ])
    string_to_sign = "\n".join([
        "HMAC-SHA256", x_date, scope,
        hashlib.sha256(canonical_request.encode()).hexdigest(),
    ])

    def _hmac(key, msg):
        return hmac.new(key, msg.encode(), hashlib.sha256).digest()

    k_signing = _hmac(_hmac(_hmac(_hmac(creds["sk"].encode(), x_date[:8]), region), "vmp"), "request")
    signature = hmac.new(k_signing, string_to_sign.encode(), hashlib.sha256).hexdigest()
    out = {
        "X-Date": x_date,
        "Authorization": (
            f"HMAC-SHA256 Credential={creds['ak']}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        ),
    }
    if creds["token"]:
        out["X-Security-Token"] = creds["token"]
    return f"{parts.scheme}://{host}{full_path}?{qs}", out


def _vmp_get(path, params, auth=None):
    """Call VMP, returning data.result; raises ApiError on failure. Network errors/5xx/429 are retried once
    auth: the credentials from sts_credentials_from_headers() → V4 signature (production path);
    by default fall back to the permanent BASIC credentials of the environment variables (for local development)"""
    if not VMP_QUERY_URL:
        raise ApiError(502, "VMP_QUERY_URL is not configured", "vmp_unavailable", "upstream_error")
    if auth:
        url, vmp_headers = _sign_v4_get(urllib.parse.urlsplit(VMP_QUERY_URL).path.rstrip("/") + path, params, auth)
    else:
        url = VMP_QUERY_URL + path + "?" + urllib.parse.urlencode(params)
        vmp_headers = {}
        if BASIC_USER or BASIC_PASS:
            token = b64encode(f"{BASIC_USER}:{BASIC_PASS}".encode()).decode()
            vmp_headers["Authorization"] = f"Basic {token}"
    vmp_headers["User-Agent"] = "blueregion-usage/1.1"
    req = urllib.request.Request(url, headers=vmp_headers)
    last_err = None
    for _ in range(2):
        try:
            with urllib.request.urlopen(req, timeout=VMP_TIMEOUT_SEC) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 429 or e.code >= 500:
                last_err = ApiError(502, f"vmp http {e.code}", "vmp_unavailable", "upstream_error")
                time.sleep(0.3)
                continue
            raise ApiError(502, f"vmp http {e.code}", "vmp_unavailable", "upstream_error")
        except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as e:
            last_err = ApiError(502, f"vmp request failed: {e}", "vmp_unavailable", "upstream_error")
            time.sleep(0.3)
            continue
        if body.get("status") != "success":
            raise ApiError(
                502, f"vmp error: {body.get('error', 'unknown')}", "vmp_unavailable", "upstream_error"
            )
        return body.get("data", {}).get("result", [])
    raise last_err


def vmp_instant(promql, ts=None, auth=None):
    """instant query; when ts is empty VMP uses the current moment"""
    params = {"query": promql}
    if ts:
        params["time"] = str(ts)
    return _vmp_get("/api/v1/query", params, auth)


def vmp_query_range(promql, start, end, step, auth=None):
    """range query. Only to be used with sum_over_time subqueries: each step independently aggregates the complete subwindow,
    without depending on the density of raw sample points, so there is no large-step downsampling data loss problem"""
    params = {"query": promql, "start": str(start), "end": str(end), "step": str(step)}
    return _vmp_get("/api/v1/query_range", params, auth)


def _vector_value(result):
    return sum(float(r["value"][1]) for r in result)


def _vector_by(result, label):
    out = {}
    for r in result:
        key = r.get("metric", {}).get(label, "unknown")
        out[key] = out.get(key, 0.0) + float(r["value"][1])
    return out


# ---------------------------------------------------------------- Metering price list (Credit)
# Discounted price = catalog price (public, built into the code) x vendor discount (commercially sensitive, stored only in discount.json, must never be committed).
# This module is the sole calculator: per-day categorized tokens are converted to Credit and delivered with by-model,
# discounts / discounted unit prices must not be exposed by any endpoint; the panel only receives the computed credit values.
#
# The catalog price is per model (independent of the vendor; the same catalog model from different vendors has the same price); a model label corresponds to a catalog key by
# exactly hitting the catalog key, or after removing the 'vendor/' prefix ending with the catalog key (e.g. volcengine/deepseek-v4.1-flash
# -> deepseek-v4.1-flash). Vendor attribution comes from the VMP provider label (naturally available when querying tokens).

CATALOG_PRICES = {
    # Model catalog prices (public information, 1 Credit = 1 CNY; unit Credit / million tokens = CNY / thousand tokens x 1000;
    # generated by release/build_pricing.py from the internal catalog price table, with effective-date history using interval semantics [from, next from))
    # per model and independent of the vendor; after a new model goes live, maintain it in the source table and re-run that script, or add it here directly
    "MiniMax-M3": [{"from": "2026-07-01", "input": 7.92, "cached": 1.58, "output": 31.7}],
    "MiniMax-M3.1-Flash": [{"from": "2026-11-09", "input": 1, "cached": 0.1, "output": 4}],
    "MiniMax-M4": [{"from": "2026-12-08", "input": 5, "cached": 0.3, "output": 20}],
    "deepseek-v4-flash": [{"from": "2026-07-01", "input": 3, "cached": 0.1, "output": 9}],
    "deepseek-v4-flash-0731": [{"from": "2026-07-01", "input": 2, "cached": 0.04, "output": 8}],
    "deepseek-v4-pro": [{"from": "2026-07-01", "input": 9, "cached": 0.3, "output": 27}],
    "deepseek-v4.1-flash": [{"from": "2026-09-20", "input": 2, "cached": 0.04, "output": 8}],
    "doubao-seed-2.1-pro": [{"from": "2026-07-01", "input": 6, "cached": 1.2, "output": 30}],
    "doubao-seed-evolving": [{"from": "2026-08-01", "input": 6, "cached": 1.2, "output": 30}],
    "glm-5-3-260814": [{"from": "2026-08-01", "input": 8, "cached": 2, "output": 28}],
    "glm-5.1": [{"from": "2026-07-01", "input": 8, "cached": 2, "output": 28}],
    "glm-5.2": [{"from": "2026-07-01", "input": 8, "cached": 2, "output": 28}],
    "glm-5.3": [{"from": "2026-08-01", "input": 8, "cached": 2, "output": 28}],
    "glm-5.3-flash": [{"from": "2026-08-27", "input": 0.8, "cached": 0.23, "output": 2.8}],
    "glm-5.4": [{"from": "2026-11-25", "input": 8, "cached": 2, "output": 28}],
    "hy3": [{"from": "2026-07-01", "input": 2, "cached": 0.8, "output": 8}],
    "hy4": [{"from": "2026-11-19", "input": 6, "cached": 0.3, "output": 18}],
    "hy4-flash": [{"from": "2026-11-19", "input": 0.5, "cached": 0.02, "output": 2}],
    "kimi-k2.7": [{"from": "2026-07-01", "input": 6.5, "cached": 1.3, "output": 27}],
    "kimi-k2.7-code": [{"from": "2026-07-01", "input": 6.5, "cached": 1.3, "output": 27}],
    "kimi-k3": [{"from": "2026-07-01", "input": 20, "cached": 2, "output": 100}, {"from": "2026-09-14", "input": 20, "cached": 2, "output": 100}],
    "kimi-k3.1-pro": [{"from": "2026-11-09", "input": 13, "cached": 1.3, "output": 68}],
    "qwen3.7-max": [{"from": "2026-07-01", "input": 12, "cached": 1.2, "output": 36}],
    "qwen3.7-plus": [{"from": "2026-07-01", "input": 2, "cached": 0.4, "output": 8}],
    "qwen3.8-flash": [{"from": "2026-08-01", "input": 0.8, "cached": 0.1, "output": 2.7}],
    "qwen3.8-max": [{"from": "2026-09-03", "input": 12, "cached": 1.5, "output": 36}],
    "qwen4-max": [{"from": "2026-11-18", "input": 10, "cached": 0.5, "output": 30}],
}


def _catalog_model_for(model_label, catalog):
    """VMP model label -> catalog model name: exactly hits the catalog key, or the 'vendor/' prefix + the catalog key as the suffix;
    models outside the catalog return None (degrading to credit=null)"""
    if model_label in catalog:
        return model_label
    for key in catalog:
        if model_label.endswith("/" + key):
            return key
    return None


def _price_on(hist, date_str):
    """Price/discount effective-interval lookup: the last record with from <= that day; returns None if there is no entry.
    Interval semantics [from, next from)"""
    result = None
    for entry in hist:
        if entry["from"] <= date_str:
            result = entry
        else:
            break
    return result


def _catalog_price_on(catalog, cat_model, date_str):
    """The (input, cached, output) triple of catalog prices in effect on a day; returns None if there is no entry"""
    e = _price_on(catalog.get(cat_model, []), date_str)
    return (e["input"], e["cached"], e["output"]) if e else None


def _discount_path():
    """Discount table path: the DISCOUNT_FILE environment variable > discount.json in the same directory as this module"""
    explicit = os.environ.get("DISCOUNT_FILE", "").strip()
    if explicit:
        return explicit
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "discount.json")


def load_discounts():
    """Read the vendor x model discount table; when missing/corrupt returns {} (all models credit=null, the panel shows --).
    Structure: {"<provider>": {"<catalog model>": [{"from": "YYYY-MM-DD", "factor": x}, ...]}}
    in ascending order of effective date; the _comment key is ignored automatically. Discount rates never leave this module"""
    try:
        with open(_discount_path(), "r", encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        print(f"[warn] discount table unavailable ({e}), credit will be null for all models", flush=True)
        return {}
    out = {}
    for provider, models in raw.items():
        if provider.startswith("_") or not isinstance(models, dict):
            continue
        sub = {}
        for model, hist in models.items():
            if not isinstance(hist, list):
                continue
            entries = [e for e in hist if isinstance(e, dict)
                       and isinstance(e.get("from"), str)
                       and isinstance(e.get("factor"), (int, float))]
            if entries:
                entries.sort(key=lambda x: x["from"])
                sub[model] = entries
        if sub:
            out[provider] = sub
    return out


def _discount_on(discounts, provider, cat_model, date_str):
    """The discount coefficient in effect on a day; returns None if there is no entry (never defaults to the list price, to prevent a missing maintenance from silently metering at the list price)"""
    e = _price_on(discounts.get(provider, {}).get(cat_model, []), date_str)
    return e["factor"] if e else None


def credit_for_daily(catalog, discounts, providers, model_label, daily_rows):
    """Window Credit breakdown: per day sum of (miss x input + hit x cached + output x output) x discount / million,
    with the catalog price and the discount each summed in segments by their value in effect that day. providers is the VMP model label -> provider.
    Returns {"total", "input", "cached", "output", "daily":[{date, credit, input, cached, output}]}
    (unit Credit); daily has the same length as the input daily_rows, and when a day has no effective catalog price/discount that day's credit=None
    (the panel breaks the line accordingly instead of falling back to the old coefficients). Models outside the catalog / no discount entry in the whole window / no provider attribution
    return None (the panel shows --)"""
    cat_model = _catalog_model_for(model_label, catalog)
    provider = providers.get(model_label)
    if not cat_model or not provider:
        return None
    agg = {"total": 0.0, "input": 0.0, "cached": 0.0, "output": 0.0, "daily": []}
    has = False
    for row in daily_rows:
        price = _catalog_price_on(catalog, cat_model, row["date"])
        factor = _discount_on(discounts, provider, cat_model, row["date"])
        if price is None or factor is None:
            agg["daily"].append({"date": row["date"], "credit": None})
            continue
        has = True
        i = max(row["req_tokens"] - row["cached_tokens"], 0) * price[0] * factor / 1e6
        c = row["cached_tokens"] * price[1] * factor / 1e6
        o = row["rsp_tokens"] * price[2] * factor / 1e6
        agg["input"] += i
        agg["cached"] += c
        agg["output"] += o
        agg["total"] += i + c + o
        agg["daily"].append({"date": row["date"], "credit": i + c + o,
                             "input": i, "cached": c, "output": o})
    return agg if has else None


# ---------------------------------------------------------------- PromQL query orchestration


def vmp_totals(consumer, window, auth=None):
    """Window totals: four categories of tokens + request count (Gauges use sum_over_time)"""
    w = window_span(window)
    totals = {}
    for key, metric in METRICS:
        q = f'sum(sum_over_time({metric}{{consumer="{esc(consumer)}"}}[{w}]))'
        totals[key] = _vector_value(vmp_instant(q, auth=auth))
    return totals


COMPARE_LABEL = {"today": "yesterday", "week": "prev_week", "month": "prev_month"}


def _prev_eval_ts(window):
    """Period-over-period baseline moment: today -> the same moment yesterday; week -> the same moment last week; month -> the same moment last month
    (when the day number exceeds the number of days in the previous month, clamp to the end of the previous month, e.g. 3/31 -> 2/28)"""
    now = now_ts()
    if window == "today":
        return now - 86400
    if window == "week":
        return now - 7 * 86400
    d = datetime.fromtimestamp(now, tz=TZ)
    y, m = (d.year - 1, 12) if d.month == 1 else (d.year, d.month - 1)
    day = min(d.day, monthrange(y, m)[1])
    return int(datetime(y, m, day, d.hour, d.minute, d.second, tzinfo=TZ).timestamp())


def vmp_totals_prev(consumer, window, auth=None):
    """Totals of the previous calendar period of equal length (period-over-period baseline): the window width is the same, the evaluation point moves back by one period.
    today → the same time span yesterday; week → the same time span last week; month → the same time span last month"""
    w = window_span(window)
    ts = _prev_eval_ts(window)
    totals = {}
    for key, metric in METRICS:
        q = f'sum(sum_over_time({metric}{{consumer="{esc(consumer)}"}}[{w}]))'
        totals[key] = _vector_value(vmp_instant(q, ts, auth))
    return totals


def _daily_one(consumer, day_start_ts, eval_ts, window, key, metric, auth):
    """A single metric on a single day: sum_over_time aggregated on the VMP server side (query_range with a large step is not used)"""
    q = f'sum(sum_over_time({metric}{{consumer="{esc(consumer)}"}}[{window}]))'
    return day_start_ts, key, _vector_value(vmp_instant(q, eval_ts, auth))


def vmp_daily(consumer, days, auth=None):
    """The last N local-day buckets. Past days: [1d]@next midnight; the current day: [until now]@now (partial data)"""
    now = now_ts()
    today0 = today_start_ts(now)
    day_starts = [today0 - i * 86400 for i in range(days - 1, -1, -1)]
    results = {}
    with ThreadPoolExecutor(max_workers=DAILY_QUERY_WORKERS) as pool:
        futs = []
        for ds in day_starts:
            # for the current day pass eval_ts=None + a dynamic window; for past days pass next midnight + [1d]
            eval_ts, window = (None, today_span()) if ds == today0 else (ds + 86400, "1d")
            for key, metric in METRICS:
                futs.append(pool.submit(_daily_one, consumer, ds, eval_ts, window, key, metric, auth))
        for f in futs:
            ds, key, val = f.result()
            results[(ds, key)] = val

    rows = []
    for ds in day_starts:
        req = results.get((ds, "req_tokens"), 0.0)
        cached = results.get((ds, "cached_tokens"), 0.0)
        rows.append({
            "date": fmt_date(ds),
            "req_tokens": round(req),
            "rsp_tokens": round(results.get((ds, "rsp_tokens"), 0.0)),
            "cached_tokens": round(cached),
            "cache_hit_rate": round(cached / req, 4) if req else None,
            "request_count": round(results.get((ds, "request_count"), 0.0)),
            "complete": ds < today0,  # marker for an unfinished current day (the panel lowers the opacity accordingly)
        })
    return rows


def _vector_pairs(result):
    """instant vector -> [(model, provider, value)]; series missing a label are skipped"""
    out = []
    for r in result:
        labels = r.get("metric", {})
        model = labels.get("model", "")
        provider = labels.get("provider", "")
        if model and provider:
            out.append((model, provider, float(r["value"][1])))
    return out


def _bucket_pair_one(consumer, bucket_ts, eval_ts, window, key, metric, auth):
    """A single metric of a single bucket (day/hour) split by model+provider, for per-day/per-hour Credit metering"""
    q = f'sum by (model, provider) (sum_over_time({metric}{{consumer="{esc(consumer)}"}}[{window}]))'
    return bucket_ts, key, _vector_pairs(vmp_instant(q, eval_ts, auth))


def _credit_for_pairs(groups, date):
    """Compute the Credit of a bucket per (model, provider) group (Credit, has_price).
    groups: {(model, provider): {req_tokens, rsp_tokens, cached_tokens}};
    Groups outside the catalog / without a discount are skipped; has_price=False means the bucket has no priceable group (distinguished from an empty bucket)"""
    credit = 0.0
    has = False
    for (model, provider), vals in groups.items():
        cat_model = _catalog_model_for(model, CATALOG)
        if not cat_model:
            continue
        price = _catalog_price_on(CATALOG, cat_model, date)
        factor = _discount_on(DISCOUNTS, provider, cat_model, date)
        if price is None or factor is None:
            continue
        has = True
        req = round(vals.get("req_tokens", 0.0))
        cached = round(vals.get("cached_tokens", 0.0))
        rsp = round(vals.get("rsp_tokens", 0.0))
        credit += max(req - cached, 0) * price[0] * factor / 1e6
        credit += cached * price[1] * factor / 1e6
        credit += rsp * price[2] * factor / 1e6
    return credit, has


def vmp_daily_credit(consumer, days, auth=None):
    """Per-day Credit for the last N local days (UTC+8), with exactly the same date range as /v1/usage/daily.
    Grouped by model+provider per day, metered at the catalog price in effect that day x vendor discount.
    An empty day (no traffic at all) returns credit=0.0, aligned with daily's token 0 and keeping the line continuous;
    when there is traffic but no priceable group at all, returns None (the panel breaks the line). The number of queries = days x 3, from the same source as the per-day
    details of by-model, but without needing extra queries of request_count / the provider mapping.
    provider takes the VMP label (the Chinese name, i.e. the vendor key of the discount table); when one model has several providers they are metered separately"""
    today0 = today_start_ts()
    day_starts = [today0 - i * 86400 for i in range(days - 1, -1, -1)]
    metrics = [(k, m) for k, m in METRICS if k in ("req_tokens", "rsp_tokens", "cached_tokens")]
    cells = {}  # (day_start, key) -> [(model, provider, value)]
    with ThreadPoolExecutor(max_workers=DAILY_QUERY_WORKERS) as pool:
        futs = []
        for ds in day_starts:
            eval_ts, window = (None, today_span()) if ds == today0 else (ds + 86400, "1d")
            for key, metric in metrics:
                futs.append(pool.submit(_bucket_pair_one, consumer, ds, eval_ts, window, key, metric, auth))
        for f in futs:
            ds, key, rows = f.result()
            cells[(ds, key)] = rows

    out = []
    for ds in day_starts:
        groups = {}
        for key in ("req_tokens", "rsp_tokens", "cached_tokens"):
            for model, provider, val in cells.get((ds, key), []):
                groups.setdefault((model, provider), {})[key] = val
        credit, has = _credit_for_pairs(groups, fmt_date(ds))
        # an empty day = a definite 0 Credit (aligned with token 0); the line breaks only when there is traffic but no price entry
        out.append({"date": fmt_date(ds), "credit": credit if (has or not groups) else None})
    return out


def vmp_hourly_credit(consumer, hours, auth=None):
    """Per-hour Credit of the last N hour buckets (aligned to whole hours) + the current unfinished hour; ts is aligned with /v1/usage/hourly.
    Past whole-hour buckets use [1h]@the bucket's end hour, the current hour uses [elapsed minutes]@now; bucket by bucket, grouped by model+provider,
    metered at the catalog price in effect on the local day of that hour x vendor discount. An empty bucket (no traffic at all) returns
    credit=0.0 aligned with token 0; when there is traffic but no priceable group, returns None (the panel breaks the line)"""
    now = now_ts()
    hour0 = now - (now % 3600)
    start = hour0 - (hours - 1) * 3600
    metrics = [(k, m) for k, m in METRICS if k in ("req_tokens", "rsp_tokens", "cached_tokens")]
    cells = {}  # (hour_start, key) -> [(model, provider, value)]
    with ThreadPoolExecutor(max_workers=DAILY_QUERY_WORKERS) as pool:
        futs = []
        bs = start
        while bs <= hour0:
            if bs < hour0:
                eval_ts, window = bs + 3600, "1h"
            else:
                span_min = max((now - hour0) // 60, 1)
                if span_min <= 1:  # within 1 minute after the top of the hour, do not fill in, consistent with vmp_hourly
                    bs += 3600
                    continue
                eval_ts, window = None, f"{span_min}m"
            for key, metric in metrics:
                futs.append(pool.submit(_bucket_pair_one, consumer, bs, eval_ts, window, key, metric, auth))
            bs += 3600
        for f in futs:
            bs, key, rows = f.result()
            cells[(bs, key)] = rows

    out = []
    bs = start
    while bs <= hour0:
        groups = {}
        for key in ("req_tokens", "rsp_tokens", "cached_tokens"):
            for model, provider, val in cells.get((bs, key), []):
                groups.setdefault((model, provider), {})[key] = val
        credit, has = _credit_for_pairs(groups, fmt_date(bs))
        out.append({"ts": bs, "credit": credit if (has or not groups) else None})
        bs += 3600
    return out


def vmp_breakdown(consumer, window, label, auth=None):
    """by-model / by-provider split. The provider label is directly the Chinese name, no mapping needed
    cached_tokens: the cache-hit part of the input (OpenAI convention: req_tokens includes cache hits),
    from which the panel splits out input (miss) = req_tokens - cached_tokens, metered separately"""
    w = window_span(window)
    base = f'{{consumer="{esc(consumer)}"}}[{w}]'
    req = _vector_by(vmp_instant(f"sum by ({label}) (sum_over_time(req_tokens{base}))", auth=auth), label)
    rsp = _vector_by(vmp_instant(f"sum by ({label}) (sum_over_time(rsp_tokens{base}))", auth=auth), label)
    cached = _vector_by(vmp_instant(f"sum by ({label}) (sum_over_time(req_cached_tokens{base}))", auth=auth), label)
    count = _vector_by(vmp_instant(f"sum by ({label}) (sum_over_time(request_count{base}))", auth=auth), label)
    # when multiple models have no data, return an empty series with empty data, and the panel shows "No calls yet"
    keys = sorted(set(req) | set(rsp), key=lambda k: req.get(k, 0) + rsp.get(k, 0), reverse=True)
    grand = sum(req.get(k, 0) + rsp.get(k, 0) for k in keys)
    return [
        {
            label: k,
            "req_tokens": round(req.get(k, 0)),
            "rsp_tokens": round(rsp.get(k, 0)),
            "cached_tokens": round(cached.get(k, 0)),
            "total_tokens": round(req.get(k, 0) + rsp.get(k, 0)),
            "request_count": round(count.get(k, 0)),
            "share": round((req.get(k, 0) + rsp.get(k, 0)) / grand, 4) if grand > 0 else None,
        }
        for k in keys
    ]


def _model_daily_one(consumer, ds, eval_ts, window, key, metric, auth):
    """A single metric of a single day split by model (instant + sum_over_time, same semantics as vmp_daily)"""
    q = f'sum by (model) (sum_over_time({metric}{{consumer="{esc(consumer)}"}}[{window}]))'
    return ds, key, _vector_by(vmp_instant(q, eval_ts, auth), "model")


def vmp_model_daily(consumer, window, auth=None):
    """Per-day x per-model req/rsp/cached tokens within the window (shared by server-side segmented Credit metering +
    the old panel's own computation with per-day effective coefficients, using one and the same data).
    Past days [1d]@next midnight; the current day [until now]@now; days without traffic are filled with 0, with dates continuous day by day."""
    today0 = today_start_ts()
    day_starts = window_day_starts(window)
    metrics = [(k, m) for k, m in METRICS if k in ("req_tokens", "rsp_tokens", "cached_tokens")]
    cells = {}  # model -> {day_start -> {key: value}}
    with ThreadPoolExecutor(max_workers=DAILY_QUERY_WORKERS) as pool:
        futs = []
        for ds in day_starts:
            eval_ts, w = (None, today_span()) if ds == today0 else (ds + 86400, "1d")
            for key, metric in metrics:
                futs.append(pool.submit(_model_daily_one, consumer, ds, eval_ts, w, key, metric, auth))
        for f in futs:
            ds, key, by_model = f.result()
            for model, val in by_model.items():
                cells.setdefault(model, {}).setdefault(ds, {})[key] = val
    out = {}
    for model, days in cells.items():
        rows = []
        for ds in day_starts:
            cell = days.get(ds, {})
            req, rsp = cell.get("req_tokens", 0.0), cell.get("rsp_tokens", 0.0)
            cached = cell.get("cached_tokens", 0.0)
            rows.append({
                "date": fmt_date(ds),
                "req_tokens": round(req),
                "rsp_tokens": round(rsp),
                "cached_tokens": round(cached),
                "total_tokens": round(req + rsp),
            })
        out[model] = rows
    return out


def vmp_ttft(consumer, hours, group_by, auth=None):
    """per-model/provider TTFT. ttft_avg_ms is a per-minute mean, averaged with equal weights per minute within the window;
    samples_min = number of minute samples. Request-weighted aggregation needs a VMP recording rule (phase 2)"""
    base = f'{{consumer="{esc(consumer)}"}}[{hours}h]'
    ttft = _vector_by(
        vmp_instant(f"sum by ({group_by}) (avg_over_time({TTFT_METRIC}{base}))", auth=auth), group_by
    )
    samples = _vector_by(
        vmp_instant(f"sum by ({group_by}) (count_over_time({TTFT_METRIC}{base}))", auth=auth), group_by
    )
    return [
        {group_by: k, "ttft_avg_ms": round(v, 1), "samples_min": int(samples.get(k, 0))}
        for k, v in sorted(ttft.items(), key=lambda kv: kv[1])
    ]


def vmp_hourly(consumer, hours, auth=None):
    """The last N hour buckets (aligned to whole hours) + the current unfinished hour. Each bucket = the four-metric total of that hour.
    Past whole-hour buckets use query_range sum_over_time([1h]) step=1h (each step independently aggregates the full window);
    the current unfinished hour is filled with a dynamic-window instant query; hours without traffic are filled with 0, so the x-axis is continuous hour by hour"""
    now = now_ts()
    hour0 = now - (now % 3600)  # start of the current hour
    start = hour0 - (hours - 1) * 3600  # start of the earliest bucket
    buckets = {}
    if hour0 >= start + 3600:
        for key, metric in METRICS:
            q = f'sum(sum_over_time({metric}{{consumer="{esc(consumer)}"}}[1h]))'
            result = vmp_query_range(q, start + 3600, hour0, 3600, auth)
            values = result[0].get("values", []) if result else []
            for ts, val in values:
                buckets.setdefault(int(float(ts)) - 3600, {})[key] = float(val)
    span_min = max((now - hour0) // 60, 1)
    if span_min > 1:  # within 1 minute after the top of the hour, do not fill in, to avoid an empty bucket
        for key, metric in METRICS:
            q = f'sum(sum_over_time({metric}{{consumer="{esc(consumer)}"}}[{span_min}m]))'
            buckets.setdefault(hour0, {})[key] = _vector_value(vmp_instant(q, auth=auth))
    rows = []
    bs = start
    while bs <= hour0:  # output bucket by bucket from the earliest bucket to the current hour (missing ones set to 0)
        b = buckets.get(bs, {})
        rows.append({
            "ts": bs,
            "req_tokens": round(b.get("req_tokens", 0.0)),
            "rsp_tokens": round(b.get("rsp_tokens", 0.0)),
            "cached_tokens": round(b.get("cached_tokens", 0.0)),
            "request_count": round(b.get("request_count", 0.0)),
            "complete": bs < hour0,  # marker for the unfinished current hour
        })
        bs += 3600
    return rows


def vmp_model_providers(consumer, window, auth=None):
    """The model -> provider mapping within the window (when one model has several providers, take the one with the most traffic).
    provider is the Chinese name of the VMP provider label (火山/智谱/...), i.e. the vendor key of the discount table.
    Credit metering takes the discount per vendor x catalog model, and the attribution comes naturally from the VMP query, with no id-prefix convention needed"""
    w = window_span(window)
    q = f'sum by (model, provider) (sum_over_time(request_count{{consumer="{esc(consumer)}"}}[{w}]))'
    result = vmp_instant(q, auth=auth)
    best = {}
    for r in result:
        m = r.get("metric", {}).get("model", "")
        p = r.get("metric", {}).get("provider", "")
        val = float(r["value"][1])
        if m and p and val > best.get(m, ("", 0.0))[1]:
            best[m] = (p, val)
    return {m: p for m, (p, _) in best.items()}


# ---------------------------------------------------------------- Cache


class TTLCache:
    def __init__(self, ttl):
        self.ttl = ttl
        self._store = {}  # key -> (updated_ts, payload)

    def get_fresh(self, key):
        item = self._store.get(key)
        if item and time.time() - item[0] < self.ttl:
            return item[1]
        return None

    def get_stale(self, key):
        item = self._store.get(key)
        if item and time.time() - item[0] < STALE_TOLERANCE_SEC:
            return item[1]
        return None

    def set(self, key, payload):
        if len(self._store) > 2000:  # capacity cap, to prevent memory bloat
            self._store.clear()
        self._store[key] = (time.time(), payload)


CACHE = TTLCache(CACHE_TTL) if CACHE_TTL > 0 else None


# ---------------------------------------------------------------- Mock data
# The magnitudes are consistent with the 2026-09-05 online B-version snapshot; model/provider names match the real catalog

MOCK_MODELS = [
    # (model, provider, req_tokens, rsp_tokens, request_count, ttft_ms, samples_min, cached_tokens)
    ("deepseek-v4-pro", "火山", 1667833, 556665, 194, 676.7, 341, 620412),
    ("doubao-seed-2.1-pro", "火山", 1221504, 421027, 189, 303.3, 578, 356008),
    ("glm-5.2", "智谱", 925708, 198445, 50, 959.8, 318, 184930),
    ("qwen3.7-max", "百炼", 281275, 114634, 161, 1342.5, 79, 52310),
    ("MiniMax-M3", "稀宇", 180253, 40469, 88, 812.4, 120, 27460),
    ("hy3", "火山", 90000, 30000, 30, 500.0, 60, 10000),  # no price entry, verifies the credit=null degradation
]

MOCK_DAILY_BASE = {
    "req_tokens": 1_050_000,
    "rsp_tokens": 430_000,
    "req_cached_tokens": 360_000,
    "request_count": 160,
}

# mock catalog prices (fake data): aligned with the MOCK_MODELS models, including the 2026-10-20 catalog price change (to verify segmentation);
# hy3 is deliberately not in the catalog (a model outside the catalog, to verify the credit=null degradation)
MOCK_CATALOG = {
    "deepseek-v4-pro":     [{"from": "2026-08-01", "input": 1.00, "cached": 0.20, "output": 3.00}],
    "doubao-seed-2.1-pro": [{"from": "2026-08-01", "input": 1.00, "cached": 0.20, "output": 3.00}],
    "glm-5.2":             [{"from": "2026-08-01", "input": 1.00, "cached": 0.20, "output": 3.00}],
    "qwen3.7-max":         [{"from": "2026-08-01", "input": 2.00, "cached": 0.40, "output": 6.00},
                            {"from": "2026-10-20", "input": 2.50, "cached": 0.50, "output": 7.50}],
    "MiniMax-M3":          [{"from": "2026-08-01", "input": 1.00, "cached": 0.20, "output": 3.00}],
}

# mock discount table: all 1.0 (no-discount semantics), carrying no real discount information; vendor key = VMP provider label
MOCK_DISCOUNT = {
    "火山":  {"deepseek-v4-pro": [{"from": "2026-08-01", "factor": 1.00}],
             "doubao-seed-2.1-pro": [{"from": "2026-08-01", "factor": 1.00}]},
    "智谱":  {"glm-5.2": [{"from": "2026-08-01", "factor": 1.00}]},
    "百炼":  {"qwen3.7-max": [{"from": "2026-08-01", "factor": 1.00}]},
    "稀宇":  {"MiniMax-M3": [{"from": "2026-08-01", "factor": 1.00}]},
    # the model outside the catalog (hy3) has no entry -> credit is always None
}


def _mock_day_value(metric, day_ts):
    """The total of a metric on a day (deterministic jitter of ±20% by day)"""
    jitter = ((day_ts // 86400) % 5 - 2) * 0.1
    return MOCK_DAILY_BASE[metric] * (1 + jitter)


def _mock_window_days(q):
    """PromQL dynamic window [XdYhZm] -> days (float, lower bound 1 minute); returns None when there is no dynamic window"""
    span = re.search(r"\[(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?\]", q)  # of the form 4d17h30m / 9h30m / 45m
    if not span or not any(span.groups()):
        return None
    minutes = int(span.group(1) or 0) * 1440 + int(span.group(2) or 0) * 60 + int(span.group(3) or 0)
    return max(minutes, 1) / 1440


def _mock_vmp_get(path, params):
    """Fake the VMP return according to the PromQL shape (for local development only)"""
    q = params.get("query", "")
    eval_ts = int(float(params.get("time", now_ts())))
    by_provider = "by (provider)" in q
    by_label = "sum by" in q

    # TTFT: avg_over_time -> per-minute mean for each label; count_over_time -> number of minute samples
    if "avg_over_time" in q or "count_over_time" in q:
        is_avg = "avg_over_time" in q
        rows = []
        if by_provider:
            agg = {}
            for _, p, _, _, _, ttft, smp, _ in MOCK_MODELS:
                n, s = agg.get(p, (0.0, 0))
                agg[p] = (n + ttft * smp, s + smp)
            for p, (n, s) in agg.items():
                v = n / s if is_avg and s else float(s)
                rows.append({"metric": {"provider": p}, "value": [eval_ts, f"{v:.1f}"]})
        else:
            for m, _, _, _, _, ttft, smp, _ in MOCK_MODELS:
                v = ttft if is_avg else float(smp)
                rows.append({"metric": {"model": m}, "value": [eval_ts, f"{v:.1f}"]})
        return rows

    metric = next((m for m in MOCK_DAILY_BASE if f"{m}{{" in q), None)
    if metric is None:
        return []

    # range query (used by hourly): return a matrix bucket by bucket according to step, with deterministic jitter of ±20% per hour
    if "start" in params and "end" in params:
        start, end, step = (int(float(params[k])) for k in ("start", "end", "step"))
        values = []
        ts = start
        while ts <= end:
            jitter = ((ts // 3600) % 5 - 2) * 0.1
            values.append([ts, f"{MOCK_DAILY_BASE[metric] / 24 * (1 + jitter):.1f}"])
            ts += step
        return [{"metric": {}, "values": values}]

    # sum by (model|provider) split: [1d]+time -> a past whole day (day-level jitter, in sync with _mock_day_value);
    # dynamic window -> scaled proportionally to the window duration (the window total is consistent with the per-day details)
    if by_label:
        if "[1d]" in q and "time" in params:
            factor = 1 + (((eval_ts - 86400) // 86400) % 5 - 2) * 0.1
        elif "[1h]" in q and "time" in params:
            # consistent with the per-hour jitter of the ungrouped hourly range query (ts is the end hour of the bucket)
            factor = (1 + ((eval_ts // 3600) % 5 - 2) * 0.1) / 24
        else:
            factor = _mock_window_days(q) or 1.0
        rows = []
        if "by (model, provider)" in q:
            per_model = {"req_tokens": 2, "rsp_tokens": 3, "request_count": 4, "req_cached_tokens": 7}
            if metric in per_model:
                idx = per_model[metric]
                rows = [
                    {"metric": {"model": r[0], "provider": r[1]}, "value": [eval_ts, f"{r[idx] * factor:.1f}"]}
                    for r in MOCK_MODELS
                ]
        elif by_provider:
            agg = {}
            for _, p, req, rsp, cnt, _, _, cached in MOCK_MODELS:
                slot = agg.setdefault(
                    p, {"req_tokens": 0, "rsp_tokens": 0, "request_count": 0, "req_cached_tokens": 0}
                )
                slot["req_tokens"] += req
                slot["rsp_tokens"] += rsp
                slot["request_count"] += cnt
                slot["req_cached_tokens"] += cached
            for p, vals in agg.items():
                if metric in vals:
                    rows.append({"metric": {"provider": p}, "value": [eval_ts, f"{vals[metric] * factor:.1f}"]})
        else:
            per_model = {"req_tokens": 2, "rsp_tokens": 3, "request_count": 4, "req_cached_tokens": 7}
            if metric in per_model:
                idx = per_model[metric]
                rows = [
                    {"metric": {"model": r[0]}, "value": [eval_ts, f"{r[idx] * factor:.1f}"]}
                    for r in MOCK_MODELS
                ]
        return rows

    # single-metric total: [1d]+time -> the specified day; other dynamic windows (d/h/m combinations) -> scaled proportionally to the window duration
    if "[1d]" in q and "time" in params:
        return [{"metric": {}, "value": [eval_ts, f"{_mock_day_value(metric, eval_ts - 86400):.1f}"]}]
    elapsed = _mock_window_days(q)
    if elapsed is None:
        elapsed = max(now_ts() - today_start_ts(), 60) / 86400
    return [{"metric": {}, "value": [eval_ts, f"{MOCK_DAILY_BASE[metric] * elapsed:.1f}"]}]


if MOCK_MODE:
    _real_vmp_get = _vmp_get

    def _vmp_get(path, params, auth=None):  # noqa: F811
        return _mock_vmp_get(path, params)


# ---------------------------------------------------------------- Endpoint implementations


def _maybe_mock_flag(payload):
    if MOCK_MODE:
        payload["mock"] = True
    return payload


def endpoint_summary(consumer, params, auth):
    window = get_window(params)
    window_span(window)  # validate
    # query the current window and the previous period of equal length concurrently, for the panel to show period-over-period
    with ThreadPoolExecutor(max_workers=2) as pool:
        f_cur = pool.submit(vmp_totals, consumer, window, auth)
        f_prev = pool.submit(vmp_totals_prev, consumer, window, auth)
        totals, prev = f_cur.result(), f_prev.result()
    req = totals.get("req_tokens", 0.0)
    cached = totals.get("cached_tokens", 0.0)
    return _maybe_mock_flag({
        "object": "usage_summary",
        "date": fmt_date(now_ts()),
        "timezone": TZ_NAME,
        "consumer": consumer,
        "data": {
            "req_tokens": round(req),
            "rsp_tokens": round(totals.get("rsp_tokens", 0.0)),
            "total_tokens": round(req + totals.get("rsp_tokens", 0.0)),
            "cached_tokens": round(cached),
            "cache_hit_rate": round(cached / req, 4) if req else None,
            "request_count": round(totals.get("request_count", 0.0)),
        },
        "compare": {
            "window": COMPARE_LABEL[window],
            "req_tokens": round(prev.get("req_tokens", 0.0)),
            "rsp_tokens": round(prev.get("rsp_tokens", 0.0)),
            "cached_tokens": round(prev.get("cached_tokens", 0.0)),
            "request_count": round(prev.get("request_count", 0.0)),
        },
        "as_of": now_ts(),
        "data_freshness_sec": CACHE_TTL,
    })


def endpoint_daily(consumer, params, auth):
    days = parse_int(params, "days", 7, 1, RETENTION_DAYS)
    return _maybe_mock_flag({
        "object": "list",
        "timezone": TZ_NAME,
        "retention_days": RETENTION_DAYS,
        "data": vmp_daily(consumer, days, auth),
    })


def endpoint_daily_credit(consumer, params, auth):
    days = parse_int(params, "days", 7, 1, RETENTION_DAYS)
    return _maybe_mock_flag({
        "object": "list",
        "timezone": TZ_NAME,
        "retention_days": RETENTION_DAYS,
        "data": vmp_daily_credit(consumer, days, auth),
    })


def endpoint_by_model(consumer, params, auth):
    window = get_window(params)
    window_span(window)  # validate
    # window total + per-day details + vendor attribution in three concurrent queries: the per-day details let the server meter
    # Credit in segments by the price in effect each day, and are also delivered with the response for the old panel's own computation with per-day effective coefficients (the new panel only reads the row-level credit)
    with ThreadPoolExecutor(max_workers=3) as pool:
        f_rows = pool.submit(vmp_breakdown, consumer, window, "model", auth)
        f_daily = pool.submit(vmp_model_daily, consumer, window, auth)
        f_prov = pool.submit(vmp_model_providers, consumer, window, auth)
        rows, model_daily, providers = f_rows.result(), f_daily.result(), f_prov.result()
    for r in rows:
        daily = model_daily.get(r["model"], [])
        r["daily"] = daily
        bd = credit_for_daily(CATALOG, DISCOUNTS, providers, r["model"], daily)
        r["credit"] = bd["total"] if bd else None
        r["credit_breakdown"] = {"input": bd["input"], "cached": bd["cached"],
                                 "output": bd["output"]} if bd else None
        # the per-day Credit is delivered together with the daily rows (used by the panel's trend chart to overlay the daily Credit line);
        # when bd is None (outside the catalog / no discount), no field is added, keeping the old backend response shape so the panel takes the coefficient fallback
        if bd:
            by_date = {d["date"]: d["credit"] for d in bd["daily"]}
            for row in daily:
                row["credit"] = by_date.get(row["date"])
    return _maybe_mock_flag({
        "object": "list",
        "window": window,
        "data": rows,
    })


def endpoint_by_provider(consumer, params, auth):
    window = get_window(params)
    window_span(window)  # validate
    return _maybe_mock_flag({
        "object": "list",
        "window": window,
        "data": vmp_breakdown(consumer, window, "provider", auth),
    })


def endpoint_performance(consumer, params, auth):
    hours = parse_int(params, "hours", 24, 1, MAX_PERFORMANCE_HOURS)
    group_by = params.get("group_by", ["model"])[0]
    if group_by not in ("model", "provider"):
        raise ApiError(400, "group_by must be one of: model, provider", "invalid_group_by")
    return _maybe_mock_flag({
        "object": "list",
        "hours": hours,
        "data": vmp_ttft(consumer, hours, group_by, auth),
    })


def resolve_hours(params):
    """Bucket count parsing shared by hourly / hourly-credit:
    an explicit hours=N is a rolling window of the last N hours; otherwise today 00:00 (UTC+8) -> the current hour (the default semantics of the hourly chart)"""
    if params.get("hours", [None])[0]:
        return parse_int(params, "hours", 24, 1, 72)
    now = now_ts()
    hour0 = now - (now % 3600)
    return int((hour0 - today_start_ts(now)) // 3600) + 1


def endpoint_hourly(consumer, params, auth):
    # default: today 00:00 (UTC+8) -> the current hour (hourly chart semantics, the x-axis increases in time from left to right);
    # an explicit hours=N is a rolling window of the last N hours (for debugging)
    hours = resolve_hours(params)
    return _maybe_mock_flag({
        "object": "list",
        "hours": hours,
        "timezone": TZ_NAME,
        "data": vmp_hourly(consumer, hours, auth),
    })


def endpoint_hourly_credit(consumer, params, auth):
    # ts is aligned with the bucket series of endpoint_hourly (the same resolve_hours semantics)
    hours = resolve_hours(params)
    return _maybe_mock_flag({
        "object": "list",
        "hours": hours,
        "timezone": TZ_NAME,
        "data": vmp_hourly_credit(consumer, hours, auth),
    })


ROUTES = {
    "/v1/usage/summary": endpoint_summary,
    "/v1/usage/daily": endpoint_daily,
    "/v1/usage/daily-credit": endpoint_daily_credit,
    "/v1/usage/hourly": endpoint_hourly,
    "/v1/usage/hourly-credit": endpoint_hourly_credit,
    "/v1/usage/by-model": endpoint_by_model,
    "/v1/usage/by-provider": endpoint_by_provider,
    "/v1/usage/performance": endpoint_performance,
}


def endpoint_mock_models(consumer, params, auth):
    """/v1/models in mock mode (local development only, simulating the response shape of functions/models).
    The qwen3.7-max coefficient changed 2 days ago (2.64 -> 3.60), used to verify the panel's per-day segmented metering;
    in production /v1/models is served by the separate models function and does not go through this service"""
    change_day = fmt_date(today_start_ts() - 2 * 86400)
    today = fmt_date(now_ts())
    histories = {
        "deepseek-v4-pro": [{"from": "2026-08-01", "credit": 0.99}],
        "doubao-seed-2.1-pro": [{"from": "2026-08-01", "credit": 1.85}],
        "glm-5.2": [{"from": "2026-08-01", "credit": 1.46}],
        "qwen3.7-max": [{"from": "2026-08-01", "credit": 2.64},
                        {"from": change_day, "credit": 3.60}],
        "MiniMax-M3": [{"from": "2026-08-01", "credit": 1.47}],
    }
    data = []
    for r in MOCK_MODELS:
        hist = histories.get(r[0], [])
        cur = None
        for e in hist:
            if e["from"] <= today:
                cur = e["credit"]
        data.append({
            "id": r[0], "name": r[0], "object": "model", "created": 1700000000,
            "owned_by": "mock", "credit": cur, "credit_history": hist,
        })
    return {"object": "list", "data": data, "consumer": consumer, "mock": True}


if MOCK_MODE:
    ROUTES["/v1/models"] = endpoint_mock_models

# Load the discount table at startup: held only on the server side, discounts never leave the function; in mock mode, when the file is missing, built-in fake data is the fallback
DISCOUNTS = load_discounts()
CATALOG = CATALOG_PRICES
if MOCK_MODE and not DISCOUNTS:
    CATALOG = MOCK_CATALOG
    DISCOUNTS = MOCK_DISCOUNT


class Handler(BaseHTTPRequestHandler):
    server_version = "vefaas-ops/1.1"

    def _send_json(self, status, payload, extra_headers=None):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", CORS_ORIGIN)
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _send_error(self, status, message, code, err_type="invalid_request_error"):
        self._send_json(
            status,
            {"error": {"message": message, "type": err_type, "code": code}},
        )

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", CORS_ORIGIN)
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path.rstrip("/"))
        endpoint = ROUTES.get(parsed.path)
        if not endpoint:
            self._send_error(404, "not found", "not_found")
            return

        consumer = resolve_consumer(self)
        if not consumer:
            self._send_error(
                401,
                "missing or malformed consumer identity",
                "missing_consumer",
                "authentication_error",
            )
            return

        params = urllib.parse.parse_qs(parsed.query)
        cache_key = f"{parsed.path}?{parsed.query}#{consumer}"
        if CACHE:
            hit = CACHE.get_fresh(cache_key)
            if hit:
                self._send_json(200, hit, {"X-Cache": "HIT"})
                return

        try:
            payload = endpoint(consumer, params, sts_credentials_from_headers(self))
        except ApiError as e:
            if e.status >= 500 and CACHE:
                stale = CACHE.get_stale(cache_key)
                if stale:
                    payload = {**stale, "warning": "data_stale"}
                    self._send_json(200, payload, {"X-Cache": "STALE"})
                    return
            self._send_error(e.status, e.message, e.code, e.err_type)
            return
        except Exception as e:  # defensive fallback, internal details go only to the function log
            self._send_error(500, "internal error", "internal", "internal_error")
            print(f"[error] consumer={mask_consumer(consumer)} {type(e).__name__}: {e}", flush=True)
            return

        if CACHE:
            CACHE.set(cache_key, payload)
        self._send_json(200, payload)

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("VEFAAS_PORT", "8000"))
    mode = "mock" if MOCK_MODE else ("vmp: " + (VMP_QUERY_URL or "<VMP_QUERY_URL is not configured>"))
    if not MOCK_MODE and not VMP_QUERY_URL:
        print("[warn] VMP_QUERY_URL is not configured and not in mock mode, all queries will return 502", flush=True)
    server = HTTPServer(("0.0.0.0", port), Handler)
    print(f"usage api listening on :{port} ({mode})", flush=True)
    server.serve_forever()
