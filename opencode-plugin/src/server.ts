/**
 * opencode-bru-usage · server plugin entry (OpenCode V2 plugin API)
 * - bru_usage custom tool: the agent can query personal usage KPIs during a session
 * - /usage command: injected via ctx.command.transform ($ARGUMENTS is replaced by prompt.text)
 * - limit toasts moved to the TUI entry (V2 server plugins have no toast API; the session.idle event is listened to on the TUI side)
 */
import { Plugin } from "@opencode/plugin"
import {
  resolveConfig,
  fetchKpis,
  creditText,
  bar,
  maskKey,
  writeUserBruConfig,
  type UsageWindow,
} from "./shared.js"

const WINDOWS: UsageWindow[] = ["today", "week", "month"]

/** /usage command template (at execute time $ARGUMENTS is replaced by the user's arguments) */
const USAGE_COMMAND_TEMPLATE = [
  "Call the bru_usage tool to query the BlueRegionUsage personal API usage (the window parameter uses: $ARGUMENTS; if empty, use today).",
  "Then present the returned KPIs in concise markdown, with these requirements:",
  "- State the statistics window in the title (today / this week / this month);",
  "- KPI list: total Tokens (split into input / cache hit / output), request count, cache hit rate;",
  "- Top 3 models by usage (Tokens and share);",
  "- Credit estimate and limit: when a limit exists, show the used percentage with a text progress bar (e.g. " + bar(42) + "), and mark an exceeded limit prominently;",
  "- Data must strictly come from the tool's return; fabrication is forbidden; when a field is missing, show --.",
  "If the tool reports an error, relay the error message verbatim (including the code), and point out possible configuration problems (BRU_BASE_URL / BRU_API_KEY).",
].join("\n")

/** bru_usage input (JSON Schema; V2 tool schemas use JSON Schema directly) */
const BRU_USAGE_INPUT = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["query", "login"],
      description: "query = query usage (default); login = save the personal API Key / limits to this user's config file",
    },
    window: { type: "string", enum: ["today", "week", "month"], description: "query: statistics window, default today" },
    apiKey: { type: "string", description: "login: personal API Key (required)" },
    dailyCreditLimit: { type: "number", description: "login: daily Credit limit (optional)" },
    weeklyCreditLimit: { type: "number", description: "login: weekly Credit limit (optional)" },
    monthlyCreditLimit: { type: "number", description: "login: monthly Credit limit (optional)" },
  },
  additionalProperties: false,
}

interface BruUsageArgs {
  action?: "query" | "login"
  window?: UsageWindow
  apiKey?: string
  dailyCreditLimit?: number
  weeklyCreditLimit?: number
  monthlyCreditLimit?: number
}

/** KPI snapshot → tool output (compact JSON, easy for the agent to format) */
function snapshotToOutput(snap: any): string {
  const limit = snap.creditLimit
  const creditBlock =
    snap.credit === null
      ? { credit: null, note: "The model catalog provides no Credit coefficient" }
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
      windowLabel: snap.window === "today" ? "Today" : snap.window === "week" ? "This week" : "This month",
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
      hint: "Unit: Tokens. cacheHitRate is a 0-1 ratio. credit = Σ(daily model total Tokens × that day's effective coefficient) ÷ 1e6 (estimate).",
    },
    null,
    2,
  )
}

export default Plugin.define({
  id: "opencode-bru-usage",
  async setup(ctx) {
    const options = ctx.options as Record<string, unknown> | undefined

    // /usage command: injected at runtime (prompt.text is the $ARGUMENTS user argument)
    await ctx.command.transform((editor) => {
      editor.add({
        name: "usage",
        description: "BlueRegionUsage usage KPIs (today/week/month)",
        execute: async ({ sessionID, prompt, delivery }) => {
          const text = USAGE_COMMAND_TEMPLATE.replace("$ARGUMENTS", prompt.text || "")
          await ctx.session.prompt({ sessionID, text, delivery })
        },
      })
    })

    // bru_usage tool: query = query usage / login = save personal config
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "bru_usage",
        description:
          "Query the BlueRegion (BlueRegionUsage) personal LLM API usage KPIs (total Tokens, input/cache-hit/output split, request count, cache hit rate, top models, Credit estimate and limit progress bar)." +
          "When several people share one opencode config, each uses their own API Key: action=login saves it to ~/.config/bru-usage/config.json (personal takes priority over the shared config).",
        input: BRU_USAGE_INPUT,
        async execute(raw) {
          const args = (raw ?? {}) as BruUsageArgs
          if (args.action === "login") {
            const key = String(args.apiKey || "").trim()
            if (!key) {
              return {
                content:
                  'Missing apiKey. Usage: bru_usage {"action":"login","apiKey":"your-key","dailyCreditLimit":100} (limits are optional)',
              }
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
              return { content: "Save failed: " + (e?.message || e) }
            }
            const { ok, config, missing } = resolveConfig(options)
            const limits = [
              args.dailyCreditLimit !== undefined && `daily limit ${args.dailyCreditLimit}`,
              args.weeklyCreditLimit !== undefined && `weekly limit ${args.weeklyCreditLimit}`,
              args.monthlyCreditLimit !== undefined && `monthly limit ${args.monthlyCreditLimit}`,
            ].filter(Boolean)
            return {
              content:
                `Saved personal config to ${savedPath} (apiKey ${maskKey(key)}${limits.length ? ", " + limits.join(", ") : ""})\n` +
                (ok
                  ? `Config ready: baseUrl ${config.baseUrl}`
                  : `Still missing ${missing.join(", ")} (baseUrl comes from the team's shared config or the BRU_BASE_URL environment variable); once set up you can query`),
            }
          }
          const { ok, config, missing } = resolveConfig(options)
          if (!ok) {
            return {
              content:
                `BlueRegion Volcano usage is not configured: missing ${missing.join(", ")}.\n` +
                `Recommended: in the project's opencode.json configure a provider of the same origin as the BlueRegion Volcano gateway (with options.apiKey); the plugin will automatically recognize it as the usage identity.\n` +
                `Alternatively: export BRU_API_KEY="your-key" and then start opencode, or have the agent run bru_usage {"action":"login","apiKey":"your-key"}.\n` +
                `baseUrl has the Volcano gateway default built in (options / the BRU_BASE_URL environment variable are only for overriding, e.g. mock integration).`,
            }
          }
          const window: UsageWindow = WINDOWS.includes(args.window as UsageWindow)
            ? (args.window as UsageWindow)
            : "today"
          try {
            const snap = await fetchKpis(config, window)
            return { content: snapshotToOutput(snap) }
          } catch (e: any) {
            return {
              content:
                `Query failed (${e?.code || "error"}): ${e?.message || e}\n` +
                `You can have the agent run bru_usage {"action":"login","apiKey":"your-key"} to update the personal Key and try again.`,
            }
          }
        },
      })
    })
  },
})
