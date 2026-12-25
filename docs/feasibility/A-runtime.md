# Rootstock 可行性分析 · T28 运行时与部署

> 作者：@aster ｜ 范围：Worker 执行模型、动态发布、包格式与版本切换、资源限制与多租户、可移植性（平台适配层）、风险与 MVP。
> 说明：涉及第三方平台的限额、价格与 beta 状态以笔者调研时的公开资料为准，标注【核实】的条目在立项前需按最新文档复核。

## 0. 结论摘要

1. **可行，且技术上已有成熟积木。** "每个 Mini App 后端 = 一个轻量 Worker" 在今天最成熟的落地形态是 **V8 isolate + Web 标准 fetch handler**（Cloudflare Workers 模型）。Cloudflare 有专为"平台托管第三方代码"设计的 **Workers for Platforms (WfP)**；自部署侧有开源的同源运行时 **workerd**（Apache-2.0）及其 **Dynamic Worker Loader**（运行时按需加载代码）。两者共享同一编程模型，使"同一个 Rootstock 包跑在自部署与 Cloudflare 上"成为可能。
2. **推荐：JS/TS（ESM module worker）作为唯一一等代码形态**，契约 = WinterTC 最小公共 API + Cloudflare 风格 `export default { fetch(req, env, ctx) }` + Rootstock 定义的 `env` 绑定接口。WASM 作为模块可被 JS 加载，但不作为独立执行模型进入 v1。
3. **推荐架构：控制面 / 数据面分离，数据面以"网关（dispatcher）"为唯一入口。** 网关做鉴权（T29）、路由到活动版本、注入 principal、施加限额与出站策略；App Worker 不可公网直达，所有跨 App 调用也回到网关。这个结构在 CF（dispatch worker + dispatch namespace + outbound worker）与自部署（gateway + workerd loader + egress proxy）上一一对应。
4. **发布 = 内容寻址的包 + 原子切换的活动指针。** "单一活动后端"在逻辑上是单值指针，但物理上存在**秒级新旧共存窗口**（边缘传播、长连接），因此 SQL 迁移必须向前兼容（expand/contract），代码回滚不回滚 schema。
5. **主要风险**：(a) 自部署 workerd 官方声明**不是加固沙箱**，多租户运行不可信（尤其 AI 生成）代码需叠加进程/容器隔离；(b) workerd 开源版的 CPU/内存限额能力远弱于 Cloudflare 生产环境【核实】，需自建看门狗；(c) 对 Cloudflare 特定能力（WfP、Dynamic Worker Loader）的依赖与其产品/价格演进；(d) 迁移与版本切换的一致性。
6. **MVP 建议**：先定契约（包格式、handler、绑定接口、principal 传递、发布 API），**Cloudflare WfP 作为第一个生产适配器**，**workerd 单机适配器作为开发/自部署（受信或单租户）模式**；多租户加固自部署放第二阶段。

## 1. 可行性分析：Worker 执行模型

### 1.1 候选对比

