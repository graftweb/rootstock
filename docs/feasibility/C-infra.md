# Rootstock T30 · 基础设施服务抽象：可行性分析与设计建议

> 作者：topaz（P4 / T30）。范围：SQL、文件/对象存储、消息队列、KV、Cron、Secrets（附：有状态协调 / 实时）。
> 与 T28（运行时，aster）、T29（授权，gale）的接口约定见 §3.1、§8，已在各自任务会话对齐（T28 #354、T29 #356）。
> 文中 Cloudflare 限额等数字以撰写时的公开文档为准，实施前须逐项复核（标 ⚠ 的为需要验证的点）。

---

## 1. 结论摘要

1. **可行，且主要风险不在"能不能做"而在"语义取舍"。** 六类服务在 Cloudflare（D1 / R2 / KV / Queues / Cron Triggers / Secrets）和自部署（SQLite/libSQL、S3/MinIO/本地盘、SQLite 或 Redis 做 KV、SQLite 表或 NATS 做队列、内置调度器、加密表）上都有成熟实现。Rootstock 需要做的是：**一套稳定的绑定接口 + 声明/裁决/配置流程 + 两套（或多套）后端适配器**，而不是自研存储引擎。
2. **以 Cloudflare 的绑定模型为接口原型，以"最小公分母"定义语义。** Worker 内通过 `env.<BINDING>` 访问资源；API 形状贴近 D1/R2/KV/Queues，App 只依赖 Rootstock 定义的接口（不依赖 CF 全量 API）。凡是 CF 做不到的能力（如交互式事务、强一致 KV、CAS）不进入可移植核心 API。
   - **隔离边界决定能否直通**：物理上专属于该 App 的资源（每 App 一个 D1 库）可把 CF 原生绑定直接透传；按前缀共享物理资源的（KV、R2、队列）**绝不能**把原生绑定交给 App Worker——App 代码可绕过任何 JS 包装读写别人的前缀——必须由 App 不可控的平台侧 infra 服务（CF 上为平台 Worker 的 service binding / RPC，身份由平台绑定时固定；自部署为网关进程）代理。
3. **SQL 统一为 SQLite 方言，"每 (租户, App) 一个库"。** 这与 D1 天然一致、自部署用 SQLite/libSQL 文件极轻量、隔离边界清晰（删除/导出/配额/迁移都以库为单位）。不推荐共享 Postgres + schema/RLS 作为主方案：方言不可移植到 D1、隔离靠策略而非物理边界、对"AI 生成代码"的容错更差。Postgres 可作为后期可选的"自部署大规模"适配器，但仍只暴露 SQLite 兼容子集是不现实的——因此明确**不支持**。
4. **事务只承诺"原子批处理"（`batch()`），不承诺交互式事务。** D1 不支持跨请求/交互式 `BEGIN…COMMIT`；这是最重要的可移植性取舍，需在 SDK 文档和 AI 提示中显式说明。
5. **跨 App 数据共享首选"调用对方导出的方法"（RPC），其次才是命名共享资源。** 仿照 Graft 的命名共享存储域 + ACL，提供 `shared:<ns>/<name>` 的 KV/Blob 共享；SQL 不直接跨 App 共享（MVP 中）。这样 schema 仍归属单一 App，迁移不会破坏他人。
6. **单一活动版本 + 迁移：发布时"先迁移、后切流"，迁移须向后兼容（expand/contract）。** 迁移随 Rootstock 包分发、按序号幂等应用、失败即发布失败；迁移前自动快照（CF 用 D1 Time Travel，自部署用 SQLite 在线备份）。
7. **Cron 与 Queue 消费由 Rootstock 调度器统一触发**，而非依赖每个用户 Worker 自带触发器：语义一致、便于计量与限流，也规避 Workers for Platforms 上用户 Worker 触发器支持度的不确定性（⚠）。
8. **Secrets 只写不读（对 Host 管理员），App 只读自己的值，按租户信封加密。**
9. **MVP 建议**：SQL + Blob + KV + Secrets + Cron（+ 简单队列），只做两套适配器：Cloudflare 与"单机自部署（workerd/Node + SQLite + 本地盘/S3）"；有状态协调/实时、跨 App SQL 共享、按用户分库、Postgres 适配器全部放到后续。

---

## 2. 可行性分析

### 2.1 各服务在两类平台上的映射

