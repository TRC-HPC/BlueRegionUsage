/**
 * opencode-bru-usage · server 插件入口
 * - bru_usage 自定义工具：agent 可在会话中查询个人用量 KPI
 * - config hook：注入 /usage 命令（subtask，不污染主上下文）
 * - session.idle：限额检查，超限弹 TUI toast（节流）
 */
import type { Plugin, Hooks, Config } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  resolveConfig,
  fetchKpis,
  fetchCreditWindows,
  USAGE_WINDOWS,
  creditText,
  bar,
  maskKey,
  writeUserBruConfig,
  bruUserConfigPath,
  type UsageWindow,
} from "./shared.js"

const WINDOWS: UsageWindow[] = ["today", "week", "month"]

const LIMIT_KEYS: Record<UsageWindow, "dailyCreditLimit" | "weeklyCreditLimit" | "monthlyCreditLimit"> = {
  today: "dailyCreditLimit",
  week: "weeklyCreditLimit",
  month: "monthlyCreditLimit",
}

/** /usage 命令模板（config hook 注入；$ARGUMENTS 为窗口参数） */
const USAGE_COMMAND_TEMPLATE = [
  "调用 bru_usage 工具查询 BlueRegionUsage 个人 API 用量（window 参数使用：$ARGUMENTS，为空则 today）。",
  "然后用简洁的 markdown 呈现返回的 KPI，要求：",
  "- 标题注明统计窗口（今日 / 本周 / 本月）；",
  "- KPI 列表：总 Tokens（输入 / 缓存命中 / 输出拆分）、请求数、缓存命中率；",
  "- 模型用量 Top3（Tokens 与占比）；",
  "- Credit 估算与限额：有限额时用文本进度条（如 " + bar(42) + "）展示已用百分比，超限明显标注；",
  "- 数据必须严格来自工具返回，禁止编造；字段缺失时显示 --。",
  "工具报错时原样转述错误信息（含 code），并提示可能的配置问题（BRU_BASE_URL / BRU_API_KEY）。",
].join("\n")

/** toast 节流：同级别告警 30 分钟内不重复 */
const TOAST_THROTTLE_MS = 30 * 60 * 1000
let lastToastAt = 0
let lastToastLevel = ""

async function showToast(client: any, title: string, message: string, variant: "info" | "success" | "warning" | "error") {
  try {
    await client.tui.showToast({ body: { title, message, variant } })
  } catch {
    /* TUI 未连接（web/无 TUI）时静默 */
  }
}

/** 限额检查：今日/本周/本月 credit 任一超过阈值（80% 预警 / 100% 超限）时 toast 告警 */
async function quotaAlert(client: any, options: Record<string, unknown> | undefined) {
  const { ok, config } = resolveConfig(options)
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
    const label = worst.w === "today" ? "今日" : worst.w === "week" ? "本周" : "本月"
    const now = Date.now()
    const over = pct >= 100
    const level = over ? "over" : "near"
    if (now - lastToastAt < TOAST_THROTTLE_MS && lastToastLevel === level) return
    lastToastAt = now
    lastToastLevel = level
    await showToast(
      client,
      over ? "蓝区火山用量告警" : "蓝区火山用量提醒",
      over
        ? `${label} Credit ${creditText(worst.credit)} 已超${label}限额 ${creditText(worst.limit)}（${pct.toFixed(0)}%）`
        : `${label} Credit ${creditText(worst.credit)} / ${label}限额 ${creditText(worst.limit)}（${pct.toFixed(0)}%）`,
      over ? "error" : "warning",
    )
  } catch {
    /* 告警失败静默，不影响 opencode */
  }
}

/** KPI 快照 → 工具输出（精简 JSON，便于 agent 格式化） */
function snapshotToOutput(snap: any): string {
  const limit = snap.creditLimit
  const creditBlock =
    snap.credit === null
      ? { credit: null, note: "模型目录未提供 Credit 系数" }
      : limit === null
        ? { credit: Number(snap.credit.toFixed(4)) }
        : {
            credit: Number(snap.credit.toFixed(4)),
            limit,
            usedPct: Number(((snap.credit / limit) * 100).toFixed(1)),
            over: snap.credit > limit,
          }
  return JSON.stringify(
    {
      window: snap.window,
      windowLabel: snap.window === "today" ? "今日" : snap.window === "week" ? "本周" : "本月",
      consumer: snap.consumer || undefined,
      kpi: {
        totalTokens: snap.summary.total_tokens,
        inputTokens: snap.summary.req_tokens,
        cachedTokens: snap.summary.cached_tokens,
        outputTokens: snap.summary.rsp_tokens,
        requestCount: snap.summary.request_count,
        cacheHitRate: snap.summary.cache_hit_rate,
      },
      comparePreviousPeriod: snap.compare
        ? {
            totalTokens: snap.compare.total_tokens,
            requestCount: snap.compare.request_count,
          }
        : null,
      topModels: snap.models.slice(0, 3).map((m: any) => ({
        model: m.model,
        totalTokens: m.totalTokens,
        sharePct: m.share === null ? null : Number((m.share * 100).toFixed(1)),
      })),
      credit: creditBlock,
      hint: "单位：Tokens。cacheHitRate 为 0-1 比例。credit = Σ(每日模型总 Tokens × 当日生效系数) ÷ 1e6（估算）。",
    },
    null,
    2,
  )
}