| 候选 | 隔离单元/强度 | 冷启动 | 内存/密度 | 生态（AI 生成代码友好度） | 许可证/可得性 | 可自部署 | 动态加载代码 | 评价 |
|---|---|---|---|---|---|---|---|---|
| **Cloudflare Workers for Platforms** | V8 isolate + CF 多层纵深防御（进程沙箱、Spectre 缓解、cordon 等）；"untrusted mode" 专为第三方代码 | ~ms 级（isolate） | 128 MB/isolate【核实】，极高密度 | 高：Web API + nodejs_compat 子集，AI 模型熟悉 Workers 写法 | 商业，Workers Paid + WfP 订阅（有基础费用 + 按请求/CPU 计费）【核实价格】 | 否 | 是：API 上传 user worker 到 dispatch namespace，dispatch worker 按名调用 | **生产首选**：隔离最强、限额可按调用设置（cpuMs/subRequests）、outbound worker 控制出站、原生 D1/R2/KV/Queues 绑定 |
| **workerd 自托管** | V8 isolate；**官方说明不是加固沙箱**，需外加进程/seccomp/容器 | ~ms 级 | 高 | 同上（与 CF 同一实现） | Apache-2.0 | 是 | 静态配置（capnp）需重启；**Dynamic Worker Loader**（`worker_loaders` 绑定，`env.LOADER.get(id, () => ({mainModule, modules, env, globalOutbound}))`）支持运行时加载【核实成熟度】 | **自部署首选**：与 CF 同语义，最大化可移植；需自补限额与加固 |
| **CF Dynamic Worker Loader（平台侧）** | 同 Workers | ms 级 | 高 | 同上 | 调研时为 beta/受限开放【核实】 | 同 API 存在于 workerd | 是，且同一套代码 CF/workerd 皆可 | **值得跟踪**：若 GA 且价格合适，可用"一个网关 Worker + Loader"统一两个适配器，替代 WfP |
| **Deno Deploy / Subhosting** | V8 isolate（Deno 自研多租户层） | ms 级 | 高 | 高（Web 标准 + npm 兼容） | 商业 API；产品线调研时处于调整期【核实】 | 托管服务不可自部署；Deno CLI 可自托管但为单进程单租户 | 是（Subhosting API） | 可作为第三个平台适配器，非首选 |
| **Supabase Edge Runtime** | 基于 Deno 的 main worker + user worker 模型，单进程多 isolate，带每 worker 内存/CPU/墙钟限额 | ms 级 | 高 | 中高（Deno 风格，非 CF 风格 env） | MIT | 是 | 是（main worker 按路径创建 user worker） | **自部署备选**：自带限额是其相对 workerd 的优势；但 handler/绑定风格与 CF 不同，需适配 |
| **Node + vm / isolated-vm** | `vm` **不是安全边界**；isolated-vm 是真 isolate 但无 Web API、需自建全部宿主能力，项目处于维护模式 | 快 | 中 | 低（需自建 fetch/streams 等） | MIT | 是 | 是 | **不推荐**作为多租户执行；Node 仅可用于本地开发 shim |
| **Node/Bun 进程 + 容器（gVisor/Firecracker）** | 进程/微 VM，强 | 百 ms ~ 秒级（可快照优化） | 低（每租户 ≥ 数十 MB） | 最高（完整 Node） | 开源 | 是 | 需容器编排 | 适合"重型/非 JS 后端"作为将来的二级执行层，不适合 v1 的"轻量 Worker" |
| **Bun** | 无多租户隔离机制 | 快 | — | 高 | MIT | 是 | — | 不适合作为多租户运行时 |
| **WASM（Wasmtime / Spin / wasmCloud）** | 能力模型隔离很强，内存安全 | μs~ms | 极高 | **JS 支持仍弱**（StarlingMonkey/ComponentizeJS 体积与兼容性落后）；AI 生成后端以 JS/TS 为主 | Apache-2.0 | 是 | 是 | 长期方向；v1 不作为一等执行模型，可在 JS worker 内以 WASM 模块形式使用 |

### 1.2 判断

- 需求关键词"轻量、动态发布、多租户、可自部署、可上 CF"几乎精确描述了 **isolate 模型**；容器模型满足隔离但不满足"轻量"，WASM 满足轻量与隔离但不满足"AI 写的 JS/TS 直接跑"。
- **代码不可信程度高**：AI 自我改进意味着代码由模型生成、频繁变更、未经人工审查。因此隔离强度权重应高于性能；这直接推出"CF 生产 + 自部署需叠加纵深防御"的结论。
- **一致的编程模型是可移植性的核心**：选 CF Workers 语义（workerd 开源实现）可以让一个包在两端行为一致，并直接复用 Miniflare/wrangler 的本地开发经验。

## 2. 总体结构（运行时视角）

```
              ┌──────────── 控制面 (Control Plane) ────────────┐
 Host 后端 ──►│ Admin API: 包上传 / 部署 / 回滚 / 绑定与 Grant 配置 │
              │ Registry: tenants, apps, packages(digest), deployments, active pointer │
              └───────────────┬────────────────────────────────┘
                              │ 下发（CF: API 上传 user worker；自部署: 写包存储+指针）
              ┌───────────────▼──────────── 数据面 (Data Plane) ────────────┐
 Client/Host ─► Gateway(dispatcher): 鉴权(T29) → 解析 tenant/app → 取活动版本   │
 /Mini App      → 限额/速率 → 注入 Rootstock-Principal → 调用 App Worker        │
              │      App Worker(isolate) ──env 绑定──► Infra 服务(T3)          │
              │            └─fetch 出站──► Egress(outbound worker / proxy)     │
              │ Scheduler: cron / queue / 重试 → 经 Gateway 投递事件           │
              └──────────────────────────────────────────────────────────────┘
```

