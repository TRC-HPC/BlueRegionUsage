# Daily Credit Usage Line: Design Document

## 1. Background and goals

Issue #3 "RFC: I'd like daily Credit usage to be counted per day" asks to see each day's Credit consumption directly in the "Daily usage trend"; the existing panel only has the window (today/this week/this month) Credit total, and the per-day details contain only Tokens.

Goals of this change:

1. Overlay a Credit line on the existing "Daily usage trend" and "Hourly today" charts, without adding chart cards and without mixing the Tokens and Credit axes;
2. **The Credit line's range is exactly the same as its x-axis**: the daily trend covers the default 14 days on Today / this week / this month (including dates across months), and the hourly-today chart covers the same set of hour buckets;
3. Leave the basis and display of the existing Credit KPI, the model detail table, the CSV export and the monthly pacing card unchanged.

## 2. Data-fetching chain

- `/v1/usage/daily?days=N` provides the Tokens of the N days on the trend's x-axis (on Today the default is `trendDays`; for this week/this month it is the number of days in the period).
- `daily[].credit` of `/v1/usage/by-model?window=month` provides the per-day Credit from the 1st of this month to today; the panel already fetches this data for the monthly pacing, but it **does not cover dates in the previous month**.
- To cover dates in the previous month within the trend window, `/v1/usage/daily-credit?days=N` is added: the same date range as `daily`, with the server grouping by `model + provider` and metering Credit per day.
- In `fetchAll` the panel requests `daily` and `daily-credit` in parallel, using the same N for both; when `daily-credit` fails or an old backend lacks this endpoint, it falls back to the by-month per-day Credit of `by-model`.
- `/v1/usage/hourly` provides the whole-hour buckets of hourly-today; `/v1/usage/hourly-credit?hours=N` is added to provide the per-hour Credit over **the same ts**, requested only on the Today tab.

## 3. Backend contract

### 3.1 `GET /v1/usage/daily-credit?days=1..31`

Response:

```json
{
  "object": "list",
  "timezone": "Asia/Shanghai",
  "retention_days": 31,
  "data": [
    {"date": "2026-10-28", "credit": 8.15},
    {"date": "2026-10-29", "credit": 8.97}
  ]
}
```

- The date range, number of days and day cut-off (UTC+8) are **exactly the same** as `/v1/usage/daily?days=N`, the last day is today (the current day is partial data); the upper limit of `days` is 31, same as `daily`.
- For each day, `req_tokens` / `rsp_tokens` / `cached_tokens` are taken with `sum by (model, provider)`, and each group is computed as:

  `(miss × input price + hit × cached price + output × output price) × vendor discount ÷ 1e6`

  Both the catalog price and the discount take their **values in effect that day**; `provider` takes the VMP label (the Chinese name, i.e. the vendor key of the discount table). When one model has several providers they are metered separately, not merged and then given a single discount.
- An empty day (no traffic at all) returns `credit=0.0`, aligned with the token 0 of `/v1/usage/daily` and keeping the line continuous; when there is traffic but no priceable group (outside the catalog / no discount / no provider attribution), `credit=null` and the panel breaks the line.
- Number of queries = `N × 3` (one model+provider aggregation for each of the three token metrics); no extra provider-mapping query, and no repeat of the `request_count` query of `daily`; results go through the function's TTL cache.

### 3.2 Per-day details of `GET /v1/usage/by-model` (fallback path)

Each row of `data[].daily[]` gains `credit`:

- A number: that day's Credit computed server-side by the price/discount in effect that day;
- `null`: that day has no effective price/discount;
- **Field absent**: the model as a whole has no price/discount (the old backend shape), and the panel takes the coefficient fallback accordingly.

This field is purely additive; the old panel and the opencode plugin can simply ignore it; when `daily-credit` is unavailable the panel uses it to assemble the line from the 1st of this month to today.

### 3.3 `GET /v1/usage/hourly-credit?hours=1..72`

Per-hour Credit with the **same ts series** as `/v1/usage/hourly`:

```json
{
  "object": "list",
  "hours": 24,
  "timezone": "Asia/Shanghai",
  "data": [
    {"ts": 1762704000, "credit": 0.35},
    {"ts": 1762707600, "credit": 0.42}
  ]
}
```

