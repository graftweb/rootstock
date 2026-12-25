# Rootstock T29 · 身份与授权：可行性分析与设计建议

> 作者：gale（P4 / T29）。范围：租户与信任根、Host 如何证明用户身份、四类主体、Grant/Consent、有效权力计算、令牌格式、来源 App 可信度、撤销、风险与 MVP。
> 与 T28（运行时，aster）、T30（基础设施，topaz）的接口约定见 §3.4，已在 T29 会话 #356 对齐。

## 0. 结论摘要

1. **可行，且不需要新协议。** 所需构件全部有成熟标准：JWS/JWT + JWKS（RFC 7515/7517/7519）、客户端断言（RFC 7523 private_key_jwt）、令牌交换（RFC 8693，含 act 声明）、令牌撤销/内省（RFC 7009/7662）、可选的 DPoP（RFC 9449）。Rootstock 只需把它们裁成一个**很小的固定子集**。难点不在密码学，而在**语义**：scope 怎么命名、交集在哪里算、撤销多快生效、App→App 时谁代表谁。
2. **角色分工：Host 是身份源与决策者（PDP 的“决定”部分），Rootstock 是令牌签发者与唯一执行点（PEP）。** Host 后端用自己的私钥签“用户断言”，Rootstock 网关验签后签发自己的短期访问令牌；Worker 永远看不到令牌，只拿到网关注入的、已算好交集的 `ctx.principal`——这与 Graft 中“Router 写入 `ctx.caller`，App 不能自称身份”是同一模式。
3. **“Rootstock 只接收决定”落地为两类记录 + 一个签名断言：** `AppGrant`（管理员对 App 的授权，含应用权限与可委托上限）、`UserConsent`（用户对某 App 的授权，含 offline），以及每次请求时 Host 签名的 `UserAssertion`（这个用户此刻在 Host 里能做什么、经由哪个 App）。Host 用什么 UI、是否静默信任，Rootstock 不关心。
4. **有效权力在网关按请求计算**：`有效 = 用户上限(Host 断言) ∩ AppGrant.可委托 ∩ [UserConsent，若是后端代用户] ∩ 目标 App 声明的 scope ∩ 请求的 scope`。令牌只携带“上限”，Grant/Consent 在网关现查（带缓存），因此**撤销 Grant/Consent 不必等令牌过期**。
5. **离线访问不发放刷新令牌给 App 后端。** App 后端本来就运行在 Rootstock 内，离线访问 = 一条 `offline: true` 的 UserConsent，App 用 `env.RS.asUser(userId)` 由网关现场核验后注入 principal。凭据不出平台，也就不存在 App 代码泄露 refresh token 的问题。刷新令牌只留给平台外的客户端（非 MVP）。
6. **来源 App 字段的可信度 = 签名者的可信度。** 经 Graft Host 代理时，来源 App 由 Graft Router 的 caller 得出、由 Host 后端签入断言，可信（`via:"graft"`）；前端不经 Graft 直连时，来源 App 缺省或由 Host 自行声明（`via:"direct"`），Rootstock 只记录“谁声明的”，不用 Origin 头等浏览器信号做授权。
7. **令牌格式：外部边界用 OAuth2 形状的 JWT（EdDSA/ES256），内部不用令牌。** 与 GNAP、Macaroons、Biscuit、UCAN 对比后，JWT 在“轻量、Host 后端零学习成本、Workers/WebCrypto 原生支持”上胜出；可衰减令牌（Biscuit）作为后续扩展点保留，不进 MVP。
8. **最大的风险是混淆代理（App→App 转发）与撤销延迟（边缘缓存一致性）**，对策分别是“默认传播用户委托 + aud 绑定 + 调用链”与“Grant 现查 + 明确的撤销 SLA（MVP ≤ 60 s，强一致后端可做到秒级）”。

## 1. 可行性分析

### 1.1 需求拆解与对应构件

| 需求 | 对应构件 | 成熟度 |
|---|---|---|
| 不自建账号，Host 后端证明用户身份 | Host 私钥签的用户断言 + 租户 JWKS（RFC 7523 / 8693 的 subject_token） | 高：所有语言都有 JOSE 库 |
| Host 后端 = 管理员 | 管理 API，客户端认证用 private_key_jwt（开发期可用静态 API Key） | 高 |
| Mini App 后端 = 应用权限（管理员确认） | AppGrant.appPermissions；运行时调度器注入 kind=app | 中：需自定义 Grant 结构 |
| 用户授权 Mini App/Host 后端（含离线） | UserConsent（offline）+ 网关 asUser | 中：模型自定义，机制简单 |
| Client：有效权 = 用户权限 ∩ App Grant | 网关按请求求交集；Graft Host 代理注入来源 App | 中 |
| 只定义“如何告知决定” | Grant/Consent 记录 API + 断言格式 | 高（只是 CRUD + 签名格式） |
| 自部署 + Cloudflare 等平台 | 网关一处验签（CF：dispatch worker；自部署：gateway 进程），状态放 KV/DO/SQL | 高；撤销一致性需权衡（§6） |
| 多租户 | 租户 = 一个 Host App；密钥、用户命名空间、Grant 全部按租户分区 | 高 |

