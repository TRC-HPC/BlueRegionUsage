# BlueRegion Usage

面向 LLM API 网关最终用户的**轻量级个人运营小系统**：用户只需持有自己的 API Key，即可查询个人 Token 用量、趋势、模型分布等数据，并通过一个零构建的静态 HTML 面板可视化呈现。

整套方案**不新增任何基础设施**——复用 API 网关 + 函数服务 + 监控数据链路即可跑通。另有 [opencode 用量追踪插件](opencode-plugin/) 可把用量查询带进编码现场。

## 快速开始

1. 下载或克隆本仓库；
2. **双击打开 [`panel/index.html`](panel/index.html)——这就是看板入口**，纯静态页面，无需构建、无需启动任何服务；
3. 首次打开会进入引导视图，填入你的**网关地址**（`gatewayBaseUrl`）和**个人 API Key**，勾选「记住配置」即进入看板；
   - 也可以预先复制 `panel/config.example.js` 为 `panel/config.js` 并填写同样两项，之后双击 `index.html` 直达看板；
   - `panel/config.js` 含你的私有凭证，已被 `.gitignore` 忽略，请勿提交或截图分享。

> 提示：通过 `http://` 打开页面时 API Key 会以明文随请求传输，建议使用 `file://` 直接双击或 `https://` 托管访问。

## 为什么做这个项目

OpenAI、Anthropic 等大厂的用量查询均要求管理级 Key（Admin Key），普通推理 Key 无法查询自己的用量。"**用自己的 API Key 查自己的用量**"是 OpenRouter、LiteLLM、new-api 等网关验证过的标杆能力，也是个人开发者最朴素的需求。本项目把这套能力以最小成本落地，并开源给生态伙伴共同完善。

## 总体架构

```
用户浏览器（静态 HTML 面板，config.js 配置自己的 API Key）
   │  Authorization: Bearer <用户自己的 API Key>
   ▼
API 网关（独立路由，key-auth 认证 + 限流，鉴权通过后注入消费者 ID）
   ▼  仅携带消费者 ID，用户凭证不离开网关鉴权层
函数服务 Webserver 函数
   ▼  Prometheus HTTP API（Instant Query，平台内部服务间授权，无需凭证）
托管 Prometheus（网关访问日志聚合后的用量指标）
```

- **身份即凭证，凭证止于网关**：网关 key-auth 校验通过后，将消费者 ID 注入请求传给函数；函数仅以消费者 ID 作为指标查询的 consumer 过滤值，用户天然只能查到自己的数据。用户 API Key 全程不进入函数服务——对函数而言，这只是一次普通的网关调用。
- **全链路零凭证流转**：函数查询监控数据源走云平台内部服务间授权（VeFaaS ↔ VMP），无需配置、传递任何访问凭证，也没有凭证可能泄露。
- 当前实现基于火山引擎（VeFaaS 函数服务 + APIG 网关 + VMP 托管 Prometheus），思路可平移到任意"网关 + 函数 + Prometheus 兼容数据源"的组合。

## 目录结构

```text
functions/
├── ops/             # /v1/usage/* 个人用量查询 API（summary / daily / daily-credit / hourly / hourly-credit / by-model / by-provider / performance）
│   ├── vefaas_ops.py
│   ├── discount.example.json   # 厂商折扣模板（复制为 discount.json 随部署包注入，严禁提交）
│   └── run.sh
└── models/          # /v1/models 模型目录函数（与具体目录耦合，gitignore，需自建；可选，缺失时面板自动降级）
panel/               # 零构建静态可视化面板（原生 JS + ECharts CDN）
├── index.html       # ★ 看板入口：双击打开即用（引导视图 + 面板视图）
├── config.js        # 用户私有配置（gitignore，由 config.example.js 复制而来）
├── config.example.js
├── css/  js/
opencode-plugin/     # OpenCode 编辑器用量追踪插件（命令 / 工具 / TUI 侧栏）
docs/                # 设计文档（Credit 计量与限额等）
deploy/              # 部署辅助脚本
```

## 面板功能

