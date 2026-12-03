# Credit 限额与月度 pacing 进度条 设计文档

## 1. 背景与目标

现有 BlueRegion Usage 面板以「估算 Credit 用量」为核心指标，但没有限额观念。本次迭代新增两个诉求：

1. 为每日 / 每周 / 每月 Credit 用量配置**独立限额**（`dailyCreditLimit` / `weeklyCreditLimit` / `monthlyCreditLimit`）。
2. 在「Credit 用量（估算）」卡片上，按当前分页（今日 / 本周 / 本月）展示**离对应限额还差多少**：未超绿色、超出红色。
3. 新增一条**横置进度条**，以「月限额」为满格刻度：实心 = 已用占月限额比例，竖线 = 匀速基准（按匀速今天应花到的位置），并按当前日均速度给出**月底用量预估**；高出基准的一段橙色、预计超限橙色提示、已超月限额橙色闪烁。

## 2. 现状分析（代码逻辑）

### 2.1 面板架构

`panel/` 是零构建静态页：`index.html` + 原生 JS。无打包、无框架，各 JS 以 IIFE 挂载到全局 `window.BRU.*`：

- `js/config.js`：配置读取 / 校验 / localStorage 覆盖（优先级 localStorage > `config.js` → `DEFAULTS`）。
- `js/api.js`：`fetch` 封装 + 业务接口（`summary` / `daily` / `hourly` / `byModel` / `byProvider` / `performance` / `models`）。
- `js/app.js`：视图切换、取数编排（`fetchAll` / `loadAll`）、KPI 与图表渲染。
- `js/format.js`：数字 / 百分比 / Credit 格式化（`F.credit`）。
- `js/charts.js`：ECharts 封装。

### 2.2 Credit 计算链路

- Credit 为**服务端计量值**：`by-model` 每行携带 `credit`（窗口用量），由 ops 函数逐日分段计算（每日 未命中×目录价input + 命中×目录价cached + 输出×目录价output × 厂商折扣，÷ 1e6 求和，目录价与折扣各自按当日生效值分段）；目录价为公开的 `CATALOG_PRICES`（代码内置），厂商折扣为 git-ignored 的 `discount.json`（商务敏感），折扣/折后单价不出服务端，面板只接收算好的数值；厂商归属取 VMP provider label。同一行的 `daily[]` 逐日明细还携带该日 `credit`（该日无生效价目/折扣为 `null`，旧后端无该字段），供趋势图叠加每日 Credit 折线。
- 面板 `modelCreditUsage(r)`（`app.js`）三级回退：行级 `credit` 直读 → 旧后端（行无 credit 但有 `daily` 明细）Σ 逐日 total_tokens × 当日生效系数（系数来自 `/v1/models` 的 `credit` / `credit_history`，即 `state.creditMap` / `state.creditHistMap`）→ 窗口总量 × 当前系数 → 均无返回 `null`（展示 `--`）。
- 「Credit 用量」卡片 `#kpi-credit` 由 `renderCreditKpi(list)` 渲染，列表为当前分页窗口的 `by-model` 数据。

### 2.3 分页（今日 / 本周 / 本月）

- `state.period` 驱动，切换后 `loadAll()` 重新取数。
- `periodParams(key)` 计算 `window`（`today`/`week`/`month`）与 `days`/`hours`。
- `summary(window)` 返回窗口合计 + 环比 `compare`；`by-model(window)` 返回当前窗口按模型拆分。

### 2.4 配置体系

- `panel/config.example.js` → `window.APP_CONFIG`，字段：`gatewayBaseUrl`、`apiKey`、`trendDays`、`theme`、`numberStyle`。
- `panel/js/config.js` 的 `DEFAULTS` / `keys` / `validate` / `load` 决定字段生效与校验；设置抽屉可编辑并写入 localStorage（`saveLocal`）。

关键点：**月视图数据与 Credit 系数在非「本月」分页时并不在当前取数结果中**，月度进度条需要额外取一次本月窗口的 `by-model`。

## 3. 需求拆解

| # | 需求 | 触发维度 | 展示位置 |
|---|------|----------|----------|
| 1 | 三类限额配置 | config.js / localStorage | `config.example.js` + 首次登录页 + 进度条卡片「配置限额」菜单 + 设置抽屉 |
| 2 | 剩余额度提示（差额 + 绿/红）与 `/限额` 小字 | 跟随分页 | Credit KPI 卡片子行 |
| 3 | 月 pacing 进度条（百分比 + 淡黄/橙色闪烁） | 恒为「本月」 | 独立卡片 |