### 1.2 不需要做、也不应做的

- **不做 IdP / OIDC Provider**：没有登录页、密码、MFA、用户资料。用户只是 `(tenantId, userId)`，userId 对 Rootstock 是不透明字符串。
- **不做用户的业务权限模型**（角色、部门、行级 ACL）：用户“能做什么”的上限由 Host 在断言里声明；细粒度业务判断由 App 代码基于 `principal.claims` 自行完成（或 Host 自己的 API）。
- **不做同意 UI / 审批流**：Host 自己决定，Rootstock 只存结果。
- **不要求 Host 是 OAuth 授权服务器**：Host 只需要能签 JWT（一对密钥），这是最低门槛。

### 1.3 主要难点

1. **scope 设计**：太粗没法最小授权，太细 Host 难以展示与管理。建议“App 自己声明、按 App 命名空间”的二级名（§3.3）。
2. **用户权限从哪来**：Rootstock 不知道用户在 Host 里的角色，只能信 Host 的断言；因此断言里的 `scope` 是“用户上限”，不是“用户想要的”。Host 若偷懒写 `*`，交集就退化为“只看 App Grant”——这是 Host 的选择，Rootstock 应允许（对应“静默信任”）。
3. **App→App**：被调用方看到的是“谁在调、代表谁、经过了谁”；默认语义选错就是混淆代理。
4. **撤销与边缘一致性**：Cloudflare KV 最终一致（约 60 s），Durable Objects 强一致但有延迟/成本；自部署用 SQL 即可强一致。

## 2. 信任根与租户

### 2.1 实体

```ts
// 一个 Host App = 一个租户
interface Tenant {
  tenantId: string;                 // Rootstock 分配，如 "t_01H..."
  name: string;
  issuer: string;                   // Host 断言里的 iss，注册时固定，唯一映射到本租户
  jwks: { keys: JWK[] } | { uri: string };   // Host 后端的验签公钥（支持多 kid，便于轮换）
  hostAudience?: string;            // App 调 Host 后端时，Rootstock 签发令牌的 aud（Host 自己的 API 标识）
  policy: TenantAuthPolicy;         // 见 §5：TTL、是否允许 direct 客户端、撤销模式等
}

// App 在租户里的一次安装（同一个 appId 可装进多个租户，彼此无关）
interface AppInstallation { tenantId: string; appId: string; activeVersion: string; declared: AuthManifest }
```

- **appId 沿用 Graft 清单的 id**（反向域名，草稿 `<id>--draft-<n>`）。但 Rootstock 里 App 的身份键永远是 `(tenantId, appId)`，不同租户的同名 App 互不相认。
- **用户键 = `(tenantId, userId)`**。跨租户同一个人在 Rootstock 里是两个用户，这是刻意的（避免跨租户关联）。

### 2.2 三把钥匙

| 密钥 | 谁持有 | 用途 |
|---|---|---|
| Host 签名密钥（私钥） | Host 后端 | 签用户断言；签管理 API 的客户端断言 |
| Rootstock 签名密钥 | Rootstock（每个部署一套，按 kid 轮换；可选按租户分开） | 签访问令牌；签发给 Host 后端的令牌（App→Host 调用） |
| Host 管理凭据 | Host 后端 | = Host 签名密钥做 private_key_jwt；开发/自部署可退化为静态 API Key |

**选择非对称而非共享密钥**：Rootstock 不保存任何能冒充 Host 的秘密；Host 也不保存能冒充 Rootstock 的秘密。代价是 Host 需要生成一对密钥——这是任何 JWT 库一行的事。共享密钥（HS256）只作为自部署单租户的便捷选项。

### 2.3 租户注册

租户注册是**部署运营方**（自部署时就是 Host 自己）的操作，不属于 Host↔Rootstock 的运行期协议：`rootstock tenant create --issuer https://erp.acme.com --jwks-uri https://erp.acme.com/.well-known/rootstock-jwks.json`。Rootstock 公布自己的 `/.well-known/jwks.json`，供 Host 后端验证 Rootstock 签给它的令牌。

