/**
 * BlueRegion Usage panel config template (example)
 * ===============================================================
 * How to use: copy this file to config.js and edit the options below as needed.
 * !! Note: config.js will contain your API Key; do not commit it to git / do not share screenshots of it !!
 * Priority: config saved in the browser's localStorage > config.js.
 */

window.APP_CONFIG = {
  // Gateway URL (required): the base URL of the BlueRegion API gateway, must be a valid http(s) URL
  // Example: 'https://gateway.example.com'; for local integration you can use 'http://localhost:8765'
  gatewayBaseUrl: 'http://localhost:8765',

  // API Key (required): the personal Key issued by the gateway, carried as a Bearer token in requests
  apiKey: 'api-key-xxxxxxxx',

  // Trend chart days (1-15, default 14): only on the "Today" tab, the number of days the trend chart looks back
  trendDays: 14,

  // Theme: auto (follow system) | light | dark, default auto
  theme: 'auto',

  // Large-number abbreviation style: wan (wan = 10^4 / yi = 10^8, default) | intl (K / M / B)
  numberStyle: 'wan',

  // Daily Credit limit (optional): when today's usage exceeds this value, the Credit card shows a red "exceeded" notice.
  // Leave empty (null) for no limit; it can be entered on the web page at first login or in "Configure limits", e.g. 100.
  dailyCreditLimit: null,

  // Weekly Credit limit (optional): the quota for this week's usage.
  weeklyCreditLimit: null,

  // Monthly Credit limit (optional): the quota for this month's usage, also used for the monthly average pacing of the "this month progress bar", e.g. 3000.
  monthlyCreditLimit: null
};
