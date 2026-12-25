# magpie-sub2api

把每个 Sub2API 站点注册为 Magpie 的**独立供应商列表项**：每个站点拥有自己的 provider ID、账号登录、模型目录、余额、签到和请求路由；首次兼容旧账号的站点继续使用 `sub2api`，后续站点使用 `sub2api-site-*`。账号级登录支持访问令牌 AT 或邮箱密码，**只读同步账号下已有 API Key**（不会创建、删除或修改上游 Key）。

## 站点与 provider

- 入口通过具名 `site00`–`site99` 槽位读取 `plugin-auth.json` 中的站点，按站点 URL 分组并注册独立 provider；同一站点不会重复注册。额外保留一个 `sub2api-add` 槽位用于登录添加新站点。
- 已存在的首个站点保留 provider ID `sub2api`，便于兼容旧路由；其他站点按 `sub2api-site-01`、`sub2api-site-02` 等独立展示。
- 每个 provider 只接受绑定站点的登录输入；已绑定 provider 不允许通过登录表单改绑到另一个站点。
- 站点 provider 使用 `single: true`，同一 provider 的重复登录复用该站点账号，不会把多个站点重新聚合到同一列表项。
- 旧的 `sub2api#...` 认证记录会在对应站点槽位首次加载时迁移到该站点 provider ID；凭据仍由 Magpie 原生 auth store 保存。

## 功能

- **账号级登录**：站点 + `accessToken`（+ 可选 `refreshToken`），也兼容上游的邮箱 + 密码登录。
  AT 过期时使用 `refreshToken` 续期，并安全写回轮换后的 access/refresh token。
- **余额**：默认 `GET /api/v1/auth/me`，按钱包余额而不是单个 Key；站点可配置同源余额查询路径。
- **多 Key（只读）**：仅通过 `GET /api/v1/keys` 分页读取账号下已有 Key；每个 Key 的模型分别读取后合并。
  同一模型只暴露一个干净的模型 id（上游模型名，不带分组后缀）；请求按账号 metadata 的 `preferredGroups`
  （分组名或分组 ID 的列表，字符串或数字均可，如 `["公益","稳定"]`）顺序依次尝试各分组的 Key，遇到 429/5xx/401/403/404/408
  或网络错误自动切换到下一个候选 Key。只有不同分组使用不同协议（Anthropic/OpenAI 等）时才保留
  `@sub2api:g<组>` 命名空间，保证每个路由 id 唯一且协议匹配。代码中没有创建、删除或修改 Key 的调用路径。
- **模型**：`/v1/models`；按模型名和分组选择协议（Anthropic Messages / OpenAI Responses /
  Chat Completions / Gemini）。迁移 GPT 站点时默认固定为 OpenAI Responses。
- **请求兼容**：Responses 请求会删除 `previous_response_id`、设置 `store:false`，并把 system/developer 输入提升为 `instructions`；Claude 模型补充所需的 CLI 身份。账号 metadata 可保存 `userAgent` 和安全的 `requestHeaders`，模型列表与推理请求都会使用。
- **旧账号**：只有 API key + `baseURL` 的账号仍可用于推理（site 回退 `baseURL`）。
- **每日签到**：默认使用 `GET /api/v1/redeem/checkin/status` 读取状态，`POST /api/v1/redeem/checkin` 领取；
  站点可配置状态/领取路径，也可配置独立的签到站点地址（`checkinSite`，默认与 API 站点同源）。状态未知、需要验证或上游响应歧义时 fail closed。

## 登录

```sh
magpie plugin login sub2api 1   # 邮箱 + 密码（上游方式，仅同步现有 Key）
magpie plugin login sub2api 2   # 访问令牌 AT + refresh token（本项目新增）
```

方法 2 的提示：站点根地址 → 站点显示名称（可留空）→ `accessToken` → `refreshToken`（可选）→ 协议 →
余额查询路径（可留空）→ 签到站点地址（可留空）→ 签到状态路径（可留空）→ 签到领取路径（可留空）。
令牌可在站点登录后从浏览器 Local Storage 复制；`accessToken` 过期时插件用
`refreshToken` 续期（刷新会轮换 refresh token，插件会写回）。

## 自定义端点路径

可在登录时或已有账号 metadata 中配置：