## 3. 主体、断言与有效权力

### 3.1 四类主体

| 主体（kind） | 典型调用方 | 凭据（入站） | 谁签发 | 生命周期 | 有效权力 | 撤销 |
|---|---|---|---|---|---|---|
| `host` 管理员 | Host 后端 | 管理令牌：Host 用 private_key_jwt 换取，或直接以客户端断言调用 | Rootstock（或直接验 Host 签名） | ≤ 5 min | 租户内全部（`["*"]`），含写 Grant/Consent/Secrets、发布代码 | 轮换/删除 Host JWKS 中的 kid |
| `app` 应用权限 | App 后端自身（cron、queue、普通请求中显式 `as:"app"`） | **无外部凭据**：运行时调度器/网关依据“这个 Worker 就是 appId”注入 | — | 每次调用 | `AppGrant.appPermissions` | 修改/删除 AppGrant，立即生效 |
| `user-delegated` 后端代用户 | ①App 后端代用户（`env.RS.asUser` 或请求内传播）；②Host 后端代用户调 App 后端 | ①无外部凭据，网关核验 Consent；②Host 用户断言换来的访问令牌 | Rootstock | ①每次调用；②≤ 5 min | ①用户上限 ∩ AppGrant.delegable ∩ UserConsent；②用户上限 ∩ 目标 scope | 删除 Consent；按用户 revokedBefore；离线只靠 Consent 存在 |
| `client` 前端 | Host 前端、Graft 内的 App（经 Host 代理）、不用 Graft 的前端 | 访问令牌（Host 后端用用户断言换取，aud = 目标 App） | Rootstock | ≤ 5 min，不发 refresh | 用户上限 ∩ AppGrant(来源 App).delegable ∩ 目标 scope；无来源 App 时 = 用户上限 ∩ 目标 scope | 令牌过期；Grant/Consent 现查；revokedBefore |

说明：
- Host 前端直接访问各 Mini App 后端，就是 `client`、`appId` 缺省（或 Host 为自己的前端声明一个保留 id，如 `host`）。
- “Host 后端代用户”与“Host 后端作为管理员”的区别在于：Host 是否想让 App 后端看到并受限于一个具体用户。Host 后端永远可以用 `host` 身份做任何事，用户委托只是为了让 App 后端拿到正确的 userId 与更小的权力。

### 3.2 Host 用户断言（唯一需要 Host 实现的签名格式）

```ts
// Host 后端签名（EdDSA/ES256，kid 在 Host JWKS 中），交给 Rootstock 的令牌端点
interface UserAssertion {
  iss: string;            // = Tenant.issuer
  aud: "rootstock";       // 或部署 URL，防止被其他服务接受
  sub: string;            // userId，不透明
  iat: number; exp: number;   // exp - iat ≤ 300 s
  jti: string;            // 防重放（网关在 exp 内记住）
  scope: string;          // 用户上限，空格分隔；"*" = 不限（Host 静默信任）
  azp?: string;           // 来源 App（Graft 代理时由 Router caller 得出）；缺省 = 无来源 App
  via?: "graft" | "direct";
  target?: string;        // 期望的目标 appId（可选；也可在交换请求里给）
  claims?: Record<string, unknown>;   // 透传给 App 的非授权声明：roles、org、locale…
  auth_time?: number;
}
```

交换（RFC 8693 子集）：

```http
POST /v1/token
grant_type=urn:ietf:params:oauth:grant-type:token-exchange
subject_token=<UserAssertion JWT>
subject_token_type=urn:ietf:params:oauth:token-type:jwt
audience=app:com.acme.crm        # 目标 App
scope=contacts.read              # 可选，缩小
```

返回 Rootstock 访问令牌（§4.2）。Host 后端按 `(userId, azp, target)` 缓存到过期前。

> 备选：网关直接接受 UserAssertion 作 Bearer，省一次往返。不推荐作为默认——会出现两条验签路径、两套 TTL 语义，并让 Host 私钥签出的东西直接暴露给浏览器。可作为“仅服务端到服务端”的优化保留。

### 3.3 Scope：谁声明、怎么命名

- **App 在 Rootstock 包的授权清单里声明自己暴露的 scope**，名字是 App 本地的（`contacts.read`），全名为 `app:<appId>:<scope>`。
- **App 声明自己请求的权限**（应用权限、可委托权限、离线、跨 App、Host、基础设施、网络），这是“清单申请”；Host 写入 AppGrant 才是“Host 裁决”——与 Graft 的 manifest → grant 完全同构。
- **App 对自己后端的 scope 默认可委托**（App 的前端访问自己的后端无需额外 Grant），但仍受用户上限约束。