- The default bucket series is the same as `hourly`: today 00:00 (UTC+8) → the current hour; an explicit `hours=N` is a rolling window of the last N hours.
- Past whole-hour buckets use `[1h]@the bucket's end hour`, and the current unfinished hour uses `[elapsed minutes]@now`; bucket by bucket, grouped by `model+provider`, metered at the catalog price in effect on the local day of that hour × vendor discount.
- An empty bucket (no traffic at all) returns `credit=0.0`, aligned with the hourly token 0; when there is traffic but no priceable group, it returns `credit=null` (the panel breaks the line).
- Number of queries = number of buckets × 3; results go through the function's TTL cache.

## 4. Frontend implementation

### 4.1 Data source selection

`app.js` adds `dailyCredit(days)` in `fetchAll`, using the same `trendDays` / number of period days as `daily(days)`.

- Request succeeds: `state.cache.creditTrend = data` (an empty array is allowed), `creditTrendPeriod = the current tab`, and it is written to the local cache;
- Request fails (including an old backend's 404): `creditTrend = null`, and the `dailyCredit` snapshot of the current tab is read; if there is still none, `renderTrendChart` falls back to the by-month per-day Credit of `by-model`;
- An old backend's 404 is an expected degradation and **does not trigger the header's "Some data failed to load" notice**.

Priority in `renderTrendChart`:

1. `creditTrend` with a matching tab → build the `date -> credit` map directly (same range as the x-axis);
2. otherwise → `buildDailyCreditMap(state.cache.byModelMonth)` (from the 1st of this month to today, see 4.3).

On the fallback path the Credit line covers only the 1st of this month to today (the line's length is the range), and the card title no longer shows a range subtitle.

### 4.2 Charts

`stackOption()` in `charts.js` gains an optional `opts.credit`:

- Only when at least one day has a valid Credit are a third right-hand secondary axis and a `Credit` line added;
- Secondary-axis ticks adapt (decimals with trailing zeros removed, large values collapsed to `k`); the Credit line and its axis ticks use magenta `#eb2f96`, the request-count line and its axis ticks use gold, so the three axes are distinguishable;
- The tooltip uses `F.credit` (two decimals) for Credit, while the other series still use the full thousands separators;
- The 5 legend items use short names so that they fit on one screen (the tooltip still shows the full names); only on extremely narrow screens does it fall back to `scroll`; the hourly chart is handled the same way;
- `connectNulls: false`: dates with traffic but no price keep a break; dates with no traffic at all are `0`, so the line is continuous.

### 4.3 Fallback aggregation (`buildDailyCreditMap`)

Aggregate `date -> Credit` over the row-level `daily[]` of `byModelMonth`:

1. `daily[].credit` is a number → accumulate it directly (the new backend, by the price/discount in effect that day);
2. `daily[].credit === null` → the line breaks for that day, and **there is no fallback** to old coefficients (the server explicitly states that the day has no price);
3. The row-level `credit` is a number but the per-day field is absent (a local cache written before the upgrade) → apportion the window total by each day's share of `total_tokens`, guaranteeing that the daily sum is consistent with the KPI;
4. The row-level `credit` is also absent (old backend) → that day's `total_tokens × that day's effective coefficient ÷ one million`, consistent with the old-basis fallback of `modelCreditUsage()`.

### 4.4 Races and re-rendering

- `daily` and `daily-credit` return concurrently; `creditTrend` is persisted before `handleTrend()`, so the first render of the trend chart already uses the full range.
- Offline preload reads the `dailyCredit` snapshot of the current tab first, then renders the trend snapshot; with no snapshot it takes the this-month `by-model` fallback.
- On the fallback path, when `byModelMonth` / the `/v1/models` coefficients arrive late, `rerenderTrendWithCredit()` is called to redraw.
- `state.cache.trendPeriod` / `creditTrendPeriod` record the tab they belong to, and redrawing targets only the current tab, to avoid painting the previous period's cache back.
- When `daily` fails and there is no cache for the current period, `state.cache.trend` is cleared, preventing a later redraw from showing the old period's data again.

### 4.5 Hourly-today Credit

- On the Today tab `fetchAll` additionally requests `hourly-credit` in parallel; it uses the same default bucket series as `hourly`.
- `renderHourlyChart` passes the `ts -> credit` map to `hourlyOption`, reusing the third secondary axis + magenta line of `stackOption`; `Credit` appears in the legend.
- On an old backend's 404 or when there is no priceable data the Credit line is not shown and the hourly chart stays as it was; the card title shows no extra subtitle.
- Empty buckets return `0`, so the line hugs 0 in hours with no traffic; hours with traffic but no priceable group are `null`, and the line breaks there.

## 5. Boundaries and unchanged behavior

- `daily-credit` adds one request and `N × 3` VMP queries per load; `hourly-credit` is requested only on the Today tab, with number of buckets × 3 queries; the results all go through the function's TTL cache (default 60s).
- When an old backend lacks the `daily-credit` / `hourly-credit` endpoints (404): the panel degrades silently (the daily trend falls back to this month's `by-model`, the hourly chart merely lacks one Credit line) and shows no load-failure notice; if `/v1/models` has no coefficients either, the Credit secondary axis and line are not shown, and the other charts are normal.
- `by-model.daily[].credit` is kept as the per-day data source of the fallback path; the price/discount data is not modified, and the constraint that "the price list/discounts never leave the server" is unchanged.
- Not affected: the Credit KPI and limit reminders, the monthly pacing card, the model distribution, the provider distribution, the original tokens/request-count series and layout of the hourly chart, the model detail table, the CSV export, and the model catalog card.
- When VMP retains fewer than 31 days, earlier dates return empty/0 in the same way as the `daily` endpoint, and Credit for those dates is `0.0` (no traffic).

## 6. Acceptance checklist

1. Backend basis: the date series of `daily-credit` is exactly the same as that of `daily`; the Credit for this month's dates matches the sum of `by-model.daily[].credit`; dates across months have values; an empty day is `0.0`, and one with traffic but no priceable group is `null`.
2. Panel (new backend): in the three views — Today with 14 days (including dates of the previous month), this week across a month boundary, and this month — the Credit line has the same range as the x-axis; the tooltip shows two decimals; light/dark themes and narrow screens all work.
3. Hourly today: the ts series of `hourly-credit` matches `hourly`; empty bucket Credit=0, a break where there is no priceable group; tooltip with two decimals; on an old backend's 404 the Credit line is not shown and there is no error notice.
4. Panel (old backend/404): the "Some data failed to load" notice does not appear; the daily trend line falls back to the 1st of this month to today; with no coefficients the Credit secondary axis does not appear.
5. Regression: the Credit KPI, limit reminders, monthly pacing, model/provider/hourly charts, detail table sorting, CSV export and theme switching are unchanged.

## 7. File changes

| File | Change |
|------|------|
| `functions/ops/vefaas_ops.py` | Add the `daily-credit` / `hourly-credit` endpoints and `vmp_daily_credit` / `vmp_hourly_credit`; write `credit` into `by-model.daily[]` (fallback path) |
| `panel/js/api.js` | Add `dailyCredit(cfg, days)` / `hourlyCredit(cfg)` |
| `panel/js/app.js` | `fetchAll` fetches `daily-credit` in parallel (plus `hourly-credit` on Today); source selection and caching of `creditTrend`/`hourlyCredit`; `buildDailyCreditMap` fallback aggregation; trend/hourly chart re-rendering; remove the Credit range subtitle |
| `panel/js/charts.js` | `stackOption`/`trendOption`/`hourlyOption` support the Credit secondary axis and line and tooltip formatting; gold ticks on the request-count axis, short legend names, adaptive third-axis spacing |
| `panel/index.html` / `panel/css/style.css` | Remove the trend/hourly card subtitles and the `.card-sub` style |
| `opencode-plugin/src/shared.ts` | Sync the type of the `by-model` per-day `credit` |
| `README.md` / `docs/credit-quota-design.md` | Feature and basis descriptions |

## 8. Revision history

- 2026-11-19: Readability improvements of the panel's Credit line: the request-count axis ticks switch to gold and the Credit axis ticks to magenta; the legend uses short names to avoid 5 items paginating; the third-axis offset and right margin adapt to the request-count tick width; removed the subtitles "Credit with the same range as the x-axis" and "hourly Credit".
- 2026-11-17: Days with no traffic in `daily-credit` changed from `null` to `0.0`, consistent with the token 0 of `daily` and the empty buckets of `hourly-credit`; only "has traffic but no priceable group" still returns `null` and breaks the line. Reason: the daily trend's x-axis includes days with no calls, and a break would be misread as missing data; the original implementation was also inconsistent with the hourly/fallback paths.