| 服务 | Rootstock 抽象 | Cloudflare 实现 | 自部署实现（推荐 → 备选） | 关键语义差异 |
|---|---|---|---|---|
| SQL | `SqlDatabase`（D1 风格：prepare/bind/all/first/run/batch） | D1（每 App 一库） | SQLite（better-sqlite3 / node:sqlite / workerd 外部服务）→ libSQL/sqld（需要复制或远程时） | D1 单库单写者、有大小上限（⚠ 约 10 GB/库）、无交互式事务；自部署无这些限制，但**接口按 D1 收紧** |
| 对象存储 | `BlobStore`（R2 风格：get/put/head/delete/list/multipart/签名 URL） | R2（每租户一桶 + 前缀，或每 App 一桶） | 本地盘（内容目录 + SQLite 元数据）→ S3/MinIO/任意 S3 兼容 | R2 与 S3 现均为强一致读写后；本地盘需自己保证原子替换（写临时文件 + rename）；签名 URL 在本地盘实现需 Rootstock 自己签发与校验 |
| KV | `KvStore`（get/put/delete/list，TTL，元数据） | Workers KV | SQLite 表（单机默认）→ Redis/Valkey（多实例） | **CF KV 最终一致（跨地区传播可达约 60 s ⚠）、同键写入限速约 1 次/秒 ⚠**；Redis/SQLite 强一致。核心语义取"最终一致、后写胜出、无 CAS" |
| 消息队列 | `Queue`（send/sendBatch，延迟投递）+ `queue` 消费事件（ack/retry） | CF Queues | SQLite 持久化队列表 + Rootstock 调度投递（单机）→ NATS JetStream / Redis Streams / Postgres（多实例） | 全部按**至少一次**投递；消息大小上限取最小（CF 约 128 KB ⚠）；不承诺顺序 |
| Cron | 清单声明 `schedules` → `scheduled` 事件 | 平台调度 Worker 的 Cron Trigger（统一分钟级 tick）→ 分发到用户 Worker | Rootstock 内置调度器（持久化 next-run，选主） | 分钟级精度；同一时刻允许抖动；"至少一次 / 不并发重入"由 Rootstock 保证而非平台 |
| Secrets | `env.<NAME>`（字符串）/ `env.SECRETS.get(name)` | Worker Secrets（随上传绑定）或 Secrets Store ⚠ | 加密表（租户 DEK，KEK 来自部署配置/KMS） | 改值是否需要重新部署：CF Worker Secret 修改会产生新版本；自部署可热更新。统一为"修改后对新请求生效，不保证瞬时" |
| （后续）有状态协调 / 实时 | `Actor`/`Room`（单写者对象 + WebSocket） | Durable Objects（SQLite 存储） | 进程内对象 + 一致性哈希分片 | 自部署实现单写者语义成本高，放到后续阶段 |

结论：**每一项都有直接映射**，难点集中在 SQL 事务语义、KV 一致性、Cron/Queue 在多租户平台上的触发方式三处，均可通过"收紧到最小公分母"解决。

### 2.2 多租户规模可行性

- 资源单位 = (租户 Host, App)。设一个租户 100 个 App、平台 1 000 个租户 → 10 万个 SQLite 库。
  - 自部署：SQLite 文件按需打开（LRU 关闭空闲句柄），10 万个文件在单机/共享盘上没有问题；热库数量才是瓶颈，而热库数量与真实活跃度相关。
  - Cloudflare：D1 每账户数据库数有上限（⚠ 付费计划默认量级为数万，可申请提高），超大规模需要**多账户分片**或"冷 App 不建库、首次写入时惰性建库"。建议适配器层预留 `accountShard` 概念。
- KV / R2：用**前缀分区**（`t/<tenant>/a/<app>/...`）而非每 App 一个命名空间/桶，避免 KV 命名空间数、R2 桶数上限（⚠）。前缀分区的安全性靠"绑定对象内部强制加前缀，App 代码拿不到原始命名空间"。
- Queues：CF 队列数量有限（⚠），不宜每 App 一个物理队列。建议**每租户（或全局分片）少量物理队列 + 消息信封里带 appId/queueName**，由 Rootstock 消费者 Worker 再分发给对应 App 的 `queue` 处理器。代价是一个 App 的积压可能影响同队列其他 App → 需要按 App 的公平调度与配额（§4.6）。

### 2.3 "轻量"要求下的成本

- 自部署最小形态：**一个进程（或 workerd + 一个 Rootstock 网关进程）+ 一个数据目录**（`data/<tenant>/<app>/db.sqlite`、`blobs/`、`kv.sqlite`、`queue.sqlite`、`secrets.sqlite`）。无需 Redis/MinIO/Postgres 即可运行；需要横向扩展时再按服务替换适配器。
- Cloudflare 形态：Rootstock 控制面 Worker + 调度/队列分发 Worker + Dispatch Namespace；所有数据面直接用 CF 原生绑定，Rootstock 不在热路径上多一跳（Cron/Queue 分发除外）。

---

## 3. 设计建议

### 3.1 位置与依赖关系

```text
 Host App 后端 ──(管理 API: 发布包/裁决 Grant/设 Secrets/配额)──► Rootstock 控制面
                                                                    │ 配置资源、生成绑定
 请求 ──► Rootstock 入口（验证 principal，T29）──► App Worker（T28）
                                                      │ env.DB / env.FILES / env.KV / env.QUEUE / env.SECRETS
                                                      ▼
                                   基础设施适配器（CF 原生绑定 | 自部署网关）
```

