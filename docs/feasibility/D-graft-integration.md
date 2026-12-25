# 附录 D · 与 Graft 的集成

> 作者：quill。范围：分包与共享 appId、发布与版本偏斜、草稿、客户端访问路径（Host 代理 / 直连 / 不用 Graft）、SDK 形态、AI 描述与自我改进闭环、存储边界。授权细节见附录 B §6，运行时与包格式见附录 A §3.3。

## 1. 原则

1. **互相集成、互不依赖。** Rootstock 只认"Host 后端签名的断言换来的令牌"，从不要求前端是 Graft；Graft 核心不新增任何 Rootstock 概念，集成全部落在一个可选的适配包里（建议 `@rootstock/graft`，以 `@graftweb/host` 为 peer 依赖）。没有服务端的 Graft 照常工作；不用 Graft 的前端照常访问 Rootstock，只是后端看不到可信的来源 App（`principal.appId` 缺省，`via:"direct"`）。
2. **同一个 appId。** Mini App 的前端（`graft.json` 的 `id`）与后端（`rootstock.json` 的 `id`）共用一个 id。它是来源 App 字段（azp）、AppGrant、数据归属的共同主键；Rootstock 内的身份键是 `(tenantId, appId)`。
3. **Graft 只提供"可信的 caller"，背书来自 Host 后端签名。** Graft Router 能可信地告诉 Host 前端"是哪个 App 在调"；把它变成 Rootstock 可验证的事实，靠的是 Host 后端把 `azp` 签进用户断言（附录 B §3.2）。

## 2. 分包

| 产物 | 内容 | 去向 |
|---|---|---|
| `<id>.graft` | 前端静态文件 + `graft.json` | Host 注册表 → 运行域 → 每个客户端 |
| `<id>.rootstock` | Worker 模块 + `rootstock.json` + `migrations/` | 只交给 Rootstock 控制面 |

- 同一源项目约定：`graft.json` + `rootstock.json` + `server/`（Worker 入口）。构建工具输出两个文件：可在 `@graftweb/vite-plugin` 中加一个可选的 rootstock 目标（只调用 `@rootstock/pack`，不把 Rootstock 引入 Graft 依赖图），或由独立的 `rootstock build` 完成。
- 前后端共享的类型（请求/响应结构）在构建时共享即可（同一 TS 项目），运行时不共享代码。
- `graft.json` 可选声明 `"backend": { "required": true }`（未知字段 Graft 会保留并警告，无需改协议即可试用）：Host 在没有 Rootstock 或后端未部署时可以提示或拒绝安装，但 Graft 自身不解释它。

## 3. 发布、版本偏斜与草稿

### 3.1 发布顺序由 Host 负责

Rootstock 只提供原子激活（迁移 → 指针 CAS，附录 A §3.5）。推荐 Host 采用：

1. 发布后端（新后端必须兼容上一个前端版本）；
2. 发布前端（`host.apps.publish` / `setActiveVersion`）；
3. 回滚反过来：先前端，后后端（且受 schema 守卫约束）。

### 3.2 单一活动后端下的版本偏斜

客户端里同时存在多个前端版本是常态（多标签页、`update: "prompt" | "next-launch"`、离线缓存）。因此：

- 后端 API 至少兼容"上一个活动前端版本"，与迁移的 expand/contract 是同一条纪律。
- Host 代理在转发时附带信息性请求头 `Graft-App-Version: <version>; hash=<contentHash>`（来自 Router 对该实例已知的版本，不参与授权）。后端可据此做兼容分支，或返回 `409`/`426` + 约定的错误体，Host 收到后对该实例触发 Graft 的增量更新与重载（01 §5.5 已有机制）。
- 后端暴露自身版本（`env.RS.deployment`），Host 可在 `describe` 中把"期望的前端版本范围"告诉 AI 与管理界面。

### 3.3 草稿 = 独立 App

