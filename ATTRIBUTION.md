# Attribution

Derived from [gufeng0/sub2api-magpie-plugin](https://github.com/gufeng0/sub2api-magpie-plugin)
(MIT), base commit `c16b0d7` (2026-11-30, "feat: sync and manage Sub2API model keys").
Copyright (c) 2026 the upstream contributors. Licensed under the MIT License (see LICENSE).

## Changes in this project

1. `index.mjs`
   - import `authenticatedRequest`;
   - add `AT_PROMPTS` and a second auth method "Sub2API 访问令牌（AT）":
     site + access token (+ optional refresh token), validate via `/api/v1/auth/me`,
     then reuse upstream `authorizeUse()`;
   - add `siteOf(auth)` fallback from `site` to `baseURL`/`baseUrl`/`url`
     for legacy key-only accounts.
2. `internal.mjs`
   - `credentials()` falls back to the same fields, so legacy accounts report
     "sign-in required" instead of "site URL invalid".

Unchanged: key sync, group-aware model IDs, `/v1/usage` windows, balance, check-in hook.