```jsonc
// Rootstock 包内，例如 rootstock.json 的 auth 段（包格式由 T28 定）
{
  "auth": {
    "scopes": {
      "contacts.read":  { "description": "读取联系人", "principals": ["user", "app"] },
      "contacts.write": { "description": "修改联系人", "principals": ["user"] },
      "admin.reindex":  { "description": "重建索引",   "principals": ["app", "host"] }
    },
    "requests": {
      "app":      ["app:com.acme.mail:send", "infra:kv:shared/acme.crm/cache#rw"],
      "delegate": ["app:com.acme.mail:send", "host:profile.read"],
      "offline":  true,
      "net":      ["https://api.example.com"]
    }
  }
}
```

- `principals`：这个 scope 能授给谁。`contacts.write` 只能用户委托，App 用应用身份不能写——防止“管理员一次授权，App 永久越过用户”。
- 操作到 scope 的映射放在代码里（`ctx.principal.scopes.includes("contacts.write")` 或 SDK 的 `requireScope`），网关只保证“请求至少带有目标 App 的一个有效 scope，且 scopes 已是交集”。声明式路由表可作为后续增强。

### 3.4 Principal（网关 → Worker，已与 T28/T30 对齐）

```ts
interface Principal {
  tenantId: string;
  kind: "host" | "app" | "user-delegated" | "client";
  appId?: string;     // 以谁的名义/经由哪个 App：kind=app 为行动 App；user-delegated 为代用户的后端 App（缺省=Host 后端代用户）；client 为来源 App（可缺省）
  userId?: string;    // user-delegated / client
  scopes: string[];   // 目标 App 的本地 scope 名，网关已求交集；host 为 ["*"]
  grantId?: string; consentId?: string;
  via?: "graft" | "direct";     // client 的来源 App 由谁担保
  chain?: string[];             // App→App 转发链（最早在前），防混淆代理
  claims?: Record<string, unknown>;   // Host 透传的非授权声明
  requestId: string;
}
```

- 传递：网关剥离入站所有 `Rootstock-*` 头后写入 `Rootstock-Principal`（T28 #355）；App 作者看到的 `ctx.principal` 由 SDK 的 `defineWorker()` 从该头解析提供（T28 #357，CF dispatch 无法直接改 user worker 的 ctx）。用户 Worker 不可公网直达，故头不签名；若某适配层做不到“不可直达”，则改为网关对该头做 HMAC。
- 基础设施绑定只读 principal，不验令牌（T30 #352）。

### 3.5 有效权力的计算

记：`U` = 用户上限（断言 scope），`G_d(a)` = App a 的可委托 Grant，`G_a(a)` = App a 的应用权限 Grant，`C(u,a)` = 用户 u 对 App a 的 Consent，`S(t)` = 目标 App t 声明的 scope（按 principals 过滤），`R` = 本次请求的 scope（缺省 = 全部）。

| 场景 | 有效权力（对目标 t） |
|---|---|
| Host 后端（管理员） | 全部 |
| App a 应用身份 → t | `G_a(a) ∩ S_app(t) ∩ R`；a = t 时为 `S_app(t)` |
| Client，来源 App a → t | `U ∩ G_d(a) ∩ S_user(t) ∩ R`；a = t 时 `G_d` 默认含 t 自身 scope |
| Client，无来源 App → t | `U ∩ S_user(t) ∩ R`（租户策略可禁止无来源 App 的 client） |
| Host 后端代用户 → t | `U ∩ S_user(t) ∩ R` |
| App a 在用户请求中转发 → t（默认） | `P_in ∩ G_d(a) ∩ S_user(t) ∩ R`，P_in = a 收到的用户 principal 的上限，`chain += a` |
| App a 离线代用户 u → t | `C(u,a).scopes ∩ G_d(a) ∩ S_user(t) ∩ R`，要求 `C.offline` 且未过期 |

要点：
- **交集只在网关算**，Worker 和 SDK 不重复计算；App 代码看到的 `scopes` 就是最终结果。
- **令牌里只放 U（上限）与 azp，不放 G**：G 与 C 网关现查（缓存 + 写入时失效），所以 Host 改 Grant 立即影响已签发令牌。
- **Consent 什么时候必需**：仅当“后端在用户不在场时代用户”（离线）。在线 client 与在线转发，用户在场、Host 当场签了断言，断言本身就是决定，Host 可以选择不写 Consent（静默信任）或在签断言前查自己的同意记录。若 Host 希望 Rootstock 也强制在线同意，可在租户策略中开 `requireConsentForClient`，此时 client 也要 `∩ C(u,a)`。