| 组件 | Cloudflare 映射 | 自部署映射 |
|---|---|---|
| Gateway | dispatch worker（绑定 dispatch namespace） | gateway 进程（可本身是 workerd 内一个受信 Worker）+ Worker Loader |
| App Worker | dispatch namespace 中的 user worker（untrusted 模式） | Loader 加载的 isolate；按租户分 workerd 进程池 |
| Egress | outbound worker（可接收 per-call 参数） | `globalOutbound` 指向受信 egress Worker / 外部 HTTP 代理 |
| Infra 绑定 | D1/R2/KV/Queues 原生绑定（或经网关的 RPC 包装） | 薄 JS 包装 → 内部 RPC → infra 服务（SQLite/Postgres、FS/S3、…） |
| Scheduler | 网关自身 Cron Trigger + Queues 消费者，扇出到各 App | 进程内调度器 |
| Registry | D1 或 Durable Object（需强一致的活动指针） | SQLite/Postgres |

## 3. 设计建议

### 3.1 Worker 契约（App 作者看到的全部）

```ts
// rootstock 包的入口模块（ESM）
export default {
  fetch(request: Request, env: RootstockEnv, ctx: ExecutionContext): Response | Promise<Response>;
  // 以下由 SDK 从内部事件路径映射而来（见 3.4），App 只写 handler
  scheduled?(event: { cron: string; scheduledTime: number }, env: RootstockEnv, ctx: ExecutionContext): Promise<void>;
  queue?(batch: MessageBatch, env: RootstockEnv, ctx: ExecutionContext): Promise<void>;
};

interface RootstockEnv {
  RS: RootstockPlatform;          // 平台能力（principal、跨 App 调用、元信息）
  DB?: SqlDatabase;               // 以下接口由 T3 定义；名字来自 rootstock.json 声明
  FILES?: BlobStore;
  KV?: KeyValue;
  QUEUE?: QueueProducer;
  [secretOrVar: string]: unknown; // secrets / vars 以字符串注入
}

interface RootstockPlatform {
  principal(request: Request): Principal;            // 解析网关注入的头（T29 定义 Principal）
  // 经网关、受 Grant 约束；处理用户请求时默认传播用户委托，{as:"app"} 显式改用应用身份（语义见 T29）
  app(appId: string, opts?: { as?: "app" }): { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> };
  asUser(userId: string): RootstockPlatform;          // 仅当存在 offline consent 时网关放行（T29）
  host(): { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> };             // 调 Host 后端（若 Host 注册了回调端点）
  readonly appId: string; readonly tenantId: string;
  readonly deployment: { id: string; packageDigest: string; version: string };
}
```

- **全局 API**：承诺 WinterTC Minimum Common API（fetch、Request/Response、URL、Streams、crypto.subtle、TextEncoder、AbortController、structuredClone…）。WinterTC 未标准化 handler 形状，因此 handler 采用 CF module-worker 事实标准。
- **Node 兼容**：不承诺；可在清单中选择 `compat: ["nodejs"]` 映射到 CF `nodejs_compat` / workerd 同名 flag（自部署同实现，行为一致）。不支持原生 addon、文件系统、子进程、长驻 TCP 监听。
- **compatibility_date**：包清单必填，平台按此锁定运行时语义，防止运行时升级破坏旧包——这是 CF 已验证的长期兼容机制，自部署 workerd 同样支持。

### 3.2 Principal 的传递（与 T29 衔接）

- CF 的 `ctx` 是 ExecutionContext，dispatcher 通过 `Fetcher.fetch()` 调用 user worker 时**无法向对方 `ctx` 写字段**，因此 principal 走请求头：网关**先剥离**入站所有 `Rootstock-*` 头，再写入 `Rootstock-Principal`（JSON/base64url）、`Rootstock-Request-Id`。
- SDK 的 `defineWorker()` 包装 handler，把解析结果挂在包装后的 `ctx.principal` 上（即 T29/T30 文中的 `ctx.principal`）；这是 SDK 层的便利，平台层的事实来源仍是请求头。Principal 字段以 T29 为准（tenantId, kind, appId?, userId?, scopes[]（网关已算好交集）, grantId?, chain?, claims? …）。
- 由于 App Worker 只能被网关调用（WfP user worker 无公开路由；自部署 isolate 不监听端口），头**无需签名**。经 SDK（`ctx.principal` 或 `env.RS.principal(request)`）读取是唯一推荐方式，将来可无痛换成 `ctx.props` 之类的平台能力。
- 原始凭据（用户 token、Host 签名）**永不**进入 App Worker。

