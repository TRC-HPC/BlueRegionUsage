# BlueRegion Usage

A **lightweight personal operations mini-system** for end users of LLM API gateways: with nothing but their own API Key, users can query their personal Token usage, trends, model distribution and more, visualized in a zero-build static HTML panel.

The whole solution **adds no infrastructure at all** — it reuses the existing API gateway + function service + monitoring data pipeline. There is also an [opencode usage-tracking plugin](opencode-plugin/) that brings usage queries right into the coding workflow.

## Quick start

1. Download or clone this repository;
2. **Double-click [`panel/index.html`](panel/index.html) — this is the dashboard entry point**. It is a purely static page: no build, and no service to start;
3. The first time you open it you get the onboarding view; enter your **gateway URL** (`gatewayBaseUrl`) and **personal API Key**, tick "Remember config", and you are in the dashboard;
   - You can also copy `panel/config.example.js` to `panel/config.js` beforehand and fill in the same two items, after which double-clicking `index.html` goes straight to the dashboard;
   - `panel/config.js` holds your private credentials and is ignored by `.gitignore`; do not commit it or share screenshots of it.

> Tip: when the page is opened over `http://`, the API Key is transmitted in plain text with each request. Prefer double-clicking it via `file://`, or hosting it behind `https://`.

## Why this project

The usage queries of OpenAI, Anthropic and other major providers require an admin-level Key (Admin Key); an ordinary inference Key cannot query its own usage. "**Query your own usage with your own API Key**" is a benchmark capability proven by gateways such as OpenRouter, LiteLLM and new-api, and it is also the most basic need of an individual developer. This project delivers that capability at minimal cost and is open-sourced for ecosystem partners to improve together.

## Overall architecture

```
User's browser (static HTML panel; config.js holds their own API Key)
   │  Authorization: Bearer <the user's own API Key>
   ▼
API gateway (dedicated route, key-auth authentication + rate limiting; injects the consumer ID after authentication passes)
   ▼  carries only the consumer ID; the user's credential never leaves the gateway's authentication layer
Function service: web server function
   ▼  Prometheus HTTP API (instant query, platform-internal service-to-service authorization, no credentials needed)
Managed Prometheus (usage metrics aggregated from the gateway access logs)
```

- **Identity is the credential, and the credential stops at the gateway**: after the gateway's key-auth check passes, it injects the consumer ID into the request passed to the function; the function uses only the consumer ID as the consumer filter value of the metric query, so users can naturally only see their own data. The user's API Key never enters the function service — to the function, this is just an ordinary gateway call.
- **Zero credentials in flight along the whole chain**: the function queries the monitoring data source through the cloud platform's internal service-to-service authorization (VeFaaS ↔ VMP), so no access credential is configured or passed around, and none can leak.
- The current implementation is based on Volcano Engine (VeFaaS function service + APIG gateway + VMP managed Prometheus); the idea transfers to any "gateway + function + Prometheus-compatible data source" combination.

## Directory structure

```text
functions/
├── ops/             # /v1/usage/* personal usage query API (summary / daily / daily-credit / hourly / hourly-credit / by-model / by-provider / performance)
│   ├── vefaas_ops.py
│   ├── discount.example.json   # vendor discount template (copy it to discount.json and inject it with the deployment package; never commit it)
│   └── run.sh
└── models/          # /v1/models model catalog function (coupled to the concrete catalog, gitignored, build your own; optional, the panel degrades automatically when it is missing)
panel/               # zero-build static visualization panel (vanilla JS + ECharts CDN)
├── index.html       # ★ dashboard entry: double-click to use (onboarding view + panel view)
├── config.js        # user-private config (gitignored, copied from config.example.js)
├── config.example.js
├── css/  js/
opencode-plugin/     # OpenCode editor usage-tracking plugin (command / tool / TUI sidebar)
docs/                # design docs (Credit metering and limits, etc.)
deploy/              # deployment helper scripts
```

## Panel features