- 今日 / 本周 / 本月（UTC+8 日历对齐）三周期切换，KPI 环比徽章（较昨日 / 上周 / 上月）
- Credit 用量：服务端按日分段计量——Σ 逐日[（未命中×输入价 + 命中×缓存价 + 输出×输出价）× 厂商折扣]，单价单位 Credit/百万 tokens，跨价格变更自动分段；随 by-model 行级下发，价目缺失时自动降级（旧后端系数回退或 `--`）
- 输入 Tokens 按 OpenAI 规范拆分：缓存未命中 / 缓存命中 / 输出分别展示
- Credit 限额提醒：可配置每日 / 每周 / 每月限额（config.js 或页面内「配置限额」），Credit 卡显示离限额差额（未超绿 / 超出红）；「本月 Credit 消耗速度」卡片以满格 = 月限额的进度条 + 匀速基准竖线（月限额 ÷ 当月天数 × 第几天）对比实际消耗，并给出按当前日均速度外推的月底用量预估，预估超限橙色、已超月限额橙色闪烁（设计见 docs/credit-quota-design.md）
- 每日趋势、今日分时、模型分布、供应商分布图表，密集标签自动抽稀防重叠；每日趋势图叠加**与横轴同范围的逐日 Credit 折线**（`/v1/usage/daily-credit`，含跨月日期；右侧独立副轴，tooltip 显示两位小数），今日分时图叠加**逐时 Credit 折线**（`/v1/usage/hourly-credit`，同一组小时桶）
- 模型明细表：Tokens / Credit 两组四列对齐展示（输入未命中 / 缓存命中 / 输出 / 合计，分组底色区分），列排序 + CSV 导出（同结构，模型名称列之后紧跟模型 ID 列）
- 可用模型侧栏：贴页面最左侧、可展开 / 收起到侧边的两列纵向列表（模型 / Credit 系数，默认按价格从低到高），展收侧栏时**中间内容位置与宽度保持不变**（不跟随跳动、图表不重排）；排序直接点列头（三态循环：不排序 → 正序 → 倒序，两列互斥）；**模型列头右侧紧挨着本地模糊搜索框**（按模型名 / ID / 归属方过滤，纯前端不发请求，支持空格分词与子序列匹配，Esc 或 ✕ 清空）；系数色阶青绿 = 便宜 → 橙红 = 贵；排序与展开状态记入 localStorage
- 手动刷新（10s 冷却），浅色 / 深色 / 跟随系统主题，纯静态零构建

## 配套 /v1/models 端点（需自建）

面板除 `/v1/usage/*` 外还调用网关上现有的 `GET /v1/models`（OpenAI 兼容模型列表），用于连通性检测与模型目录展示。本项目使用的定制版与具体模型目录耦合，未包含在本仓库。如需完整体验，请自建返回如下形状的端点：

```json
{
  "object": "list",
  "consumer": "api-key-xxxxxxxx",
  "data": [
    {"id": "your-model", "name": "你的模型", "object": "model", "created": 1700000000, "owned_by": "you",
     "credit": 1.23,
     "credit_history": [{"from": "2026-08-01", "credit": 1.23}]}
  ]
}
```

- `consumer`：回显当前消费者 ID（网关在 key-auth 通过后注入身份头，函数回显即可）；
- `name`（可选）：模型展示名，面板「可用模型」栏**与明细表 / 模型分布图**统一显示它（缺失时回退 `id`）；明细表悬停仍可看真实 `id`，同名冲突（同一模型被不同厂商前缀拆成多行）时补 `（厂商）` 消歧；
- `object` / `created` / `owned_by`（可选）：OpenAI 兼容字段，展示在模型详情浮层里（`created` 为秒级时间戳，面板格式化为本地时间）；
- `credit` / `credit_history`（可选）：模型计量系数及其版本历史（区间语义 `[from, 下一条 from)`）。仅旧版计量链路回退用——新版 Credit 由 `/v1/usage/by-model` 行级 `credit` 字段直接下发，系数不再参与新面板计算。面板会在系数后括注其**生效起始日**（`credit_history` 中最后一条 `from <= 今天` 的记录）。
- **其他自定义字段也会显示**：除上述字段外，接口返回的任意标量字段（如 `context_length`、`description`、`supports_vision`）会原样列在详情浮层「接口返回的其他字段」中；对象/数组折叠成一行 JSON（超 400 字符不展示）。

**鼠标悬停在「可用模型」任意一行上即弹出详情浮层**（整行只有一个悬浮交互，名称区/系数区都算），展示该模型 /v1/models 返回的全部字段、当前系数与生效日、系数版本历史（当前区间高亮）；浮层可移入继续阅读与滚动，移出自动收起，Esc 亦可关闭。行内元素不再挂原生 `title` 提示，避免与浮层叠加成两套提示。

缺少 `consumer` / `credit` 字段时面板自动降级（用量查询不受影响，连通徽标降级为 `--`）。

## Credit 计量与价目

`/v1/usage/by-model` 每行携带服务端算好的 `credit`（窗口 Credit 用量，目录外/无折扣的模型为 `null`），`daily[]` 逐日明细还携带当日 `credit`（该日无生效价目/折扣为 `null`，旧后端无该字段）；`/v1/usage/daily-credit?days=N` 与 `/v1/usage/hourly-credit?hours=N` 分别提供与 `daily` / `hourly` 同范围的逐日、逐时 Credit（面板趋势/分时图主路径，旧后端缺失时回退/隐藏）。折后价 = **目录价 × 厂商折扣**，两段分离：