### 3.3 包格式（与 .graft 分离）

```
<app>.rootstock         # ZIP（与 .graft 一致的工具链），或 tar.gz；内容寻址
├─ rootstock.json       # 清单
├─ worker/              # 打包后的 ESM 模块（建议单入口 bundle；允许多模块 + .wasm）
├─ migrations/0001_init.sql, 0002_…sql   # 只前进
└─ (可选) seed/, assets/                  # 不建议放静态前端，前端归 .graft
```

```ts
interface RootstockManifest {
  id: string;                 // 与 graft.json 的 id 相同（反向域名），草稿 <id>--draft-<n>
  version: string;            // 语义版本，仅用于展示/兼容判断；身份是 digest
  main: string;               // "worker/index.js"
  compatibilityDate: string;  // "2026-12-01"
  compat?: ("nodejs")[];
  bindings: {                 // 申请；Host 管理员在部署时裁决（"清单申请，Host 裁决"，与 Graft 一致）
    sql?: { DB: { } };
    blob?: { FILES: { } };
    kv?: { KV: { } };
    queues?: { produce?: string[]; consume?: string[] };
    cron?: string[];          // ["*/5 * * * *"]
    secrets?: string[];       // 只声明名字，值由 Host 写入
    vars?: Record<string, string>;
  };
  egress?: string[];          // ["https://api.openai.com"]；申请，Host 批准后生效
  calls?: string[];           // 申请调用的其他 App 后端 id（→ Grant）
  schemaVersion?: number;     // = migrations 最大序号，回滚检查用
  limits?: { cpuMs?: number; subrequests?: number }; // 申请，不得超过租户上限
}
```

- **内容寻址**：`packageDigest = sha256(规范化的文件清单 + 每文件 sha256)`；上传幂等、去重、可审计；部署引用 digest 而非版本号。
- **为何与 .graft 分离**：后端代码与 secrets 引用不应下发到客户端；体积与更新节奏不同；Rootstock 可服务非 Graft 前端。Graft 侧只需在 graft.json 中声明一个可选的 `backend` 引用（id 与期望的 API 版本），由 quill 的集成部分定义。
- **共享 id 空间**：Rootstock App id 与 Graft App id 相同，使 Host 代理时"来源 App"字段可直接对应。

### 3.4 事件投递（cron / queue / 内部事件）

dispatch 得到的是 Fetcher，只能 `fetch()`，无法直接触发 user worker 的 `scheduled()/queue()`；WfP user worker 原生 cron/queue consumer 支持亦受限【核实】。因此：
- 中心调度器（网关的 Cron Trigger / Queues consumer；自部署进程内调度）统一触发，向 App 发 `POST /__rootstock/events/scheduled|queue`（仅网关可发，外部请求到此前缀一律 404）。
- SDK 的 `defineWorker({fetch, scheduled, queue})` 把内部路径映射回 handler；ack/retry 语义由响应体表达。两端同一路径，行为一致。

### 3.5 动态发布 API（控制面）

```
PUT  /v1/tenants/{t}/apps/{app}/packages/{digest}     # 上传，幂等；校验清单/大小/语法(可选预编译)
POST /v1/tenants/{t}/apps/{app}/deployments           # { digest, bindings 裁决, secrets 引用, limits, egress 批准 }
     → 状态机: pending → migrating → activating → active | failed
POST /v1/tenants/{t}/apps/{app}/rollback               # { toDeploymentId, allowSchemaMismatch?: boolean }
GET  /v1/tenants/{t}/apps/{app}/deployments?…          # 历史
PUT  /v1/tenants/{t}/apps/{app}/secrets/{name}          # 仅管理员
```