- Three period tabs — today / this week / this month (calendar-aligned in UTC+8) — with KPI period-over-period badges (vs yesterday / last week / last month)
- Credit usage: metered server-side in per-day segments — Σ per day [(miss × input price + hit × cached price + output × output price) × vendor discount], with unit prices in Credit per million tokens, automatically segmented across price changes; delivered at the by-model row level, and degrades automatically when the price list is missing (old-backend coefficient fallback or `--`)
- Input Tokens are split per the OpenAI convention: cache miss / cache hit / output are shown separately
- Credit limit reminders: configurable daily / weekly / monthly limits (in config.js or via "Configure limits" in the page); the Credit card shows the gap to the limit (green when under, red when over); the "This month's Credit burn rate" card compares actual spend with a progress bar where full = the monthly limit plus an even-pace baseline marker (monthly limit ÷ days in month × day of month), and gives a month-end projection extrapolated from the current daily average — orange when the projection exceeds the limit, flashing orange once the monthly limit is exceeded (design: docs/credit-quota-design.md)
- Daily trend, hourly-today, model distribution and provider distribution charts, with dense labels thinned out automatically to avoid overlap; the daily trend chart overlays a **per-day Credit line over the same range as the x-axis** (`/v1/usage/daily-credit`, including dates across months; on its own right-hand secondary axis, with two decimals in the tooltip), and the hourly-today chart overlays a **per-hour Credit line** (`/v1/usage/hourly-credit`, over the same set of hour buckets)
- Model detail table: Tokens / Credit in two groups of four aligned columns (input miss / cache hit / output / total, distinguished by group background color), column sorting + CSV export (same structure, with the model ID column right after the model name column)
- Available-models sidebar: a two-column vertical list (model / Credit coefficient, sorted by price from low to high by default) flush against the far left of the page and expandable / collapsible to the side; expanding or collapsing the sidebar **keeps the middle content's position and width unchanged** (it does not jump along and the charts do not reflow); sort by clicking a column header directly (tri-state cycle: unsorted → ascending → descending, the two columns are mutually exclusive); **a local fuzzy search box sits right next to the model column header** (filters by model name / ID / owner, purely frontend with no request, supports space-separated words and subsequence matching, Esc or ✕ clears it); the coefficient color scale is teal = cheap → orange-red = expensive; the sort and expanded states are stored in localStorage
- Manual refresh (10s cooldown), light / dark / follow-system themes, purely static with zero build

## The companion /v1/models endpoint (build your own)

Besides `/v1/usage/*`, the panel also calls the existing `GET /v1/models` on the gateway (the OpenAI-compatible model list) for connectivity checks and model catalog display. The customized version used by this project is coupled to the concrete model catalog and is not included in this repository. For the full experience, build an endpoint that returns the following shape:

```json
{
  "object": "list",
  "consumer": "api-key-xxxxxxxx",
  "data": [
    {"id": "your-model", "name": "Your model", "object": "model", "created": 1700000000, "owned_by": "you",
     "credit": 1.23,
     "credit_history": [{"from": "2026-08-01", "credit": 1.23}]}
  ]
}
```

- `consumer`: echoes the current consumer ID (the gateway injects the identity header after key-auth passes, and the function just echoes it);
- `name` (optional): the model display name; the panel's "Available models" sidebar, **the detail table and the model distribution chart** all show it uniformly (falling back to `id` when missing); the real `id` can still be seen by hovering in the detail table, and when names collide (the same model split into several rows by different vendor prefixes) a `(vendor)` suffix is added to disambiguate;
- `object` / `created` / `owned_by` (optional): OpenAI-compatible fields, shown in the model details popover (`created` is a seconds-level timestamp, which the panel formats as local time);
- `credit` / `credit_history` (optional): the model's metering coefficient and its version history (interval semantics `[from, next from)`). Used only as a fallback for the legacy metering pipeline — in the new version Credit is delivered directly by the row-level `credit` field of `/v1/usage/by-model`, and coefficients no longer take part in the new panel's calculation. The panel appends the coefficient's **effective start date** in parentheses (the last `credit_history` record with `from <= today`).
- **Other custom fields are shown too**: besides the fields above, any scalar field returned by the API (such as `context_length`, `description`, `supports_vision`) is listed as-is under "Other fields returned by the API" in the details popover; objects/arrays are collapsed into a single line of JSON (not shown beyond 400 characters).

**Hovering the mouse over any row of "Available models" pops up the details popover** (the whole row has a single hover interaction; the name area and the coefficient area both count), showing all fields returned by /v1/models for that model, the current coefficient and its effective date, and the coefficient version history (the current interval highlighted); the popover can be entered to keep reading and scrolling, closes automatically when the mouse leaves, and can also be closed with Esc. Elements inside a row no longer carry a native `title` tooltip, to avoid stacking two sets of tooltips on top of the popover.

When the `consumer` / `credit` fields are missing the panel degrades automatically (usage queries are unaffected, and the connectivity badge degrades to `--`).

## Credit metering and price list

