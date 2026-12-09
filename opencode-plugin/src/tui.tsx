/**
 * opencode-bru-usage · TUI plugin entry (OpenCode V2 CLI plugin API)
 * Renders the BlueRegion Volcano gateway (BlueRegionUsage) token usage KPIs in the session sidebar:
 *   BlueRegion Volcano token usage
 *   24.7M tokens
 *   Requests 173 · Cache 96.5%
 *
 *   D   48.98 / 150   ████████████  33%
 *   W   55.30 / 500   █░░░░░░░░░░░  11%
 *   M  120.44 / 1000  █░░░░░░░░░░░  12%
 *
 *   · glm-5.3           99%
 *
 *   Updated 14:32
 * Data refreshes automatically every 10 minutes; not configured / loading / failed each have their own display state.
 * It also listens to session.idle: when the daily/weekly/monthly limit reaches 80%/100%, a toast warning pops up (V2 server plugins have no toast API, so it moved to the TUI side).
 */
import { createSignal, onCleanup } from "solid-js"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import {
  resolveConfig,
  fetchCreditWindows,
  fetchKpiBundle,
  abbrev,
  creditText,
  hitRate,
  bar,
  USAGE_WINDOWS,
  type KpiSnapshot,
  type UsageWindow,
} from "./shared.js"

type WidgetState =
  | { status: "unconfigured"; missing: string[] }
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ok"
      snap: KpiSnapshot
      credits: Record<UsageWindow, number | null>
      limits: Record<"daily" | "weekly" | "monthly", number | null>
    }

const LIMIT_KEYS: Record<UsageWindow, "dailyCreditLimit" | "weeklyCreditLimit" | "monthlyCreditLimit"> = {
  today: "dailyCreditLimit",
  week: "weeklyCreditLimit",
  month: "monthlyCreditLimit",
}

function trimMessage(msg: string, max = 48): string {
  const oneLine = String(msg || "").split("\n")[0]
  return oneLine.length > max ? oneLine.slice(0, max - 1) + "…" : oneLine
}

function timeOfDay(ms: number): string {
  const d = new Date(ms)
  const p = (x: number) => (x < 10 ? "0" : "") + x
  return p(d.getHours()) + ":" + p(d.getMinutes())
}

/** Refresh interval (minutes): options.refreshMinutes, minimum 1, default 10 */
function refreshMinutesOf(options?: Record<string, unknown>): number {
  const v = Number((options as any)?.refreshMinutes)
  return Number.isFinite(v) && v >= 1 ? v : 10
}

function BruUsageWidget(props: { options?: Record<string, unknown> }) {
  const context = usePlugin()
  const theme = () => context.theme
  const [state, setState] = createSignal<WidgetState>({ status: "loading" })

  async function refresh() {
    // re-resolve the config on every refresh: after bru_usage login / a manual config edit, the sidebar can heal itself on the next round
    const resolved = resolveConfig(props.options)
    if (!resolved.ok) {
      setState({ status: "unconfigured", missing: resolved.missing })
      return
    }
    try {
      const { snap, credits } = await fetchKpiBundle(resolved.config)
      setState({
        status: "ok",
        snap,
        credits,
        limits: {
          daily: resolved.config.dailyCreditLimit,
          weekly: resolved.config.weeklyCreditLimit,
          monthly: resolved.config.monthlyCreditLimit,
        },
      })
    } catch (e: any) {
      setState({ status: "error", message: e?.message || String(e) })
    }
  }

  refresh()
  const timer = setInterval(refresh, refreshMinutesOf(props.options) * 60_000)
  onCleanup(() => clearInterval(timer))

  const snap = () => {
    const s = state()
    return s.status === "ok" ? s.snap : null
  }
  const colorFor = (pct: number) => {
    if (pct >= 100) return theme().text.feedback.error.base
    if (pct >= 80) return theme().text.feedback.warning.base
    return theme().text.feedback.success.base
  }

  return (
    <box flexDirection="column" gap={1} flexShrink={0}>
      <text fg={theme().text.base}>BlueRegion Volcano token usage</text>
      {(() => {
        const s = state()
        if (s.status === "unconfigured") {
          return (
            <box flexDirection="column">
              <text fg={theme().text.muted}>Not configured: {s.missing.join(", ")}</text>
              <text fg={theme().text.muted}>Set BRU_API_KEY, or configure the gateway provider in the project's opencode.json</text>
            </box>
          )
        }
        if (s.status === "loading") {
          return <text fg={theme().text.muted}>Loading…</text>
        }
        if (s.status === "error") {
          return <text fg={theme().text.feedback.error.base}>Query failed: {trimMessage(s.message)}</text>
        }
        const k = s.snap
        const creditLimitKeys = { today: "daily", week: "weekly", month: "monthly" } as const
        const labels = { today: "D ", week: "W ", month: "M " } as const
        const creditRows = (["today", "week", "month"] as const).map((w) => {
          const limit = s.limits[creditLimitKeys[w]]
          const credit = s.credits[w]
          const label = labels[w]
          if (credit === null || !Number.isFinite(credit)) {
            return { fg: theme().text.muted, left: label + "      --", right: "" }
          }
          if (limit === null) {
            return { fg: theme().text.base, left: label + " " + creditText(credit).padStart(6), right: "--" }
          }
          const p = (credit / limit) * 100
          return {
            fg: colorFor(p),
            left: label + " " + creditText(credit).padStart(6) + " / " + limit,
            right: bar(p, 12) + " " + (p.toFixed(0) + "%").padStart(4),
          }
        })
        const top = k.models.slice(0, 2)
        return (
          <box flexDirection="column" gap={1}>
            <box flexDirection="column">
              <text fg={theme().text.base}>{abbrev(k.summary.total_tokens)} tokens</text>
              <text fg={theme().text.muted}>
                Requests {k.summary.request_count} · Cache {hitRate(k.summary.cache_hit_rate)}
              </text>
            </box>
            <box flexDirection="column">
              {creditRows.map((r) => (
                <box flexDirection="row" justifyContent="space-between">
                  <text fg={r.fg}>{r.left}</text>
                  {r.right ? <text fg={r.fg}>{r.right}</text> : null}
                </box>
              ))}
            </box>
            {top.length ? (
              <box flexDirection="column">
                {top.map((m) => {
                  const name = m.model.length > 14 ? m.model.slice(0, 13) + "…" : m.model
                  const share = m.share === null ? "--" : (m.share * 100).toFixed(0) + "%"
                  return (
                    <box flexDirection="row" justifyContent="space-between">
                      <text fg={theme().text.base}>{"· " + name}</text>
                      <text fg={theme().text.muted}>{share}</text>
                    </box>
                  )
                })}
              </box>
            ) : null}
            <text fg={theme().text.muted}>Updated {timeOfDay(k.fetchedAt)}</text>
          </box>
        )
      })()}
    </box>
  )
}