- `usagePath` / `usageUrl`：余额查询路径，默认 `/api/v1/auth/me`。
- `checkinSite`：可选的独立签到站点根地址（如 `https://checkin.example.com`），与 API 站点同校验（HTTPS、无 userinfo/query/hash）；设置后签到状态、领取及它们的 `checkinStatusPath`/`checkinClaimPath` 只走该地址，留空默认与 API 站点同源。
- `checkinCookie`：可选的签到站点会话 Cookie；去掉首尾空白后作为 `Cookie:` 头发送（≤4096 字符、仅可打印 ASCII；控制字符或非 ASCII 直接判无效、不发请求）；只随签到请求（状态/领取/复核）发送，不会出现在余额、密钥或模型请求上。独立签到站用自己的会话（如 LinuxDo 登录）时需要它；Cookie 失效时签到返回「check-in site sign-in expired」。
- `checkinClaimBody`：可选的签到领取 POST 的 JSON 请求体（浅层对象，1–16 个键，键 `^[A-Za-z][A-Za-z0-9_]{0,63}$`，值为字符串（≤200 字符、无控制字符）/有限数字/布尔）；默认不发送请求体。
- `checkinStatusPath` / `checkinStatusUrl`：签到状态路径，默认 `/api/v1/redeem/checkin/status`。
- `checkinClaimPath` / `checkinClaimUrl`：签到领取路径，默认 `/api/v1/redeem/checkin`。
- `usageStatsPath` / `usageStatsUrl`：可选的累计/今日用量统计路径；读取 `total_actual_cost`、`today_actual_cost`、`today_requests`、`today_tokens`。
- `checkinFormat`：迁移站点可设为 `panel`、`redeem`、`signin`、`custom`、`claim`、`perks` 或 `history`，分别解析对应站点的状态/领取响应；`history` 解析 `{ok, records:[{date, amount}]}` 台账（今日有记录即已签，按 UTC+8 日期判断），领取读 `{ok, amount}`；`none` 表示站点没有签到。
- `preferredGroups`：可选，分组名或分组 ID 的数组（字符串或数字均可，如 `["公益", "稳定"]`、`[14, 8]`）；同名模型在多个分组都可用时按此顺序优先选 Key，未列出的分组排在后面。

除 `checkinSite` 外，所有自定义路径都必须解析为与对应站点（默认 API 站点，签到路径为 `checkinSite`）同源、根相对的路径；拒绝跨域 URL、userinfo、query、fragment、
点段、反斜杠、控制字符、空字节和双斜杠等不安全形式。校验在本地完成，失败时不发请求、不回显凭据。

## 从 GPT 插件迁移

仓库提供迁移脚本。默认只读 dry-run，只有显式加 `--apply` 才会修改 Magpie 的
`plugin-auth.json`、`providers.json` 和 `settings.json`：

```sh
node scripts/migrate-gpt-auth.mjs --config-dir /data/magpie/config
node scripts/migrate-gpt-auth.mjs --config-dir /data/magpie/config --apply
```

脚本会把已完成兼容性核对的 GPT 站点的分组 Key、AT/RT、Responses 协议、User-Agent、余额统计路径和签到格式转换到独立的 `sub2api-*` provider，并同步活动路由组。它只复制已有 Key，不创建、删除或修改上游 Key；应用前应先确认 dry-run 的站点、Key 数量和 `skippedRecords`。

迁移白名单是保守的：当前 `omniai` 因模型、余额和签到接口的只读请求均返回 403，会明确列在 `skippedRecords` 中并继续留在 GPT 插件；脚本不会把它误迁移。

## 安装

```sh
magpie plugin add github:wyf9661/magpie-sub2api
# 或本地目录
magpie plugin add ./plugins-local/sub2api-account
```

provider id 首站仍是 `sub2api`，其他站点使用 `sub2api-site-*`；模型名分别是
`sub2api/<model>` 或 `<site-provider-id>/<model>`。

## 与上游的关系

本项目基于 [gufeng0/sub2api-magpie-plugin](https://github.com/gufeng0/sub2api-magpie-plugin)
（MIT，基准提交 `c16b0d7`）。已扩展 AT/RT 登录与轮换、只读 Key 同步、自定义余额/签到端点路径
以及本地路径安全校验。详见 [ATTRIBUTION.md](./ATTRIBUTION.md)。

## 许可

MIT。上游版权声明保留在 `LICENSE` 和 `ATTRIBUTION.md`。
