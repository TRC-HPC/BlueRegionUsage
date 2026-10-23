# opencode-bru-usage

[BlueRegionUsage](../) 的 [opencode](https://opencode.ai) 插件：在 TUI 会话侧栏常驻显示你在**蓝区火山网关**的个人 LLM API 用量 KPI，并内建命令、工具与限额告警。

> 网关 baseUrl 已内置（usage ops API 仅部署于蓝区火山网关），通常**只需关心个人 Key 的来源**；
> options / 环境变量仍可覆盖 baseUrl（用于 mock 联调等场景）。

## 目录

- [功能](#功能)
- [安装](#安装)
- [配置](#配置)
  - [baseUrl 与限额（团队共享）](#1-baseurl-与限额团队共享)
  - [个人 API Key（多用户个性化）](#2-个人-api-key多用户个性化)
  - [配置优先级](#3-配置优先级)
  - [典型场景](#4-典型场景)
- [使用](#使用)
- [Credit 计费说明](#credit-计费说明)
- [本地开发](#本地开发)
- [常见问题](#常见问题)

## 功能

侧栏 KPI 卡片（每 10 分钟自动刷新）：

```
蓝区火山 token 用量

31.9M tokens
请求 231 · 缓存 96.2%

日  49.39 / 150     ████░░░░░░░░  33%
周 122.53 / 500     ███░░░░░░░░░  25%
月 156.00 / 1000    ██░░░░░░░░░░  16%

· glm-5.3            80%
· glm-5.3-flash      20%

15:01 更新
```

- **侧栏 KPI 卡片**：总 Tokens、请求数 / 缓存命中率、日/周/月三档 Credit 限额进度条（<80% 绿 / ≥80% 黄 / ≥100% 红）、模型用量 Top2
- **`/usage` 命令**：输出完整用量报告（输入/缓存命中/输出拆分、模型 Top、环比）
- **`bru_usage` 工具**：agent 可查询任意窗口（`today` / `week` / `month`），或执行 `login` 保存个人配置
- **限额提醒 toast**：会话空闲时检查日/周/月三档限额，达 80% 弹警告、100% 弹错误（同级别 30 分钟节流）

## 安装

本插件维护**两条版本线**，按你的 opencode 版本选择：

| opencode 版本 | 插件版本 | 安装说明 |
|---|---|---|
| **v2.x（当前）** | `1.x`（npm `latest`，仓库主分支） | 下方「V2 安装」 |
| v1.x（≥ 1.17，老 `plugin` / `tui.json` 机制） | `0.1.0`（npm dist-tag `legacy`，源码固定于 git tag `opencode-plugin-v1`） | 下方「V1 安装」 |

两代插件 API 互不兼容：**V2 用户不要 pin `@legacy`，V1 用户不要装裸包名**（`latest` 已是 V2 版）。

### V2 安装（opencode ≥ 2.x）

**方式一：npm** —— 在全局 `~/.config/opencode/opencode.json(c)` 或项目 `opencode.json` 中：

```json
{ "plugins": ["opencode-bru-usage"] }
```

也可执行 `opencode plugin add opencode-bru-usage`（自动写入全局配置）。

**方式二：本地路径**（开发仓库，主分支）：

```json
{ "plugins": ["/path/to/BlueRegionUsage/opencode-plugin"] }
```

> V2 对本地目录只探测**包根**的 `server.ts` / `tui.ts` 入口垫片（不读 `exports` 映射），这两个文件已随仓库提供；server 与 TUI 能力由一条 `plugins` 条目同时注册，无需分文件配置。

**验证**：`opencode api get /api/plugin` 出现 `opencode-bru-usage` 且 `status: active`（`features.tui: true`）；TUI 侧栏出现「蓝区火山 token 用量」卡片；对话中 `/usage` 可用。

**卸载**：删除配置中的 `plugins` 条目。

### V1 安装（opencode ≥ 1.17 且 ≤ 1.18）

前置要求：opencode ≥ 1.17（需 TUI 插件 `sidebar_content` slot 支持）。

**方式一：npm**（务必固定 `legacy` 版本线）：

```bash
opencode plugin opencode-bru-usage@legacy   # 即 0.1.0（等价 @0.1.0）；不带 @legacy 会装到 V2 版而无法加载
```

**方式二：本地路径**（checkout V1 tag 后按原流程安装）：

```bash
git -C /path/to/BlueRegionUsage checkout opencode-plugin-v1   # 或 git clone -b opencode-plugin-v1 <本仓库地址>
cd opencode-plugin
npm install          # 安装构建依赖（prepare 钩子会自动构建 dist/）
opencode plugin /path/to/BlueRegionUsage/opencode-plugin      # 项目级（写入 .opencode/）
opencode plugin -g /path/to/BlueRegionUsage/opencode-plugin   # 全局（写入 ~/.config/opencode/）
```

**安装器做了什么**：`opencode plugin` 会自动检测双目标并分别注册：

| 端 | 写入文件 | 提供的能力 |
|---|---|---|
| server | `opencode.json` 的 `plugin` 数组 | `bru_usage` 工具、`/usage` 命令、限额 toast |
| TUI | `tui.json` 的 `plugin` 数组 | 侧栏 KPI 卡片 |

**手动安装**：分别在两个配置文件的 `plugin` 数组中加入 `"opencode-bru-usage"`（npm）或目录绝对路径（本地）。
依赖 `zod` 随包自动安装；`solid-js` / `@opentui/solid` 由 TUI 宿主注入，无需额外配置。

**验证**：重启 opencode 后侧栏出现「蓝区火山 token 用量」卡片；对话中执行 `/usage` 出现用量报告。

**卸载**：手动删除两个配置文件 `plugin` 数组中的对应条目即可。

## 配置

配置分两类：**团队共享**（baseUrl、限额默认值——放在 plugin options 或环境变量）与**个人**（API Key——三种来源见下文）。

### 1. baseUrl 与限额（团队共享）

`baseUrl` **已内置蓝区火山网关默认值**（ops API 仅部署于该网关，其他地址不支持），正常情况无需配置；options / 环境变量仍可覆盖（如 mock 联调，值需为网关域根、不含 `/v1` 后缀）。

**plugin options**（`baseUrl` 可省略）：

V2 —— 单一 `plugins` 字段，server 与 TUI 共用一份配置：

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

V1 —— `opencode.json` 与 `tui.json` 的 `plugin` 数组需**同时**配置（元组形式）：

```json
{
  "plugin": [["opencode-bru-usage", { "dailyCreditLimit": 150, "weeklyCreditLimit": 500, "monthlyCreditLimit": 1000, "refreshMinutes": 5 }]]
}
```

`refreshMinutes`（仅 TUI 端需要）：侧栏自动刷新间隔，单位分钟，最小 1，默认 10。调小会线性放大网关/Prometheus 查询负载（每次刷新 5 个请求，含月度窗口的较重查询），且底层数据为分钟级聚合，低于 1~2 分钟基本无信息增益；改动需重启 opencode 生效。

**或环境变量**（推荐团队统一写进 shell 配置）：

| 环境变量 | 说明 |
|---|---|
| `BRU_BASE_URL`（或 `BRU_GATEWAY_BASE_URL`） | 覆盖网关地址（可选，默认已内置火山网关） |
| `BRU_DAILY_CREDIT_LIMIT` | 日 Credit 限额（可选，不设则不显示日进度条/不告警） |
| `BRU_WEEKLY_CREDIT_LIMIT` | 周 Credit 限额（可选） |
| `BRU_MONTHLY_CREDIT_LIMIT` | 月 Credit 限额（可选） |

### 2. 个人 API Key（多用户个性化）

Key 有三种来源，**优先级从高到低**：

| 来源 | 适用场景 |
|---|---|
| ① 用户文件 `~/.config/bru-usage/config.json` | 单人账户，持久化个人 Key / 限额（权限 0600） |
| ② 环境变量 `BRU_API_KEY` | 临时覆盖、脚本化启动 |
| ③ **项目 opencode.json 的 provider 自动识别** | 多人共用系统账户：每人项目里本就有自己的 provider key，插件自动复用与网关同源的那个 |

**方式 ③（推荐，零额外配置）**：插件读取当前目录向上最多 8 级的 `opencode.json(c)` / `.opencode/opencode.json(c)` 以及全局配置，在 `provider` 表里找 `options.baseURL` 与插件网关**同源**的条目，其 `options.apiKey` 即用量身份 —— 与 opencode 调模型用的是同一把 key，归属天然一致：

```jsonc
// 项目 opencode.json —— 通常你已经为了调模型而配好了
{
  "provider": {
    "火山AI网关": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://你的网关域名/v1",
        "apiKey": "你的个人Key"
      }
    }
  }
}
```

**方式 ①**：直接编辑 `~/.config/bru-usage/config.json`：

```json
{
  "apiKey": "你的个人Key",
  "dailyCreditLimit": 150,
  "weeklyCreditLimit": 300,
  "monthlyCreditLimit": 1000
}
```

**方式 ②**：

```bash
export BRU_API_KEY="你的个人Key"    # 写进 ~/.bashrc 或启动时内联
```

**agent 代劳（login action）**：在 opencode 里直接说

> 帮我配置蓝区用量，key 是 xxx，日限额 150

agent 会调用 `bru_usage {"action":"login","apiKey":"...","dailyCreditLimit":150}` 写入用户文件（Key 脱敏回显，可同时带周/月限额）。
注意：Key 会经过对话内容，介意的话手动编辑配置文件；**多人共用同一系统账户时不要用 login**（写入的是共享文件，会影响所有人）。

### 3. 配置优先级

| 字段 | 顺序（高 → 低） |
|---|---|
| `apiKey` | 用户文件 > 环境变量 > 项目/全局 opencode.json provider（网关同源自动识别）> plugin options |
| 各项限额 | 用户文件 > 环境变量 > plugin options |
| `baseUrl` | plugin options > 环境变量 `BRU_BASE_URL` > 内置火山网关默认值 |

未配置 Key 时侧栏显示指引，`bru_usage` 与 `/usage` 返回配置说明；配置好后无需重启（侧栏 10 分钟自动刷新，工具/命令即时生效）。

### 4. 典型场景

**场景 A：单人机器（推荐组合）**

- `~/.config/bru-usage/config.json` 放个人 Key + 限额（全局 plugin options 甚至可以完全为空 —— baseUrl 已内置）
- 或者什么都不配 —— 只要项目 `opencode.json` 里有网关 provider，Key 自动识别，限额走全局 options

**场景 B：多人共用 root 账户（本插件的目标场景）**

- 全局 plugin options：只放限额默认值（团队共享，**不放任何 Key**；baseUrl 已内置可省略）
- `~/.config/bru-usage/config.json`：只放团队统一的限额（不放 Key —— 它是所有人共享的文件）
- 每人：项目 `opencode.json` 的网关 provider 里放自己的 Key（调模型本来就要配），插件自动识别
- 切换身份：在对应项目目录下启动 opencode 即可；临时换 key 可内联 `BRU_API_KEY=xxx opencode`

> 提示：共享系统账户下密钥无法互相保密（都是 root），个性化的意义在于**用量归属各自独立计费**。

## 使用

| 入口 | 用法 |
|---|---|
| 侧栏 | 打开 opencode 即常驻显示，10 分钟自动刷新 |
| 命令 | `/usage`（今日）、`/usage week`、`/usage month` |
| 工具 | `bru_usage {"window":"week"}`；不传 `window` 默认 `today` |
| 工具登录 | `bru_usage {"action":"login","apiKey":"...","dailyCreditLimit":150}` |

## Credit 计费说明

优先使用服务端算好的窗口 Credit（新口径，与面板 `sumCredit` 一致）：

```
credit = Σ 每模型 Σ 每天 [ (未命中×输入目录价 + 命中×缓存目录价 + 输出×输出目录价) × 厂商折扣 ]
```

- 数据源：`by-model` 行内 `credit` 字段（服务端按日生效价目与折扣计量）；目录单价单位为 Credit/百万 Tokens
- 兼容回退：旧后端无行级 `credit` 时，按**模型 × 按天分段系数**估算——系数来自网关 `/v1/models` 的 `credit` 与 `credit_history` 分段（`from` 日期起生效），插件按 `from ≤ 当日` 回溯
- 两种口径都取不到的模型不计入（侧栏 Credit 显示 `--`）

## 本地开发

```bash
npm install
npm run typecheck        # tsc --noEmit
npm run build            # Babel 转译 → dist/

# 起 mock 后端联调（无需真实网关）
cd .. && VEFAAS_OPS_MOCK=1 VEFAAS_PORT=8899 python3 functions/ops/vefaas_ops.py
BRU_BASE_URL=http://127.0.0.1:8899 BRU_API_KEY=api-key-t006localdev opencode

# 打包验证（prepare 钩子自动构建）
npm pack
```

V1 版本线由 Babel 逐文件转译（`babel-preset-solid` + `preset-typescript`）构建 `dist/`，产物保留 `solid-js` / `@opentui/solid` / `zod` 裸导入，由 opencode 宿主在运行时解析（`@opentui/solid` 与 `solid-js` 由 TUI 宿主注入，`zod` 随包安装）；**V2 不走构建**，直接加载 TS 源码。

## 常见问题

**侧栏没有出现？**
V2：确认配置的 `plugins` 数组含本插件（`opencode api get /api/plugin` 应有 `active` 且 `features.tui: true`），本地路径需指向含根入口垫片的仓库目录。V1：确认 `tui.json` 的 `plugin` 数组含本插件且版本固定为 `@legacy`。两代版本线须匹配（V2 ↔ `1.x`、V1 ↔ `0.1.0`）；改完配置需重启 opencode。

**侧栏显示「未配置：BRU_API_KEY」？**
按 [个人 API Key](#2-个人-api-key多用户个性化) 三种来源任选其一；最常见的原因是项目 `opencode.json` 里没有与网关同源的 provider（`options.baseURL` 域名须与插件 `baseUrl` 一致）。

**查询报 401 / unauthorized？**
识别到的 Key 与网关不匹配：检查是否匹配到了错误的 provider（同源判断基于 baseURL 域名），或 Key 已过期。

**Credit 显示 `--`？**
网关 `/v1/models` 未返回该窗口内模型的系数；或 `by-model` 接口不可用（插件会降级跳过）。

**toast 没弹？**
需要先配置对应限额；只在会话空闲（`session.idle`）时检查；同级别告警 30 分钟内不重复。

## 结构

```
server.ts          V2 server 入口垫片（本地目录探测 → src/server.ts）
tui.ts             V2 TUI 入口垫片（本地目录探测 → src/tui.tsx）
src/shared.ts      配置解析（用户文件 > env > provider 识别 > options）、API 拉取、Credit 估算、格式化（两代共用）
src/server.ts      V2 server 插件（Plugin.define：bru_usage 工具（query/login）、/usage 命令、session.idle 三档限额 toast）
src/tui.tsx        V2 TUI 插件（Plugin.define：侧栏 KPI 组件，日/周/月进度条）
command/usage.md   /usage 命令 fallback 模板（config hook 注入失败时手动安装用）
build.mjs          Babel 构建脚本（仅 V1 版本线发布时构建 dist/；V2 直接加载 TS 源码）
```

> V1 版源码（`{ id, server }` / `{ id, tui }` 导出 + zod schema）固定在 git tag `opencode-plugin-v1`，与主分支互不干扰。

## License

Apache-2.0
