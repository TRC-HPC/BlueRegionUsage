---
description: BlueRegionUsage usage KPIs (today/week/month)
subtask: true
---
Call the bru_usage tool to query the BlueRegionUsage personal API usage (the window parameter uses: $ARGUMENTS; if empty, use today).
Then present the returned KPIs in concise markdown, with these requirements:
- State the statistics window in the title (today / this week / this month);
- KPI list: total Tokens (split into input / cache hit / output), request count, cache hit rate;
- Top 3 models by usage (Tokens and share);
- Credit estimate and limit: when a limit exists, show the used percentage with a text progress bar (e.g. █████░░░░░░), and mark an exceeded limit prominently;
- Data must strictly come from the tool's return; fabrication is forbidden; when a field is missing, show --.
If the tool reports an error, relay the error message verbatim (including the code), and point out possible configuration problems (BRU_BASE_URL / BRU_API_KEY).