对其他方向的假设（已在 T28/T29 会话中提出）：

- **T29/T28（已确认）**：网关是唯一验 token 点；principal 不挂在 CF 的 `ctx`（ExecutionContext）上，而由网关剥离入站同名头后写入 `Rootstock-Principal` 头，SDK 以 `getPrincipal(request)` 或包装后的 handler `(req, env, ctx, principal)` 提供。principal 形状见 §3.3。基础设施绑定**不信任 App 传入的 principal**：需要按调用者判定的操作（共享资源、用户分区 helper）由平台侧 infra 服务按"请求句柄"关联网关已验证的 principal。跨 App 共享资源的授权是 Grant 条目 `{ resource: "infra:<type>:<name>", access: ["r"|"rw"] }`，由 Host 经管理 API 写入。
- **T28（已确认）**：绑定通过 `env` 注入；激活 = 运行待执行迁移 → 成功后原子切换活动指针；Cron/Queue 由中心调度器触发，投递为对内部保留路径 `POST /__rootstock/events/{scheduled|queue}` 的请求（dispatch 只能 `fetch()`），SDK 映射回 `scheduled`/`queue` handler，自部署同路径。

**两类绑定实现**

| 类别 | 资源 | CF | 自部署 |
|---|---|---|---|
| 直通（物理专属） | 本 App 的 SQL 库 | 原生 D1 绑定透传（满足 Rootstock 接口时；否则薄包装） | 本地 SQLite 句柄经网关 RPC |
| 代理（共享物理资源 / 需按调用者判定） | KV、Blob、Queue 发送、共享资源、Secrets 读取之外的一切 | 平台 infra Worker 的 service binding（`WorkerEntrypoint` RPC，平台在上传时固定 tenant/app 身份 ⚠ 需验证 WfP 下的 props 支持），内部再用原生 KV/R2/Queues | 网关进程 RPC |

代理多一跳（同机房 service binding，开销通常为亚毫秒到毫秒级 ⚠），换来隔离可由平台强制。若某租户规模允许每 App 独立 KV 命名空间/R2 桶，适配器可对该资源切换为直通。

### 3.2 声明 → 裁决 → 配置

与 Graft 的"清单申请，Host 裁决"一致。Rootstock 包（与 .graft 分开打包，只交给 Rootstock）带清单 `rootstock.json`：

```jsonc
{
  "rootstock": 1,
  "id": "com.acme.erp.purchase-approval",   // 与 graft.json 的 id 相同（同一 App 的前后端）
  "version": "1.4.0",
  "main": "worker.js",
  "resources": {
    "DB":     { "type": "sql", "migrations": "migrations/", "quota": "1GB" },
    "FILES":  { "type": "blob", "quota": "5GB", "public": false },
    "CACHE":  { "type": "kv" },
    "JOBS":   { "type": "queue", "maxRetries": 5, "deadLetter": true },
    "CONTACTS": { "type": "kv", "shared": "acme.crm/contacts", "access": "r",
                  "reason": "读取客户联系人" }
  },
  "schedules": [ { "name": "nightly-report", "cron": "0 2 * * *", "timezone": "Asia/Shanghai" } ],
  "secrets": [ { "name": "SMTP_PASSWORD", "required": true, "reason": "发送审批邮件" } ]
}
```

裁决结果（Host 经管理 API 回写，Rootstock 持久化）：

```ts
interface ResourceDecision {
  binding: string;                       // "DB"
  granted: boolean;
  quota?: number;                        // 字节；Host 可调低
  access?: "r" | "rw";                   // 共享资源
  reason?: string;                       // 拒绝原因，供 App 降级
}
```

规则：
- **未声明的资源在运行时不存在**（`env.X === undefined`），与 Graft "未声明一律 EACCES" 一致。
- **被拒绝的资源也不注入**，但 `env.__rootstock.resources` 中可查询裁决结果，便于 App 降级。
- 资源**惰性物理配置**：首次写入时才在 CF 上建 D1/前缀，降低 10 万级 App 的配置成本；读不存在的库返回空结果（SQL 首次访问前已执行迁移，见 §3.5）。
- 资源归属 = (tenantId, appId, binding)。卸载 App 时按 Host 策略删除或进入回收期（类比 Graft 默认保留 30 天）。

### 3.3 绑定接口草案（Worker 内）

可移植核心（CF 适配器直通原生对象；自部署适配器实现同一子集）。