## 4. 方案设计

### 4.1 配置扩展

- `config.example.js` / `DEFAULTS` / `load` 的 `keys` 增加三个字段，均**可选、独立**：

```js
dailyCreditLimit   // number|null 每日 Credit 限额
weeklyCreditLimit  // number|null 每周 Credit 限额
monthlyCreditLimit // number|null 每月 Credit 限额
```

- `validate` 增加校验：为空（`''` / `null` / `undefined`）表示未配置；否则必须是非负数字。
- **首次登录（onboarding）**新增三个 number 输入框，随 `gatewayBaseUrl`/`apiKey` 一起写入 `cfg` 并（确认后）`saveLocal`。
- **进度条卡片**内新增「配置限额」小按钮，展开三段内联输入，保存时经 `applyLimits` 只更新限额字段（合并已有 localStorage，不覆盖 `gatewayBaseUrl`/`apiKey`）。
- 设置抽屉新增三个 number 输入框，`drawerCollect` 收集并 `saveLocal`；`state.cfg` 统一以 `toNum()` 归一化（非法/空 → `null`）。
- `config.example.js` 示例默认 `null`（纯模板，避免用户未配置时被示例值误限）。
- 语义约定：**留空 = 不启用该维度限额**（卡片显示 `--` 且不显示差额/进度）。

### 4.2 Credit 卡片剩余额度子行（需求 2）

- `#kpi-credit` 下方新增 `#kpi-credit-remain` 子行。
- 计算：`limit = periodLimit()`（按 `state.period` 取对应字段）；`used = sumCredit(list)`（当前分页窗口 Credit 用量）。
- 文案与配色：

| 状态 | 文案 | class | 颜色 |
|------|------|-------|------|
| 未超（`used < limit`） | `离{每日|每周|每月}限额还差 {diff}` | `kpi-remain-ok` | 绿 `#2ea043` |
| 恰达（`used == limit`） | `离…还差 0.00` | `kpi-remain-ok` | 绿 |
| 超限（`used > limit`） | `已超出…限额 {diff}` | `kpi-remain-over` | 红 `var(--danger)` |
| 未配限额 / 无系数 | 空 | `kpi-remain` | — |

- 与现有 `KPI_IDS`/`setKpiState` 生命周期一致：loading/error 时清空子行。
- 用量数值右侧附加小字 `/限额`（如 `82.59 /500`），限额用紧凑格式（整数不带小数，如 `500` 而非 `500.00`）；今日/本周/本月各自取对应限额。

### 4.3 本月 Credit 消耗速度（需求 3，独立于分页）

- 新增卡片 `#card-quota`，位于 KPI 网格之后、图表网格之前，恒展示「本月」维度。
- 口径（已与需求方确认）：

```
匀速基准 = monthlyCreditLimit ÷ 本月实际天数 × now.getDate()   // 今天按匀速应该花到哪
已用占比 = 本月实际 Credit 用量 ÷ monthlyCreditLimit           // 进度条实心宽度
月底预估 = 本月实际用量 ÷ 当月第几天 × 本月实际天数
预估占比 = 月底预估 ÷ monthlyCreditLimit × 100%
```

- 关键性质：`已用 ÷ 匀速基准 = 月底预估 ÷ 月限额`，因此进度条位置也可读作「按当前速度月底会用掉月限额的百分之多少」；`已用 > 匀速基准` 等价于「按当前速度月底会超限额」。两者同源，故不再单独展示「已消费日均累计值的 xx%」这类无参照的百分比。
- 主句（`#quota-meta`）：`按当前日均速度，月底预计用 3,075.43 Credit，占月限额 61.5%`；预计超限时改为 `…将超月限额 1,200.00（124.0%）` 并着橙色。
- 副行（`#quota-note`）：`已用 X Credit（月限额的 Y%）· 匀速基准 Z Credit（第 15/31 天）· 比匀速基准少/多 W`，未超绿、超出橙。
- 轨道（`.quota-track`）：满格 = 月限额，两端刻度为 `0` / `月限额 X`；实心（`#quota-fill`）宽度 = 已用占月限额比例；基准竖线（`#quota-marker`）位于 `第几天 ÷ 当月天数`，悬停显示基准金额。
- 渲染：

