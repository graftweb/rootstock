# Rootstock 可行性分析与设计报告

> 状态：**可行性分析 v1（待评审）**。日期：2026-12-25。
> 这是立项前的历史文档，其中的接口名与错误码是当时的草案（例如 `E_INVALID_REQUEST`、`E_QUOTA`、`appPermissions`），以 [docs/guide](../guide/README.md) 与 `api/` 为准。
> 标【核实】/⚠ 的平台限额、价格、beta 状态来自调研时的公开资料，立项前须按最新文档与 PoC 复核。

## 文档结构

| 文件 | 内容 |
|---|---|
| 本文 | 结论、目标与边界、总体架构、Rootstock 定义的接口、统一清单、端到端流程、关键决策、同类方案、风险、MVP 与路线、待决问题 |
| [A-runtime.md](A-runtime.md) | 附录 A · 运行时与部署：执行模型对比、Worker 契约、包格式、动态发布、资源限制、多租户、egress、平台适配层 |
| [B-auth.md](B-auth.md) | 附录 B · 身份与授权：信任根、用户断言、四类主体、有效权力、令牌、Grant/Consent API、App→App、撤销 |
| [C-infra.md](C-infra.md) | 附录 C · 基础设施服务：SQL/Blob/KV/Queue/Cron/Secrets 接口、隔离、迁移、共享、配额、导出 |
| [D-graft-integration.md](D-graft-integration.md) | 附录 D · 与 Graft 的集成：分包、发布与版本偏斜、草稿、Host 代理/直连、AI 描述、自我改进闭环 |

附录中的清单片段是各方向的局部示例，**字段以本文 §5 的统一清单为准**。

---

## 0. 结论摘要

**结论：可行，建议立项。** 需求中的每一项都有成熟的技术积木，Rootstock 的工作主要是"定接口、做取舍、写适配器"，而不是自研运行时或存储引擎。

1. **执行模型**：V8 isolate + Cloudflare Workers 语义（ESM `export default { fetch(req, env, ctx) }` + WinterTC 全局 + Rootstock 定义的 `env` 绑定）。生产首选 **Cloudflare Workers for Platforms**（专为托管第三方代码设计，隔离与限额现成）；自部署用开源的同源运行时 **workerd**。同一个包两端行为一致，这是"自部署 + 平台集成"兼得的关键。
2. **架构**：控制面（发布、Grant、Secrets、配额）/ 数据面（网关 → App Worker → 绑定）分离。**网关是唯一入口与唯一授权点**：验令牌、求有效权力、注入 principal、限额、egress；App Worker 不可直达，App→App 调用也回到网关。这与 Graft"Router 写入 caller、App 不能自称身份"是同一模式。
3. **身份与授权**：Rootstock 不做账号。Host 后端用自己的私钥签**用户断言**，Rootstock 经令牌交换（RFC 8693 子集）换发 5 分钟、单 aud 的 JWT；Host 的"决定"落为两类记录 **AppGrant**（管理员对 App 的授权）与 **UserConsent**（用户对 App 的授权，含离线）。有效权力 = 用户上限 ∩ App 的可委托 Grant ∩ 目标 App 声明的 scope，在网关按请求计算；Grant 现查，撤销不必等令牌过期。离线访问不发 refresh token——App 后端本就在平台内，凭据不出平台。
4. **基础设施**：接口以 Cloudflare 绑定（D1/R2/KV/Queues）为原型、以"最小公分母"定语义：SQL 统一 SQLite 方言、**每 (租户, App) 一库**、只承诺原子 `batch()`（无交互式事务）；KV 最终一致；Cron/Queue 由 Rootstock 调度器统一投递。自部署最小形态是"一个进程 + 一个数据目录"，满足"轻量"。
5. **Graft 集成**：同一 appId、两个产物（`.graft` 给客户端，`.rootstock` 只给 Rootstock）。默认经 **Graft Host 代理**访问后端：来源 App 取自 Router 的 `ctx.caller` 并由 Host 后端签名背书，App 不碰凭据、无需放宽 CSP。草稿后端与 Graft 草稿同构（独立 appId、空数据），单一活动后端语义不被破坏。两边互不依赖，集成只在一个可选适配包里。
6. **主要风险**：(a) 自部署多租户运行 AI 生成代码——workerd 官方声明不是加固沙箱，需叠加进程/容器隔离；(b) 对 Cloudflare 特定产品与限额的依赖；(c) 最小公分母语义（无交互式事务、最终一致 KV）对开发者与 AI 的约束；(d) 单一活动后端下的版本偏斜与迁移兼容；(e) 范围膨胀——六类服务 × 两个适配器 + 授权 + 控制面，必须靠严格的 MVP 与一致性测试套件守住"轻量"。
7. **MVP**：契约（包、Worker、绑定、principal、管理 API、令牌）+ 控制面 + 网关 + SQL/KV/Blob/Secrets/Cron（+简单队列）+ `cloudflare-wfp` 与 `workerd` 单机两个适配器 + 一致性测试套件 + Graft 适配包参考实现。多租户加固自部署、实时/Actor、跨 App SQL 共享等推后。

