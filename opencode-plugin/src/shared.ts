/**
 * BlueRegionUsage × opencode plugin shared layer
 * Config resolution (shared options / environment variables / user-level file) / gateway fetch wrapper / Credit estimation / formatting
 * Shared by the two entries, server and tui; kept free of side effects and of any solid dependency.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export type UsageWindow = "today" | "week" | "month"

export interface BruConfig {
  baseUrl: string
  apiKey: string
  weeklyCreditLimit: number | null
  monthlyCreditLimit: number | null
  dailyCreditLimit: number | null
}

export class BruError extends Error {
  code: string
  status: number | null
  constructor(code: string, message: string, status: number | null = null) {
    super(message)
    this.code = code
    this.status = status
  }
}

const TIMEOUT_MS = 10_000

/** BlueRegion Volcano gateway (the only gateway where the usage ops API is deployed; built in as the default baseUrl; options/env can override it for mock integration) */
export const DEFAULT_GATEWAY_BASE_URL = "https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com"

function pick(...vals: unknown[]): unknown {
  for (const v of vals) {
    if (v !== undefined && v !== null && v !== "") return v
  }
  return undefined
}

function toLimit(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}

// ---- User-level config file (per-user personalization: one ~/.config/bru-usage/config.json per person) ----

/**
 * User config file path: $XDG_CONFIG_HOME/bru-usage/config.json (falling back to ~/.config/...).
 * When sharing a machine / a shared config, each person only needs to write their own copy of this file to personalize apiKey and limits.
 */
export function bruUserConfigPath(): string {
  const env = (typeof process !== "undefined" && process.env) || {}
  const base = env.XDG_CONFIG_HOME || (env.HOME ? env.HOME + "/.config" : "")
  return base ? base + "/bru-usage/config.json" : ""
}

/** Read the user config (returns an empty object if missing / corrupt, never throws) */
export function readUserBruConfig(): Record<string, unknown> {
  try {
    const p = bruUserConfigPath()
    if (!p) return {}
    const parsed = JSON.parse(readFileSync(p, "utf8"))
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

/** Merge-write the user config (undefined fields are ignored; file mode 0600), returning the written path */
export function writeUserBruConfig(patch: Record<string, unknown>): string {
  const p = bruUserConfigPath()
  if (!p) throw new BruError("no_home", "Cannot locate the user config directory (HOME / XDG_CONFIG_HOME is not set)")
  const next: Record<string, unknown> = { ...readUserBruConfig(), ...patch }
  for (const k of Object.keys(next)) {
    if (next[k] === undefined) delete next[k]
  }
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 })
  return p
}

// ---- Identify identity from the opencode config (when several people share a system account: the provider key in each person's project is their personal identity) ----

/** Lenient parsing of opencode.json / .jsonc (when JSON fails, strip comments outside of strings: // and /*) */
function parseConfigFile(p: string): any | null {
  try {
    const txt = readFileSync(p, "utf8")
    try {
      return JSON.parse(txt)
    } catch {
      /* jsonc: strip comments by hand (skipping string literals) */
      let out = ""
      let inStr = false
      let esc = false
      for (let i = 0; i < txt.length; i++) {
        const c = txt[i]
        if (inStr) {
          out += c
          if (esc) esc = false
          else if (c === "\\") esc = true
          else if (c === '"') inStr = false
          continue
        }
        if (c === '"') {
          inStr = true
          out += c
          continue
        }
        if (c === "/" && txt[i + 1] === "/") {
          while (i < txt.length && txt[i] !== "\n") i++
          out += "\n"
          continue
        }
        if (c === "/" && txt[i + 1] === "*") {
          i += 2
          while (i < txt.length && !(txt[i] === "*" && txt[i + 1] === "/")) i++
          i++
          continue
        }
        out += c
      }
      return JSON.parse(out)
    }
  } catch {
    return null
  }
}

function urlHost(u: string): string {
  try {
    return new URL(u).host
  } catch {
    return ""
  }
}

/**
 * In the project's (up to 8 levels upward) and the global opencode config, find a provider whose options.baseURL has the same origin as the gateway,
 * and return its apiKey — the identity opencode actually uses when calling models, so usage attribution is naturally consistent.
 */