激活流程：
1. 校验：清单申请 ⊆ 管理员裁决 ⊆ 租户上限；egress/calls 进入 Grant（T29）。
2. 预载：CF 上以**按版本命名**的脚本 `{tenant}--{app}--{digestPrefix}` 上传到 namespace（WfP user worker 不支持 Gradual Deployments/版本【核实】，故用"多脚本 + 指针"代替原地覆盖）；自部署把包写入包存储，可预热一次 isolate。
3. 迁移：执行 `schemaVersion` 之后的迁移（T3 负责事务语义）；失败 → 部署 failed，指针不动。
4. 切换：在强一致存储（CF: Durable Object 或 D1；自部署: DB 行）上 CAS 更新 `active = deploymentId`（带 expected 旧值，防并发发布）。网关以短 TTL 或推送失效缓存指针。
5. 清理：保留最近 N 个版本脚本用于秒级回滚，其余异步删除。

**单一活动后端的精确定义**：任一时刻指针只有一个值；但从切换到所有网关实例生效存在秒级窗口，且进行中的请求/WebSocket 会在旧版本上跑完。因此：
- 迁移必须对"上一个活动版本"兼容（expand/contract：先加列/表，后续版本再删）；平台在包验证时可做静态检查提示（如 `DROP COLUMN` 警告）。
- 回滚**只回滚代码**；若目标包 `schemaVersion` < 当前库版本，默认拒绝，需 `allowSchemaMismatch` 显式确认。
- 草稿（`<id>--draft-<n>`）是独立 App id，拥有独立数据（不与正式数据共享），避免 AI 迭代中的草稿污染生产数据；"用生产数据副本预览"列为开放问题。

### 3.6 资源限制

| 维度 | 默认（建议） | CF 强制手段 | 自部署强制手段 |
|---|---|---|---|
| CPU 时间/请求 | 50 ms（可申请至租户上限） | dispatch 时 `limits.cpuMs` | workerd：看门狗 + isolate 终止；或选用自带限额的 Edge Runtime【核实 workerd 能力】 |
| 墙钟/请求 | 30 s；事件 15 min | 平台固定上限 | 网关超时 + 取消 |
| 内存 | 128 MB/isolate | 平台固定 | V8 heap limit + 进程 cgroup |
| 子请求数 | 50 | `limits.subRequests` | egress 计数 |
| 请求/响应体 | 与 Host 协商，默认 ≤ 100 MB | 平台上限 | 网关 |
| 并发/速率 | 每 App、每租户令牌桶 | 网关（DO / Rate Limiting 绑定） | 网关 |
| 包大小 | ≤ 10 MB 压缩 | 平台脚本上限【核实】 | 控制面校验 |

### 3.7 多租户与隔离层级

`Tenant(Host App) → App → Deployment → Isolate 实例`

- **默认隔离单元 = (tenant, app)**：不同 App 永不共享 isolate；同 App 的多个请求可复用 isolate（与 CF 一致；App 不得依赖全局变量跨请求持久化，SDK 文档需写明）。
- **CF**：默认所有租户共用一个 dispatch namespace（标签 tenant/app 便于批量操作与计费）；需要更强隔离/独立计费的大租户可独立 namespace 或独立 CF 账号（"自带 CF 账号"模式即 BYO-account 适配）。
- **自部署**：按租户划分 workerd 进程（或进程池），进程外再套 seccomp/容器（gVisor 可选）；高敏感租户可独立节点。
- **噪声邻居**：网关按租户/App 限流与并发上限；调度器按租户公平排队；infra 配额（T3）。
- **租户间零信任**：tenantId 只来自网关对 Host 身份的验证（T29），绝不来自请求参数；所有存储键/数据库实例以 tenantId 为前缀（T3）。

### 3.8 出站网络（egress）

- 默认**拒绝**所有出站（对齐 Graft 默认禁止外连），仅允许：经 `env.RS.app()/host()` 的平台调用、绑定 RPC、以及管理员批准的 `egress` 源。
- 一律阻断私网/链路本地/元数据地址（SSRF），DNS 解析后校验，防 rebinding。
- CF：outbound worker 接收 dispatch 时传入的参数（tenant/app/批准名单）进行判定；自部署：Loader 的 `globalOutbound` 指向受信 egress Worker（或 `null` 完全断网）。
- **可选增强：凭据在出站时注入**——App 代码发请求到 `https://api.openai.com`，egress 层按 Host 配置补上 `Authorization`，App 代码永不接触密钥。对 AI 生成代码尤其有价值（防日志/回显泄露密钥）。