---

## 1. 目标与边界

### 1.1 目标

Rootstock 为每个 Mini App 提供一个轻量的服务端：

1. Host 后端可**动态发布、激活、回滚**任意 Mini App 的服务端代码（单一活动后端）。
2. **公共身份与授权**：不建账号体系；Host 证明用户身份、Host 做出授权决定，Rootstock 记录并执行。
3. **基础设施**：SQL、文件/对象存储、消息队列、KV、Cron、Secrets，按清单申请、由 Host 裁决、惰性配置。
4. **互操作**：Host 后端（管理员）、Mini App 后端（应用权限）、用户授权的后端（有范围用户权限，可离线）、Client（有范围用户权限，带来源 App）四类主体如何访问彼此。
5. **可移植**：自部署（单机起步）与 Cloudflare 等 Serverless/Edge 平台；**多租户**（多个 Host App）。

### 1.2 Rootstock 定义什么、不定义什么

| Rootstock 定义（接口） | Rootstock 不定义（Host 的行为） |
|---|---|
| 包格式与清单 `rootstock.json` | Host 如何生成/审核代码（AI、人工、CI） |
| Worker 契约与 `env` 绑定接口 | Host 的用户账号、登录、MFA |
| 用户断言格式与令牌交换端点 | Host 如何得出用户权限上限（角色、部门……） |
| Principal 形状（Worker 看到的身份） | 同意弹窗、管理员审批、静默信任等决策流程与 UI |
| 管理 API：发布、Grant/Consent 记录、Secrets、配额、日志、导出 | 何时发布、发布顺序策略、前端更新推送 |
| 网关的 HTTP 入口与错误码 | 计费（Rootstock 只给计量数据） |
| 平台适配层接口（RuntimeAdapter / BindingProvider） | 具体使用哪家云 |

### 1.3 非目标（v1）

自建账号/IdP；容器或非 JS 的执行层（WASM 只作为 JS Worker 内的模块）；长驻进程与 TCP 监听；Node 全量兼容（只按 flag 提供子集）；跨租户 App 调用；交互式 SQL 事务；有状态 Actor/WebSocket（推后，接口预留）；多 Worker 的 App（一个 App 一个入口）。

---

## 2. 总体架构

```text
                   ┌──────────────────────── Host App（租户）────────────────────────┐
                   │ Host 前端 + Graft Host（可选）          Host 后端（信任根）       │
                   │   ├ Mini App iframe … app.call("host","rootstock.fetch")         │
                   │   └ Rootstock 代理（取 ctx.caller 作 azp）── 要令牌 ──► 签 UserAssertion│
                   └────────┬──────────────────────────────────────────┬───────────────┘
                 Bearer 访问令牌（5 min, aud=app:<id>）      管理 API（private_key_jwt）
                            │                                          │
┌───────────────────────────▼──────────── Rootstock ───────────────────▼────────────────────┐
│ 数据面                                                     控制面                         │
│  Gateway（唯一入口/唯一授权点）                            Registry：tenants / apps /      │
│   验令牌 → 解析 tenant/app → 查 Grant/Consent → 求交集      packages(digest) / deployments │
│   → 限额/速率 → 写入 Rootstock-Principal → 调用活动版本      / active 指针（强一致 CAS）     │
│      │                                                      Grant / Consent / Secrets      │
│      ▼                                                      迁移执行器、配额与计量、日志    │
│  App Worker（isolate，不可直达）                            Scheduler：cron / queue 投递   │
│   env.DB / FILES / KV / QUEUE / secrets / env.RS            /__rootstock/events/*          │
│      │ 绑定（专属资源直通；共享物理资源经平台 infra 代理）                                 │
│      │ env.RS.app(x).fetch / host.fetch ──► 回到 Gateway                                   │
│      └ fetch 出站 ──► Egress（默认拒绝，名单 = Grant 中的 net:*，阻断私网）               │
└────────────────────────────────────────────────────────────────────────────────────────────┘
      Cloudflare 映射：dispatch worker + dispatch namespace + outbound worker + D1/R2/KV/Queues
      自部署映射：gateway 进程 + workerd（Worker Loader）+ egress 代理 + SQLite/本地盘(S3)
```