```ts
// ---- SQL（D1 子集）----
interface SqlDatabase {
  prepare(sql: string): SqlStatement;
  batch<T = unknown>(stmts: SqlStatement[]): Promise<SqlResult<T>[]>;   // 原子：全成或全败
  exec(sql: string): Promise<{ count: number }>;                        // 仅供迁移/运维，不支持参数
}
interface SqlStatement {
  bind(...values: SqlValue[]): SqlStatement;
  all<T = Record<string, SqlValue>>(): Promise<SqlResult<T>>;
  first<T = Record<string, SqlValue>>(column?: string): Promise<T | null>;
  run(): Promise<SqlResult<never>>;
  raw<T = SqlValue[]>(): Promise<T[]>;
}
type SqlValue = null | number | string | ArrayBuffer | Uint8Array;     // 不含 bigint/Date（D1 兼容）
interface SqlResult<T> { results: T[]; meta: { changes: number; lastRowId: number; rowsRead: number; rowsWritten: number; durationMs: number } }
// 不提供：BEGIN/COMMIT（拒绝执行，返回 E_SQL_TX_UNSUPPORTED）、ATTACH、PRAGMA 写（白名单外）、load_extension

// ---- Blob（R2 子集）----
interface BlobStore {
  get(key: string, o?: { range?: { offset: number; length?: number }; onlyIf?: Conditional }): Promise<BlobObject | null>;
  head(key: string): Promise<BlobMeta | null>;
  put(key: string, body: ReadableStream | ArrayBuffer | string | Blob,
      o?: { contentType?: string; meta?: Record<string, string>; onlyIf?: Conditional; sha256?: string }): Promise<BlobMeta | null>; // onlyIf 不满足 → null
  delete(keys: string | string[]): Promise<void>;
  list(o?: { prefix?: string; cursor?: string; limit?: number; delimiter?: "/" }): Promise<{ objects: BlobMeta[]; prefixes: string[]; cursor?: string }>;
  createMultipartUpload(key: string, o?: { contentType?: string }): Promise<MultipartUpload>;
  signUrl(key: string, o: { method: "GET" | "PUT"; expiresIn: number; contentType?: string; maxSize?: number }): Promise<string>;
}
interface Conditional { etagMatches?: string; etagDoesNotMatch?: string }  // 乐观并发
interface BlobMeta { key: string; size: number; etag: string; uploaded: number; contentType?: string; meta?: Record<string, string> }

// ---- KV（Workers KV 子集，最终一致）----
interface KvStore {
  get(key: string, type?: "text" | "json" | "arrayBuffer"): Promise<unknown | null>;
  getWithMetadata<M>(key: string): Promise<{ value: string | null; metadata: M | null }>;
  put(key: string, value: string | ArrayBuffer, o?: { ttlSeconds?: number; metadata?: unknown }): Promise<void>;
  delete(key: string): Promise<void>;
  list(o?: { prefix?: string; cursor?: string; limit?: number }): Promise<{ keys: { name: string; expiration?: number; metadata?: unknown }[]; cursor?: string }>;
}
// 文档语义：写后读可能读到旧值（跨地区），同键高频写会被限速；需要计数/强一致时用 SQL。

// ---- Queue ----
interface Queue<T = unknown> {
  send(body: T, o?: { delaySeconds?: number; dedupKey?: string }): Promise<void>;
  sendBatch(msgs: { body: T; delaySeconds?: number; dedupKey?: string }[]): Promise<void>;
}
// 消费：Worker 导出 queue(batch, env, ctx)
interface MessageBatch<T> { queue: string; messages: Message<T>[]; ackAll(): void; retryAll(o?: { delaySeconds?: number }): void }
interface Message<T> { id: string; body: T; attempts: number; timestamp: number; ack(): void; retry(o?: { delaySeconds?: number }): void }

// ---- Cron ----
// Worker 导出 scheduled(event, env, ctx)
interface ScheduledEvent { name: string; cron: string; scheduledTime: number; attempt: number }

// ---- Secrets ----
// 已批准且已设置的 secret 以字符串注入 env.<NAME>；未设置的 required secret → 版本不可激活（发布校验失败）

// ---- 调用者身份（T29 定义，T28 经 Rootstock-Principal 头传递；此处仅引用）----
interface Principal {
  tenantId: string;
  kind: "host" | "app" | "user-delegated" | "client";
  appId?: string;            // 以谁的名义 / 经由哪个 App
  userId?: string;
  scopes: string[];          // 网关已求好交集的目标 App 本地 scope 名
  grantId?: string; consentId?: string;
  via?: "graft" | "direct"; chain?: string[]; claims?: Record<string, unknown>;
}
// getPrincipal(request): Principal —— 只读；基础设施的权限判定不依赖 App 传回的这个对象
```

可选扩展（声明 `"portable": false` 才可用，发布到不支持的平台会被拒绝）：例如自部署 SQLite 的交互式事务、KV 强一致 `compareAndSwap`。原则：**不支持就不注入，不在运行时悄悄降级**。

### 3.4 数据隔离与多租户

**分区层级**：租户（Host）→ App → （可选）用户。