export function providerIdentityFor(gatewayBase: string): { apiKey: string; provider: string } | null {
  const gw = gatewayBase.replace(/\/+$/, "")
  const gwHost = urlHost(gw)
  if (!gw || !gwHost) return null
  const env = (typeof process !== "undefined" && process.env) || {}
  const cfgHome = env.XDG_CONFIG_HOME || (env.HOME ? env.HOME + "/.config" : "")
  const candidates: string[] = []
  let dir = (typeof process !== "undefined" && process.cwd()) || ""
  for (let i = 0; i < 8 && dir; i++) {
    candidates.push(
      dir + "/opencode.json",
      dir + "/opencode.jsonc",
      dir + "/.opencode/opencode.json",
      dir + "/.opencode/opencode.jsonc",
    )
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (cfgHome) {
    candidates.push(cfgHome + "/opencode/opencode.json", cfgHome + "/opencode/opencode.jsonc")
  }
  for (const p of candidates) {
    const cfg = parseConfigFile(p)
    const providers = cfg && typeof cfg === "object" ? cfg.provider : null
    if (!providers || typeof providers !== "object") continue
    for (const [name, pv] of Object.entries<any>(providers)) {
      const baseURL = String(pv?.options?.baseURL || "").replace(/\/+$/, "")
      const apiKey = pv?.options?.apiKey
      if (!baseURL || typeof apiKey !== "string" || !apiKey) continue
      if (urlHost(baseURL) === gwHost || baseURL.startsWith(gw)) {
        return { apiKey, provider: name }
      }
    }
  }
  return null
}

/**
 * Resolve the plugin config. Priority:
 *   apiKey: user config file > environment variable > the gateway-same-origin provider key in the project/global opencode.json > plugin options
 *   limits: user config file > environment variable > plugin options
 *   baseUrl: plugin options > environment variable > built-in Volcano gateway default (the ops API is only deployed on that gateway)
 * options accepts both baseUrl / gatewayBaseUrl as key names.
 * When no Key is configured, ok=false (the caller uses it to show guidance or to skip outright).
 */
export function resolveConfig(options?: Record<string, unknown>): { ok: boolean; config: BruConfig; missing: string[] } {
  const env = (typeof process !== "undefined" && process.env) || {}
  const opts = options || {}
  const user = readUserBruConfig()
  const baseUrl = String(
    pick(opts.baseUrl, opts.gatewayBaseUrl, env.BRU_BASE_URL, env.BRU_GATEWAY_BASE_URL, DEFAULT_GATEWAY_BASE_URL) || "",
  ).replace(/\/+$/, "")
  const fromProvider = providerIdentityFor(baseUrl)
  const apiKey = String(pick(user.apiKey, env.BRU_API_KEY, fromProvider?.apiKey, opts.apiKey) || "")
  const config: BruConfig = {
    baseUrl,
    apiKey,
    dailyCreditLimit: toLimit(pick(user.dailyCreditLimit, env.BRU_DAILY_CREDIT_LIMIT, opts.dailyCreditLimit)),
    weeklyCreditLimit: toLimit(pick(user.weeklyCreditLimit, env.BRU_WEEKLY_CREDIT_LIMIT, opts.weeklyCreditLimit)),
    monthlyCreditLimit: toLimit(pick(user.monthlyCreditLimit, env.BRU_MONTHLY_CREDIT_LIMIT, opts.monthlyCreditLimit)),
  }
  const missing: string[] = []
  if (!baseUrl) missing.push("BRU_BASE_URL")
  if (!apiKey) missing.push("BRU_API_KEY")
  return { ok: missing.length === 0, config, missing }
}

/** Normalize error messages (aligned with the semantics of panel/js/api.js) */
function normalizeError(err: unknown, status: number | null): BruError {
  if (err instanceof Error && err.name === "AbortError") {
    return new BruError("timeout", "Request timed out (no response within 10 seconds)")
  }
  if (status === 401) return new BruError("unauthorized", "API Key is invalid or expired (401)")
  if (typeof status === "number") return new BruError("http", `Gateway returned an error (HTTP ${status})`, status)
  return new BruError("network", "Network failure: the address is unreachable")
}

/** GET a gateway endpoint: Bearer auth + 10s timeout + error normalization */
export async function apiGet(cfg: BruConfig, path: string, params?: Record<string, string | number>): Promise<any> {
  let url: URL
  try {
    url = new URL(cfg.baseUrl + path)
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
      }
    }
  } catch (e: any) {
    throw new BruError("bad_url", "Invalid gateway address: " + (e?.message || e))
  }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  let resp: Response
  try {
    resp = await fetch(url.toString(), {
      method: "GET",
      headers: { Authorization: "Bearer " + cfg.apiKey },
      signal: ctrl.signal,
    })
  } catch (err) {
    throw normalizeError(err, null)
  } finally {
    clearTimeout(timer)
  }
  const text = await resp.text().catch(() => "")
  let body: any = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    /* not JSON */
  }
  if (!resp.ok) {
    const err = normalizeError(null, resp.status)
    if (body?.error?.message) err.message = String(body.error.message)
    throw err
  }
  if (body === null || typeof body !== "object") {
    throw new BruError("bad_response", "The response is not valid JSON", resp.status)
  }
  return body
}