层级与隔离单元：`Tenant（Host App）→ App → Deployment → Isolate`。tenantId 只来自对 Host 签名的验证（iss→tenant 固定映射），绝不来自请求参数；所有存储键、数据库实例、密钥都按 tenantId 分区。

---

## 3. Rootstock 定义的接口（总览）

"定义接口而不定义 Host 的具体行为"落实为以下七个面，各附录给出细节：

| # | 接口面 | 消费者 | 要点 | 详见 |
|---|---|---|---|---|
| I1 | 包格式 `.rootstock` + `rootstock.json` | 构建工具、控制面 | ZIP，内容寻址（digest），与 `.graft` 分离、共享 appId；迁移随包、只前进、带哈希 | §5，A §3.3 |
| I2 | Worker 契约 | App 作者 / AI | `fetch` / `scheduled` / `queue` handler；WinterTC 全局；`compatibilityDate` 锁语义；`defineWorker()` 提供 `ctx.principal` | A §3.1 |
| I3 | 绑定接口 | App 作者 / 适配器 | `SqlDatabase`(D1 子集) / `BlobStore`(R2 子集) / `KvStore` / `Queue` / secrets / `env.RS`（principal、App→App、asUser、host） | C §3.3，A §3.1 |
| I4 | 身份：用户断言 + 令牌交换 + 访问令牌 | Host 后端、网关 | Host 私钥签 `UserAssertion`；`POST /v1/token`（RFC 8693 子集）；JWT `at+jwt`，EdDSA/ES256，单 aud | B §3.2、§4 |
| I5 | Principal | App Worker | `{tenantId, kind, appId?, userId?, scopes[], grantId?, consentId?, via?, chain?, claims?, requestId}`，scopes 已是交集 | B §3.4 |
| I6 | 管理 API | Host 后端 | 包上传/部署/回滚/promote；AppGrant、UserConsent、revoke；Secrets；资源裁决；配额/用量；日志；导出 | A §3.5，B §5，C §3.2 |
| I7 | 平台适配层 | 平台实现者 | `RuntimeAdapter`（stage/activate/retire/invoke）+ `BindingProvider`；**一致性测试套件即规格** | A §3.9 |

**网关入口（补充，本文提出）**：`https://<gateway>/<tenant>/<appId>/<path>`（路径式；可选自定义域名映射到 `<tenant>`）。URL 中的 tenant 必须与令牌的 `tnt` 一致。前端直连时网关按租户登记的 Host 源返回 CORS；只接受 Bearer，不使用 Cookie。

**匿名入口（补充，本文提出）**：第三方 webhook（支付回调等）没有用户也没有 Host 令牌。建议在清单 `auth.public` 中声明公开路径前缀，经 Host 在 AppGrant 中批准后，网关以 `kind: "anonymous"` 的 principal（scopes 为空）转发，并施加更严的速率限制；签名校验由 App 代码用 secrets 完成。这需要在 Principal 中增加第五种 kind（待决问题 Q9）。

---

## 4. 四类主体与有效权力（摘要）

| 主体 | 调用方 | 凭据 | 有效权力（对目标 App t） |
|---|---|---|---|
| `host` | Host 后端（管理员） | private_key_jwt 换取的管理令牌 | 租户内全部 |
| `app` | App 后端自身（cron、queue、显式 `{as:"app"}`） | 无外部凭据，由网关/调度器依据 Worker 身份注入 | `AppGrant(a).appPermissions ∩ t 声明的 app 可用 scope` |
| `user-delegated` | App 后端代用户（请求内传播或离线 `asUser`）；Host 后端代用户 | 离线：UserConsent；Host：用户断言换来的令牌 | `用户上限(或 Consent) ∩ AppGrant(a).delegable ∩ t 的 user scope` |
| `client` | Graft 内的 App（经 Host 代理）、Host 前端、不用 Graft 的前端 | 5 min 访问令牌，不发 refresh | `用户上限 ∩ AppGrant(来源 App).delegable ∩ t 的 user scope`；无来源 App 时去掉中间项 |