| 层级 | 隔离方式 | 强制者 |
|---|---|---|
| 租户 | 物理隔离：独立目录 / D1 库名前缀 / R2 前缀 / KV 前缀 / 独立加密 DEK；CF 上大租户可独立账户 | Rootstock（App 代码不可越界） |
| App | 每 (租户, App) 一个 SQL 库；Blob/KV 前缀；队列信封字段 | Rootstock 绑定对象 |
| 用户 | 默认**不由平台强制**：App 在表中带 `user_id` 列、Blob 用 `u/<userId>/` 前缀；SDK 提供 helper（`scopedKv(env.KV, ctx.principal.userId)`） | App 代码 + 可选 helper |

为什么用户层不强制：用户粒度的物理隔离（每用户一库）在 CF 上意味着 DO 或海量 D1 库，自部署上意味着海量文件；且很多 App 的数据天然跨用户（审批流、协作文档）。可作为后续"按用户分库"的可选资源类型（`{ "type": "sql", "partition": "user" }`，CF 映射为 Durable Object SQLite，自部署映射为 `users/<id>.sqlite`）。

**方案对比：每 App 一个 SQLite 库 vs 共享 Postgres schema/RLS**

| 维度 | 每 App 一个 SQLite 库（推荐） | 共享 Postgres（每 App 一 schema 或 RLS） |
|---|---|---|
| CF 可移植 | 与 D1 同方言、同模型 | D1 不可用；需 Hyperdrive + 外部 PG，失去"纯 CF" |
| 隔离强度 | 物理（文件/库），一个 App 的错误 SQL 不可能读到别人 | 逻辑（权限/RLS），配置错误即数据泄露 |
| 删除/导出/备份 | 文件级，O(1) 概念复杂度 | `pg_dump -n`，可行但要处理 schema 间依赖 |
| 迁移冲突 | 只影响本 App | 共享实例上的长 DDL 锁会影响他人 |
| 大规模单 App | 单写者、库大小上限，不适合重写入大数据 | 更强 |
| 跨 App 查询 | 不支持（需 RPC） | 容易（但正是我们不希望的耦合） |
| 运维 | 无服务进程 | 需 PG 运维 |

结论：Rootstock 的目标负载是"大量小程序、每个数据量中小"，SQLite-per-App 是正确默认。大数据量 App 应调用 Host 后端或外部服务（经 egress 白名单，T28），而非把 Rootstock 当数据仓库。

### 3.5 Schema 迁移与单一活动版本

**约束**：同一 App 只有一个活动后端版本；但切换瞬间（以及前端未更新时）旧代码、旧前端仍可能在跑。

流程（发布 = 原子切换指针）：

```text
上传包 → 校验清单/资源裁决/required secrets
      → 快照（CF: 记录 D1 Time Travel 书签；自部署: SQLite online backup → snapshots/<ver>.sqlite）
      → 按序应用未执行的 migrations/NNNN_*.sql（每个文件一个 batch；记录到 _rootstock_migrations(id, sha256, applied_at)）
      → 成功：切换活动版本指针 → 旧版本排空（in-flight 请求跑完）
      → 失败：中止发布，活动版本不变；已执行的迁移按快照回滚（可选，需 Host 确认）
```

规则：
1. **迁移只追加、按序号、带内容哈希**；已应用的迁移文件被修改 → 发布失败（防止 AI 改写历史迁移）。
2. **要求向后兼容（expand/contract）**：新增列/表/索引在版本 N 发布；删除/重命名在 N+1 之后。Rootstock 无法自动判定兼容性，但可以对 `DROP`/`RENAME` 语句给出**警告级 lint**，Host 可策略化为拒绝。
3. 迁移在 Rootstock 控制面执行，**不在 App Worker 内执行**（避免并发实例重复迁移、避免 Worker CPU 限制中断长迁移）。
4. 大表迁移：D1 单次查询有时间/大小限制（⚠），长迁移需拆分为多个文件或在 App 内做"后台回填 + Queue"。文档中给出模式。
5. 回滚 = 发布旧版本代码 + 可选恢复快照（会丢失快照后写入，需 Host 显式确认）。不提供"down 迁移"自动执行——AI 生成的 down 脚本可靠性低。

### 3.6 跨 App 数据共享

类比 Graft 的 `shared:<name>` + ACL，三层：清单声明 → Host 策略 → 资源 ACL。

```ts
interface SharedResourceAcl {
  name: string;                 // "acme.crm/contacts"（命名空间与 appId 前缀对应，防抢注）
  kind: "kv" | "blob";          // MVP 不含 sql
  owner: string | "host";       // 首个获准创建者
  readers: string[];            // appId 或前缀通配 "com.acme.*"（不匹配草稿 appId）
  writers: string[];
}
```