### 3.9 平台适配层（让同一包两端可跑）

Rootstock 的可移植边界在三处：**包格式 + Worker 契约（3.1）+ 控制面 API（3.5）**。适配器只实现以下接口：

```ts
interface RuntimeAdapter {
  stage(t: TenantId, app: AppId, pkg: PackageRef, cfg: ResolvedDeployConfig): Promise<StagedRef>; // 上传/预载
  activate(t: TenantId, app: AppId, ref: StagedRef, expectedPrev?: DeploymentId): Promise<void>; // 原子切换
  retire(ref: StagedRef): Promise<void>;
  invoke(t: TenantId, app: AppId, req: Request, opts: { principal: Principal; limits: Limits; egress: EgressPolicy }): Promise<Response>; // 网关调用
}
interface BindingProvider {               // T3 实现：把裁决后的绑定声明变为 env 对象（CF: 原生绑定元数据；自部署: RPC stub）
  resolve(t: TenantId, app: AppId, decl: RootstockManifest["bindings"]): Promise<BindingSpec>;
}
```

- 计划中的适配器：`cloudflare-wfp`（首个生产）、`workerd`（开发 + 自部署）、将来 `cloudflare-loader`（若 Dynamic Worker Loader GA，可与 workerd 共享 90% 代码）、`deno-subhosting`/`supabase-edge`（社区）。
- **兼容性测试套件**是适配层的真正规格：同一组 fixture 包在每个适配器上跑一致性测试（handler、绑定、限额错误码、egress 拒绝、事件投递）。

## 4. 关键设计决策表

| # | 决策 | 备选 | 理由 |
|---|---|---|---|
| D1 | 执行模型 = V8 isolate（CF Workers 语义） | 容器/微 VM；WASM；Node 进程 | 轻量 + 动态 + 高密度；与 CF 一致；AI 熟悉 JS/TS |
| D2 | 代码形态 = ESM module worker，CF handler 形状 + WinterTC 全局 | 仅 WinterTC；Node/Express 风格 | WinterTC 未定义 handler；CF 形状是事实标准，workerd 开源可自部署 |
| D3 | 网关为唯一入口，App Worker 不可直达，跨 App 调用回网关 | Worker 间直连 service binding | 单一授权点；principal 不可伪造；便于审计与限流 |
| D4 | principal 经网关注入请求头（剥离后写入），SDK 读取 | ctx 扩展；签名 token 透传给 Worker | CF dispatch 无法改 ctx；不让凭据进入不可信代码 |
| D5 | 包与 .graft 分离、内容寻址、共享 App id | 合并到 .graft；版本号寻址 | 后端不下发客户端；幂等/去重/审计；来源 App 对齐 |
| D6 | 发布 = 按版本命名的脚本 + 强一致活动指针 CAS | 原地覆盖同名脚本；KV 存指针 | 秒级回滚；防并发发布；KV 最终一致不适合指针 |
| D7 | 迁移先于切换、只前进、expand/contract；回滚不回滚 schema | 自动 down 迁移；双写 | 新旧共存窗口不可避免；down 迁移在 AI 生成场景下不可信 |
| D8 | cron/queue 由中心调度器投递到内部保留路径 | 每个 user worker 自带 cron/consumer | WfP user worker 支持受限；公平调度与配额集中 |
| D9 | egress 默认拒绝 + 名单（Grant）+ 私网阻断，可选凭据注入 | 默认放行 | 对齐 Graft 安全默认；AI 代码不可信 |
| D10 | 第一个生产适配器 = CF WfP；workerd 作开发/自部署 | 先做自部署多租户 | WfP 隔离与限额现成；自部署多租户加固成本高，放第二阶段 |
| D11 | 不承诺 Node 兼容，按 flag 选择 | 默认 Node 兼容 | 保持轻量与可移植；按需开启且两端同实现 |
| D12 | compatibilityDate 锁定运行时语义 | 跟随运行时最新 | 长期兼容旧包，已在 CF 验证 |

## 5. 风险与缓解