/** toast throttling: warnings of the same level are not repeated within 30 minutes */
const TOAST_THROTTLE_MS = 30 * 60 * 1000
let lastToastAt = 0
let lastToastLevel = ""

/** Limit check: when any of today/this week/this month credit exceeds the threshold (80% warning / 100% exceeded), show a toast warning */
async function quotaAlert(context: Plugin.Context) {
  const { ok, config } = resolveConfig(context.options as Record<string, unknown>)
  if (!ok) return
  try {
    const credits = await fetchCreditWindows(config)
    const stats = USAGE_WINDOWS.map((w) => {
      const limit = config[LIMIT_KEYS[w]]
      const credit = credits[w]
      return { w, credit, limit, pct: credit !== null && limit ? (credit / limit) * 100 : null }
    })
    const active = stats.filter((s) => s.pct !== null)
    if (!active.length) return
    const worst = active.reduce((a, b) => ((b.pct as number) > (a.pct as number) ? b : a))
    const pct = worst.pct as number
    if (pct < 80) return
    const label = worst.w === "today" ? "Today's" : worst.w === "week" ? "This week's" : "This month's"
    const limitName = worst.w === "today" ? "daily" : worst.w === "week" ? "weekly" : "monthly"
    const now = Date.now()
    const over = pct >= 100
    const level = over ? "over" : "near"
    if (now - lastToastAt < TOAST_THROTTLE_MS && lastToastLevel === level) return
    lastToastAt = now
    lastToastLevel = level
    context.ui.toast.show({
      title: over ? "BlueRegion Volcano usage alert" : "BlueRegion Volcano usage reminder",
      message: over
        ? `${label} Credit ${creditText(worst.credit)} has exceeded the ${limitName} limit ${creditText(worst.limit)} (${pct.toFixed(0)}%)`
        : `${label} Credit ${creditText(worst.credit)} / ${limitName} limit ${creditText(worst.limit)} (${pct.toFixed(0)}%)`,
      variant: over ? "error" : "warning",
    })
  } catch {
    /* alert failures are silent and do not affect opencode */
  }
}

export default Plugin.define({
  id: "opencode-bru-usage",
  setup(context) {
    // sidebar KPI card
    const unregister = context.ui.slot({
      append: "sidebar.content",
      render: () => <BruUsageWidget options={context.options} />,
    })
    // session.idle → limit toast (throttled + silent on failure)
    const offIdle = context.data.on("session.idle", () => {
      void quotaAlert(context)
    })
    return () => {
      offIdle()
      unregister()
    }
  },
})
