# 图表网格布局卡死修复 设计文档

## 1. 现象

- 「今日 → 本周/本月 → 今日」切换后，**每日用量趋势 + 模型分布撑满整页宽，今日分时 + 供应商分布被顶到右侧**（容器横向溢出）。
- 反复往返切换时趋势卡**逐次变宽**（棘轮效应，每轮约 +右列宽+列间距，1280px 视口实测 1232 → 1854 → 2476…）。
- 用户体感为「点刷新后排版变化」：请求在途时切换周期被静默吞掉，布局翻转推迟到下一次刷新点击才生效。
- 窗口宽度跨越 1024px 断点（分屏、最大化/还原）复现同样的卡死，且卡死后**只有 F5 能恢复**——刷新按钮、窗口 resize 均无效。

## 2. 根因

### 2.1 布局卡死：流内固定像素宽画布 + `1fr` 的自动最小值

- zrender（ECharts 5 canvas 渲染层）`createRoot()` 在图表容器内插入画布根节点：`position: relative`（**在文档流内**）且 `width: NNNpx` **写死像素**。它参与父级网格的 min-content 计算。
- `panel/css/style.css` 的 `.charts-grid` 用 `grid-template-columns: 1fr 1fr`。CSS 规范中 `1fr` ≡ `minmax(auto, 1fr)`：**列的最小尺寸 = 内容 min-content = 画布像素宽**。
- 周/月视图趋势通铺（`no-hourly`）或 <1024px 单列时，容器变宽 → ResizeObserver 触发 `chart.resize()` → 画布像素宽同步长到全宽。
- 切回两列时，列想收缩，但地板被旧画布像素宽钉死 → 列保持全宽 → 左列两卡撑满、右列两卡被顶出。
- **自愈闭环失效**：卡死前后趋势容器宽度不变（1202→1202）→ RO 无事件可报；`chart.resize()` 读到的是卡死后的容器宽度，写回同值；窗口 resize 的 `resizeAll()` 同理。故刷新/缩窗均无法恢复，仅 F5 重新 init 可解。
- 棘轮：卡死后两列总宽已超出容器；再次通铺时趋势卡横跨两条膨胀列，宽度 = 轨道1+间距+轨道2，RO 撑画布到该宽 → 切回两列后轨道1被钉到更大值，循环放大。

### 2.2 取数竞态：`loadAll` 的 `inFlight` 早退

- `loadAll()` 开头 `if (state.inFlight) return`：请求在途时用户切换周期，`state.period` 已变但布局翻转与取数**被静默跳过**——切换效果推迟到下一次 `loadAll`（通常是刷新点击），即「点刷新才看到排版变化」的直接来源。
- `fetchAll` 按发起时刻的旧周期取数，`.then` 里渲染与 `CACHE.saveUsage` 读取的是**切换后的** `state.period`——旧周期数据被写进新周期缓存键（如本周 summary 落到 `month:summary`），之后离线秒开 / 403 回退时会串数据。

## 3. 修复方案

### 3.1 CSS：`minmax(0, 1fr)`（`panel/css/style.css`）

- ≥1024px 两列：`1fr 1fr` → `minmax(0, 1fr) minmax(0, 1fr)`；<1024px 单列基础规则同步修改。
- 语义：显式声明「列可收缩到内容以下」，旧画布像素宽不再构成地板；容器真实变窄时 RO 正常触发、画布正常跟随。KPI 网格与模型目录网格不受此机制影响（无画布 / `overflow: hidden` 已使 min-content 归零），不动。

### 3.2 charts.js：隐藏卡片跳过 0×0 resize

- RO 回调与 `resizeAll()` 跳过 `clientWidth === 0` 的容器（周/月视图下 `display:none` 的分时卡），避免隐藏→显隐往返时的无意义 resize。

### 3.3 app.js：过期结果丢弃补跑 + resize 兜底

- `loadAll` 开始时捕获 `period`；`.then` / `.catch` 开头若 `state.period !== period`，整批结果丢弃（不渲染、不落缓存）并按新周期自动补跑 `loadAll()`。补跑时 `state.inFlight` 已复位，无递归风险。
- 布局翻转（`no-hourly` 切换）后 `requestAnimationFrame` 补一次 `resizeAll()`，覆盖不支持 ResizeObserver 的老浏览器。
- `manualRefresh` 在请求在途时直接返回：不启动 10 秒冷却（旧行为点了个寂寞还锁 10 秒）。

## 4. 文件改动清单

| 文件 | 改动 |
|---|---|
| `panel/css/style.css` | `.charts-grid` 两处 `1fr` → `minmax(0, 1fr)`（含注释） |
| `panel/js/charts.js` | RO 回调 / `resizeAll` 跳过 0 宽容器 |
| `panel/js/app.js` | `loadAll` 捕获周期 + 过期丢弃补跑（then/catch）+ rAF resizeAll + 刷新冷却守卫 |

## 5. 验收要点

1. 今日↔本周↔本月反复切换 ≥3 轮：趋势卡在「通铺全宽 ↔ 半宽」稳定往返，两列始终等宽（`getComputedStyle(.charts-grid).gridTemplateColumns` 两值相等），无逐次变宽。
2. 窗口 1280→900→1280（跨 1024 断点）：单列 ↔ 两列正确往返。
3. 请求在途时（summary 接口人为延迟 2.5s）切换到本月：等待后 KPI 显示**本月**数据，布局为月度通铺；localStorage 快照 `month:summary` 为月度数据、`today:summary` 仍为今日数据（无串写）。
4. 在途时点刷新：不启动冷却倒计时。
5. 回归：正常加载、主题切换（dispose/重建）、403 回退缓存、401 退回引导等路径行为不变。

## 6. 边界与风险

- `minmax(0, 1fr)` 允许列收缩到内容以下：本网格内容为图表（本就应跟随容器）与短标题，无可换行长文本，无截断风险。
- 丢弃补跑会多发起一轮请求（旧结果作废）：仅在「在途切换」这一异常路径发生，成本可接受；换来的是渲染与缓存的一致性。
- RO 在部分隐藏页面（如后台标签）投递延迟属浏览器行为，rAF + 窗口 resize 双兜底后页面可见时必然收敛。

## 7. 修订记录

- 2026-10-28：初版（布局卡死 + 取数竞态两项修复）。