- 来源 App 字段（azp）的可信度 = 签名者的可信度：经 Graft 代理时取自 Router 的 `ctx.caller`，由 Host 后端签入断言（`via:"graft"`）；否则缺省或由 Host 自行声明（`via:"direct"`）。Rootstock 不用 Origin/Referer 做授权。
- App→App 在用户请求中**默认传播用户委托**，要用应用身份必须显式 `{as:"app"}`；scope 可声明 `principals` 限定（如 `contacts.write` 只授给用户委托）；`chain` 记录转发链、最大深度 4——三者共同防混淆代理。
- **新版本新增的权限申请不自动生效**：自我修改的代码不能自我授权。

完整推导见附录 B §3.5。

---

## 5. 统一清单 `rootstock.json`（草案）

三个方向的清单片段合并如下（字段名以此为准）：

```jsonc
{
  "$schema": "https://…/rootstock.v1.json",
  "rootstock": 1,
  "id": "com.acme.erp.purchase-approval",      // = graft.json 的 id；草稿 <id>--draft-<n>
  "version": "1.4.0",                          // 展示与兼容判断；部署身份是包 digest
  "main": "worker/index.js",
  "compatibilityDate": "2026-12-01",
  "compat": [],                                // 可选 ["nodejs"]

  // —— 基础设施：申请，Host 裁决（C §3.2）——
  "resources": {
    "DB":       { "type": "sql",   "migrations": "migrations/", "quota": "1GB" },
    "FILES":    { "type": "blob",  "quota": "5GB" },
    "CACHE":    { "type": "kv" },
    "JOBS":     { "type": "queue", "maxRetries": 5, "deadLetter": true },
    "CONTACTS": { "type": "kv", "shared": "acme.crm/contacts", "access": "r", "reason": "读取客户联系人" }
  },
  "schedules": [ { "name": "nightly-report", "cron": "0 2 * * *", "timezone": "Asia/Shanghai" } ],
  "secrets":   [ { "name": "SMTP_PASSWORD", "required": true, "reason": "发送审批邮件" } ],
  "vars":      { "MODE": "prod" },

  // —— 授权：本 App 暴露的 scope 与本 App 的申请（B §3.3）——
  "auth": {
    "scopes": {
      "approval.read":  { "description": "查看审批单", "principals": ["user", "app"] },
      "approval.submit":{ "description": "提交审批",   "principals": ["user"] }
    },
    "requests": {
      "app":      ["app:com.acme.mail:send"],                 // 应用身份
      "delegate": ["app:com.acme.crm:contacts.read", "host:profile.read"], // 代用户上限
      "offline":  true
    },
    "public": ["/webhooks/"]                                  // 匿名入口（§3 补充，待决 Q9）
  },

  // —— 运行时：出站与限额申请（A §3.6、§3.8）——
  "egress": ["https://api.openai.com"],                        // 进入 Grant 的 net:* 条目
  "limits": { "cpuMs": 50, "subrequests": 50 }
}
```

规则（与 Graft "清单申请，Host 裁决，只有 grant 算数"同构）：

- 未声明的资源/权限在运行时**不存在**（`env.X === undefined`、网关拒绝），被拒绝的同样不注入，但 `env.RS` 可查询裁决结果供 App 降级。
- 所有申请最终汇成 AppGrant 的 `permissions: { resource, access[] }[]`，resource 前缀统一为 `app:<appId>`、`host:<scope>`、`infra:<type>:<name>`、`net:<origin>`——一个记录 API、一种审计与展示方式。
- `schemaVersion` 由 `migrations/` 推导，不手写。

---

## 6. 端到端流程

### 6.1 安装与发布（含 AI 草稿）

1. AI（或开发者）在 Host 内生成前端与后端 → `rootstock check` / `graft check`。
2. Host 安装草稿：Graft `host.apps.install(…, { draft: true })` → `<id>--draft-1`；Rootstock `PUT /packages/{digest}` + `POST /deployments`（草稿 app，空库）。
3. Host 读 `GET /apps/{id}/auth-requests` 与 Graft 清单，按自己的方式做决定（弹窗、审批或静默信任）→ 写 Graft grant 与 Rootstock AppGrant、资源裁决、Secrets。
4. 预览与修正循环（日志、错误 hint、重部署草稿）。
5. 发布：Rootstock `POST /apps/{draftId}/promote` → 生产库快照 → 迁移 dry-run → 正式迁移 → 活动指针 CAS；随后 Graft `host.apps.publish(draft)`。失败则指针不动。
6. 回滚：先前端、后后端；回滚到更低 schemaVersion 需显式确认。

