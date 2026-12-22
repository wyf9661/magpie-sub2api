# magpie-sub2api-at

把 Sub2API 站点接成 Magpie 的模型 provider：**账号级登录**（访问令牌 AT 或邮箱密码），
**只读同步账号下已有 API Key**（不会创建、删除或修改上游 Key），读取钱包余额并按 Key
的分组合并模型，保留每日签到钩子，并支持按站点配置余额查询与签到端点路径。

## 功能

- **账号级登录**：站点 + `accessToken`（+ 可选 `refreshToken`），也兼容上游的邮箱 + 密码登录。
  AT 过期时使用 `refreshToken` 续期，并安全写回轮换后的 access/refresh token。
- **余额**：默认 `GET /api/v1/auth/me`，按钱包余额而不是单个 Key；站点可配置同源余额查询路径。
- **多 Key（只读）**：仅通过 `GET /api/v1/keys` 分页读取账号下已有 Key；每个 Key 的模型分别读取后合并；
  跨分组同名模型带 `@sub2api:g<组>` 后缀，避免路由到错误的分组。代码中没有创建、删除或修改 Key 的调用路径。
- **模型**：`/v1/models`；按模型名和分组选择协议（Anthropic Messages / OpenAI Responses /
  Chat Completions / Gemini）。
- **旧账号**：只有 API key + `baseURL` 的账号仍可用于推理（site 回退 `baseURL`）。
- **每日签到**：默认使用 `GET /api/v1/redeem/checkin/status` 读取状态，`POST /api/v1/redeem/checkin` 领取；
  站点可配置同源状态/领取路径。状态未知、需要验证或上游响应歧义时 fail closed。

## 登录

```sh
magpie plugin login sub2api 1   # 邮箱 + 密码（上游方式，仅同步现有 Key）
magpie plugin login sub2api 2   # 访问令牌 AT + refresh token（本项目新增）
```

方法 2 的提示：站点根地址 → `accessToken` → `refreshToken`（可选）→ 协议 →
余额查询路径（可留空）→ 签到状态路径（可留空）→ 签到领取路径（可留空）。
令牌可在站点登录后从浏览器 Local Storage 复制；`accessToken` 过期时插件用
`refreshToken` 续期（刷新会轮换 refresh token，插件会写回）。

## 自定义端点路径

可在登录时或已有账号 metadata 中配置：

- `usagePath` / `usageUrl`：余额查询路径，默认 `/api/v1/auth/me`。
- `checkinStatusPath` / `checkinStatusUrl`：签到状态路径，默认 `/api/v1/redeem/checkin/status`。
- `checkinClaimPath` / `checkinClaimUrl`：签到领取路径，默认 `/api/v1/redeem/checkin`。

所有自定义值都必须解析为与站点同源、根相对的路径；拒绝跨域 URL、userinfo、query、fragment、
点段、反斜杠、控制字符、空字节和双斜杠等不安全形式。校验在本地完成，失败时不发请求、不回显凭据。

## 安装

```sh
magpie plugin add github:wyf9661/magpie-sub2api-at
# 或本地目录
magpie plugin add ./plugins-local/sub2api-account
```

provider id 仍是 `sub2api`，模型名 `sub2api/<model>`。

## 与上游的关系

本项目基于 [gufeng0/sub2api-magpie-plugin](https://github.com/gufeng0/sub2api-magpie-plugin)
（MIT，基准提交 `c16b0d7`）。已扩展 AT/RT 登录与轮换、只读 Key 同步、自定义余额/签到端点路径
以及本地路径安全校验。详见 [ATTRIBUTION.md](./ATTRIBUTION.md)。

## 许可

MIT。上游版权声明保留在 `LICENSE` 和 `ATTRIBUTION.md`。