## 4. 令牌

### 4.1 格式选型

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **OAuth2 / JWT（RFC 9068 访问令牌形状）** | Host 后端零学习成本；JOSE 库遍地；Workers/Deno/Node 的 WebCrypto 原生支持 Ed25519/ES256；可配 RFC 8693/7009/7662/9449 | 不可离线衰减；scope 是扁平字符串 | **选它**，作为唯一外部格式 |
| GNAP（RFC 9635） | 交互/授权模型更完整，原生支持密钥绑定 | 库与生态不成熟，Host 接入成本高；我们本来就不定义交互 | 不选；借鉴“访问权限对象数组”的思路（Grant.permissions） |
| Macaroons | 持有者可离线追加 caveat 衰减；HMAC 很快 | 验证需共享根密钥；第三方 caveat 复杂；无标准库生态 | 不选 |
| Biscuit | 公钥可验证 + 离线衰减 + Datalog 策略，适合“App 把更小的权力转给另一个 App” | 学习曲线、WASM 体积（几百 KB）、调试困难；与“轻量”冲突 | **保留为扩展点**：若将来需要把权力带出平台或多跳衰减再引入 |
| UCAN | 去中心化（DID）、委托链自证 | 为无中心场景设计；我们有中心化网关，引入 DID 是负担 | 不选 |

关键观察：Rootstock 的 App 后端都在平台内，**平台内不需要可携带的令牌**——网关就是可信中心，“衰减”只是网关在转发时求交集。可衰减令牌的价值主要在跨平台，那不是 MVP 的问题。

### 4.2 Rootstock 访问令牌

```ts
interface RootstockAccessToken {   // JWS，EdDSA（或 ES256 兼容），typ: "at+jwt"
  iss: string;          // Rootstock 部署 URL
  aud: string;          // "app:<appId>" 或 "host"（App→Host 后端）
  tnt: string;          // tenantId，网关校验 aud 所属租户 = tnt
  sub?: string;         // userId（用户委托/客户端）
  azp?: string;         // 来源 App
  via?: "graft" | "direct";
  act?: { sub: string; act?: object };   // RFC 8693 actor：例如 { sub: "app:com.acme.crm" }
  scope: string;        // 用户上限 ∩ 目标声明（发证时裁剪一次，网关按请求再求交集）
  claims?: object;      // Host 透传
  iat: number; exp: number;   // 默认 300 s
  jti: string;
  cnf?: { jkt: string };      // 可选 DPoP 绑定（非 MVP）
}
```

- **aud 必须是单个目标 App**：App B 拿到发给它的令牌不能转用去调 C。
- **不发 refresh token 给浏览器**：前端令牌 5 min，过期由 Host 代理/Host 后端重新换；Host 后端本身就有会话，换令牌只是一次签名 + 一次 HTTP。

### 4.3 App → Host 后端

App 后端调 Host 后端：`env.RS.host.fetch(req)` → 网关按 principal（app 或 user-delegated）签发 `aud: "host"` 的短期令牌并转发到租户登记的 Host API 地址；Host 后端用 Rootstock JWKS 验签，读 `act`/`sub`/`scope`。Host 的 scope 由 Host 经管理 API 声明（`host:<scope>`），App 在清单里申请、Host 在 AppGrant 里批准。这样 Host 后端只需要一种验签逻辑，就能知道“哪个 App、代表哪个用户、有哪些权”。

## 5. Grant / Consent 记录 API（Host → Rootstock）

Rootstock 只提供“记录决定”的 API；**何时调用、调用前问谁**完全由 Host 决定。

```ts
interface Permission { resource: string; access: string[] }
// resource 前缀：
//   app:<appId>            access = 该 App 的 scope 名
//   host:<scope>           access = ["call"]
//   infra:<type>:<name>    access = ["r"] | ["r","w"]   （T30 共享资源 ACL）
//   net:<origin>           access = ["fetch"]           （T28 出站白名单）

interface AppGrant {
  tenantId: string; appId: string;
  grantId: string; revision: number;            // 每次修改 +1，审计与缓存失效用
  appPermissions: Permission[];                 // 应用身份可用
  delegable: Permission[];                      // 代用户时的上限（含访问他人 App / Host）
  offline: boolean;                             // 是否允许持有离线 Consent
  basedOnManifest?: string;                     // 批准时 auth 清单的哈希（新版本多申请的部分不自动生效）
  note?: string; decidedBy?: string;            // 仅审计，Rootstock 不解释
}

interface UserConsent {
  tenantId: string; userId: string; appId: string;
  consentId: string;
  scopes: Permission[];      // 用户同意的范围（实际生效仍 ∩ AppGrant.delegable）
  offline: boolean;
  expiresAt?: number;        // 离线授权的最长期限，Host 决定
}

interface TenantAuthPolicy {
  accessTokenTtl: number;            // 默认 300
  allowDirectClients: boolean;       // 是否接受 via:"direct" 的 client
  allowClientsWithoutApp: boolean;   // 是否接受无 azp 的 client
  requireConsentForClient: boolean;  // 在线 client 也要 ∩ Consent
}
```