### 6.2 Graft 内 App 访问后端（Host 代理）

App `backend(app).fetch("/orders")` → Host 前端（azp = `ctx.caller.appId`）→ 令牌缓存未命中则向 Host 后端要令牌（Host 签断言、调用 `/v1/token`）→ 网关验令牌、查 AppGrant、求交集、写 principal → App Worker → 响应经 PortStream 回到 App。App 不接触令牌、无需 CSP 放宽。

### 6.3 App 后端调用另一个 App / Host 后端

`env.RS.app("com.acme.crm").fetch(req)` → 回到网关：在用户请求中默认传播用户委托（`chain += 调用者`），目标看到 `kind:"user-delegated"`、`appId` = 调用者；`env.RS.host.fetch(req)` → 网关签 `aud:"host"` 的短期令牌，Host 后端用 Rootstock JWKS 验签。

### 6.4 离线任务

调度器在 cron 时刻向 `/__rootstock/events/scheduled` 投递（`kind:"app"`）；App 需要代用户时调 `env.RS.asUser(u)`，网关核验 `AppGrant.offline` 与 `UserConsent(u, app).offline` 且未过期，然后注入 `user-delegated` principal。删除 Consent 即撤销，App 不持有任何离线凭据。

---

## 7. 关键设计决策（汇总）

各附录的完整决策表：A（D1–D12）、B（A1–A11）、C（D1–D14）。以下是跨方向最重要的决策：

| # | 决策 | 主要备选 | 理由 | 详见 |
|---|---|---|---|---|
| R1 | 执行模型 = V8 isolate，CF Workers 语义（ESM module worker + WinterTC 全局） | 容器/微 VM；WASM；Node 进程 | 轻量、动态、高密度；CF 与 workerd 同语义可移植；AI 熟悉 | A D1–D2 |
| R2 | 第一个生产适配器 Cloudflare WfP；workerd 作开发与（受信/单租户）自部署 | 先做多租户自部署 | WfP 的隔离与限额现成；自部署多租户加固成本高 | A D10 |
| R3 | 网关是唯一入口与唯一授权点；Worker 只拿 principal、看不到凭据；App→App 回网关 | 每个 Worker 自验 JWT；Worker 间直连 | 单一 PEP；AI 写的代码不会写错验签；与 Graft Router 同构 | A D3–D4，B A2 |
| R4 | 包与 `.graft` 分离、内容寻址、共享 appId | 合并进 `.graft` | 后端代码不下发客户端；幂等去重审计；来源 App 对齐 | A D5，D §2 |
| R5 | 发布 = 先迁移后切流，活动指针强一致 CAS；迁移只前进、expand/contract；回滚不回滚 schema | 原地覆盖；自动 down 迁移 | 新旧共存窗口不可避免；AI 生成的 down 脚本不可信 | A D6–D7，C D8–D9 |
| R6 | Host 私钥签用户断言，Rootstock 换发自己的短期 JWT | Host 做 OIDC Provider；Host 直接签访问令牌 | Host 门槛最低（一对密钥）；撤销与交集集中在一处 | B A1、A9 |
| R7 | 令牌只带用户上限，Grant/Consent 网关现查 | 把 Grant 烘焙进令牌 | 撤销不等过期 | B A3 |
| R8 | 离线访问 = 平台内 Consent，不发 refresh token 给 App | 标准 OAuth refresh token | 凭据不出平台 | B A4 |
| R9 | App→App 默认传播用户委托，应用身份需显式；新增申请不自动生效 | 默认应用身份；新版本自动继承 | 防混淆代理；代码不能自我授权 | B A7、A11 |
| R10 | 绑定以 CF 为原型、最小公分母语义；SQL = SQLite 方言、每 (租户, App) 一库、只承诺原子 batch；KV 最终一致 | Postgres + RLS；交互式事务 | 可移植、物理隔离、零运维；不支持的能力不注入、不静默降级 | C D1–D5、D14 |
| R11 | 前缀分区的共享物理资源（KV/R2/队列）经平台侧 infra 代理，只有物理专属资源直通原生绑定 | 全部直通 | JS 包装可被 App 代码绕过 | C D7 |
| R12 | Cron/Queue 由 Rootstock 调度器统一投递到 `/__rootstock/events/*` | 每个 user worker 自带触发器 | 两端语义一致、公平调度可计量；规避 WfP 支持度不确定 | A D8，C D11 |
| R13 | egress 默认拒绝，名单 = Grant 中的 `net:*`，阻断私网/元数据地址 | 默认放行 | 对齐 Graft 默认禁止外连；AI 代码不可信 | A D9 |
| R14 | 默认经 Graft Host 代理访问后端，azp 取自 `ctx.caller`；直连为可选性能路径 | 默认直连 | App 不碰凭据、不放宽 CSP；来源 App 可信 | D §4，B §6 |
| R15 | 草稿后端 = 独立 appId（与 Graft 草稿同构），promote 时对生产库 dry-run 迁移 | 草稿 = 同 App 的第二版本 | 保持单一活动后端；草稿不污染生产数据 | D §3.3 |
| R16 | Rootstock 与 Graft 互不依赖，集成只在可选适配包 `@graftweb/rootstock-graft` | Graft 内置 Rootstock 支持 | 满足"互相集成但互不依赖" | D §1 |

