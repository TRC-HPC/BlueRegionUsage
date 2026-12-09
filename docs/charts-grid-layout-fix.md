# Charts Grid Layout Lock-up Fix: Design Document

## 1. Symptoms

- After switching "Today → This week/This month → Today", **the daily usage trend + model distribution stretch across the full page width, while the hourly-today + provider distribution get pushed out to the right** (the container overflows horizontally).
- When switching back and forth repeatedly, the trend card **gets wider each time** (a ratchet effect, each round adding about the right column width + column gap; measured on a 1280px viewport: 1232 → 1854 → 2476…).
- Users perceive it as "the layout changes after clicking refresh": a period switch made while a request is in flight is silently swallowed, and the layout flip is deferred until the next refresh click.
- When the window width crosses the 1024px breakpoint (split screen, maximize/restore) the same lock-up reproduces, and once locked up **only F5 recovers it** — neither the refresh button nor a window resize helps.

## 2. Root cause

### 2.1 Layout lock-up: an in-flow fixed-pixel-width canvas + the automatic minimum of `1fr`

- zrender (the canvas rendering layer of ECharts 5) `createRoot()` inserts a canvas root node into the chart container: `position: relative` (**in the document flow**) with `width: NNNpx` **hard-coded in pixels**. It takes part in the parent grid's min-content computation.
- `.charts-grid` in `panel/css/style.css` uses `grid-template-columns: 1fr 1fr`. In the CSS spec `1fr` ≡ `minmax(auto, 1fr)`: **the column's minimum size = the content's min-content = the canvas pixel width**.
- In the week/month view with the trend spanning the full width (`no-hourly`) or a single column below 1024px, the container widens → ResizeObserver fires `chart.resize()` → the canvas pixel width grows to the full width in step.
- When switching back to two columns, the columns want to shrink, but the floor is pinned by the old canvas pixel width → the column stays at full width → the two cards of the left column fill the row and the two cards of the right column are pushed out.
- **The self-healing loop fails**: the trend container's width is unchanged before and after the lock-up (1202→1202) → RO has no event to report; `chart.resize()` reads the container width after the lock-up and writes the same value back; the window-resize `resizeAll()` is the same. So neither refreshing nor resizing the window recovers it, and only an F5 re-init fixes it.
- Ratchet: after the lock-up the total width of the two columns already exceeds the container; when the trend spans the full width again, the trend card straddles the two inflated tracks, with width = track 1 + gap + track 2, RO stretches the canvas to that width → after switching back to two columns track 1 is pinned to an even larger value, and the cycle amplifies.

### 2.2 Data-fetch race: the `inFlight` early return of `loadAll`

- `if (state.inFlight) return` at the start of `loadAll()`: when the user switches period while a request is in flight, `state.period` has already changed but the layout flip and the data fetch are **silently skipped** — the switch only takes effect at the next `loadAll` (usually a refresh click), which is the direct source of "the layout only changes after I click refresh".
- `fetchAll` fetches data for the old period as of the moment it was issued, while the rendering in `.then` and the `CACHE.saveUsage` read the **post-switch** `state.period` — old-period data gets written into the new period's cache key (e.g. this week's summary lands in `month:summary`), and later offline instant-open / 403 fallback would mix up the data.

## 3. Fix

### 3.1 CSS: `minmax(0, 1fr)` (`panel/css/style.css`)

- Two columns at ≥1024px: `1fr 1fr` → `minmax(0, 1fr) minmax(0, 1fr)`; the single-column base rule below 1024px is changed accordingly.
- Semantics: explicitly declare that "a column may shrink below its content", so the old canvas pixel width no longer forms a floor; when the container really narrows, RO fires normally and the canvas follows normally. The KPI grid and the model catalog grid are not affected by this mechanism (no canvas / `overflow: hidden` already brings min-content to zero) and are left alone.

### 3.2 charts.js: hidden cards skip the 0×0 resize

- The RO callback and `resizeAll()` skip containers with `clientWidth === 0` (the `display:none` hourly card in the week/month view), avoiding a pointless resize on a hide→show round trip.

### 3.3 app.js: discard stale results and re-run + resize safety net

- `loadAll` captures `period` at the start; if `state.period !== period` at the start of `.then` / `.catch`, the whole batch of results is discarded (no rendering, no caching) and `loadAll()` is automatically re-run for the new period. By the time of the re-run `state.inFlight` has been reset, so there is no recursion risk.
- After a layout flip (the `no-hourly` toggle), `requestAnimationFrame` adds one more `resizeAll()`, covering older browsers without ResizeObserver.
- `manualRefresh` returns directly while a request is in flight: it does not start the 10-second cooldown (the old behavior did nothing yet still locked for 10 seconds).

## 4. List of file changes

| File | Change |
|---|---|
| `panel/css/style.css` | `.charts-grid`: two `1fr` → `minmax(0, 1fr)` (including comments) |
| `panel/js/charts.js` | RO callback / `resizeAll` skip 0-width containers |
| `panel/js/app.js` | `loadAll` captures the period + discards stale results and re-runs (then/catch) + rAF resizeAll + refresh cooldown guard |

## 5. Acceptance points

1. Switch today↔this week↔this month back and forth for ≥3 rounds: the trend card round-trips stably between "full width" and "half width", the two columns are always equal in width (the two values of `getComputedStyle(.charts-grid).gridTemplateColumns` are equal), with no progressive widening.
2. Window 1280→900→1280 (crossing the 1024 breakpoint): single column ↔ two columns round-trip correctly.
3. While a request is in flight (the summary endpoint artificially delayed by 2.5s), switch to this month: after waiting, the KPIs show **this month's** data and the layout is the monthly full-width one; the localStorage snapshot `month:summary` holds monthly data and `today:summary` still holds today's data (no cross-writing).
4. Clicking refresh while in flight: the cooldown countdown does not start.
5. Regression: normal loading, theme switching (dispose/rebuild), 403 cache fallback, 401 return to onboarding and other paths behave unchanged.

## 6. Boundaries and risks

- `minmax(0, 1fr)` lets a column shrink below its content: the content of this grid is charts (which should follow the container anyway) and short titles, with no long wrappable text, so there is no truncation risk.
- Discarding and re-running initiates one more round of requests (the old result is voided): this happens only on the abnormal path of "switching while in flight", and the cost is acceptable; what it buys is consistency between rendering and cache.
- RO delivery delays in some hidden pages (such as background tabs) are browser behavior; with rAF + window resize as a double safety net, the page converges whenever it becomes visible.

## 7. Revision history

- 2026-10-28: first version (two fixes: layout lock-up + data-fetch race).