// ---- Data shapes (from functions/ops/vefaas_ops.py) ----

export interface SummaryData {
  req_tokens: number
  rsp_tokens: number
  total_tokens: number
  cached_tokens: number
  cache_hit_rate: number | null
  request_count: number
}

export interface ByModelRow {
  model: string
  req_tokens: number
  rsp_tokens: number
  cached_tokens: number
  total_tokens: number
  request_count: number
  share: number | null
  /** Window Credit computed server-side under the new basis (categorized token × catalog price × vendor discount); absent on old backends */
  credit?: number | null
  credit_breakdown?: { input: number; cached: number; output: number } | null
  /** daily[].credit = that day's Credit (null = no effective price/discount that day; field absent = old backend); this plugin still meters by the row-level credit */
  daily?: Array<{ date: string; req_tokens: number; rsp_tokens: number; total_tokens: number; credit?: number | null }>
}

export interface CreditHistoryEntry {
  from: string
  credit: number
}

export interface ModelCatalogEntry {
  id: string
  credit: number | null
  creditHistory: CreditHistoryEntry[]
}

/** Coefficient in effect on a day: the last history entry with from <= that day; with no history fall back to the current coefficient (aligned with panel creditOn) */
export function creditOn(entry: ModelCatalogEntry, dateStr: string | null): number | null {
  const hist = entry.creditHistory
  if (hist && hist.length && dateStr) {
    let v: number | null = null
    for (const e of hist) {
      if (e.from <= dateStr) v = e.credit
      else break
    }
    return v
  }
  return entry.credit
}

/** Per-model Credit estimate: segmented by day when daily exists, otherwise total × current coefficient (aligned with panel modelCreditUsage) */
export function modelCreditUsage(row: ByModelRow, catalog: Map<string, ModelCatalogEntry>): number | null {
  let sum = 0
  let has = false
  if (row.daily && row.daily.length) {
    for (const d of row.daily) {
      const entry = catalog.get(row.model)
      const c = entry ? creditOn(entry, d.date) : null
      if (c !== null) {
        has = true
        sum += ((d.total_tokens || 0) * c) / 1e6
      }
    }
    if (has) return sum
    return null
  }
  const entry = catalog.get(row.model)
  const c = entry ? creditOn(entry, null) : null
  return c !== null ? ((row.total_tokens || 0) * c) / 1e6 : null
}

export interface KpiSnapshot {
  window: UsageWindow
  consumer: string
  summary: SummaryData
  compare: SummaryData | null
  models: Array<{ model: string; totalTokens: number; share: number | null }>
  credit: number | null
  creditLimit: number | null
  fetchedAt: number
}

/** The three statistics windows (common order of today/week/month) */
export const USAGE_WINDOWS: UsageWindow[] = ["today", "week", "month"]

/**
 * Multi-window Credit overview: one model catalog + three windows of by-model fetched concurrently,
 * used for the sidebar's three-row limit progress and the idle limit warning.
 */