| 状态 | 表现 |
|------|------|
| `已用 ≤ 匀速基准`（月底预估不超限） | 实心纯青色；主句灰色、备注绿色 |
| `已用 > 匀速基准`（月底预估超限，尚未超月限额） | 基准线前青色、其后橙色（分界与竖线重合，橙色段即「高出匀速基准的部分」）；主句与备注橙色 |
| `已用 > 月限额` | 实心整体橙色闪烁（CSS 动画）；主句与备注橙色 |
| 未配月限额 | 显示提示条 +「尚未配置每月 Credit 限额」，隐藏刻度与竖线，进度条清空 |
| 有调用但无 Credit 系数 | 显示「模型目录未返回 Credit 系数」，隐藏刻度与竖线，进度条清空 |

- 轨道底色中性灰（`--quota-track-bg`）、实心青色（`--quota-fill`，同供应商分布第 2 名）、超额橙色（`--quota-over`）、基准竖线灰（`--quota-pace`），均通过 CSS 变量适配深浅主题。
- 进度条最大宽度封顶 100%（实际百分比记在主句与备注中）。

### 4.4 取数编排（月度数据）

- `fetchAll` 由数组索引改为**命名对象**，便于扩展、消除索引漂移。
- 非「本月」分页时**额外**并发拉取 `byModel(month)`，作为 `byModelMonth`；「本月」分页时直接复用 `byModel`（即窗口 = `month`）。
- `loadAll` 将结果写入 `state.cache.byModelMonth`，再调用 `renderQuotaBar(...)`。

```text
fetchAll(cfg)
 ├─ summary(window)           // 当前分页 KPI + 环比
 ├─ byModel(window)           // 当前分页 Credit + 明细
 ├─ byProvider(window)
 ├─ performance(hours)
 ├─ daily(days)
 ├─ hourly()                  // 仅今日
 └─ byModel('month')          // 仅当 period !== 'month'，供进度条
```

### 4.5 竞态处理

`Credit` 系数来自 `/v1/models`（`refreshConnBadge` 异步），与 `by-model` 并行返回，存在先于系数落库的竞态。方案：`setModelCatalog` 完成后，若已有缓存的 `byModel` / `byModelMonth`，则**补渲染** `renderCreditKpi` / `renderQuotaBar` / 趋势图 Credit 折线。

### 4.6 每日 Credit 折线（本次新增）

> 完整设计（契约、降级、边界、验收）见 [daily-credit-trend.md](daily-credit-trend.md)；本节仅保留与限额/pacing 卡相关的摘要。

- **展示**：并入「每日用量趋势」图，在 tokens 堆叠柱 + 请求数折线之外增加一条 Credit 折线，使用右侧第三个独立副轴（品红，与请求数金色区分），tooltip 按 `F.credit` 显示两位小数；图例可滚动，窄屏不挤压绘图区。今日分时图同样叠加逐时 Credit 折线（`/v1/usage/hourly-credit`），规则一致。
- **口径**：与趋势横轴**同日期范围**（今日 14 天 / 本周 / 本月，含跨月日期）。主路径请求 `/v1/usage/daily-credit?days=N`；旧后端无此端点时回退已拉取的 `byModelMonth`（本月 1 日至今），逐模型 `daily[].credit` 按日期累加。无流量日为 `0.0`（与 token 0 对齐，折线连续）；有流量但无可计价分组的日期为 `null`（断点）。
- **降级**：
  1. `daily-credit` 成功 → 按 `date -> credit` 直接画线（服务端按 model+provider 当日价目/折扣计量）；
  2. 端点 404/失败 → 回退本月 `byModelMonth` 的 `daily[].credit`；
  3. `daily[].credit` 为 `null` → 服务端明确该日无价目/折扣，断线且不回退旧系数；
  4. 字段缺省但行级 `credit` 为数字（旧缓存）→ 按当日 tokens 占比分摊窗口总量，保证每日合计与 KPI 一致；
  5. 行级 `credit` 也缺省（旧后端）→ 当日总 Tokens × 当日生效系数 ÷ 百万（与 `modelCreditUsage` 回退同口径）。