| API | 作用 |
|---|---|
| `GET  /v1/apps/{appId}/auth-requests` | 读取 App 当前活动版本申请的权限（Host 拿去展示/审批），含与现有 Grant 的差异 |
| `PUT  /v1/apps/{appId}/grant` (If-Match: revision) | 写入/替换 AppGrant（乐观并发） |
| `DELETE /v1/apps/{appId}/grant` | 收回：应用权限与代用户全部失效 |
| `PUT/DELETE /v1/users/{userId}/consents/{appId}` | 记录/撤销用户同意 |
| `POST /v1/users/{userId}/revoke` `{ before?: ts }` | 让该用户此前签发的所有令牌失效（登出全部设备、离职） |
| `PUT  /v1/host-scopes` | 声明 Host 后端暴露的 `host:*` scope |
| `POST /v1/token` | 令牌交换（§3.2） |
| `POST /v1/introspect`（可选） | RFC 7662，便于 Host 调试 |
| 事件 → Host（webhook 或 Host 拉取） | `app.auth-requests.changed`：新版本申请了更多权限，等待 Host 裁决 |

**新版本申请更多权限**：发布不阻塞（单一活动后端），但新增申请在 Host 更新 Grant 前不生效，App 代码遇到缺权限时得到明确错误（`E_SCOPE_NOT_GRANTED`，含缺什么）。这与 Graft “清单申请、Host 裁决、只有 grant 算数”一致。

**与 Graft Grant 的关系**：两套记录互不依赖。用 Graft 的 Host 可以在一次安装决定里同时写 Graft grant 与 Rootstock AppGrant（建议提供一个可选 adapter，放在 Host 侧，不进两边核心）。

## 6. 来源 App 字段与 Graft 集成

### 6.1 经 Graft Host 代理（推荐路径）

```text
App iframe ──app.call("host","rootstock.fetch",req)──► Graft Host 前端
   （caller.appId 由 Router 写入，App 无法伪造）          │ 取 (user, azp=caller.appId, target) 的令牌，缓存
                                                          ├─► Host 后端：签 UserAssertion{sub, scope=U, azp, via:"graft"} → POST /v1/token
                                                          └─► Rootstock 网关（Bearer 访问令牌）──► 目标 App Worker（ctx.principal）
```

- App 不接触用户凭据、不保存令牌，也不需要为 Rootstock 放宽 CSP `connect-src`。
- 来源 App 可信度 = Graft Router（caller 绑定到 iframe 窗口 + 源）× Host 后端签名。**Host 代理必须从 `ctx.caller` 取 azp，绝不从参数取**——这是 Host 代理实现中唯一的安全要点，SDK 应把它做死。
- 草稿 App（`<id>--draft-<n>`）是独立 appId，有自己的 Grant，不继承正式版的 Grant 与 Consent（与 Graft D6 一致）。
- 更强的变体：Host 前端把请求交给 Host 后端（BFF）转发，令牌连 Host 前端内存都不进。

### 6.2 不经 Graft 的前端

- 前端从 Host 后端（用 Host 自己的会话机制）拿令牌直连 Rootstock，`via:"direct"`；azp 缺省，或 Host 自行声明（例如 Host 用独立域名部署各 App 前端时可以知道来源）。
- Rootstock 不用 `Origin`/`Referer` 做授权（可伪造、可缺失），只把它记入审计。
- 租户可用 `allowDirectClients`/`allowClientsWithoutApp` 关闭这类路径。
- 浏览器持有 bearer 令牌有被 XSS 窃取的风险：令牌短期 + aud 绑定已限制影响面；需要更强时启用 DPoP（非 MVP）。

## 7. App → App 与混淆代理

```ts
// App B 的请求处理里
const r1 = await env.RS.app("com.acme.mail").fetch(req);                  // 默认：传播当前用户委托
const r2 = await env.RS.app("com.acme.mail", { as: "app" }).fetch(req);   // 显式：用 B 的应用身份
const u  = env.RS.asUser(userId);                                         // cron/queue：需要 offline Consent
await u.app("com.acme.crm").fetch(req);
```