Each row of `/v1/usage/by-model` carries the server-computed `credit` (the window's Credit usage, `null` for models outside the catalog / without a discount), and the per-day `daily[]` details also carry that day's `credit` (`null` when the day has no effective price/discount; the field is absent on old backends); `/v1/usage/daily-credit?days=N` and `/v1/usage/hourly-credit?hours=N` provide per-day and per-hour Credit over the same ranges as `daily` / `hourly` respectively (the main path of the panel's trend / hourly charts; when missing on an old backend the panel falls back / hides it). Discounted price = **catalog price × vendor discount**, kept as two separate parts:

- **Catalog price (public)**: per model (independent of the vendor; the same catalog model from different vendors has the same price), built into `CATALOG_PRICES` in `vefaas_ops.py`, in the structure `{"<catalog model>": [{"from": "YYYY-MM-DD", "input": x, "cached": y, "output": z}, ...]}`, in ascending order of effective date with interval semantics `[from, next from)`, in Credit per million tokens (before discount); it is public information and is maintained directly in the code;
- **Vendor discount (commercially sensitive)**: maintained per `vendor × catalog model` in `discount.json` (the only object that needs routine maintenance), in the structure `{"<vendor>": {"<catalog model>": [{"from": "YYYY-MM-DD", "factor": coefficient}, ...]}}`; the vendor key is the VMP provider label (the Chinese name, e.g. `火山` = Volcano Engine, `百炼` = Bailian), and attribution is naturally obtained from VMP at query time; when deploying, copy [`discount.example.json`](functions/ops/discount.example.json) to `functions/ops/discount.json` and inject it with the function deployment package; this file is anchored in `.gitignore` and **must never be committed**;
- A model label corresponds to a catalog key by an exact hit, or a `vendor/` prefix + the catalog key as the suffix (e.g. `volcengine/deepseek-v4.1-flash` → `deepseek-v4.1-flash`);
- Discounts / discounted unit prices never leave the server; the panel only receives the computed `credit` values; when the discount table is missing or a model has no entry, the corresponding row's `credit` is `null` (shown as `--`, never silently metered at the list price), and the other features are unaffected.

## opencode usage-tracking plugin

[opencode-plugin/](opencode-plugin/) is the companion plugin for the OpenCode editor, bringing usage queries into the coding workflow:

- The `/usage`, `/usage week` and `/usage month` commands and the `bru_usage` tool, with answers embedding a TUI usage card (Tokens / Credit limit progress)
- A permanent TUI sidebar block + periodic snapshots; when Credit reaches a limit it proactively announces a reminder (snapshot diffing de-duplicates it, so it does not spam repeatedly)
- Credit reads the server's new basis directly first, and old backends automatically fall back to catalog-coefficient estimation (the same three-level degradation logic as the panel)

For installation and configuration see [opencode-plugin/README.md](opencode-plugin/README.md).

## Roadmap

- [x] `/v1/usage/*` personal usage query function (implemented and running in production; a built-in mock mode allows dependency-free local development)
- [x] `panel/` zero-build static visualization panel (implemented, integration-tested against the usage API)
- [x] opencode usage-tracking plugin (merged; adapted to both the new and old Credit bases)
- [ ] More personal operations endpoints such as `/v1/quota` and `/v1/announcements`
- [ ] Adaptation to other gateways / function platforms / Prometheus-compatible data sources

## Deployment prerequisites

1. A function service that supports web server mode (this example uses Volcano Engine VeFaaS): the function is started with `python3 vefaas_*.py` and listens on the port given by the `VEFAAS_PORT` environment variable;
2. An API gateway: configure a route that forwards to the function; the usage endpoints must be bound to a key-auth style authentication plugin and a rate-limiting plugin;
3. A Prometheus-compatible data source: holding usage metrics that carry a `consumer` label (in this solution the metrics are aggregated from the gateway access logs by a scheduled SQL in the log service and written in); the function reaches the data source through the cloud platform's internal service-to-service authorization (such as Volcano VeFaaS ↔ VMP), so no access credentials need to be configured.

## Security conventions

- This repository **contains no real credentials and accepts none** (API Keys, AK/SK, domain names, instance IDs). At runtime the solution itself does not depend on any credential configuration either: the user's credential stops at the gateway's authentication layer, and the function reaches the data source through the platform's internal service-to-service authorization.
- `panel/config.js` (the user-private config) is ignored in `.gitignore`; please do not force-commit it.
- Before committing, running a tool such as `gitleaks` for a self-check is recommended.

## Acknowledgements to contributors

Thanks to the following community contributors (in the order their PRs were merged):

- **zhangquanhui_k** — Credit limit reminders and the monthly-consumption pacing progress bar (daily / weekly / monthly limit configuration, comparison of cumulative progress against the daily-average apportionment, PR #1)
- **leewang** — redesign of the "This month's Credit burn rate" progress bar (full = monthly limit + even-pace baseline + month-end usage extrapolation, PR #3)
- **喵小决 (Miao Xiaojue)** — the opencode usage-tracking plugin (the `/usage` command, the `bru_usage` tool, the TUI sidebar and limit announcements, PR #2)
- **ozvale (Wu Zhiwen)** — the available-models sidebar rework and display enhancements (a collapsible, left-docked two-column list + tri-state column-header sorting, PR #7; model name display, coefficient effective dates, local fuzzy search in the column header, whole-row hover details, uniform names in the main area, and no position shift on expand/collapse, PR #9)

## Contributing

Ecosystem partners are welcome to improve it together: more personal operations endpoints, panel experience improvements, and adaptation to other gateways / function platforms. Please discuss ideas via Issues and submit code via PRs.

## License

[Apache-2.0](LICENSE)
