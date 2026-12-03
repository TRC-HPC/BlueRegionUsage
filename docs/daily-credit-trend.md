# 每日 Credit 用量折线 设计文档

## 1. 背景与目标

Issue #3「RFC: 希望能统计每日credit的使用量到每日」希望在「每日用量趋势」中直接看到每天的 Credit 消耗；现有面板只有窗口（今日/本周/本月）Credit 总量，逐日明细里只有 Tokens。

本次目标：

1. 在现有「每日用量趋势」和「今日分时」图上叠加 Credit 折线，不新增图表卡片、不混用 Tokens 与 Credit 的坐标轴；
2. **Credit 折线的范围与对应横轴完全一致**：每日趋势为今日默认 14 天 / 本周 / 本月（含跨月日期），今日分时为同一组小时桶；
3. 不改变现有 Credit KPI、模型明细表、CSV 导出、月度 pacing 卡片的口径与展示。

## 2. 取数链路

- `/v1/usage/daily?days=N` 提供趋势横轴的 N 天 Tokens（今日默认 `trendDays`，本周/本月为周期天数）。
- `/v1/usage/by-model?window=month` 的 `daily[].credit` 提供本月 1 日至今的逐日 Credit；面板为月度 pacing 本来就会拉取该数据，但它**不覆盖上月日期**。
- 为覆盖趋势窗口中的上月日期，新增 `/v1/usage/daily-credit?days=N`：与 `daily` 同日期范围，服务端按 `model + provider` 分组逐日计量 Credit。
- 面板在 `fetchAll` 中并行请求 `daily` 与 `daily-credit`，两者使用同一个 N；`daily-credit` 失败或旧后端无此端点时，回退 `by-model` 的本月逐日 Credit。
- `/v1/usage/hourly` 提供今日分时的整点桶；新增 `/v1/usage/hourly-credit?hours=N` 提供**同一组 ts** 的逐时 Credit，仅今日分页请求。

## 3. 后端契约

### 3.1 `GET /v1/usage/daily-credit?days=1..31`

响应：

```json
{
  "object": "list",
  "timezone": "Asia/Shanghai",
  "retention_days": 31,
  "data": [
    {"date": "2026-10-28", "credit": 8.15},
    {"date": "2026-10-29", "credit": 8.97}
  ]
}
```

- 日期范围、天数和日切（UTC+8）与 `/v1/usage/daily?days=N` **完全一致**，最后一天为今天（当日为部分数据）；`days` 上限同 `daily` 为 31。
- 每天按 `sum by (model, provider)` 取 `req_tokens` / `rsp_tokens` / `cached_tokens`，逐组计算：

  `(未命中 × 输入价 + 命中 × 缓存价 + 输出 × 输出价) × 厂商折扣 ÷ 1e6`

  目录价与折扣都取**当天生效值**；`provider` 取 VMP label（中文名，即折扣表厂商键）。同一模型多 provider 时分别计量，不合并后套单一折扣。
- 空日（完全无流量）返回 `credit=0.0`，与 `/v1/usage/daily` 的 token 0 对齐、折线连续；有流量但没有任何可计价分组（目录外/无折扣/无 provider 归属）时 `credit=null`，面板断线。
- 查询数 = `N × 3`（三个 token 指标各一次按 model+provider 聚合），不额外查 provider 映射，也不重复 `daily` 的 `request_count` 查询；结果走函数 TTL 缓存。

### 3.2 `GET /v1/usage/by-model` 的逐日明细（回退路径）

`data[].daily[]` 每行新增 `credit`：

- 数字：该日服务端按日生效价目/折扣算好的 Credit；
- `null`：该日无生效价目/折扣；
- **字段缺省**：模型整体无价目/折扣（旧后端形状），面板据此走系数回退。

该字段是纯增量，旧面板、opencode 插件忽略即可；`daily-credit` 不可用时面板用它拼出本月 1 日至今的折线。

### 3.3 `GET /v1/usage/hourly-credit?hours=1..72`

与 `/v1/usage/hourly` **同 ts 序列**的逐时 Credit：

```json
{
  "object": "list",
  "hours": 24,
  "timezone": "Asia/Shanghai",
  "data": [
    {"ts": 1762704000, "credit": 0.35},
    {"ts": 1762707600, "credit": 0.42}
  ]
}
```