- **目录价（公开）**：按模型维度（与厂商无关，不同厂商同目录模型同价），内置于 `vefaas_ops.py` 的 `CATALOG_PRICES`，结构 `{"<目录模型>": [{"from": "YYYY-MM-DD", "input": x, "cached": y, "output": z}, ...]}`，生效日升序、区间语义 `[from, 下一条 from)`，单位 Credit / 百万 tokens（折扣前）；属公开信息，直接在代码中维护；
- **厂商折扣（商务敏感）**：按 `厂商 × 目录模型` 维度维护在 `discount.json`（唯一日常维护对象），结构 `{"<厂商>": {"<目录模型>": [{"from": "YYYY-MM-DD", "factor": 系数}, ...]}}`；厂商键为 VMP provider label（中文名），归属查询时从 VMP 天然获得；部署时复制 [`discount.example.json`](functions/ops/discount.example.json) 为 `functions/ops/discount.json` 并随函数部署包注入，该文件已被 `.gitignore` 锚定忽略，**严禁提交**；
- 模型 label 与目录键对应：精确命中，或 `厂商/` 前缀 + 目录键结尾（如 `volcengine/deepseek-v4.1-flash` → `deepseek-v4.1-flash`）；
- 折扣/折后单价不出服务端，面板只接收算好的 `credit` 数值；折扣表缺失或某模型无条目时对应行 `credit` 为 `null`（显示 `--`，不会静默按原价计量），其余功能不受影响。

## opencode 用量追踪插件

[opencode-plugin/](opencode-plugin/) 是配套的 OpenCode 编辑器插件，把用量查询带进编码现场：

- `/usage`、`/usage week`、`/usage month` 命令与 `bru_usage` 工具，回答内嵌 TUI 用量卡片（Tokens / Credit 限额进度）
- TUI 侧栏常驻区块 + 定时快照，Credit 达限额时主动播报提醒（快照 diff 去重，不重复刷屏）
- Credit 优先直读服务端新口径，旧后端自动回退目录系数估算（与面板同源三级降级逻辑）

安装与配置见 [opencode-plugin/README.md](opencode-plugin/README.md)。

## Roadmap

- [x] `/v1/usage/*` 个人用量查询函数（已实现并上线运行，内置 mock 模式可无依赖本地开发）
- [x] `panel/` 零构建静态可视化面板（已实现，与 usage API 联调通过）
- [x] opencode 用量追踪插件（已合并，Credit 新/旧口径双适配）
- [ ] `/v1/quota`、`/v1/announcements` 等更多个人运营接口
- [ ] 其他网关 / 函数平台 / Prometheus 兼容数据源的适配

## 部署前提

1. 支持 Webserver 模式的函数服务（本示例使用火山引擎 VeFaaS）：函数以 `python3 vefaas_*.py` 启动，监听 `VEFAAS_PORT` 环境变量指定的端口；
2. API 网关：为函数配置路由转发，用量类接口需绑定 key-auth 类认证插件与限流插件；
3. Prometheus 兼容数据源：存有带 `consumer` 标签的用量指标（本方案指标由网关访问日志经日志服务定时 SQL 聚合写入）；函数到数据源采用云平台内部服务间授权（如火山 VeFaaS ↔ VMP），无需配置访问凭证。

## 安全约定

- 本仓库**不包含、也不接受**任何真实凭证（API Key、AK/SK、域名、实例 ID）。方案本身运行时也不依赖任何凭证配置：用户凭证止于网关鉴权层，函数到数据源走平台内部服务间授权。
- `panel/config.js`（用户私有配置）已在 `.gitignore` 中忽略，请勿强制提交。
- 提交前建议运行 `gitleaks` 等工具自查。

## 贡献者致谢

感谢以下社区贡献者（按 PR 合入时间序）：

- **zhangquanhui_k** —— Credit 限额提醒与月消耗 pacing 进度条（日 / 周 / 月限额配置、日均分摊累计进度对比，PR #1）
- **leewang** —— 本月 Credit 消耗速度进度条重设计（满格 = 月限额 + 匀速基准线 + 月底用量外推，PR #3）
- **喵小决** —— opencode 用量追踪插件（`/usage` 命令、`bru_usage` 工具、TUI 侧栏与限额播报，PR #2）
- **ozvale（吴志文）** —— 可用模型侧栏改造与展示增强（贴左可收起的两列列表 + 列头三态排序，PR #7；模型名称展示、系数生效日、列头本地模糊搜索、整行悬浮详情、主体区名称统一与展收不位移，PR #9）

## 参与贡献

欢迎生态伙伴一起完善：更多个人运营接口、面板体验优化、其他网关/函数平台的适配。请通过 Issue 交流想法、PR 提交代码。

## License

[Apache-2.0](LICENSE)
