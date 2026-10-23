---
description: BlueRegionUsage 用量 KPI（today/week/month）
subtask: true
---
调用 bru_usage 工具查询 BlueRegionUsage 个人 API 用量（window 参数使用：$ARGUMENTS，为空则 today）。
然后用简洁的 markdown 呈现返回的 KPI，要求：
- 标题注明统计窗口（今日 / 本周 / 本月）；
- KPI 列表：总 Tokens（输入 / 缓存命中 / 输出拆分）、请求数、缓存命中率；
- 模型用量 Top3（Tokens 与占比）；
- Credit 估算与限额：有限额时用文本进度条（如 █████░░░░░░）展示已用百分比，超限明显标注；
- 数据必须严格来自工具返回，禁止编造；字段缺失时显示 --。
工具报错时原样转述错误信息（含 code），并提示可能的配置问题（BRU_BASE_URL / BRU_API_KEY）。
