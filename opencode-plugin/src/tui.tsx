/**
 * opencode-bru-usage · TUI 插件入口
 * 在会话侧栏渲染蓝区火山网关（BlueRegionUsage）token 用量 KPI：
 *   蓝区火山 token 用量
 *   24.7M tokens
 *   请求 173 · 缓存 96.5%
 *
 *   日  48.98 / 150   ████████████  33%
 *   周  55.30 / 500   █░░░░░░░░░░░  11%
 *   月 120.44 / 1000  █░░░░░░░░░░░  12%
 *
 *   · glm-5.3           99%
 *
 *   14:32 更新
 * 数据每 10 分钟自动刷新；未配置 / 加载中 / 失败均有独立展示态。
 */
import { createSignal, onCleanup } from "solid-js"
import type { TuiPlugin } from "@opencode-ai/plugin/tui"
import {
  resolveConfig,
  fetchKpiBundle,
  abbrev,
  creditText,
  hitRate,
  bar,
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


function trimMessage(msg: string, max = 48): string {
  const oneLine = String(msg || "").split("\n")[0]
  return oneLine.length > max ? oneLine.slice(0, max - 1) + "…" : oneLine
}

function timeOfDay(ms: number): string {
  const d = new Date(ms)
  const p = (x: number) => (x < 10 ? "0" : "") + x
  return p(d.getHours()) + ":" + p(d.getMinutes())
}

/** 刷新间隔（分钟）：options.refreshMinutes，最小 1，默认 10 */
function refreshMinutesOf(options?: Record<string, unknown>): number {
  const v = Number((options as any)?.refreshMinutes)
  return Number.isFinite(v) && v >= 1 ? v : 10
}

function BruUsageWidget(props: { api: any; options?: Record<string, unknown> }) {
  const theme = () => props.api.theme.current
  const [state, setState] = createSignal<WidgetState>({ status: "loading" })

  async function refresh() {
    // 每次刷新重新解析配置：bru_usage login / 手动改配置后，侧栏可在下一轮自愈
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
    if (pct >= 100) return theme().error
    if (pct >= 80) return theme().warning
    return theme().success
  }

  return (
    <box flexDirection="column" gap={1} flexShrink={0}>
      <text fg={theme().text}>蓝区火山 token 用量</text>
      {(() => {
        const s = state()
        if (s.status === "unconfigured") {
          return (
            <box flexDirection="column">
              <text fg={theme().textMuted}>未配置：{s.missing.join("、")}</text>
              <text fg={theme().textMuted}>设 BRU_API_KEY，或项目 opencode.json 配网关 provider</text>
            </box>
          )
        }
        if (s.status === "loading") {
          return <text fg={theme().textMuted}>加载中…</text>
        }
        if (s.status === "error") {
          return <text fg={theme().error}>查询失败：{trimMessage(s.message)}</text>
        }
        const k = s.snap
        const limitKeys = { today: "daily", week: "weekly", month: "monthly" } as const
        const labels = { today: "日", week: "周", month: "月" } as const
        const creditRows = (["today", "week", "month"] as const).map((w) => {
          const limit = s.limits[limitKeys[w]]
          const credit = s.credits[w]
          const label = labels[w]
          if (credit === null || !Number.isFinite(credit)) {
            return { fg: theme().textMuted, left: label + "      --", right: "" }
          }
          if (limit === null) {
            return { fg: theme().text, left: label + " " + creditText(credit).padStart(6), right: "--" }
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
              <text fg={theme().text}>{abbrev(k.summary.total_tokens)} tokens</text>
              <text fg={theme().textMuted}>
                请求 {k.summary.request_count} · 缓存 {hitRate(k.summary.cache_hit_rate)}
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
                      <text fg={theme().text}>{"· " + name}</text>
                      <text fg={theme().textMuted}>{share}</text>
                    </box>
                  )
                })}
              </box>
            ) : null}
            <text fg={theme().textMuted}>{timeOfDay(k.fetchedAt)} 更新</text>
          </box>
        )
      })()}
    </box>
  )
}

const BruUsageTui: TuiPlugin = async (api, options) => {
  api.slots.register({
    order: 150,
    slots: {
      sidebar_content(_props: any, _ctx: any) {
        return <BruUsageWidget api={api} options={options} />
      },
    },
  })
}

export default { id: "opencode-bru-usage", tui: BruUsageTui }