---

## 8. 同类方案与定位

| 方案 | 与 Rootstock 相近之处 | 关键差异 | 可借鉴 |
|---|---|---|---|
| **Atlassian Forge** | 平台托管第三方 App 后端（FaaS）、清单声明 scope 与出站域名、安装时管理员同意、`asUser()` / `asApp()` 两种身份、托管存储 | 绑定 Atlassian 自己的产品与账号体系，不可自部署 | **最接近的先例**：asUser/asApp 二分、egress 声明、权限变更需重新同意——印证本设计方向 |
| **Cloudflare Workers for Platforms** | 托管他人代码的多租户 isolate、dispatch、outbound 控制、原生存储绑定 | 只是基础设施，没有身份/授权/互操作模型 | Rootstock 的首个生产适配器 |
| **Deno Subhosting / Supabase Edge Runtime** | 多租户 isolate、动态加载代码 | Supabase 自带账号（GoTrue）与 Postgres RLS，单应用视角 | Edge Runtime 自带每 worker 限额，可作自部署执行层备选 |
| **Shopify（Session Token、App Proxy、Functions）** | 宿主签 JWT 证明"哪个店铺/哪个用户"给嵌入式 App；宿主代理 App 请求 | App 后端由开发者自托管；Functions 是受限 WASM | 宿主签名会话令牌 ≈ Rootstock 的用户断言；App Proxy ≈ Host 代理 |
| **Firebase / Supabase / Convex（BaaS）** | SQL/文件/函数/定时任务一体化 | 自建账号体系、单一应用，不处理"宿主 + 多个第三方小程序"的委托关系 | 开发体验、本地模拟器 |
| **Slack 平台托管函数 / Teams 等 App 平台** | 宿主平台上的第三方 App、OAuth scope | 平台私有 | scope 命名与同意展示 |

**定位**：Rootstock ≈ "可自部署、多租户、身份委托给 Host 的 Forge 式后端"，面向的不是某个特定宿主产品，而是任何想让自身能长出小程序的 Web 应用。目前没有开源方案同时覆盖"宿主签名身份 + 应用/用户双身份委托 + 动态发布 + 可移植基础设施"，这是 Rootstock 的空位，也意味着需要自己承担规范设计成本。

---

## 9. 风险汇总

