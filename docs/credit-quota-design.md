# Credit Limits and the Monthly Pacing Progress Bar: Design Document

## 1. Background and goals

The existing BlueRegion Usage panel centers on the "estimated Credit usage" metric but has no notion of limits. This iteration adds the following requirements:

1. Configure **independent limits** for daily / weekly / monthly Credit usage (`dailyCreditLimit` / `weeklyCreditLimit` / `monthlyCreditLimit`).
2. On the "Credit usage (estimated)" card, show **how far you are from the corresponding limit** for the current tab (today / this week / this month): green when under, red when over.
3. Add a **horizontal progress bar** with the "monthly limit" as the full scale: solid fill = share of the monthly limit used, vertical line = the even-pace baseline (where you should have spent to by today at an even pace), and give a **month-end usage projection** at the current daily average; the part above the baseline is orange, a projected overrun gets an orange notice, and an actual overrun of the monthly limit flashes orange.

## 2. Current state analysis (code logic)

### 2.1 Panel architecture

`panel/` is a zero-build static page: `index.html` + vanilla JS. No bundler, no framework; each JS file is mounted into the global `window.BRU.*` as an IIFE:

- `js/config.js`: config reading / validation / localStorage override (priority localStorage > `config.js` → `DEFAULTS`).
- `js/api.js`: `fetch` wrapper + business endpoints (`summary` / `daily` / `hourly` / `byModel` / `byProvider` / `performance` / `models`).
- `js/app.js`: view switching, data-fetch orchestration (`fetchAll` / `loadAll`), KPI and chart rendering.
- `js/format.js`: number / percentage / Credit formatting (`F.credit`).
- `js/charts.js`: the ECharts wrapper.

### 2.2 Credit calculation chain

- Credit is a **server-side metered value**: each `by-model` row carries `credit` (the window usage), computed by the ops function in per-day segments (each day: miss × catalog price input + hit × catalog price cached + output × catalog price output, × vendor discount, ÷ 1e6, summed, with the catalog price and the discount each segmented by their value in effect that day); the catalog price is the public `CATALOG_PRICES` (built into the code), and the vendor discount is the git-ignored `discount.json` (commercially sensitive); discounts / discounted unit prices never leave the server and the panel only receives the computed values; vendor attribution comes from the VMP provider label. The per-day `daily[]` details of the same row also carry that day's `credit` (`null` when the day has no effective price/discount; the field is absent on old backends), for the trend chart to overlay the daily Credit line.
- The panel's `modelCreditUsage(r)` (`app.js`) has a three-level fallback: read the row-level `credit` directly → on an old backend (the row has no credit but has `daily` details) Σ per-day total_tokens × that day's effective coefficient (coefficients come from `credit` / `credit_history` of `/v1/models`, i.e. `state.creditMap` / `state.creditHistMap`) → window total × current coefficient → return `null` if none apply (shown as `--`).
- The "Credit usage" card `#kpi-credit` is rendered by `renderCreditKpi(list)`, where the list is the `by-model` data of the current tab's window.

### 2.3 Tabs (today / this week / this month)

- Driven by `state.period`; after switching, `loadAll()` fetches data again.
- `periodParams(key)` computes `window` (`today`/`week`/`month`) and `days`/`hours`.
- `summary(window)` returns the window total + the period-over-period `compare`; `by-model(window)` returns the current window split by model.

### 2.4 Configuration system

- `panel/config.example.js` → `window.APP_CONFIG`, fields: `gatewayBaseUrl`, `apiKey`, `trendDays`, `theme`, `numberStyle`.
- `DEFAULTS` / `keys` / `validate` / `load` of `panel/js/config.js` decide which fields take effect and how they are validated; the settings drawer can edit them and write to localStorage (`saveLocal`).

Key point: **the monthly view data and the Credit coefficients are not in the current fetch result when the tab is not "This month"**, so the monthly progress bar needs one extra fetch of `by-model` for the month window.

## 3. Requirements breakdown

| # | Requirement | Trigger dimension | Where shown |
|---|------|----------|----------|
| 1 | Configuration of the three limits | config.js / localStorage | `config.example.js` + first-login page + the "Configure limits" menu of the progress-bar card + settings drawer |
| 2 | Remaining-quota hint (gap + green/red) and the small `/limit` text | follows the tab | Credit KPI card sub-row |
| 3 | Monthly pacing progress bar (percentage + light yellow/orange flashing) | always "this month" | standalone card |