export async function fetchCreditWindows(cfg: BruConfig): Promise<Record<UsageWindow, number | null>> {
  const [catalog, ...byModels] = await Promise.all([
    fetchModelCatalog(cfg).catch(() => null),
    ...USAGE_WINDOWS.map((w) => apiGet(cfg, "/v1/usage/by-model", { window: w }).catch(() => null)),
  ])
  const out = { today: null, week: null, month: null } as Record<UsageWindow, number | null>
  USAGE_WINDOWS.forEach((w, i) => {
    const rows: ByModelRow[] = Array.isArray(byModels[i]?.data) ? byModels[i].data : []
    out[w] = creditFromRows(rows, catalog)
  })
  return out
}

const LIMIT_KEYS: Record<UsageWindow, "dailyCreditLimit" | "weeklyCreditLimit" | "monthlyCreditLimit"> = {
  today: "dailyCreditLimit",
  week: "weeklyCreditLimit",
  month: "monthlyCreditLimit",
}

/** /v1/models catalog: fetch and normalize the credit coefficients (an empty array when an old backend has no credit_history) */
export async function fetchModelCatalog(cfg: BruConfig): Promise<Map<string, ModelCatalogEntry>> {
  const out = new Map<string, ModelCatalogEntry>()
  const data = await apiGet(cfg, "/v1/models")
  for (const m of Array.isArray(data?.data) ? data.data : []) {
    if (!m || typeof m.id !== "string") continue
    const hist: CreditHistoryEntry[] = []
    if (Array.isArray(m.credit_history)) {
      for (const e of m.credit_history) {
        if (e && typeof e.from === "string" && typeof e.credit === "number") {
          hist.push({ from: e.from, credit: e.credit })
        }
      }
      hist.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
    }
    out.set(m.id, {
      id: m.id,
      credit: typeof m.credit === "number" ? m.credit : null,
      creditHistory: hist,
    })
  }
  return out
}

/** Assemble the KPI snapshot from summary / by-model / catalog (shared by fetchKpis and fetchKpiBundle) */
function buildSnapshot(
  window: UsageWindow,
  summaryResp: any,
  rows: ByModelRow[],
  catalog: Map<string, ModelCatalogEntry> | null,
  cfg: BruConfig,
): KpiSnapshot {
  const summary: SummaryData = summaryResp?.data ?? {
    req_tokens: 0,
    rsp_tokens: 0,
    total_tokens: 0,
    cached_tokens: 0,
    cache_hit_rate: null,
    request_count: 0,
  }
  const compareRaw = summaryResp?.compare
  const compare: SummaryData | null = compareRaw
    ? {
        req_tokens: compareRaw.req_tokens ?? 0,
        rsp_tokens: compareRaw.rsp_tokens ?? 0,
        total_tokens: (compareRaw.req_tokens ?? 0) + (compareRaw.rsp_tokens ?? 0),
        cached_tokens: compareRaw.cached_tokens ?? 0,
        cache_hit_rate: null,
        request_count: compareRaw.request_count ?? 0,
      }
    : null
  const models = rows
    .map((r) => ({ model: r.model, totalTokens: r.total_tokens || 0, share: r.share }))
    .sort((a, b) => b.totalTokens - a.totalTokens)
  let credit: number | null = null
  if (catalog) {
    let sum = 0
    let has = false
    for (const r of rows) {
      const v = modelCreditUsage(r, catalog)
      if (v !== null) {
        has = true
        sum += v
      }
    }
    credit = has ? sum : null
  }
  return {
    window,
    consumer: String(summaryResp?.consumer || ""),
    summary,
    compare,
    models,
    credit,
    creditLimit: cfg[LIMIT_KEYS[window]] ?? null,
    fetchedAt: Date.now(),
  }
}

/**
 * Fetch everything the KPIs need in one go: summary + by-model + models concurrently.
 * When models fails, degrade (credit is null); when summary fails, throw as a whole.
 */
export async function fetchKpis(cfg: BruConfig, window: UsageWindow): Promise<KpiSnapshot> {
  const [summaryResp, byModelResp, catalog] = await Promise.all([
    apiGet(cfg, "/v1/usage/summary", { window }),
    apiGet(cfg, "/v1/usage/by-model", { window }).catch(() => null),
    fetchModelCatalog(cfg).catch(() => null),
  ])
  const rows: ByModelRow[] = Array.isArray(byModelResp?.data) ? byModelResp.data : []
  return buildSnapshot(window, summaryResp, rows, catalog, cfg)
}