规则：
1. **在用户请求中默认传播用户委托**，有效权 = 入站用户上限 ∩ B 的可委托 Grant ∩ 目标 scope。B 想用自己的更大权力必须显式 `as:"app"`，代码审查一眼可见。
2. **目标 scope 的 `principals` 限定**：如 `contacts.write` 只允许 user，B 用应用身份根本拿不到。
3. **chain 记录转发链**，被调用方可拒绝过长或含特定 App 的链；网关设最大深度（建议 4）防循环。
4. **aud 绑定**：所有令牌只对一个目标有效；平台内转发不传令牌，由网关现场构造 principal。
5. 所有 App→App、App→Host 调用都回到网关（T28 #355 第 2 条），不提供绕过授权点的直连 binding。

## 8. 撤销

| 撤销对象 | 机制 | 生效时间 |
|---|---|---|
| AppGrant / UserConsent | 网关按请求现查（缓存，写入时主动失效） | 自部署 SQL：即时；CF：KV ≤ 60 s，或用 Durable Object 做权威存储 + 本地短缓存，秒级 |
| 某用户全部令牌 | `revokedBefore[(tnt,sub)]`，网关比较 `iat` | 同上 |
| 单个令牌 | 不单独撤销（5 min TTL）；需要时用 jti 黑名单 | 同上 |
| Host 密钥泄露 | 从 JWKS 删 kid；此前换出的令牌最多 5 min；可叠加租户级 revokedBefore | 即时 + ≤ 5 min |
| Rootstock 密钥 | kid 轮换，旧 kid 保留至 TTL 结束 | — |
| 离线访问 | 删除 Consent 即生效（App 不持有任何离线凭据） | 同 Grant |
| App 卸载 | 删除 AppGrant + 该 App 的全部 Consent | 同 Grant |

**撤销 SLA 要写进文档**：Rootstock 承诺“写入成功后 N 秒内所有网关生效”，N 由适配层决定（自部署 0，CF+KV 60，CF+DO ≈1）。

## 9. 关键设计决策

| # | 决策 | 备选 | 理由 |
|---|---|---|---|
| A1 | Host 用私钥签用户断言，Rootstock 换发自己的访问令牌 | Host 成为 OIDC Provider，Rootstock 联邦；Host 直接签访问令牌给 Worker 验 | 门槛最低（只需一对密钥）；Worker 只认一种令牌；Grant 交集与撤销集中在一处 |
| A2 | 网关是唯一验证/求交集点，Worker 只拿 principal | 每个 Worker 自己验 JWT | 与 Graft Router 同构；App（可能是 AI 写的）不会写错验签；凭据不进 App 代码 |
| A3 | 令牌只带用户上限，Grant/Consent 现查 | 把 Grant 烘焙进令牌 | 撤销不必等过期；令牌小；代价是网关要读 Grant（可缓存） |
| A4 | 离线访问 = 平台内 Consent，不给 App 后端发 refresh token | 标准 OAuth refresh token 交给 App | App 在平台内，凭据不必出平台；消除 refresh token 泄露与滥用面；撤销即删除 |
| A5 | Scope 由 App 在 Rootstock 包内声明、按 App 命名空间，Host 在 Grant 中裁决 | 全局 scope 词表；Host 定义所有 scope | 自我进化的 App 会新增能力，scope 必须随 App 走；与 Graft manifest→grant 同构 |
| A6 | Grant 泛化为 `{resource, access[]}`，覆盖 app/host/infra/net | 每类资源一套 ACL | 一个记录 API、一种审计与展示方式（T28/T30 已采纳） |
| A7 | App→App 默认传播用户委托，应用身份需显式 | 默认用调用方应用身份 | 防混淆代理：默认路径不放大权力 |
| A8 | 来源 App 只信签名声明（Graft 代理或 Host 声明），不信浏览器头 | Origin 头；App 自报 | Origin 可伪造/缺失；与“身份由 Host 给出”一致 |
| A9 | 外部格式 JWT（EdDSA/ES256，at+jwt），预留 Biscuit | GNAP / Macaroons / Biscuit / UCAN | 轻量、生态、Workers 原生支持；平台内无需可衰减令牌 |
| A10 | 用户键 = (tenant, userId)，跨租户不互通 | 全局用户 | 防跨租户关联与越权；多租户隔离简单可证 |
| A11 | 新版本新增申请不自动生效 | 新版本自动继承/扩大 | 自我修改的代码不能自我授权 |

## 10. 风险与缓解