| # | 风险 | 影响 | 可能性 | 缓解 | 详见 |
|---|---|---|---|---|---|
| K1 | 自部署多租户运行 AI 生成代码遭沙箱逃逸（workerd 非加固沙箱） | 高 | 中 | 部署档位分级：单租户/受信 vs 多租户加固（每租户进程 + seccomp/gVisor）；跟进 V8 补丁；多租户首选 CF | A §5 |
| K2 | workerd 开源版 CPU/内存限额能力弱【核实】 | 中 | 中 | 网关超时 + 看门狗 + V8 heap limit + cgroup；或改用 Supabase Edge Runtime 作执行层 | A Q2 |
| K3 | 依赖 CF 特定产品（WfP、Dynamic Worker Loader beta）与价格/限额（D1 库数、KV 写频率、队列数）⚠ | 中 | 中 | 适配层 + 一致性测试；惰性配置、前缀分区、多账户分片；workerd 作逃生通道；尽早 PoC | A §5，C §5 |
| K4 | 最小公分母语义（无交互式事务、最终一致 KV）导致 AI 写出数据竞争 | 中 | 高 | `llms.txt` 与错误 hint 给出 batch + 条件更新模式；拒绝 `BEGIN` 并提示；SQL 计数器 helper；后续 Actor 原语 | C §5 |
| K5 | 版本偏斜：旧前端调用新后端；切换窗口新旧代码共存 | 中 | 高 | expand/contract + 迁移 lint；`Graft-App-Version` 头 + 426/409 触发前端更新；回滚 schema 守卫 | A §3.5，D §3.2 |
| K6 | 混淆代理（App 用自己的权限替调用方做事） | 高 | 中 | 默认传播用户委托、scope `principals`、chain、单 aud | B §7 |
| K7 | Host 代理实现错误（azp 取自参数） | 高 | 低 | 适配包内部做死、文档列为唯一硬规则、测试覆盖 | B §6 |
| K8 | 撤销延迟（边缘最终一致） | 中 | 中 | Grant 现查 + 主动失效；写明撤销 SLA（自部署 0、CF+DO ≈1 s、CF+KV ≤60 s） | B §8 |
| K9 | 前缀隔离实现缺陷导致跨 App/租户泄露 | 高 | 低 | 代理集中一处、键规范化、对抗性测试；原生绑定清单发布时校验 | C §5 |
| K10 | 草稿上通过的迁移在生产数据上失败 | 中 | 中 | promote 前在生产快照副本上 dry-run | D §3.3 |
| K11 | 范围膨胀，违背"轻量" | 中 | 高 | 严格 MVP；一致性测试套件是唯一规格；非可移植能力需显式声明 | 本文 §10 |
| K12 | Host 接入负担（签断言、代理、Grant 展示） | 中 | 中 | Host 后端签名库 + 参考实现；`@graftweb/rootstock-graft` 适配包；开发期静态 API Key | B §11，D §4 |
| K13 | 自我改进闭环缺可观测性（AI 看不到自己的错误） | 中 | 高 | 稳定错误码 + hint、按 App 的日志/trace API（Host 决定是否给 AI 看、secrets 脱敏）、`rootstock dev` | D §6 |
| K14 | Secrets 经日志/回显泄露 | 中 | 中 | 只写不读、日志脱敏；可选 egress 出站时注入凭据，App 代码永不接触密钥 | A §3.8，C §3.9 |

---

## 10. MVP 与实施路线（按依赖顺序）

### 10.1 MVP 范围

**包含**

- 契约：`rootstock.json`（§5）与 JSON Schema、`.rootstock` 包与 digest、Worker 契约与 SDK（`defineWorker`、`env.RS`）、Principal、错误码表。
- 控制面：包上传、部署（迁移 → CAS 切换）、回滚（schema 守卫）、草稿 promote（含 dry-run）、资源裁决、Secrets、用量查询、App 数据导出、日志查询。
- 授权：租户注册（issuer + JWKS）、管理 API（private_key_jwt，开发期静态 Key）、`/v1/token`、AppGrant / UserConsent / revokedBefore、`auth-requests` 差异、四类 principal、App→App 默认传播与 `{as:"app"}`、`asUser`、App→Host（`aud:"host"`）、审计日志。
- 数据面：网关（鉴权、路由、principal 注入、每 App 限流、cpuMs/subrequests）、egress 名单 + 私网阻断、调度器（cron）。
- 基础设施：SQL + 迁移、Blob（含条件写）、KV、Secrets、Cron、简单队列（send + 批量消费 + 重试 + DLQ）、配额硬限制。
- 适配器：`cloudflare-wfp`（生产）、`workerd` 单机（`rootstock dev` 与单租户自部署）；**同一套一致性测试套件**两端必过。
- Graft：`@graftweb/rootstock-graft` 适配包（Host 代理参考实现、App 侧 `backend(app).fetch`、`describeForAI` 合并）；Host 后端签名库。

**推迟（接口预留）**：多租户加固自部署；WebSocket/实时与 Actor；按用户分库；跨 App SQL 共享与跨 App 队列；Postgres/Redis/NATS 适配器；DPoP、Biscuit、平台外客户端 refresh token；凭据出站注入；生产数据预览草稿；Deno/Supabase/CF Loader 适配器；Graft `routes.api`（Graft 侧工作，建议尽早）。

### 10.2 路线（每阶段结束有可运行的端到端演示）

