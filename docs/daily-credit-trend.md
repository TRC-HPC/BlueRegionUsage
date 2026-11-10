# 每日 Credit 用量折线 设计文档

## 1. 背景与目标

Issue #3「RFC: 希望能统计每日credit的使用量到每日」希望在「每日用量趋势」中直接看到每天的 Credit 消耗；现有面板只有窗口（今日/本周/本月）Credit 总量，逐日明细里只有 Tokens。

本次目标：

1. 在现有「每日用量趋势」图上叠加一条每日 Credit 折线，不新增图表卡片、不混用 Tokens 与 Credit 的坐标轴；
2. 复用面板已经拉取的月度 `by-model` 数据，不新增任何后端请求；
3. 不改变现有 Credit KPI、模型明细表、CSV 导出、月度 pacing 卡片的口径与展示。

## 2. 现状与取数链路

- `/v1/usage/by-model` 行级 `credit` 是服务端按日分段算好的**窗口总量**；`daily[]` 仅含 Tokens。
- `credit_for_daily()` 内部本来就是逐日按生效目录价 × 厂商折扣计算，只是最后只返回汇总值。
- 面板在今日/本周分页为了「本月 Credit 消耗速度」卡片，本来就会额外拉取 `by-model?window=month`（`state.cache.byModelMonth`）；本月分页则直接复用当前 `byModel`。

因此只要后端把逐日结果一并下发，前端无需额外请求即可画线。

## 3. 后端契约

### 3.1 `credit_for_daily`

返回值在原有 `{total, input, cached, output}` 基础上增加：

```json
{
  "daily": [
    {"date": "2026-11-01", "credit": 1.23, "input": 0.4, "cached": 0.03, "output": 0.8}
  ]
}
```

- `daily` 与入参 `daily_rows` 等长、日期升序；
- 某天无生效目录价或折扣时该天为 `{"date": "...", "credit": null}`；
- 模型整体无目录价/折扣或厂商归属未知时，函数仍返回 `None`（与原来一致）。

### 3.2 `GET /v1/usage/by-model`

`data[].daily[]` 每行新增 `credit`：

- 数字：该日服务端分段 Credit；
- `null`：该日无生效价目/折扣；
- **字段缺省**：模型整体无价目/折扣（旧后端形状），面板据此走系数回退。

该变更是**纯增量字段**：旧面板、opencode 插件忽略未知字段即可，原有 `credit`、`credit_breakdown`、`daily[].*_tokens` 均不变。

## 4. 前端实现

### 4.1 数据聚合

`app.js` 新增 `buildDailyCreditMap(monthList)`，输出 `date -> Credit`：

1. `daily[].credit` 为数字 → 直接累加（新后端，按当日生效价目/折扣）；
2. `daily[].credit === null` → 该日断线，且**不回退**旧系数（服务端明确该日无价目）；
3. 行级 `credit` 为数字但逐日字段缺省（升级前写入的本地缓存）→ 按当日 `total_tokens` 占比分摊窗口总量，保证每日合计与 KPI 一致；
4. 行级 `credit` 也缺省（旧后端）→ 当日 `total_tokens × 当日生效系数 ÷ 百万`，与 `modelCreditUsage()` 的旧口径回退一致。

### 4.2 图表

`charts.js` 的 `stackOption()` 增加可选 `opts.credit`：

- 仅当至少一天有有效 Credit 时，才追加第三个右侧副轴与 `Credit` 折线；
- 副轴刻度自适应（小数去尾零、大值收 `k`），折线使用品红色 `#eb2f96`，与请求数金色区分；
- tooltip 对 Credit 使用 `F.credit`（两位小数），其它序列仍用完整千分位；
- 图例在 5 项时使用 `scroll`，避免窄卡片换行挤压绘图区；分时图（4 项）保持原有 plain 图例；
- `connectNulls: false`：非本月日期或当日无价目时保持断点，不补 0。

### 4.3 范围

- Credit 折线仅覆盖**当前自然月 1 日至今**；
- 趋势窗口（今日分页默认 14 天）跨月时，上月日期在 Credit 数组中为 `null`，折线从本月 1 日开始；
- 详见 4.5 边界。

### 4.4 竞态与补渲染

- `loadAll` 中 `daily` 与 `byModelMonth` 并发返回，趋势图可能先于月数据渲染：月数据落库后调用 `rerenderTrendWithCredit()` 补画；
- `refreshConnBadge` 异步返回 `/v1/models` 系数，旧后端回退需要系数：目录落库后同样补画；
- `state.cache.trendPeriod` 记录趋势图所属分页，补画只针对当前分页，避免把上一周期缓存画回；
- `daily` 失败且无当前周期缓存时清空 `state.cache.trend`，防止后续补画把旧周期数据重新显示。

## 5. 边界与不改变的行为

- **不覆盖上月**：若需要趋势窗口内完整逐日 Credit（含上月日期），需要新增按 N 天查询逐日 Credit 的接口；本次按需求确认的范围只做本月 1 日至今。
- 不新增请求、不修改价格/折扣数据、不改变「价目/折扣不出服务端」的约束。
- 不影响：Credit KPI 与限额提示、月度 pacing 卡片、模型分布、供应商分布、今日分时、模型明细表、CSV 导出、模型目录卡。
- 后端未重新部署时：面板按旧后端形状走系数回退；若 `/v1/models` 也无系数，则不显示 Credit 副轴与折线，其它图表正常。

## 6. 验收清单

1. 后端口径：`daily[].credit` 之和等于行级 `credit`；某天无生效价目时该天为 `null`；目录外模型不产生逐日字段。
2. 面板（新后端）：今日/本周/本月切换，Credit 折线仅在本月日期出现；tooltip 显示两位小数；深/浅色主题、窄屏均可用。
3. 面板（旧后端）：行级/逐日字段缺省时按目录系数回退，折线求和与 Credit KPI 同口径；无系数时不出现 Credit 副轴。
4. 回归：Credit KPI、限额提示、月度 pacing、模型/供应商/分时图、明细表排序、CSV 导出、主题切换无变化。

## 7. 文件改动

| 文件 | 改动 |
|------|------|
| `functions/ops/vefaas_ops.py` | `credit_for_daily` 返回逐日明细；`by-model` 的 `daily[]` 写入 `credit` |
| `panel/js/app.js` | `buildDailyCreditMap`、趋势图补渲染、`state.cache.trendPeriod` |
| `panel/js/charts.js` | `stackOption`/`trendOption` 支持 Credit 副轴与折线、tooltip 格式化 |
| `panel/index.html` / `panel/css/style.css` | 卡片副标题「Credit 为本月 1 日至今」 |
| `panel/js/api.js` / `opencode-plugin/src/shared.ts` | 契约注释/类型同步 |
| `README.md` / `docs/credit-quota-design.md` | 功能与口径说明 |
