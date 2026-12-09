# opencode-bru-usage

An [opencode](https://opencode.ai) plugin for [BlueRegionUsage](../): it permanently shows your personal LLM API usage KPIs on the **BlueRegion Volcano gateway** in the TUI session sidebar, and ships with a built-in command, tool and limit warnings.

> The gateway baseUrl is built in (the usage ops API is deployed only on the BlueRegion Volcano gateway), so usually **you only need to care about where your personal Key comes from**;
> options / environment variables can still override the baseUrl (for scenarios such as mock integration).

## Table of contents

- [Features](#features)
- [Installation](#installation)
- [Configuration](#configuration)
  - [baseUrl and limits (shared by the team)](#1-baseurl-and-limits-shared-by-the-team)
  - [Personal API Key (per-user personalization)](#2-personal-api-key-per-user-personalization)
  - [Configuration priority](#3-configuration-priority)
  - [Typical scenarios](#4-typical-scenarios)
- [Usage](#usage)
- [Credit billing notes](#credit-billing-notes)
- [Local development](#local-development)
- [FAQ](#faq)

## Features

Sidebar KPI card (auto-refreshed every 10 minutes):

```
BlueRegion Volcano token usage

31.9M tokens
Requests 231 · Cache 96.2%

D   49.39 / 150     ████░░░░░░░░  33%
W  122.53 / 500     ███░░░░░░░░░  25%
M  156.00 / 1000    ██░░░░░░░░░░  16%

· glm-5.3            80%
· glm-5.3-flash      20%

Updated 15:01
```

- **Sidebar KPI card**: total Tokens, request count / cache hit rate, Credit limit progress bars for the three tiers daily/weekly/monthly (<80% green / ≥80% yellow / ≥100% red), and the top 2 models by usage
- **`/usage` command**: outputs a full usage report (input/cache-hit/output split, top models, period-over-period)
- **`bru_usage` tool**: the agent can query any window (`today` / `week` / `month`), or run `login` to save the personal config
- **Limit reminder toast**: when the session is idle it checks the daily/weekly/monthly limits, showing a warning at 80% and an error at 100% (30-minute throttle for the same level)

## Installation

This plugin maintains **two version lines**; pick by your opencode version:

| opencode version | Plugin version | Installation notes |
|---|---|---|
| **v2.x (current)** | `1.x` (npm `latest`, the repository's main branch) | "V2 installation" below |
| v1.x (≥ 1.17, the old `plugin` / `tui.json` mechanism) | `0.1.0` (npm dist-tag `legacy`, source pinned at git tag `opencode-plugin-v1`) | "V1 installation" below |

The plugin APIs of the two generations are incompatible: **V2 users must not pin `@legacy`, and V1 users must not install the bare package name** (`latest` is already the V2 version).

### V2 installation (opencode ≥ 2.x)

**Option 1: npm** — in the global `~/.config/opencode/opencode.json(c)` or the project's `opencode.json`:

```json
{ "plugins": ["opencode-bru-usage"] }
```

You can also run `opencode plugin add opencode-bru-usage` (it writes into the global config automatically).

**Option 2: local path** (development repository, main branch):

```json
{ "plugins": ["/path/to/BlueRegionUsage/opencode-plugin"] }
```

> For a local directory V2 only probes the `server.ts` / `tui.ts` entry shims at the **package root** (it does not read the `exports` map); these two files ship with the repository; the server and TUI capabilities are registered together by a single `plugins` entry, with no need for per-file configuration.

**Verify**: `opencode api get /api/plugin` shows `opencode-bru-usage` with `status: active` (`features.tui: true`); the "BlueRegion Volcano token usage" card appears in the TUI sidebar; `/usage` works in a conversation.

**Uninstall**: delete the `plugins` entry from the config.

### V1 installation (opencode ≥ 1.17 and ≤ 1.18)

Prerequisite: opencode ≥ 1.17 (requires TUI plugin `sidebar_content` slot support).

**Option 1: npm** (be sure to pin the `legacy` version line):

```bash
opencode plugin opencode-bru-usage@legacy   # i.e. 0.1.0 (equivalent to @0.1.0); without @legacy you would get the V2 version, which cannot be loaded
```

**Option 2: local path** (check out the V1 tag, then install the original way):

```bash
git -C /path/to/BlueRegionUsage checkout opencode-plugin-v1   # or git clone -b opencode-plugin-v1 <this repository's URL>
cd opencode-plugin
npm install          # install the build dependencies (the prepare hook builds dist/ automatically)
opencode plugin /path/to/BlueRegionUsage/opencode-plugin      # project level (writes into .opencode/)
opencode plugin -g /path/to/BlueRegionUsage/opencode-plugin   # global (writes into ~/.config/opencode/)
```

**What the installer does**: `opencode plugin` automatically detects both targets and registers each:

| Side | File written | Capability provided |
|---|---|---|
| server | the `plugin` array of `opencode.json` | the `bru_usage` tool, the `/usage` command, limit toasts |
| TUI | the `plugin` array of `tui.json` | the sidebar KPI card |

**Manual installation**: add `"opencode-bru-usage"` (npm) or the absolute directory path (local) to the `plugin` array of each of the two config files.
The `zod` dependency is installed with the package automatically; `solid-js` / `@opentui/solid` are injected by the TUI host and need no extra configuration.

**Verify**: after restarting opencode the "BlueRegion Volcano token usage" card appears in the sidebar; running `/usage` in a conversation produces a usage report.

**Uninstall**: manually delete the corresponding entry from the `plugin` array of both config files.

## Configuration

Configuration comes in two kinds: **shared by the team** (baseUrl, default limits — put in plugin options or environment variables) and **personal** (the API Key — three sources, described below).

### 1. baseUrl and limits (shared by the team)

`baseUrl` **has the BlueRegion Volcano gateway default built in** (the ops API is deployed only on that gateway; other addresses are not supported), so normally no configuration is needed; options / environment variables can still override it (e.g. for mock integration; the value must be the gateway's domain root, without a `/v1` suffix).

**plugin options** (`baseUrl` can be omitted):

V2 — a single `plugins` field, with server and TUI sharing one config:

```json
{
  "plugins": [
    {
      "package": "opencode-bru-usage",
      "options": {
        "dailyCreditLimit": 150,
        "weeklyCreditLimit": 500,
        "monthlyCreditLimit": 1000,
        "refreshMinutes": 5
      }
    }
  ]
}
```

V1 — the `plugin` arrays of `opencode.json` and `tui.json` must be configured **both** (in tuple form):

```json
{
  "plugin": [["opencode-bru-usage", { "dailyCreditLimit": 150, "weeklyCreditLimit": 500, "monthlyCreditLimit": 1000, "refreshMinutes": 5 }]]
}
```

`refreshMinutes` (needed only on the TUI side): the sidebar's auto-refresh interval in minutes, minimum 1, default 10. Lowering it scales the gateway/Prometheus query load linearly (each refresh makes 5 requests, including the heavier query of the monthly window), and since the underlying data is aggregated per minute, going below 1~2 minutes gains essentially no information; changes take effect after restarting opencode.

**Or environment variables** (recommended for teams to write into their shell config uniformly):

| Environment variable | Description |
|---|---|
| `BRU_BASE_URL` (or `BRU_GATEWAY_BASE_URL`) | Override the gateway address (optional; the Volcano gateway is built in by default) |
| `BRU_DAILY_CREDIT_LIMIT` | Daily Credit limit (optional; if unset, no daily progress bar is shown / no warning is raised) |
| `BRU_WEEKLY_CREDIT_LIMIT` | Weekly Credit limit (optional) |
| `BRU_MONTHLY_CREDIT_LIMIT` | Monthly Credit limit (optional) |

### 2. Personal API Key (per-user personalization)

There are three sources for the Key, **in descending priority**:

| Source | Applicable scenario |
|---|---|
| ① User file `~/.config/bru-usage/config.json` | A single-user account; persists the personal Key / limits (mode 0600) |
| ② Environment variable `BRU_API_KEY` | Temporary override, scripted startup |
| ③ **Auto-detection from the provider in the project's opencode.json** | Several people sharing a system account: each person's project already has their own provider key, and the plugin automatically reuses the one with the same origin as the gateway |

**Option ③ (recommended, zero extra configuration)**: the plugin reads `opencode.json(c)` / `.opencode/opencode.json(c)` up to 8 levels up from the current directory, as well as the global config, and looks in the `provider` table for an entry whose `options.baseURL` has the **same origin** as the plugin's gateway; its `options.apiKey` is the usage identity — the very same key opencode uses to call models, so attribution is naturally consistent:

```jsonc
// project opencode.json — usually you have already configured this for calling models
{
  "provider": {
    "volcano-ai-gateway": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://your-gateway-domain/v1",
        "apiKey": "your-personal-key"
      }
    }
  }
}
```

**Option ①**: edit `~/.config/bru-usage/config.json` directly:

```json
{
  "apiKey": "your-personal-key",
  "dailyCreditLimit": 150,
  "weeklyCreditLimit": 300,
  "monthlyCreditLimit": 1000
}
```

**Option ②**:

```bash
export BRU_API_KEY="your-personal-key"    # put it in ~/.bashrc or inline it at startup
```

**Let the agent do it (login action)**: just say in opencode

> Set up BlueRegion usage for me, the key is xxx, daily limit 150

The agent will call `bru_usage {"action":"login","apiKey":"...","dailyCreditLimit":150}` to write the user file (the Key is echoed masked; weekly/monthly limits can be included at the same time).
Note: the Key passes through the conversation content; if that bothers you, edit the config file by hand; **do not use login when several people share the same system account** (it writes a shared file and would affect everyone).

### 3. Configuration priority

| Field | Order (high → low) |
|---|---|
| `apiKey` | user file > environment variable > project/global opencode.json provider (auto-detected by same origin with the gateway) > plugin options |
| each limit | user file > environment variable > plugin options |
| `baseUrl` | plugin options > environment variable `BRU_BASE_URL` > built-in Volcano gateway default |

When no Key is configured the sidebar shows guidance, and `bru_usage` and `/usage` return configuration instructions; once configured no restart is needed (the sidebar auto-refreshes every 10 minutes, and the tool/command take effect immediately).

### 4. Typical scenarios

**Scenario A: a single-user machine (recommended combination)**

- Put the personal Key + limits in `~/.config/bru-usage/config.json` (the global plugin options can even be completely empty — the baseUrl is built in)
- Or configure nothing at all — as long as the project's `opencode.json` has a gateway provider, the Key is auto-detected, and the limits come from the global options

**Scenario B: several people sharing a root account (this plugin's target scenario)**

- Global plugin options: only the default limits (shared by the team, **no Key of any kind**; the baseUrl is built in and can be omitted)
- `~/.config/bru-usage/config.json`: only the team's uniform limits (no Key — it is a file shared by everyone)
- Each person: put their own Key in the gateway provider of the project's `opencode.json` (needed anyway for calling models), and the plugin detects it automatically
- Switching identity: just start opencode in the corresponding project directory; to swap the key temporarily, inline `BRU_API_KEY=xxx opencode`

> Note: under a shared system account keys cannot be kept secret from one another (everyone is root); the point of personalization is that **usage is attributed and billed to each person independently**.

## Usage

| Entry | How to use |
|---|---|
| Sidebar | Shown permanently once opencode is open, auto-refreshed every 10 minutes |
| Command | `/usage` (today), `/usage week`, `/usage month` |
| Tool | `bru_usage {"window":"week"}`; `window` defaults to `today` when omitted |
| Tool login | `bru_usage {"action":"login","apiKey":"...","dailyCreditLimit":150}` |

## Credit billing notes

The window Credit computed server-side is used first (the new basis, consistent with the panel's `sumCredit`):

```
credit = Σ over models Σ over days [ (miss × input catalog price + hit × cached catalog price + output × output catalog price) × vendor discount ]
```

- Data source: the `credit` field within the `by-model` row (metered server-side by the price list and discount in effect each day); the catalog unit price is in Credit per million Tokens
- Compatibility fallback: when an old backend has no row-level `credit`, it is estimated by **model × per-day segmented coefficients** — the coefficients come from the `credit` and `credit_history` segments of the gateway's `/v1/models` (effective from the `from` date), and the plugin looks back by `from ≤ that day`
- Models for which neither basis yields a value are not counted (the sidebar Credit shows `--`)

## Local development

```bash
npm install
npm run typecheck        # tsc --noEmit
npm run build            # Babel transpile → dist/

# Start a mock backend for integration (no real gateway needed)
cd .. && VEFAAS_OPS_MOCK=1 VEFAAS_PORT=8899 python3 functions/ops/vefaas_ops.py
BRU_BASE_URL=http://127.0.0.1:8899 BRU_API_KEY=api-key-t006localdev opencode

# Packaging check (the prepare hook builds automatically)
npm pack
```

The V1 version line builds `dist/` by transpiling file by file with Babel (`babel-preset-solid` + `preset-typescript`); the output keeps the bare imports of `solid-js` / `@opentui/solid` / `zod`, which the opencode host resolves at runtime (`@opentui/solid` and `solid-js` are injected by the TUI host, and `zod` is installed with the package); **V2 has no build** and loads the TS sources directly.

## FAQ

**The sidebar does not appear?**
V2: confirm that the configured `plugins` array contains this plugin (`opencode api get /api/plugin` should show `active` and `features.tui: true`), and that a local path points at the repository directory that contains the root entry shims. V1: confirm that the `plugin` array of `tui.json` contains this plugin and the version is pinned to `@legacy`. The two version lines must match (V2 ↔ `1.x`, V1 ↔ `0.1.0`); after changing the config, restart opencode.

**The sidebar shows "Not configured: BRU_API_KEY"?**
Pick any one of the three sources in [Personal API Key](#2-personal-api-key-per-user-personalization); the most common cause is that the project's `opencode.json` has no provider with the same origin as the gateway (the `options.baseURL` domain must match the plugin's `baseUrl`).

**The query reports 401 / unauthorized?**
The detected Key does not match the gateway: check whether the wrong provider was matched (same-origin matching is based on the baseURL domain), or whether the Key has expired.

**Credit shows `--`?**
The gateway's `/v1/models` did not return coefficients for the models in that window; or the `by-model` endpoint is unavailable (the plugin degrades by skipping it).

**The toast did not pop up?**
The corresponding limit must be configured first; the check only happens when the session is idle (`session.idle`); warnings of the same level are not repeated within 30 minutes.

## Structure

```
server.ts          V2 server entry shim (local directory probing → src/server.ts)
tui.ts             V2 TUI entry shim (local directory probing → src/tui.tsx)
src/shared.ts      config resolution (user file > env > provider detection > options), API fetching, Credit estimation, formatting (shared by both generations)
src/server.ts      V2 server plugin (Plugin.define: the bru_usage tool (query/login), the /usage command, session.idle three-tier limit toasts)
src/tui.tsx        V2 TUI plugin (Plugin.define: the sidebar KPI component, daily/weekly/monthly progress bars)
command/usage.md   fallback template for the /usage command (for manual installation when injection via the config hook fails)
build.mjs          Babel build script (builds dist/ only when publishing the V1 version line; V2 loads the TS sources directly)
```

> The V1 source (`{ id, server }` / `{ id, tui }` exports + zod schema) is pinned at git tag `opencode-plugin-v1`, independent of the main branch.

## License

Apache-2.0