- **阶段 0 · PoC 与核实**：WfP user worker 能否动态附加 D1/R2/KV/Queue 绑定、平台侧 infra RPC 的身份固定方式（props）；Dynamic Worker Loader 的可用性与价格；workerd 每 isolate 限额；D1 库数/大小与 KV 写频率限额；分发延迟（dispatch + service binding 一跳的开销）。结论决定 R2/R11/R12 的具体实现，不影响接口。
- **阶段 1 · 契约与单机闭环**：清单与包、Worker SDK、控制面最小集、网关、workerd 单机适配器、SQL + KV + Secrets；Host 用静态 Key 发布并调用一个 App。
- **阶段 2 · 授权**：用户断言、令牌交换、Grant/Consent、四类 principal、App→App、撤销、审计；Host 后端签名库。
- **阶段 3 · Graft 集成**：`@graftweb/rootstock-graft`（Host 代理、App 侧 fetch、describe 合并）、草稿与 promote、版本偏斜处理；在 graft-examples 的 ERP 场景中演示"AI 生成前后端 → 草稿 → 发布"。
- **阶段 4 · Cloudflare 适配器**：`cloudflare-wfp`、调度器与队列分发、infra 代理；一致性测试套件两端同跑。
- **阶段 5 · 完善**：Blob multipart/签名 URL、队列 DLQ、配额计量、导出、日志 API、`rootstock check` 迁移 lint、`llms.txt`。

---

## 11. 需要决定的问题

| # | 问题 | 建议 |
|---|---|---|
| Q1 | 生产首选 CF WfP 是否可接受？还是要求开源自部署多租户在 v1 即达到生产级？ | 接受 WfP 优先；自部署 v1 定位"开发 + 单租户/受信"，多租户加固为第二阶段 |
| Q2 | 若 CF Dynamic Worker Loader 已 GA，是否改用"网关 Worker + Loader"统一 CF 与 workerd 代码路径？ | 阶段 0 PoC 后决定 |
| Q3 | 运营模式：所有租户共用 Rootstock 运营方的 CF 账户，还是允许租户自带 CF 账户（BYO-account）？ | MVP 共用；接口预留 BYO |
| Q4 | 在线 client 是否默认要求 UserConsent（`requireConsentForClient`）？ | 默认关闭（符合"静默信任也可以"），租户可开 |
| Q5 | Host 前端访问各 Mini App 后端时是否给它一个保留 azp（`host`）？ | 是，便于审计与租户策略 |
| Q6 | 离线 Consent 默认最长期限 | 平台默认 90 天，Host 可覆盖 |
| Q7 | 草稿能否预览生产数据（只读或快照）？ | MVP 不支持；后续作为 Host 显式授予的能力，与 Graft 04 §SDK.11 对齐 |
| Q8 | App 卸载后的数据与 Consent 保留策略 | 与 Graft 一致：数据回收期 30 天（Host 可配），Grant/Consent 立即删除 |
| Q9 | 是否引入第五种 principal `anonymous` 以支持第三方 webhook（§3） | 是，需清单声明 + Host 批准 + 严格限流 |
| Q10 | 是否需要 WebSocket/实时进 v1？ | 不进；SSE 流式输出在 fetch 内已可用 |
| Q11 | 审计日志与运行日志的归属与可见范围（Host 管理员、AI agent） | Rootstock 存并提供查询 API，可推送给 Host；是否给 AI 看由 Host 决定 |
| Q12 | 包名与 npm 作用域：`@rootstock/*` 还是并入 `@graftweb/*`？ | **已决定**：`@graftweb/*`（`@graftweb/rootstock-*`） |

更细的开放问题见各附录末节。

---

## 12. 术语

| 术语 | 含义 |
|---|---|
| 租户（Tenant） | 一个 Host App；密钥、用户、App、数据全部按租户隔离 |
| Mini App / App | 由 `(tenantId, appId)` 标识；前端为 `.graft`，后端为 `.rootstock` |
| 网关（Gateway） | 数据面唯一入口与唯一授权点（CF 上为 dispatch worker） |
| 控制面 | 发布、Grant/Consent、Secrets、配额、迁移、日志的管理服务 |
| 活动指针 | 某 App 当前唯一活动部署的强一致指针 |
| UserAssertion | Host 后端签名的用户断言（用户、用户上限 scope、来源 App） |
| 访问令牌 | Rootstock 签发的 5 分钟 JWT，单 aud |
| AppGrant | Host 对某 App 的授权：应用权限、可委托上限、是否允许离线 |
| UserConsent | 用户对某 App 的授权记录（可离线、可过期） |
| Principal | 网关注入给 Worker 的已验证身份与已求交集的 scopes |
| azp / 来源 App | 发起调用的前端 App；经 Graft 代理时取自 Router 的 caller |
| 适配器（Adapter） | 把 Rootstock 契约映射到具体平台（cloudflare-wfp、workerd …） |