- 共享资源属于租户，不属于任何一个 App；卸载 owner App 不删除共享资源（Host 决定）。
- **SQL 共享不做**：共享表意味着共享 schema 与迁移顺序，单一活动版本假设被打破。替代方案：owner App 导出 RPC 方法（`crm.customer.get`），调用方经 Rootstock 互操作层调用（权限由 T29 的 Grant 判定）。后续可考虑"只读视图快照导出到共享 Blob"。
- 用户授权下 Host 后端/其他 App 访问某 App 的数据：一律通过该 App 的 API，而不是直接拿它的数据库绑定——保证数据所有者（App）对其数据的不变式负责。Host 管理员保留"运维通道"：导出/导入/只读查询（审计记录）。

### 3.7 Cron

- 清单声明 `schedules`；Host 可批准/修改频率下限（例如租户策略"最小间隔 5 分钟"）。
- 实现：Rootstock 调度器维护 `schedules(tenant, app, name, cron, tz, next_run, lease_until)`；每分钟 tick 取到期项，按租户公平调度地投递 `scheduled` 事件（`POST /__rootstock/events/scheduled`，principal 为 `kind:"app"`）。
  - CF：一个平台调度 Worker 的 Cron Trigger（每分钟）+ 状态存于控制面 D1/DO，经 dispatch namespace 调用用户 Worker。
  - 自部署：进程内定时器 + SQLite 租约（多实例时以租约选主）。
- 语义：**至少一次**；同一 schedule 默认**不重入**（上一次未完成则跳过并记录）；错过的执行（停机期间）只补最近一次；事件带 `attempt`。时区显式声明，默认 UTC。

### 3.8 Queue

- 每个资源声明是一个逻辑队列；物理队列按租户/全局分片共享，信封 `{ tenantId, appId, queue, body, dedupKey, attempts, notBefore }`。
- 消费：Rootstock 分发器按 `(tenant, app, queue)` 聚批（投递为 `POST /__rootstock/events/queue`）（默认 ≤ 10 条/批、≤ 5 s 等待），调用 App 的 `queue()`；未 ack 的消息按指数退避重试，超过 `maxRetries` 进入死信（同 App 下的 `<queue>.dlq`，Host 可查看/重放）。
- `dedupKey`：Rootstock 在发送侧做"窗口去重"（如 10 分钟），但仍要求消费者幂等（文档 + SDK helper：用 SQL 表记录已处理 id）。
- 跨 App 队列（App A 投递到 App B）不在 MVP；用 RPC 或事件代替。

### 3.9 Secrets

- 清单只声明名字与用途；**值由 Host 后端（管理员权限）经管理 API 设置**，不进入包、不进入 Git、不可经 API 读回（只返回"已设置/更新时间/指纹"）。
- 存储：每租户一个 DEK（数据加密密钥），用部署级 KEK（环境变量 / KMS）信封加密；Secret 值用 DEK 做 AEAD（AES-GCM，AAD = tenant|app|name）。CF 上直接用 Worker Secret 绑定（或 Secrets Store ⚠），Rootstock 只保存元数据。
- 注入：发布/激活时把该 App 已设置的 secrets 注入 `env`；修改值 → CF 上触发一次"同代码新配置"的部署，自部署上热更新；统一语义为"对新请求生效"。
- 日志脱敏：Rootstock 的日志/错误回显对 secret 值做精确匹配替换（尽力而为，文档明示不可依赖）。
- Rootstock 自身签发的凭据（例如签名 URL 密钥、App 调用 Host 后端的服务凭据）不走用户 Secrets，而由控制面管理（与 T29 协调）。

### 3.10 配额与计量

| 资源 | 计量项 | 强制方式 |
|---|---|---|
| SQL | 存储字节、读/写行数、查询时长 | 存储超限 → 写入报 `E_QUOTA`（读仍可用）；行数按周期统计，超限可节流 |
| Blob | 存储字节、对象数、请求数、出流量 | put 前按 `Content-Length`/sizeHint 预留，超限拒绝 |
| KV | 键数、存储字节、读/写次数 | 同上 |
| Queue | 消息数、积压深度、处理时长 | 积压超限 → send 报错；按 App 公平调度 |
| Cron | 触发次数、最小间隔 | 清单裁决时 |
| 全局 | 请求数、CPU ms、egress（T28） | 运行时 |

- 计量事件写入租户级用量表（自部署 SQLite / CF Analytics Engine 或 D1），Host 经管理 API 拉取或订阅 webhook；Rootstock **只提供计量与硬限制，不做计费**。
- 配额值来源：清单申请 → Host 裁决 → 租户默认值兜底。

### 3.11 备份、导出与可移植

- **App 导出包**（`.rsdata`，ZIP）：`sql/<binding>.sqlite`（或 SQL dump）、`blob/<binding>/...` + 元数据 JSON、`kv/<binding>.jsonl`、`queue` 不导出（瞬态）、secrets 只导出名字。与 Graft 的域导出风格一致（标准 ZIP、流式、非跨资源快照）。
- 用途：租户迁移（CF ↔ 自部署）、App 交接、合规导出、灾备。导入时同样走迁移校验。
- 自部署持续备份：推荐 Litestream 类 WAL 流式复制到 S3（外部组件，可选）；CF 依赖 D1 Time Travel + R2 自身耐久性。

