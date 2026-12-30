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

## Third-party icon

The provider and Magpie marketplace icons use the official Sub2API logo, unchanged, from
[`Wei-Shaw/sub2api/assets/logo.svg`](https://github.com/Wei-Shaw/sub2api/blob/07309401b38b37b62a89d184bf4b4094eb3efc71/assets/logo.svg)
at upstream commit `07309401b38b37b62a89d184bf4b4094eb3efc71` (Git blob
`aae9dae91354303488a6b186493a0220818222fc`). The upstream repository is licensed under LGPL-3.0; see its
[LICENSE](https://github.com/Wei-Shaw/sub2api/blob/07309401b38b37b62a89d184bf4b4094eb3efc71/LICENSE).
