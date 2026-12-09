# Technology stack

| Component | Technology | Purpose |
| --- | --- | --- |
| Runtime | Node.js >=22, ES modules | CLI tasks, Zendesk webhook server, filesystem persistence |
| Automation | Playwright | Chromium task execution and offline browser tests |
| HTTP | Node built-in `fetch` and `http` | Procare partner-details API, Zendesk OAuth/Ticketing API, webhook receiver |
| Tests | Node `node:test` + Playwright | Business regressions with offline fixtures |
| Storage | Private `output/` and `.state/` folders | Reports, browser profiles, shared lock, Zendesk token and job ledger |

There is no added runtime dependency, database service, cloud deployment or AI SDK.

Application origins and approved authentication origins are fixed in `src/browser.mjs`, `src/integrations/*` and `config/*.json`. Credentials and tokens live only in the local `.env` and `.state/`.