---

## 4. 关键设计决策表

| # | 决策 | 备选 | 理由 |
|---|---|---|---|
| D1 | 绑定接口以 CF（D1/R2/KV/Queues）为原型 | 自定义 ORM/文件系统式 API；Postgres 风格 | CF 适配零开销；AI 熟悉这些 API（训练语料多）；自部署实现子集不难 |
| D2 | SQL 方言统一 SQLite | Postgres；双方言 | D1 只有 SQLite；SQLite 自部署零运维；双方言会让 App 不可移植 |
| D3 | 每 (租户, App) 一个库 | 共享库 + RLS；每租户一个库 | 物理隔离、迁移/删除/导出简单；见 §3.4 |
| D4 | 只承诺原子 batch，不支持交互式事务 | 提供 `transaction(fn)` | D1 不支持；在 Worker 无状态模型下交互式事务也易造成长锁 |
| D5 | KV 语义：最终一致、无 CAS | 强一致 KV | CF KV 的真实语义；需要强一致用 SQL |
| D6 | 资源由清单声明、Host 裁决、惰性配置 | App 运行时动态创建资源 | 与 Graft 一致；可审计；防 AI 代码无限建资源 |
| D7 | 前缀分区 KV/Blob/队列，物理资源共享，经平台侧代理访问 | 每 App 独立命名空间/桶/队列并直通 | 规避 CF 数量上限；前缀只能由 App 不可控的代理强制（JS 包装可被绕过） |
| D8 | 迁移在控制面执行，先迁移后切流 | App 启动时自迁移 | 避免并发重复迁移、CPU 限制中断；失败可原子拒绝发布 |
| D9 | 不自动执行 down 迁移，回滚用快照 | 自动 down | AI 生成的 down 脚本不可靠；快照语义清楚 |
| D10 | 跨 App 共享：RPC 优先，共享 KV/Blob 其次，SQL 不共享 | 共享表 / ATTACH | 保持 schema 单一所有者，与单一活动版本假设一致 |
| D11 | Cron/Queue 由 Rootstock 调度器统一投递 | 每 user worker 原生触发器 | 跨平台语义一致；可计量、公平调度；规避 WfP 支持度不确定 |
| D12 | Secrets 只写、信封加密、按版本注入 | 明文配置 / 可读回 | 最小暴露面；与 CF Secret 语义一致 |
| D13 | 用户级隔离不强制，后续提供 `partition:"user"` 资源 | 平台强制每用户隔离 | 多数 App 数据天然跨用户；强制隔离成本高 |
| D14 | 非可移植扩展需显式声明 | 运行时能力探测 + 静默降级 | 避免"在自部署上能跑、上 CF 就坏" |

---

## 5. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| CF 限额（D1 库数/库大小、KV 写频率、队列数、WfP 绑定数）在 10 万 App 规模下触顶 ⚠ | 无法给新 App 配资源 | 惰性配置；前缀分区；适配器支持多账户分片；上线前与 CF 确认企业限额 |
| WfP 用户 Worker 上 Cron/Queue consumer/某些绑定的支持度与平台账户 Worker 不同 ⚠ | 设计依赖的能力不可用 | Cron/Queue 由平台 Worker 统一分发（D11）；早期 PoC 验证 D1/R2/KV 绑定在 user worker 上动态附加 |
| D1 单写者吞吐、查询时长上限 | 写密集 App 变慢或失败 | 配额 + 文档模式（批量写、Queue 削峰）；大数据量 App 引导到外部服务 |
| 无交互式事务导致 AI 写出错误的"读-改-写" | 数据竞争 | 在 SDK/提示词中给出 batch + 条件更新（`UPDATE … WHERE version = ?`）模式；拒绝 `BEGIN` 并给出明确错误提示（含 hint） |
| KV 最终一致被误用为锁/计数器 | 逻辑错误 | 文档 + 类型名明示；提供 SQL 计数器 helper；后续 Actor 原语 |
| 迁移破坏兼容（DROP/RENAME） | 旧版本/旧前端在切换窗口内报错 | lint 警告 + Host 策略；快照；"两阶段发布"文档 |
| AI 改写历史迁移 | 库与代码不一致 | 迁移哈希校验，改动即拒绝发布 |
| 把共享物理资源的原生绑定交给 App Worker | App 可绕过包装直接读写其他 App/租户数据 | 前缀分区资源一律经平台侧 infra 服务代理（§3.1）；只有物理专属资源直通；发布时校验 user worker 的原生绑定清单 |
| 前缀隔离实现 bug（键拼接、list 越界） | 跨 App/租户数据泄露 | 代理实现集中在一处、键规范化（拒绝 `..`、控制字符、长度上限）、对抗性测试（与 Graft 路径规范化同样标准） |
| 共享物理队列的"吵闹邻居" | 其他 App 延迟 | 按 App 公平调度、积压配额、超限拒收 |
| 自部署单机数据丢失 | 不可恢复 | 文档推荐 Litestream/定时快照到 S3；导出包 |
| 签名 URL 让客户端直连存储，与 Graft CSP（connect-src）冲突 | 上传失败或需放宽 CSP | 默认经 Host/Rootstock 代理上传；需要直连时由 Host 在 Grant 中加入存储源到 connect-src（与 quill 的 Graft 集成部分协调） |
| Secrets 经日志/错误泄露 | 凭据泄露 | 脱敏、禁止 App 读取他人 secrets、审计 |
| 两套适配器语义漂移 | 可移植性名存实亡 | **同一套一致性测试套件**跑在两个后端（契约测试），发布前必须通过 |