Graft 的草稿是派生 appId（`<id>--draft-<n>`）、独立源、独立 Grant、空私有域。Rootstock 采用完全相同的模型：草稿后端是**独立的 app**（独立 Worker、独立且初始为空的数据库与存储、独立 AppGrant，不继承正式版的 Grant/Consent），而不是正式 app 的"第二个活动版本"。好处：单一活动后端的语义不被破坏；AI 迭代期间的错误代码与错误迁移碰不到生产数据。

- **promote**：Host 在 Graft `host.apps.publish(draft)` 的同时调用 Rootstock `POST /v1/apps/{draftId}/promote`，草稿的包成为正式 app 的下一个部署（对**生产库**执行迁移，再切指针）。
- **风险**：草稿上验证过的迁移只跑过空库或种子数据。建议 promote 默认先在生产库的快照副本上 dry-run 迁移（CF：D1 导出/导入或 Time Travel 分支；自部署：SQLite 在线备份副本），失败则拒绝 promote。
- 生产数据预览（草稿只读访问正式数据或快照）与 Graft 04 §SDK.11 对齐，是 Host 的显式决定，作为后续能力（开放问题）。

## 4. 客户端访问路径

### 4.1 Host 代理（默认、推荐）

```text
App iframe ──app.call("host","rootstock.fetch",{target?,method,path,headers,body})──► Graft Host 前端
      ctx.caller.appId 由 Router 写入（不可伪造）                                      │
                                     ┌─ 令牌缓存命中？否 → Host 后端：签 UserAssertion{sub,scope,azp=caller.appId,via:"graft",target}
                                     │                      → POST /v1/token（RFC 8693）→ 5 min 访问令牌（aud=app:<target>）
                                     └─► Rootstock 网关（Bearer）──► 目标 App Worker（ctx.principal）
```

- App 不接触用户凭据、不保存令牌，**不需要为 Rootstock 放宽 CSP `connect-src`**，Graft 的"默认禁止外连"保持不变。
- 唯一的硬规则：**azp 只能取自 `ctx.caller`**，适配包内部做死，不接受参数。
- `target` 缺省为调用者自身（App 访问自己的后端）；访问其他 App 后端时 `target` 为对方 appId，有效权力 = 用户上限 ∩ 调用者 AppGrant.delegable ∩ 目标 scope（附录 B §3.5），即需求中的"用户权限 ∩ 授予该 App 的 Grant"。
- 流式：请求/响应体走 Graft 的 PortStream（≤1 MiB 块、信用窗口），SSE 等流式输出可用；WebSocket 不经此路径（见 4.2）。
- 更强变体：Host 前端把请求交给 Host 后端（BFF）转发，令牌连 Host 前端内存都不进。代价是多一跳服务器。
- 适配包的 Host 侧形态（草案）：

```ts
import { rootstockProxy } from "@rootstock/graft/host";
const host = createHost({ /* … */ });
rootstockProxy(host, {
  gateway: "https://rs.example.com/acme",
  // Host 自己实现：用 Host 的会话向 Host 后端要令牌；Rootstock 提供后端签名库与参考实现
  getToken: ({ azp, target }) => fetch("/api/rootstock-token", { method: "POST", body: JSON.stringify({ azp, target }) }).then(r => r.json()),
});
```

App 侧：`import { backend } from "@rootstock/graft/app"; const r = await backend(app).fetch("/orders?status=open");`——它只是 `app.call("host", "rootstock.fetch", …)` 的薄封装，返回标准 `Response`。

### 4.2 直连（性能路径，可选）

- App 调用 Host 方法 `rootstock.token({ target? })` 取得短期令牌与网关地址；Host 在 Grant 中为该 App 加入网关源的 `connect-src` 放宽（Host 策略裁决的一部分）。App 直接 `fetch`/WebSocket。
- 令牌 5 min、单 aud、azp 已绑定该 App：泄露面就是"这个 App 本来就能做的事"。需要更强约束时用 DPoP，私钥为该 App 源内的 non-extractable CryptoKey（非 MVP）。
- 适用：大文件上传下载、WebSocket/实时、对延迟敏感的高频调用。Blob 的签名 URL（附录 C §3.3）同理需要把存储源加入 `connect-src`。