export const BruUsageServer: Plugin = async ({ client }, options) => {
  const hooks: Hooks = {}

  // /usage 命令：config hook 运行时注入（用户未自定义时）
  hooks.config = async (config: Config) => {
    try {
      if (config.command?.usage) return
      config.command = {
        ...(config.command || {}),
        usage: {
          template: USAGE_COMMAND_TEMPLATE,
          description: "BlueRegionUsage 用量 KPI（today/week/month）",
          subtask: true,
        },
      }
    } catch {
      /* 注入失败不影响启动；fallback：command/usage.md 手动安装 */
    }
  }

  // bru_usage 工具（定义对象与 @opencode-ai/plugin 的 tool() 产物同构，省去运行时依赖）
  hooks.tool = {
    bru_usage: {
      description:
        "查询蓝区（BlueRegionUsage）个人 LLM API 用量 KPI（总 Tokens、输入/缓存命中/输出拆分、请求数、缓存命中率、模型 Top、Credit 估算与限额进度条）。" +
        "多人共用一份 opencode 配置时，每人用自己的 API Key：action=login 保存到 ~/.config/bru-usage/config.json（个人优先于共享配置）。",
      args: {
        action: z
          .enum(["query", "login"])
          .optional()
          .describe("query=查询用量（默认）；login=保存个人 API Key / 限额到本用户配置文件"),
        window: z
          .enum(["today", "week", "month"])
          .optional()
          .describe("query：统计窗口，默认 today"),
        apiKey: z.string().optional().describe("login：个人 API Key（必填）"),
        dailyCreditLimit: z.number().optional().describe("login：日 Credit 限额（可选）"),
        weeklyCreditLimit: z.number().optional().describe("login：周 Credit 限额（可选）"),
        monthlyCreditLimit: z.number().optional().describe("login：月 Credit 限额（可选）"),
      },
      async execute(args: {
        action?: "query" | "login"
        window?: UsageWindow
        apiKey?: string
        dailyCreditLimit?: number
        weeklyCreditLimit?: number
        monthlyCreditLimit?: number
      }) {
        if (args.action === "login") {
          const key = String(args.apiKey || "").trim()
          if (!key) {
            return "缺少 apiKey。用法：bru_usage {\"action\":\"login\",\"apiKey\":\"你的Key\",\"dailyCreditLimit\":100}（限额可选）"
          }
          let savedPath: string
          try {
            savedPath = writeUserBruConfig({
              apiKey: key,
              dailyCreditLimit: args.dailyCreditLimit,
              weeklyCreditLimit: args.weeklyCreditLimit,
              monthlyCreditLimit: args.monthlyCreditLimit,
            })
          } catch (e: any) {
            return "保存失败：" + (e?.message || e)
          }
          const { ok, config, missing } = resolveConfig(options)
          const limits = [
            args.dailyCreditLimit !== undefined && `日限额 ${args.dailyCreditLimit}`,
            args.weeklyCreditLimit !== undefined && `周限额 ${args.weeklyCreditLimit}`,
            args.monthlyCreditLimit !== undefined && `月限额 ${args.monthlyCreditLimit}`,
          ].filter(Boolean)
          return (
            `已保存个人配置到 ${savedPath}（apiKey ${maskKey(key)}${limits.length ? "，" + limits.join("、") : ""}）\n` +
            (ok
              ? `配置就绪：baseUrl ${config.baseUrl}`
              : `还缺 ${missing.join("、")}（baseUrl 走团队共享配置或环境变量 BRU_BASE_URL），配好后即可查询`)
          )
        }
        const { ok, config, missing } = resolveConfig(options)
        if (!ok) {
          return `蓝区火山用量未配置：缺少 ${missing.join("、")}。\n` +
            `推荐：在项目的 opencode.json 里配置蓝区火山网关同源的 provider（含 options.apiKey），插件会自动识别为用量身份。\n` +
            `也可以：export BRU_API_KEY="你的Key" 后启动 opencode，或让 agent 执行 bru_usage {"action":"login","apiKey":"你的Key"}。\n` +
            `baseUrl 已内置火山网关默认值（options / 环境变量 BRU_BASE_URL 仅用于覆盖，如 mock 联调）。`
        }
        const window: UsageWindow = WINDOWS.includes(args.window as UsageWindow)
          ? (args.window as UsageWindow)
          : "today"
        try {
          const snap = await fetchKpis(config, window)
          return snapshotToOutput(snap)
        } catch (e: any) {
          return (
            `查询失败（${e?.code || "error"}）：${e?.message || e}\n` +
            `可让 agent 执行 bru_usage {"action":"login","apiKey":"你的Key"} 更新个人 Key 后重试。`
          )
        }
      },
    },
  }

  // session.idle → 限额 toast（节流 + 静默失败）
  hooks.event = async ({ event }) => {
    if (event.type !== "session.idle") return
    await quotaAlert(client, options)
  }

  return hooks
}

export default { id: "opencode-bru-usage", server: BruUsageServer }