## 4. Solution design

### 4.1 Configuration extension

- `config.example.js` / `DEFAULTS` / the `keys` of `load` gain three fields, all **optional and independent**:

```js
dailyCreditLimit   // number|null daily Credit limit
weeklyCreditLimit  // number|null weekly Credit limit
monthlyCreditLimit // number|null monthly Credit limit
```

- `validate` gains a check: empty (`''` / `null` / `undefined`) means not configured; otherwise it must be a non-negative number.
- **First login (onboarding)** gains three number inputs, written into `cfg` together with `gatewayBaseUrl`/`apiKey` and (after confirmation) `saveLocal`.
- The **progress-bar card** gains a small "Configure limits" button that expands three inline inputs; on save, `applyLimits` updates only the limit fields (merging the existing localStorage without overwriting `gatewayBaseUrl`/`apiKey`).
- The settings drawer gains three number inputs, collected by `drawerCollect` and saved with `saveLocal`; `state.cfg` is uniformly normalized with `toNum()` (invalid/empty → `null`).
- The `config.example.js` example defaults to `null` (a pure template, so users who have not configured anything are not limited by example values by mistake).
- Convention: **empty = that dimension's limit is not enabled** (the card shows `--` and no gap/progress).

### 4.2 Remaining-quota sub-row of the Credit card (requirement 2)