/** Three-window Credit summary (given each window's by-model rows and the catalog) */
function creditFromRows(rows: ByModelRow[], catalog: Map<string, ModelCatalogEntry> | null): number | null {
  // new backend: row-level credit read directly (server-side categorized metering, consistent with the panel's sumCredit)
  let direct = 0
  let hasDirect = false
  for (const r of rows) {
    if (typeof r.credit === 'number') {
      hasDirect = true
      direct += r.credit
    }
  }
  if (hasDirect) return direct
  // old backend fallback: catalog coefficient × daily segments / total (old basis, daily total_tokens × that day's coefficient / 1e6)
  if (!catalog) return null
  let sum = 0
  let has = false
  for (const r of rows) {
    const v = modelCreditUsage(r, catalog)
    if (v !== null) {
      has = true
      sum += v
    }
  }
  return has ? sum : null
}

/**
 * All data the sidebar needs for one refresh: the model catalog is fetched only once (5 requests, replacing the 7 of fetchKpis+fetchCreditWindows).
 * When summary fails, throw as a whole; when a single window's by-model fails, degrade to null.
 */
export async function fetchKpiBundle(
  cfg: BruConfig,
): Promise<{ snap: KpiSnapshot; credits: Record<UsageWindow, number | null> }> {
  const [catalog, todaySummary, byToday, byWeek, byMonth] = await Promise.all([
    fetchModelCatalog(cfg).catch(() => null),
    apiGet(cfg, "/v1/usage/summary", { window: "today" }),
    apiGet(cfg, "/v1/usage/by-model", { window: "today" }).catch(() => null),
    apiGet(cfg, "/v1/usage/by-model", { window: "week" }).catch(() => null),
    apiGet(cfg, "/v1/usage/by-model", { window: "month" }).catch(() => null),
  ])
  const rowsOf = (r: any): ByModelRow[] => (Array.isArray(r?.data) ? r.data : [])
  return {
    snap: buildSnapshot("today", todaySummary, rowsOf(byToday), catalog, cfg),
    credits: {
      today: creditFromRows(rowsOf(byToday), catalog),
      week: creditFromRows(rowsOf(byWeek), catalog),
      month: creditFromRows(rowsOf(byMonth), catalog),
    },
  }
}

// ---- Formatting (aligned with the wan style of panel/js/format.js) ----

/** Large-number abbreviation (international units): <1k thousands separators; >=1k x.xK; >=1M x.xM; >=1B x.xxB (a whole .0 is omitted) */
export function abbrev(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return "--"
  const v = Math.abs(Number(n))
  const neg = Number(n) < 0 ? "-" : ""
  if (v >= 1e9) return neg + (v / 1e9).toFixed(2).replace(/\.0$/, "") + "B"
  if (v >= 1e6) return neg + (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M"
  if (v >= 1e3) return neg + (v / 1e3).toFixed(1).replace(/\.0$/, "") + "K"
  return neg + Number(n).toLocaleString("en-US")
}

/** Credit usage: 2 decimals with thousands separators; 0 < v < 0.01 shows <0.01 */
export function creditText(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return "--"
  const n = Number(v)
  if (n > 0 && n < 0.01) return "<0.01"
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** Hit rate: 0-1 ratio → percentage with 1 decimal */
export function hitRate(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(Number(ratio))) return "--"
  return (Number(ratio) * 100).toFixed(1) + "%"
}

/** Text progress bar: █░, pct is 0-100 */
export function bar(pct: number, width = 10): string {
  const p = Math.max(0, Math.min(100, pct))
  const filled = Math.round((p / 100) * width)
  return "█".repeat(filled) + "░".repeat(width - filled)
}

/** API Key masking */
export function maskKey(key: string): string {
  if (!key) return ""
  if (key.length <= 6) return key.charAt(0) + "••••"
  if (key.length <= 13) return key.slice(0, 4) + "••••" + key.slice(-2)
  return key.slice(0, 11) + "••••" + key.slice(-2)
}