- 默认桶序列与 `hourly` 一致：今日 00:00（UTC+8）→ 当前小时；显式 `hours=N` 为近 N 小时滚动。
- 历史整点桶用 `[1h]@桶末整点`，当前未完结小时用 `[已过分钟]@now`；逐桶按 `model+provider` 分组，以该小时所在本地日的生效目录价 × 厂商折扣计量。
- 空桶（无任何流量）返回 `credit=0.0`，与分时 token 0 对齐；有流量但没有任何可计价分组时返回 `credit=null`（面板断线）。
- 查询数 = 桶数 × 3；结果走函数 TTL 缓存。

## 4. 前端实现

### 4.1 数据源选择

`app.js` 在 `fetchAll` 中新增 `dailyCredit(days)`，与 `daily(days)` 使用同一个 `trendDays` / 周期天数。

- 请求成功：`state.cache.creditTrend = data`（允许空数组），`creditTrendPeriod = 当前分页`，并写入本地缓存；
- 请求失败（含旧后端 404）：`creditTrend = null`，读当前分页的 `dailyCredit` 快照；仍无则 `renderTrendChart` 回退 `by-model` 的本月逐日 Credit；
- 旧后端 404 属于预期降级，**不触发 Header 的“部分数据加载失败”提示**。

`renderTrendChart` 的优先级：

1. `creditTrend` 且分页匹配 → 直接按 `date -> credit` 建映射（与横轴同范围）；
2. 否则 → `buildDailyCreditMap(state.cache.byModelMonth)`（本月 1 日至今，见 4.3）。

回退路径下 Credit 折线仅覆盖本月 1 日至今（折线长度即范围），卡片标题不再显示范围副标题。

### 4.2 图表

`charts.js` 的 `stackOption()` 增加可选 `opts.credit`：

- 仅当至少一天有有效 Credit 时，才追加第三个右侧副轴与 `Credit` 折线；
- 副轴刻度自适应（小数去尾零、大值收 `k`），Credit 折线与轴刻度用品红色 `#eb2f96`，请求数折线与轴刻度用金色，三轴可区分；
- tooltip 对 Credit 使用 `F.credit`（两位小数），其它序列仍用完整千分位；
- 图例 5 项使用短名一屏放下（tooltip 仍显示全称）；极窄屏才回落到 `scroll`；分时图同样处理；
- `connectNulls: false`：有流量但无价目的日期保持断点；完全无流量的日期为 `0`，折线连续。

### 4.3 回退聚合（`buildDailyCreditMap`）

对 `byModelMonth` 的行级 `daily[]` 聚合 `date -> Credit`：

1. `daily[].credit` 为数字 → 直接累加（新后端按当日生效价目/折扣）；
2. `daily[].credit === null` → 该日断线，且**不回退**旧系数（服务端明确该日无价目）；
3. 行级 `credit` 为数字但逐日字段缺省（升级前写入的本地缓存）→ 按当日 `total_tokens` 占比分摊窗口总量，保证每日合计与 KPI 一致；
4. 行级 `credit` 也缺省（旧后端）→ 当日 `total_tokens × 当日生效系数 ÷ 百万`，与 `modelCreditUsage()` 的旧口径回退一致。

### 4.4 竞态与补渲染

- `daily` 与 `daily-credit` 并发返回；`creditTrend` 在 `handleTrend()` 之前落库，趋势图首次渲染即使用完整范围。
- 离线预载先读当前分页的 `dailyCredit` 快照，再渲染趋势快照；无快照时走本月 `by-model` 回退。
- 回退路径下，`byModelMonth` / `/v1/models` 系数晚到后调用 `rerenderTrendWithCredit()` 补画。
- `state.cache.trendPeriod` / `creditTrendPeriod` 记录所属分页，补画只针对当前分页，避免把上一周期缓存画回。
- `daily` 失败且无当前周期缓存时清空 `state.cache.trend`，防止后续补画把旧周期数据重新显示。

### 4.5 今日分时 Credit

- `fetchAll` 在今日分页额外并行请求 `hourly-credit`；它与 `hourly` 使用同一套默认桶序列。
- `renderHourlyChart` 把 `ts -> credit` 映射传给 `hourlyOption`，复用 `stackOption` 的第三副轴 + 品红折线；图例出现 `Credit`。
- 旧后端 404 或没有可计价数据时不显示 Credit 线，分时图保持原样；卡片标题不显示额外副标。
- 空桶返回 `0`，折线在无流量小时贴 0；有流量但无可计价分组的小时为 `null`，折线断点。