---

## 6. MVP 范围建议

**纳入**
1. 资源声明 / 裁决 / 惰性配置（`rootstock.json` 的 `resources`、`schedules`、`secrets`）。
2. SQL（D1 子集 + batch）+ 迁移流程（哈希校验、快照、先迁移后切流）。
3. Blob（get/put/head/delete/list、条件写；multipart 与签名 URL 可放 MVP 末尾）。
4. KV（最终一致语义）。
5. Secrets（只写、注入）。
6. Cron（统一调度、至少一次、不重入）。
7. 简单队列（send + 批量消费 + 重试 + DLQ）。
8. 配额硬限制 + 用量查询 API；App 数据导出。
9. 两套适配器：Cloudflare（WfP）与单机自部署（SQLite + 本地盘，S3 可选）；**共享契约测试套件**。

**推迟**
- 有状态协调 / WebSocket / 实时（Actor/DO）。
- 按用户分库（`partition:"user"`）。
- 跨 App 共享 SQL、跨 App 队列。
- Postgres、Redis、NATS 等多实例适配器（接口已预留）。
- 去重/内容寻址 Blob、生命周期规则（过期删除）、版本化对象。
- 计费集成（只给计量数据）。

---

## 7. 开放问题

1. **CF 限额实测**：D1 每账户库数、WfP user worker 能否动态附加 D1/R2/KV/Queue 绑定、Cron/Queue consumer 在 user worker 上是否可用——需要 PoC 与 CF 确认（影响 D7/D11 的具体实现，不影响接口）。
2. **"租户"在 CF 上的映射**：所有租户共用一个 CF 账户（Rootstock 运营方），还是允许租户"自带 CF 账户"（Rootstock 作为部署工具）？后者对隔离更好但控制面更复杂。
3. **用户级数据的平台责任**：用户请求删除个人数据（合规）时，Rootstock 是否需要提供"按 userId 清除"的钩子？建议：定义 `userDeleted` 事件投递给各 App，由 App 自行处理，平台不猜测表结构。
4. **Host 管理员的运维通道**（只读 SQL、导出）是否默认开启？涉及 App 数据对 Host 的可见性；建议默认开启且全部审计。
5. **客户端直连 Blob 签名 URL**：是否作为 MVP 能力？取决于与 Graft Host 代理/CSP 方案的最终设计（quill）。
6. **共享资源的生命周期与计费归属**：共享 KV/Blob 的配额算在 owner App 还是租户？建议算租户。
7. **D1 读副本 / Sessions API**（顺序一致性书签）是否暴露？MVP 不暴露，默认走主库。

---

## 8. 与其他方向的接口约定（待 T28/T29 确认）

| 约定 | 对方 | 内容 |
|---|---|---|
| principal 传递 | T29 gale / T28 aster | 网关写 `Rootstock-Principal` 头，SDK `getPrincipal(request)`；形状见 §3.3；基础设施代理按请求句柄关联网关验证结果 |
| 共享资源授权 | T29 gale | Grant 条目 `{ resource: "infra:<kv\|blob>:<name>", access: ["r"\|"rw"] }`；即共享资源 ACL，由 Host 经管理 API 写 |
| Secrets 权限 | T29 gale | 仅 Host 后端（管理员）可写；App 只读自身 |
| 绑定注入 | T28 aster | `env` 注入；物理专属资源可直通原生绑定，共享物理资源经平台 infra 服务代理；自部署全部经网关 |
| 发布钩子 | T28 aster | 迁移在切换活动版本前执行，失败即发布失败 |
| 事件投递 | T28 aster | 调度器 `POST /__rootstock/events/{scheduled\|queue}`，SDK 映射到 handler |
| egress / 外部数据 | T28 aster | 大数据量需求经出站白名单访问外部服务 |
| 直连存储与 CSP | quill | 签名 URL 源需加入 Grant 的 connect-src，或默认经 Host 代理 |