| 风险 | 影响 | 可能性 | 缓解 |
|---|---|---|---|
| workerd 非加固沙箱，自部署多租户运行 AI 代码遭逃逸 | 高 | 中 | 每租户独立进程 + seccomp/容器(gVisor)；及时跟进 V8 补丁；文档明确"单租户/受信"与"多租户加固"两种部署档位 |
| workerd 开源版缺少完善的 CPU/内存限额【核实】 | 中 | 中 | 网关超时 + 看门狗终止；V8 heap limit；进程 cgroup；或改用带限额的 Edge Runtime 适配器 |
| 依赖 CF 特定产品（WfP、Loader beta）及价格变化 | 中 | 中 | 适配层接口 + 一致性测试；BYO-account 模式；workerd 作逃生通道 |
| 版本切换窗口中新旧代码共存导致数据不一致 | 中 | 高 | expand/contract 迁移规范 + 静态检查；回滚 schema 守卫；API 版本协商 |
| 迁移失败/长迁移阻塞发布 | 中 | 中 | 迁移超时；大表迁移转后台任务；失败不切指针 |
| 版本偏斜（客户端 .graft 与后端不同步） | 中 | 高 | 后端暴露 `deployment.version`；Graft 清单声明期望 API 版本；Host 负责推送（需求已明确） |
| Spectre 类侧信道（同进程 isolate） | 高 | 低 | CF 自带缓解；自部署禁用高精度计时器、按租户分进程 |
| 噪声邻居/资源滥用（AI 写出死循环、风暴请求） | 中 | 高 | 每请求 CPU 限额；租户级限流；调度公平队列；熔断 |
| SSRF/数据外泄 | 高 | 中 | egress 默认拒绝 + 私网阻断 + 审计日志 |
| 生态期望（App 作者想用 Node 库/长连接/后台线程） | 低-中 | 高 | 明确非目标；nodejs flag；长任务改用 queue；后续容器层 |
| Durable Object 等有状态原语不可移植 | 中 | 中 | v1 不暴露 DO；需要时以 Rootstock 抽象（如"actor/房间"）另行设计 |

## 6. MVP 范围建议

**包含**
- 契约：rootstock.json、包格式与 digest、Worker 契约 + SDK（`defineWorker`、`env.RS.principal/app/host`）、内部事件路径。
- 控制面：包上传、部署（迁移→CAS 切换）、回滚（带 schema 守卫）、secrets 写入、部署历史。
- 数据面：网关（鉴权接 T29、路由、principal 注入、每 App 限流、cpuMs/subrequests 限额）、egress 名单 + 私网阻断。
- 适配器：`cloudflare-wfp`（生产）；`workerd` 单机（`rootstock dev` 本地开发与单租户自部署）。
- 绑定：T3 的 SQL + KV + Blob + Secrets；cron（中心调度）。
- 一致性测试套件（两适配器同跑）。

**不包含（后续）**
- 多租户加固自部署（进程池/gVisor）、Queue 消费、WebSocket/长连接、有状态 actor、凭据出站注入、草稿用生产数据副本预览、Deno/Supabase 适配器、CF Dynamic Worker Loader 适配器、非 JS 执行层（容器/WASM 组件）。

## 7. 开放问题

1. CF Dynamic Worker Loader 当前（2026-12）是否 GA、限额与价格如何？若可用，是否直接以 "网关 Worker + Loader" 取代 WfP，统一 CF 与 workerd 代码路径？
2. workerd 开源版对每 isolate CPU/内存限额的实际支持程度；自部署多租户是否应改选 Supabase Edge Runtime 作为执行层？
3. 是否需要 WebSocket / 流式长连接（AI 应用常见的 SSE 流式输出可在 fetch 内完成；WebSocket 在 WfP 下需确认计费与限额）。
4. 草稿后端的数据策略：空库、种子数据、还是生产数据快照（涉及隐私与 T2 授权）？
5. Host 后端回调（`env.RS.host()`）的发现与认证方式：Host 注册一个 webhook 基址 + Rootstock 对请求签名？（与 T29 协调）
6. 计费/配额归属：按租户汇总 CPU/请求，是否需要向 Host 暴露用量 API 以便其向终端用户计费？
7. 每 App 是否允许多个 Worker（如 API worker + 后台 worker）？v1 建议一个 App 一个入口，通过 queue/cron 区分职责。
8. 运行时日志/trace 的暴露面：Host 管理员可见、App 作者（可能是 AI agent）可见的范围，是否需要脱敏？这也是"自我改进"闭环的关键输入（AI 需要读到自己的错误日志）。