## 5. 边界与不改变的行为

- `daily-credit` 每次加载新增一个请求、`N × 3` 次 VMP 查询；`hourly-credit` 仅在今日分页请求、桶数 × 3 次查询；结果均走函数 TTL 缓存（默认 60s）。
- 旧后端无 `daily-credit` / `hourly-credit` 端点（404）：面板静默降级（日趋势回退本月 `by-model`，分时只少一条 Credit 线），不提示加载失败；若 `/v1/models` 也无系数，则不显示 Credit 副轴与折线，其它图表正常。
- 保留 `by-model.daily[].credit` 作为回退路径的逐日数据源；不修改价格/折扣数据，不改变「价目/折扣不出服务端」的约束。
- 不影响：Credit KPI 与限额提示、月度 pacing 卡片、模型分布、供应商分布、分时图原有 tokens/请求数序列与布局、模型明细表、CSV 导出、模型目录卡。
- VMP 保留期不足 31 天时，早期日期按 `daily` 端点同样的方式返回空/0，Credit 对应日期为 `0.0`（无流量）。

## 6. 验收清单

1. 后端口径：`daily-credit` 与 `daily` 的日期序列完全一致；本月日期的 Credit 与 `by-model.daily[].credit` 求和一致；跨月日期有值；空日为 `0.0`，有流量但无可计价分组为 `null`。
2. 面板（新后端）：今日 14 天（含上月日期）、本周跨月、本月三种视图下，Credit 折线与横轴同范围；tooltip 显示两位小数；深/浅色主题、窄屏均可用。
3. 今日分时：`hourly-credit` 与 `hourly` 的 ts 序列一致；空桶 Credit=0、无可计价分组断点；tooltip 两位小数；旧后端 404 时不显示 Credit 线且无错误提示。
4. 面板（旧后端/404）：不出现“部分数据加载失败”提示；日趋势折线回退到本月 1 日至今；无系数时不出现 Credit 副轴。
5. 回归：Credit KPI、限额提示、月度 pacing、模型/供应商/分时图、明细表排序、CSV 导出、主题切换无变化。

## 7. 文件改动

| 文件 | 改动 |
|------|------|
| `functions/ops/vefaas_ops.py` | 新增 `daily-credit` / `hourly-credit` 端点与 `vmp_daily_credit` / `vmp_hourly_credit`；`by-model.daily[]` 写入 `credit`（回退路径） |
| `panel/js/api.js` | 新增 `dailyCredit(cfg, days)` / `hourlyCredit(cfg)` |
| `panel/js/app.js` | `fetchAll` 并行取 `daily-credit`（今日再加 `hourly-credit`）；`creditTrend`/`hourlyCredit` 选源与缓存；`buildDailyCreditMap` 回退聚合；趋势/分时图补渲染；移除 Credit 范围副标 |
| `panel/js/charts.js` | `stackOption`/`trendOption`/`hourlyOption` 支持 Credit 副轴与折线、tooltip 格式化；请求数轴金色刻度、图例短名、第三轴间距自适应 |
| `panel/index.html` / `panel/css/style.css` | 移除趋势/分时卡片副标与 `.card-sub` 样式 |
| `opencode-plugin/src/shared.ts` | `by-model` 逐日 `credit` 类型同步 |
| `README.md` / `docs/credit-quota-design.md` | 功能与口径说明 |

## 8. 修订记录

- 2026-11-19：面板 Credit 折线可读性优化：请求数轴刻度改用金色、Credit 轴刻度用品红；图例改短名避免 5 项分页；第三轴偏移与右侧留白按请求数刻度宽度自适应；移除「Credit 与横轴同范围」「Credit 逐时」口径副标。
- 2026-11-17：`daily-credit` 的无流量日由 `null` 改为 `0.0`，与 `daily` 的 token 0 及 `hourly-credit` 空桶口径一致；只有「有流量但无可计价分组」仍返回 `null` 断线。原因：每日趋势横轴包含无调用日，断点会被误读为数据缺失；同时原实现与分时/回退路径行为不一致。