- **取数**：`daily-credit` 与 `daily` 并行、同 N；回退路径下 `byModelMonth` 在今日/本周分页本就为月进度条拉取。`loadAll` 中回退数据晚于 `daily` 到达，故设置 `state.cache.trendPeriod` 并在月数据/目录系数到达后仅补渲染当前周期，避免把上一周期缓存画回。

## 5. 文件改动清单

| 文件 | 改动 |
|------|------|
| `docs/credit-quota-design.md` | 本文档 |
| `panel/config.example.js` | 新增三个限额字段（默认 null）及注释 |
| `panel/js/config.js` | `DEFAULTS`/`keys`/`validate` 增加限额字段；导出 `readLocal` |
| `panel/index.html` | 首次登录页加限额输入；Credit 卡加子行；进度条卡片加「配置限额」按钮/提示/内联表单；抽屉加三个限额输入 |
| `panel/js/app.js` | `sumCredit`/`toNum`/`compactCredit`/`periodLimit`/`renderCreditRemain`/`renderQuotaBar`/`applyLimits`/`initQuotaCard`/`numField`；`fetchAll` 命名化并追加 `byModelMonth`；`loadAll` 存储与渲染；`refreshConnBadge` 补渲染；`init`/`initOnboarding`/`openDrawer`/`drawerCollect` 集成限额 |
| `panel/css/style.css` | `.kpi-remain*`、`.kpi-credit-limit`、`.quota-*`（head/hint/form/track/fill）及 `quota-blink` 关键帧、配额色变量 |

## 6. 验收要点（供测试）

1. **配置**：首次登录页 / 进度条「配置限额」菜单 / 设置抽屉三处均可填三类限额并写入配置；留空某维度则该项不提示；`config.js` 填值亦生效。
2. **剩余额度**：切换今日/本周/本月，Credit 卡子行分别显示「离每日/每周/每月限额还差 X」，数值下附加 `/限额` 小字；构造用量超限（把限额调小）时变红显示「已超出…」。
3. **消耗速度卡**：无分页依赖，恒为月口径；满格 = 月限额、竖线 = 匀速基准；未超基准实心青色、高出基准段橙色、已超月限额橙色闪烁；主句为「按当前日均速度，月底预计用 X Credit，占月限额 Y%」（预计超限时改为「将超月限额 Z」并橙色）；刻度两端为 `0` / `月限额`。
4. **降级**：仅配月限额时不显示日/周差额；未配月限额时进度条卡片显示提示条与「配置限额」按钮；mock 模型缺 `credit` 时相应位置显示 `--` 或提示。
5. **回归**：原有 Credit KPI、趋势/分时/模型/供应商图、明细表、CSV 导出、主题切换均不受影响。

## 7. 边界与降级

- 限额为**估算口径**（与 Credit 用量同源），不改变后端任何接口，仅面板侧展示。
- 「月底预计」是**线性外推**：假设余下天数保持当前日均速度，会随每天的实际用量重新计算，不是承诺值。
- 进度条百分比基于「自然月均摊」，月末日数差异（28/29/30/31）会影响基准值，符合口径约定。
- 浏览器时区非 UTC+8 时，`getDate()` 取自本地；与现有「今日/本周/本月」前端口径保持一致（后端按 UTC+8 切分，前端信任本地时间）。

## 8. 修订记录

- 2026-11-10：新增「每日 Credit 折线」——并入每日用量趋势图，口径为本月 1 日至今；后端 `by-model.daily[].credit` 下发服务端逐日分段结果，面板复用 `byModelMonth` 聚合，不新增请求。趋势窗口超出本月或当日无生效价目时断线，不补 0、不回退旧系数（仅旧后端/旧缓存才走系数回退）。
- 2026-10-15：进度条口径由「已用 ÷ 匀速基准（满格 = 当天应花到的额度）」改为「已用 ÷ 月限额（满格 = 月限额）+ 匀速基准竖线」，并新增「月底预估」主句。原因：原实现满格含义与「额度消耗条」的直觉不一致，轨道无刻度、无基准标记，备注里唯一一个百分比既不是额度消耗比例、也没有说明参照物，使用者无法判断它想表达什么。同时把轨道底色由蓝色（易与"已用"填色混淆、且与图表系列色重号）改为中性灰，并把闪烁告警收敛到「已超月限额」（原实现任何超前匀速都闪烁，月初极易误报）。