### 4.3 不使用 Graft

前端用 Host 自己的登录态向 Host 后端要令牌（`via:"direct"`，azp 缺省或由 Host 自行声明），直接访问网关。租户策略 `allowDirectClients` / `allowClientsWithoutApp` 可关闭这类路径。Host 前端访问各 Mini App 后端也属此类（azp 缺省或保留值 `host`，见开放问题）。

### 4.4 Graft 的 `routes.api`（Graft v2 已计划）

Graft 设计 01 §11 第 9 条计划了"`routes.api: "/api/**"` 把同源 fetch 转为 Host 方法调用"。它是通用能力，不依赖 Rootstock；Rootstock 适配包只需注册处理该方法的 Host 侧 handler。效果：AI 生成的前端可以直接写 `fetch("/api/orders")`，完全不知道 Graft、Rootstock 与令牌的存在——这是对"AI 友好"最有价值的一步，建议在 Graft 侧优先实现（需要 SW 获得到 Host 的端口，即 v2 的 `channel.requestPort`）。

## 5. 其他对接点

| 对接点 | 设计 |
|---|---|
| AI 描述 | Rootstock `GET /v1/apps/{id}/describe`（scope、可选的 OpenAPI/路由说明、版本）；适配包把它并入 `host.describeForAI({ forApp })`，AI 生成前端时知道可调用哪些后端 API；Rootstock SDK 自带 `llms.txt`（Worker 契约、绑定、限制如"无交互式事务"） |
| 安装时的权限展示 | Host 一次安装决定里同时读 Graft 清单的 `uses/permissions/storage` 与 Rootstock 的 `auth-requests`，同时写 Graft grant 与 Rootstock AppGrant；适配包提供 `describeInstall()` 合并展示（只读，决定仍由 Host 做） |
| 后端推送 | 实时推送在 Host 侧桥接为 Graft 事件（`app.on("rootstock.<event>")`），或 App 直连 WebSocket（4.2）。MVP 不含实时（附录 C 推迟 Actor/WebSocket） |
| 存储边界 | Graft 存储在客户端（Host 源的浏览器存储，单设备）；Rootstock 存储在服务端（多设备、多用户、可离线任务访问）。两者不自动同步。文档与 `llms.txt` 必须写清楚何时用哪个，防止 AI 把需要共享/持久的数据放进 Graft 私有域 |
| 卸载 | Host 卸载 App 时分别通知两边；Graft 私有数据默认回收站 30 天，Rootstock 数据保留策略对齐（开放问题） |
| Tauri 等原生 Host | 与 Web Host 无差别：Host 代理在 Host 前端或原生侧实现均可 |

## 6. 自我改进闭环需要的支撑

"自我改进"意味着 AI 会反复生成、部署、观察、修正后端代码。除了运行时本身，Rootstock 需要提供：

1. **本地/浏览器内开发**：`rootstock dev`（workerd + SQLite + 本地盘，模拟网关与 principal），对应 Graft vite-plugin 的"模拟 Host"；最好也能在 WebPod 一类浏览器内环境运行，使 Host 内 AI 不依赖外部 CI。
2. **草稿部署**（§3.3）与 **promote 前的迁移 dry-run**。
3. **可读的错误与日志**：稳定错误码 + 可执行的 hint（沿用 Graft `GraftError` 风格，如 `E_SQL_TX_UNSUPPORTED` 附"改用 batch()"）；按 App 的日志/trace 查询 API（仅 Host 管理员可调，是否给 AI 看由 Host 决定，需脱敏 secrets）。
4. **静态检查**：`rootstock check`（清单、迁移 lint——DROP/RENAME 警告、改写历史迁移拒绝——、绑定使用、禁止 API）。
5. **权限不自授**：新版本新增的权限申请不自动生效（附录 B A11），AI 改代码不能扩大自己的权力。