| 风险 | 说明 | 缓解 |
|---|---|---|
| 混淆代理 | B 用自己的应用权限替调用方做事 | A7 默认传播；scope `principals` 限定；chain；aud 绑定；SDK 让 `as:"app"` 显式 |
| Host 代理取错 azp | Host 从 App 参数里取来源 App | SDK 内部从 `ctx.caller` 取，不暴露参数；文档列为唯一硬规则 |
| 令牌泄露（浏览器） | XSS 或日志泄露 bearer | 5 min TTL、单 aud、Graft 代理时 App 不可见；可选 DPoP；日志脱敏 |
| Host 私钥泄露 | 可为任意用户签断言 | JWKS 轮换、租户级 revokedBefore、断言 ≤ 300 s + jti 防重放；建议 Host 用 KMS |
| 离线访问滥用 | App 在后台长期代用户 | 离线需 AppGrant.offline 与 UserConsent.offline 双重；Consent 有 expiresAt；审计每次 asUser；配额 |
| 跨租户 | 用 A 租户的身份访问 B 租户的 App | iss→tenant 固定映射；令牌 tnt 与 aud 所属租户比对；所有存储键含 tenantId |
| 撤销延迟 | 边缘缓存最终一致 | Grant 现查 + 主动失效；明确 SLA；敏感租户选强一致存储 |
| 权限蔓延 | AI 生成的 App 申请过多 scope | 新增申请不自动生效（A11）；`auth-requests` 提供差异；Host 可审批 |
| Host “静默信任”过宽 | 断言 scope = "*" 且 Grant 全开 | 这是 Host 的合法选择；Rootstock 在审计中标记，并在 `principals` 层仍保留 App 自己的限制 |
| 用户上限不准确 | Host 断言的 scope 与 Host 真实权限不同步 | Rootstock 无法校验；建议 Host 在签断言时从自己的权限系统计算；claims 供 App 做细粒度判断 |
| 网关成为瓶颈/单点 | 每请求现查 Grant | 本地 LRU + 写入失效；Grant 记录小且变化少；CF 上网关就是 dispatch worker，水平扩展 |

## 11. MVP 范围建议

**进 MVP**
- 租户注册（issuer + JWKS），Rootstock JWKS 公布。
- 管理 API：private_key_jwt 认证（自部署可用静态 API Key）。
- 令牌交换 `/v1/token`（RFC 8693 子集），JWT 访问令牌 5 min，单 aud。
- 网关验签、求交集、注入 `Rootstock-Principal`；四类 kind。
- AppGrant（appPermissions / delegable / offline）、UserConsent（含 offline）、用户 revokedBefore。
- `env.RS.app(x).fetch()` 默认传播、`env.RS.app(x, { as: "app" })`、`env.RS.asUser()`；App→Host 的 `aud:"host"` 令牌。
- Rootstock 包内 auth 清单（scopes / requests），`auth-requests` 差异查询，新增申请不自动生效。
- Graft 侧：Host 代理的参考实现（azp 取自 caller），可选的 Graft grant ↔ AppGrant adapter。
- 审计日志：谁（principal）在何时用了什么权限调用了谁。

**不进 MVP（预留扩展点）**
- 平台外客户端的 refresh token / 设备流。
- DPoP 发送者约束。
- Biscuit 等可衰减令牌。
- 声明式“路由 → scope”表。
- Host 作为外部 PDP 的实时回调（每请求问 Host）。
- 跨租户 App 调用。
- 资源级（行/文档）授权框架——留给 App 代码和 claims。

## 12. 开放问题

1. **用户上限的表达**：每个断言都带 scope（Host 每次算），还是允许 Host 预先写入“角色 → scope”映射、断言只带角色？前者更简单，后者断言更短、Host 更省事。建议 MVP 只支持前者。
2. **Host 前端是否算一个“App”**：给它一个保留 azp（`host`）便于审计与授权，还是保持缺省？
3. **在线 client 是否默认要求 Consent**（`requireConsentForClient`）：默认关更符合“静默信任也可以”，但默认开更安全。
4. **Scope 粒度建议**：是否提供推荐约定（`<resource>.<read|write|admin>`）并在 `graft check`/`rootstock check` 中给出警告？
5. **审计日志归属**：Rootstock 存，还是推送给 Host？多租户下保存期限与隐私。
6. **离线 Consent 的默认最长期限**：不设上限，还是平台默认（如 90 天）可由 Host 覆盖？
7. **草稿 App 的预览授权**：是否提供“草稿临时继承正式版 Grant 的只读子集”的快捷记录（对应 Graft 04 §SDK.11 的只读访问）？
8. **App 卸载后的 Consent 与数据**：随 Grant 删除还是保留（Graft 的数据默认保留 30 天）？需与 T30 的数据保留策略一致。