- A `#kpi-credit-remain` sub-row is added below `#kpi-credit`.
- Computation: `limit = periodLimit()` (takes the corresponding field by `state.period`); `used = sumCredit(list)` (the Credit usage of the current tab's window).
- Wording and colors:

| State | Wording | class | Color |
|------|------|-------|------|
| Under (`used < limit`) | `{Daily|Weekly|Monthly} limit: {diff} left` | `kpi-remain-ok` | green `#2ea043` |
| Exactly reached (`used == limit`) | `... 0.00 left` | `kpi-remain-ok` | green |
| Over (`used > limit`) | `Over the … limit by {diff}` | `kpi-remain-over` | red `var(--danger)` |
| No limit configured / no coefficient | empty | `kpi-remain` | — |

- Consistent with the existing `KPI_IDS`/`setKpiState` lifecycle: the sub-row is cleared on loading/error.
- A small `/limit` text is appended to the right of the usage value (e.g. `82.59 /500`), with the limit in compact format (integers without decimals, such as `500` rather than `500.00`); today/this week/this month each take their corresponding limit.

### 4.3 This month's Credit burn rate (requirement 3, independent of the tab)

- A new card `#card-quota`, placed after the KPI grid and before the charts grid, always shows the "this month" dimension.
- Basis (confirmed with the requester):

```
even-pace baseline = monthlyCreditLimit ÷ actual days in the month × now.getDate()   // where you should have spent to by today at an even pace
used share         = actual Credit usage this month ÷ monthlyCreditLimit             // width of the solid fill of the progress bar
month-end projection = actual usage this month ÷ day of the month × actual days in the month
projected share    = month-end projection ÷ monthlyCreditLimit × 100%
```

- Key property: `used ÷ even-pace baseline = month-end projection ÷ monthly limit`, so the progress bar position can also be read as "what percentage of the monthly limit will be used up by month end at the current pace"; `used > even-pace baseline` is equivalent to "at the current pace the limit will be exceeded by month end". The two share one source, so a reference-less percentage like "xx% of the cumulative daily-average spend" is no longer shown separately.
- Main sentence (`#quota-meta`): `At the current daily average, projected month-end usage is 3,075.43 Credit, 61.5% of the monthly limit`; when a limit overrun is projected it changes to `…exceeding the monthly limit by 1,200.00 (124.0%)` and is colored orange.
- Sub-row (`#quota-note`): `Used X Credit (Y% of the monthly limit) · Even-pace baseline Z Credit (day 15/31) · W below/above the even-pace baseline`, green when under, orange when over.
- Track (`.quota-track`): full = the monthly limit, with end ticks `0` / `Monthly limit X`; the solid fill (`#quota-fill`) width = share of the monthly limit used; the baseline vertical line (`#quota-marker`) sits at `day of month ÷ days in month`, and hovering shows the baseline amount.
- Rendering:

| State | Appearance |
|------|------|
| `used ≤ even-pace baseline` (month-end projection not over the limit) | solid fill pure teal; main sentence gray, note green |
| `used > even-pace baseline` (month-end projection over the limit, monthly limit not yet exceeded) | teal before the baseline line, orange after it (the split coincides with the vertical line, and the orange segment is "the part above the even-pace baseline"); main sentence and note orange |
| `used > monthly limit` | the whole solid fill flashes orange (CSS animation); main sentence and note orange |
| No monthly limit configured | show the hint bar + "No monthly Credit limit configured yet", hide the ticks and vertical line, clear the progress bar |
| Calls exist but no Credit coefficient | show "The model catalog did not return Credit coefficients", hide the ticks and vertical line, clear the progress bar |

- Track background neutral gray (`--quota-track-bg`), solid fill teal (`--quota-fill`, same as the provider distribution's 2nd place), overrun orange (`--quota-over`), baseline vertical line gray (`--quota-pace`), all adapted to the light/dark themes through CSS variables.
- The progress bar's maximum width is capped at 100% (the actual percentage is recorded in the main sentence and the note).

### 4.4 Data-fetch orchestration (monthly data)

- `fetchAll` changes from array indices to a **named object**, easier to extend and eliminating index drift.
- On non-"This month" tabs, `byModel(month)` is fetched **additionally** and concurrently as `byModelMonth`; on the "This month" tab `byModel` is reused directly (i.e. window = `month`).
- `loadAll` writes the results into `state.cache.byModelMonth`, then calls `renderQuotaBar(...)`.

```text
fetchAll(cfg)
 ├─ summary(window)           // current tab KPIs + period-over-period
 ├─ byModel(window)           // current tab Credit + details
 ├─ byProvider(window)
 ├─ performance(hours)
 ├─ daily(days)
 ├─ hourly()                  // today only
 └─ byModel('month')          // only when period !== 'month', for the progress bar
```

### 4.5 Race handling

The `Credit` coefficients come from `/v1/models` (`refreshConnBadge`, asynchronous) and return in parallel with `by-model`, so there is a race where `by-model` arrives before the coefficients are persisted. Solution: after `setModelCatalog` completes, if there is already a cached `byModel` / `byModelMonth`, **re-render** `renderCreditKpi` / `renderQuotaBar` / the Credit line of the trend chart.

### 4.6 Daily Credit line (new in this iteration)

> For the full design (contract, degradation, boundaries, acceptance) see [daily-credit-trend.md](daily-credit-trend.md); this section keeps only the summary relevant to the limit/pacing cards.

- **Display**: merged into the "Daily usage trend" chart; besides the tokens stacked bars + the request-count line, a Credit line is added on a third independent right-hand secondary axis (magenta, distinct from the gold of the request count), and the tooltip shows two decimals via `F.credit`; the legend is scrollable, and narrow screens do not squeeze the plot area. The hourly-today chart likewise overlays a per-hour Credit line (`/v1/usage/hourly-credit`), with the same rules.
- **Basis**: the **same date range** as the trend's x-axis (Today 14 days / this week / this month, including dates across months). The main path requests `/v1/usage/daily-credit?days=N`; when an old backend lacks this endpoint it falls back to the already-fetched `byModelMonth` (the 1st of this month to today), accumulating the `daily[].credit` of each model by date. Days with no traffic are `0.0` (aligned with token 0, keeping the line continuous); dates with traffic but no priceable group are `null` (a break).
- **Degradation**:
  1. `daily-credit` succeeds → draw the line directly from `date -> credit` (metered server-side by the model+provider price/discount of that day);
  2. the endpoint returns 404/fails → fall back to the `daily[].credit` of this month's `byModelMonth`;
  3. `daily[].credit` is `null` → the server states explicitly that the day has no price/discount; break the line and do not fall back to old coefficients;
  4. the field is absent but the row-level `credit` is a number (old cache) → apportion the window total by each day's tokens share, guaranteeing that the daily sum is consistent with the KPI;
  5. the row-level `credit` is also absent (old backend) → that day's total Tokens × that day's effective coefficient ÷ one million (same basis as the `modelCreditUsage` fallback).
- **Fetching**: `daily-credit` runs in parallel with `daily`, with the same N; on the fallback path `byModelMonth` is already fetched for the monthly progress bar on the Today/This week tabs. In `loadAll` the fallback data arrives later than `daily`, so `state.cache.trendPeriod` is set and, once the monthly data/catalog coefficients arrive, only the current period is re-rendered, to avoid painting the previous period's cache back.

## 5. List of file changes

| File | Change |
|------|------|
| `docs/credit-quota-design.md` | This document |
| `panel/config.example.js` | Add three limit fields (default null) with comments |
| `panel/js/config.js` | `DEFAULTS`/`keys`/`validate` gain the limit fields; export `readLocal` |
| `panel/index.html` | Add limit inputs to the first-login page; add a sub-row to the Credit card; add the "Configure limits" button/hint/inline form to the progress-bar card; add three limit inputs to the drawer |
| `panel/js/app.js` | `sumCredit`/`toNum`/`compactCredit`/`periodLimit`/`renderCreditRemain`/`renderQuotaBar`/`applyLimits`/`initQuotaCard`/`numField`; `fetchAll` made named and appended with `byModelMonth`; `loadAll` storage and rendering; `refreshConnBadge` re-rendering; `init`/`initOnboarding`/`openDrawer`/`drawerCollect` integrate the limits |
| `panel/css/style.css` | `.kpi-remain*`, `.kpi-credit-limit`, `.quota-*` (head/hint/form/track/fill) and the `quota-blink` keyframes, quota color variables |

## 6. Acceptance points (for testing)

1. **Configuration**: the first-login page / the "Configure limits" menu of the progress bar / the settings drawer can all fill in the three limits and write them to the config; leaving a dimension empty means that item gives no hint; values filled in `config.js` also take effect.
2. **Remaining quota**: switching today/this week/this month, the Credit card's sub-row shows "{Daily/Weekly/Monthly} limit: X left" respectively, with a small `/limit` text under the value; constructing a usage overrun (lowering the limit) turns it red and shows "Over the … limit".
3. **Burn-rate card**: no tab dependency, always the monthly basis; full = monthly limit, vertical line = even-pace baseline; below the baseline the fill is solid teal, the segment above the baseline orange, and above the monthly limit it flashes orange; the main sentence is "At the current daily average, projected month-end usage is X Credit, Y% of the monthly limit" (changing to "exceeding the monthly limit by Z" in orange when an overrun is projected); the ticks at the two ends are `0` / `Monthly limit`.
4. **Degradation**: when only the monthly limit is configured, no daily/weekly gap is shown; when no monthly limit is configured the progress-bar card shows the hint bar and the "Configure limits" button; when a mock model lacks `credit`, `--` or a hint is shown at the corresponding place.
5. **Regression**: the original Credit KPI, trend/hourly/model/provider charts, detail table, CSV export and theme switching are unaffected.

## 7. Boundaries and degradation

- Limits use the **estimate basis** (same source as Credit usage); no backend endpoint is changed, it is displayed only on the panel side.
- The "projected month-end" is a **linear extrapolation**: it assumes the remaining days keep the current daily average and is recomputed with each day's actual usage; it is not a commitment.
- The progress bar's percentage is based on "calendar-month apportionment"; the differences in days at month end (28/29/30/31) affect the baseline value, in line with the agreed basis.
- When the browser time zone is not UTC+8, `getDate()` is taken from local time; consistent with the existing frontend basis for "today/this week/this month" (the backend splits on UTC+8, and the frontend trusts the local time).

## 8. Revision history

- 2026-11-10: Added the "daily Credit line" — merged into the daily usage trend chart, with the basis being the 1st of this month to today; the backend `by-model.daily[].credit` delivers the server-side per-day segmented result, and the panel reuses the `byModelMonth` aggregation, adding no request. When the trend window exceeds this month or the day has no effective price, the line breaks, with no zero-filling and no fallback to old coefficients (only old backends/old caches take the coefficient fallback).
- 2026-10-15: The progress bar basis changed from "used ÷ even-pace baseline (full = the quota you should have spent to by that day)" to "used ÷ monthly limit (full = the monthly limit) + an even-pace baseline vertical line", and a "month-end projection" main sentence was added. Reason: the original full-scale meaning was inconsistent with the intuition of a "quota consumption bar"; the track had no ticks and no baseline marker, and the only percentage in the note was neither a quota consumption ratio nor accompanied by an explanation of its reference, so users could not tell what it was trying to say. At the same time the track's background color was changed from blue (easily confused with the "used" fill and colliding with a chart series color) to neutral gray, and the flashing alert was narrowed to "monthly limit exceeded" (the original flashed on any overrun of the even pace, which made false alarms very likely at the start of the month).
