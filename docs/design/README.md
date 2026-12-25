# Rootstock 实现设计

> 状态：**实现设计 v1（开发中）**。依据：[可行性分析与设计报告](../feasibility/README.md)。本文记录从报告到实现时做出的具体决定；与报告冲突时以本文为准，行为变化在同一个 PR 中更新本文。

## 1. 一套 Worker 代码，两个平台

Rootstock 的平台部分（网关、控制面、基础设施服务、调度器）本身就是一组 Worker 与 Durable Object，用 `workerd` 与 Cloudflare 共同支持的能力写成。同一份构建产物：

- **自部署**：一个 `workerd` 进程 + 一个数据目录。`rootstock serve` 生成 workerd 配置并启动它；`rootstock dev` 是同一路径的开发模式。
- **Cloudflare**：同一组 Worker 用 wrangler 部署到 Cloudflare 账户。

已在 workerd 1.20261223 上验证的积木（单进程）：

| 积木 | 用途 |
|---|---|
| Worker Loader（`workerLoader` 绑定，`env.LOADER.get(name, () => ({ mainModule, modules, env, globalOutbound }))`） | 按 `(tenant, app, deployment)` 动态加载 App Worker；名字含部署 id，切换部署即换名，旧实例自然回收；`limits.memoryMb` 限内存 |
| `globalOutbound: null` 或指向 egress 入口 | App Worker 的全局 `fetch` 默认断网；出站只经平台的 egress 入口（按 Grant 的 `net:*` 判定） |
| `ctx.exports.<Entrypoint>({ props })`（compat flag `enable_ctx_exports`） | 把平台的 `WorkerEntrypoint` 作为绑定交给 App Worker，`props` 由网关在加载时固定（tenant、app、binding、principal 句柄）。App 代码无法改写 props，因此无法冒充别的 App 或租户 |
| SQLite Durable Object（`enableSql`，`ctx.storage.sql`；workerd 用 `localDisk` 落盘） | 每 (租户, App, 绑定) 一个 SQL 库；注册表、Grant、调度、队列状态也存于 DO |
| DO alarm | Cron 与队列投递，两端同一实现 |

因此报告中"CF 用 D1、自部署用 SQLite"的两套实现合并为一套：**SQL 绑定 = 每库一个 SQLite Durable Object**，两端行为完全相同；绑定接口仍是报告中的 D1 子集（`@graftweb/rootstock-protocol` 的 `SqlDatabase`）。D1 适配作为可选项保留，不进 MVP。

平台差异只剩：

| 差异 | 自部署（workerd） | Cloudflare |
|---|---|---|
| 加载 App Worker | Worker Loader | Worker Loader（若账户可用）；否则 Workers for Platforms 的 dispatch namespace（`RuntimeAdapter` 的第二个实现） |
| Blob 存储 | workerd `disk` 服务（可写目录）+ 元数据在 DO | R2 |
| 部署 | `rootstock serve` | wrangler |

## 2. 包与目录

| 包 | 路径 | 内容 |
|---|---|---|
| `@graftweb/rootstock-protocol` | `packages/protocol` | 清单、Principal、Grant/Consent、断言与令牌、绑定接口、管理 API 形状、错误码、名字。无运行时依赖 |
| `@graftweb/rootstock` | `packages/worker` | App 作者用的 Worker SDK：`defineWorker`（`ctx.principal`、scheduled/queue 映射）、`requireScope`、类型 |
| `@graftweb/rootstock-server` | `packages/server` | 平台 Worker：`src/gateway`（入口、路由、principal 注入、限流）、`src/control`（包、部署、迁移编排、回滚、promote、注册表）、`src/auth`（租户、JWKS、令牌交换、Grant/Consent、有效权力）、`src/infra`（SQL/KV/Blob/Secrets/Queue/Cron 的入口与 DO）、`src/runtime`（`RuntimeAdapter`：Worker Loader、egress） |
| `@graftweb/rootstock-host` | `packages/host` | Host 后端用：签用户断言、令牌交换客户端、管理 API 客户端（Node / Workers / Deno 通用，只用 WebCrypto 与 fetch） |
| `@graftweb/rootstock-graft` | `packages/graft` | Graft 集成：Host 侧代理（azp 取自 `ctx.caller`）、App 侧 `backend(app).fetch`、describe 合并 |
| `@graftweb/rootstock-cli` | `packages/cli` | `rootstock` 命令：`build`（.rootstock 包）、`check`、`dev`、`serve`（生成 workerd 配置并启动）、`deploy` |
| — | `packages/conformance` | 一致性测试：同一组 fixture 在 workerd 与 Cloudflare 上跑 |

## 3. 内部约定

- 平台 Worker 之间用 `WorkerEntrypoint` RPC；对外只有 HTTP（网关）。
- App Worker 拿到的绑定全部是平台入口的 RPC stub，`props` 固定身份；共享物理资源的隔离在入口内强制（键规范化、前缀），不在 App 代码中。
- principal 经 `Rootstock-Principal` 头传给 App Worker（网关先剥离所有入站 `Rootstock-*` 头）。需要按调用者判定的绑定操作（共享资源、`env.RS.app/host/asUser`）由入口按 `props` 中网关写入的请求句柄关联已验证的 principal，不信任 App 传回的对象。
- 错误一律 `RootstockError` → `{ error: { code, message, hint, detail, requestId } }`。新错误码先加进 `packages/protocol/src/errors.ts`。
- 时间一律 epoch 毫秒，选项时长以 `Ms`/`Seconds` 结尾。

## 4. 包格式

`.rootstock` 是一个 ZIP，内含 `rootstock.json`、Worker 模块（默认入口 `worker/index.js`）与各 SQL 资源的迁移目录（默认 `migrations/`）。

- **digest** 只由文件内容决定，与 ZIP 字节无关：`hex(sha256(L))`，`L` 按路径排序，每个文件一行 `hex(sha256(内容)) + "  " + 路径 + "\n"`（即 `sha256sum` 的输出格式）。实现：`packageDigest()`（`@graftweb/rootstock-protocol`）。控制面在 `PUT /v1/apps/{appId}/packages/{digest}` 时重算并比对，不符返回 `E_PACKAGE_INVALID`。
- **路径**：相对、`/` 分隔、无空段/`.`/`..`、无反斜杠与控制字符、NFC、≤ 512 字符（`isPackagePath()`）。目录项不计入 digest。
- **迁移**：`<目录>/NNNN_<name>.sql`（序号至少四位，`listMigrations()`），按序号执行；`schemaVersion` = 最大序号（`schemaVersion()`），不在清单中手写。
- **清单校验**：`validateManifest()` 解释 `manifestSchema`（随包发布为 `schema/rootstock.v1.json`）并补充 schema 表达不了的检查；CLI 的 `check` 与控制面的上传校验用同一个函数。

## 5. CLI

`rootstock`（`@graftweb/rootstock-cli`）的源目录约定：`rootstock.json`、Worker 入口（默认依次找 `server/index.ts`、`server/index.js`、`server/index.mjs`、`src/worker.ts`、`src/worker.js`，或 `--entry`）、各 SQL 资源的迁移目录。

| 命令 | 行为 |
|---|---|
| `build [dir]` | esbuild 把入口打成单个 ESM 模块（`platform: neutral`，`conditions: workerd, worker, browser`，外部化 `cloudflare:*`，`compat: ["nodejs"]` 时也外部化 `node:*`，默认内联 source map），写到清单的 `main`；加上 `rootstock.json` 与迁移，打成确定性的 ZIP（按路径排序、固定时间戳），输出 `<dir>/.rootstock/<id>-<version>.rootstock` 并打印 digest |
| `check [dir]` | 清单校验 + 构建 + 迁移 lint：`DROP TABLE/VIEW/COLUMN`、`RENAME` 警告（expand/contract），事务语句报错（每个迁移本就是一个原子 batch）；`--against <包或源目录>`：已应用的迁移被修改、删除或在其后插入更小序号时报错；`--strict` 把警告也当失败 |
| `deploy [dir\|file]` | `PUT /v1/apps/{id}/packages/{digest}` → `POST /v1/apps/{id}/deployments`，轮询到 `active`/`failed`。`--app` 部署为别的 id（草稿），`--expect` 即 `expectedActive`。认证：静态 admin key（`Authorization: Bearer`） |
| `serve` | 用 `@graftweb/rootstock-server/workerd` 的 `workerdConfig()` 生成配置写入 `<data>/workerd.capnp`，启动 npm 包 `workerd` 的二进制。KEK 与 operator key 未由环境变量给出时，首次运行生成并存于数据目录（权限 600） |
| `dev [dir]` | `serve` + 本地租户（默认 `dev`）：用 operator key 登记租户（issuer 为本地 Host 的地址，Ed25519 密钥存于数据目录），源目录变化时重建并部署；部署后把应用申请的权限与资源全部授予，`.dev.vars`（`KEY=VALUE`）写为 secrets。本地 Host（默认 `:8788`，仅监听回环地址）：`POST /token` 签断言并换取访问令牌，`/apps/<appId>/<path>` 以默认用户转发请求 |

## 6. Graft 集成

`@graftweb/rootstock-graft` 以 `@graftweb/host`、`@graftweb/app` 为可选 peer 依赖，只用其公开 API。

- **Host 侧** `rootstockProxy(host, { gateway, getToken, direct?, allow? })` 注册 Host 方法 `rootstock.fetch`：`azp` 只取自 `ctx.caller.appId`（非 App 调用者拒绝），`target` 缺省为调用者自身；路径解析后必须仍在 `<gateway>/<target>/` 之下；剥离 App 设置的 `Authorization`、`Cookie`、逐跳头与所有 `Rootstock-*` 头，写入 `Graft-App-Version`（`ctx.callerVersion`）。令牌按 `(azp, target, scope)` 缓存到过期前 30 s，网关返回 401 时换新令牌重试一次。响应体以 `ReadableStream` 返回，由 Graft 作为 PortStream 传给 App；请求流默认缓冲（上限 32 MiB，`streamUploads` 可改为直传）。`direct` 允许时另注册 `rootstock.token`（直连路径，Host 需为 App 放宽 `connect-src`）。
- **App 侧** `backend(app, { target? }).fetch(path | Request, init)` 是 `app.call("host", "rootstock.fetch", …)` 的薄封装，返回标准 `Response`；`backend(app).token()` 取直连令牌。
- **AI 描述** `describeForAI(host, { forApp, describe })` 在 `host.describeForAI()` 之后追加各后端的版本、scope、公开路径与 API（`AppDescription`，Host 经其后端调用 `GET /v1/apps/{id}/describe`）。

## 7. 身份与授权（`src/auth`、`@graftweb/rootstock-host`）

**存储**：`AuthObject`（SQLite DO）。每个租户一个实例（按 tenantId 命名）：登记信息、policy、AppGrant、UserConsent、按用户的 revokedBefore、Host scope、断言/管理 JWT 的 jti 重放缓存。另有一个平台实例 `__platform`（租户 id 不含 `_`，不会冲突）：issuer → 租户的索引（UserAssertion 只带 iss），以及 Rootstock 签名密钥。网关每个请求只对租户实例做一次 RPC（`context`：Grant、Consent、revokedBefore、policy 一并取回），**不做 isolate 缓存**，因此 Grant/Consent/撤销写入后立即对所有已签发令牌生效。

**租户登记**：运营端点 `PUT /v1/tenants/{id}`（`ROOTSTOCK_OPERATOR_KEY`）。issuer 全局唯一，先在平台实例占用新 issuer、再写租户、最后释放旧 issuer。JWKS 内联或 `jwksUri`（https；http 仅限 localhost），后者在 isolate 内缓存 5 分钟，遇到未知 kid 至多每 30 秒重取一次。只接受 Ed25519（EdDSA）与 P-256（ES256）。

**管理认证**：`Authorization: Bearer` 后是 JWT 则按 private_key_jwt 验证（iss = sub = tenantId，aud = 网关 URL，exp − iat ≤ 300 s，jti 一次性，租户 JWKS 验签）；否则与 `ROOTSTOCK_ADMIN_KEYS` 逐个常数时间比较。静态 Key 不要求租户已登记（开发期先拿 Key 再登记）。管理凭据出现在 App 路径上时得到 `kind: "host"` 的 principal（只限本租户）。

**签名密钥**：Ed25519，由第一个需要它的 isolate 生成，私钥（PKCS#8）用 `ROOTSTOCK_KEK` 做 AES-GCM（AAD = kid）封存后写入平台实例；平台实例只存不解，且只在“最新密钥早于 30 天”时接受新密钥（多个 isolate 同时轮换时只有一个生效）。保留并公布最新两把，令牌 TTL ≤ 1 h，故轮换不会使在途令牌失效。kid 为公钥指纹。

**令牌交换**（`POST /v1/token`，表单或 JSON）：
1. issuer → 租户；租户 JWKS 验签；aud 为 `"rootstock"` 或网关 URL；iat 不晚于现在 + 60 s、未过期、exp − iat ≤ 300 s；jti 在 exp 之前只能用一次；`target` 若有须等于 audience。
2. 主体类型：无 `via`、无 `azp`、有 `sub` → Host 后端代用户（令牌带 `act: { sub: "host" }`，principal `user-delegated`，不受 client 策略约束）；否则是 client，`via` 缺省为 `"direct"`，按 policy 检查匿名（无 sub）、无来源 App、direct。
3. 上限 = 断言 scope 规范化（裸名 → `app:<target>:<name>`，其他类型的条目丢弃）∩ 交换请求的 scope。令牌的 `scope` 存**上限全名**（供以后委托求交集），响应的 `scope` 是此刻在目标上的有效本地名。有效为空时拒绝（`E_SCOPE_NOT_GRANTED` 表示是来源 App 的 Grant 缺，其余 `E_FORBIDDEN`）。
4. TTL = policy.accessTokenTtl，限制在 [30, 3600] s。

**有效权力**（`scopes.ts`，纯函数）：目标声明的 scope 先按 `principals` 过滤（用户 = `user`，匿名 client = `anonymous`，应用身份 = `app`，缺省 `["user","app"]`），再依次 ∩ 上限（应用身份不看上限）、∩ 经由 App 的 Grant（代用户看 `delegable`，应用身份看 `appPermissions`；经由 App 就是目标自己时不需要 Grant）、∩ Consent（仅离线，或 `requireConsentForClient` 且来源 App 不是目标时）。通配：Grant 的 `access: ["*"]`、资源 `app:*` / `host:*` / `*`；上限的 `*`、`app:<id>:*`、`app:*:<scope>`、`host:*`。请求在每次到达网关时重新求交集。**没有声明任何 scope 的 App 不能被带令牌访问**（只能被 Host 管理凭据与公开路径访问）。

**公开路径**：无凭据且路径落在 `auth.public` 的某个前缀下，且 Grant 的 `appPermissions` 有 `{ resource: "public:<prefix>", access: ["anonymous"] }` 时得到 `kind: "anonymous"`、`scopes: []`。前缀以 `/` 结尾按字符串前缀，否则按路径段（`/status` 匹配 `/status` 与 `/status/x`，不匹配 `/statusx`）。带了凭据的请求总是按凭据认证。

**委托**（`delegate` / `hostToken`）：`userId` → 离线；`as: "app"`、或入站 principal 不是 client / user-delegated（host、app、anonymous、cron）→ 应用身份；否则传播入站 principal 的 `ceiling` 与 `claims`。chain 追加调用方，超过 4 个即 `E_CHAIN_TOO_LONG`（平台并发限制可能要求更小，见 §1）。离线要求：调用方 Grant `offline`、用户 Consent `offline`、未过期（`expiresAt`，缺省为写入时间 + `offlineConsentMaxDays`）、写入时间不早于该用户的 revokedBefore——**撤销用户同时作废此前写入的 Consent 的离线使用**。Host 令牌：`aud: "host"`、`azp` 与 `act.sub = "app:<调用方>"`、`scope` 为有效 Host 本地名（Host 声明 ∩ 上限 ∩ Grant），可以为空（由 Host 决定是否接受），TTL ≤ 300 s；发往租户登记的 `hostUrl`，未登记时 `E_NOT_FOUND`。

**appPrincipal**（cron、queue 等平台事件）：`kind: "app"`，`scopes: ["*"]`——App 对自己的后端不受限。

**Host 库**（`@graftweb/rootstock-host`）：`generateSigningKey` / `importSigningKey`（kid 缺省为 RFC 7638 指纹）、`signAssertion`、`signAdminJwt`、`createTokenClient`（按请求参数缓存到过期前 30 s；`scope` 是断言里的用户上限，`narrow` 是交换时的进一步收窄）、`createAdminClient`（每次调用签一个新的管理 JWT，或用静态 Key）、`createOperatorClient`、`createHostVerifier`（Host 后端验证 App 经 `env.RS.host()` 发来的令牌，取 `/.well-known/jwks.json` 并缓存）。只用 WebCrypto 与 fetch。JWS 的签名与验证在 `@graftweb/rootstock-protocol` 的 `jose` 中，服务端与 Host 库共用。

## 8. 基础设施服务（`src/infra`）

### 8.1 结构

| 部分 | 实现 |
|---|---|
| 绑定入口 | `SqlBinding`、`KvBinding`、`BlobBinding`、`QueueBinding`（`WorkerEntrypoint`）。`appEnv` 为每个获准的资源生成 `ctx.exports.<入口>({ props: { tenantId, appId, binding, type, shared? } })`；App 改不了 props，所以只能到达自己的对象 |
| 绑定 shim | `BINDINGS_SHIM_SOURCE`（模块 `__rootstock/bindings.js`，无依赖）。RPC stub 给不出 D1 那种同步 `prepare()`、按 type 重载的 `get()` 或带 body 的对象，所以入口只暴露简单方法，由 runtime 的包装模块在调用 App 前 `wrapEnv(env)`，按 `env.__rootstock_bindings` 把 stub 包成 `@graftweb/rootstock-protocol` 的接口。`wrapEnv` 幂等、不动未知键。包装模块在 `__rootstock/main.js` 时应 `import "./bindings.js"`：Worker Loader 的模块名按导入方路径相对解析 |
| `SqlObject` | 每 (租户, App, 绑定) 一个 SQLite DO，即 App 的数据库 |
| `KvObject` | 每个 KV 绑定或共享 KV 一个；每个 blob 绑定或共享 blob 的元数据也各一个（同一个类，实例只用其一） |
| `AppStateObject` | 每 (租户, App) 一个：资源裁决、secrets（密文）、活动清单的队列与调度设置、队列消息、调度状态；alarm 驱动投递 |
| BLOBS | blob 内容按随机内容 id 存为 `c/<hh>/<id>`（CF 上 R2，workerd 上可写 disk 服务），与 App 的键无关，键到不了别的数据或存储之外的路径 |

DO 名字（`names.ts`）：`app:<tenant>:<app>:<type>:<binding>`、`shared:<tenant>:<type>:<name>`、`appstate:<tenant>:<app>`。跨 DO 与入口的返回值是 `Result`（错误作为数据传递），shim 把它还原为 `RootstockError`（`code`、`hint`、`detail`）。

### 8.2 授权、配额与生效时间

- 私有资源没有裁决时默认授予，配额 100 MiB（与 Graft 的私有存储一致）；`PUT /v1/apps/{id}/resources` 可拒绝或改配额。共享资源（清单 `shared`）只在 grant 含 `infra:<type>:<name>` 时可用：`["r"]` 只读，`["r","w"]` 且清单申请 `rw` 时可写；裁决的 `access: "r"` 可以再收紧。
- 入口每次调用现查裁决与 grant（isolate 内 5 s 缓存），所以裁决、配额、grant 的变化最多 5 s 生效，不需要重新部署或重新加载。
- secrets 与 vars 是 env 里的字符串，加载时固定。`envRevision` 在 secrets、裁决、激活或共享资源 grant 变化时改变，runtime 把它放进 loader 名，于是 App 以新 env 重新加载（同样最多约 5 s）。
- 配额：SQL 在库大小已达配额时拒绝写语句；KV 与 blob 按写入后的总量判断（blob 流式写入在提交时复核）。超出报 `E_QUOTA`，读不受影响。

### 8.3 SQL

- 接口是 D1 子集。唯一的事务是 `batch()`（`transactionSync`）。执行前用一个小词法器检查语句：`BEGIN/COMMIT/END/ROLLBACK/SAVEPOINT/RELEASE` → `E_SQL_TX_UNSUPPORTED`；`ATTACH/DETACH/VACUUM`、白名单外的 PRAGMA、以 `_rootstock_` 或 `_cf_` 开头的名字 → `E_SQL`；`prepare()` 只接受一条语句。触发器的 `BEGIN … END` 与 `CASE … END` 不会被当作事务语句。
- 平台自己的记录（已执行迁移、用量计数）存在 DO 的同步 KV（`ctx.storage.kv`）里而不是表里，App 的 schema 里只有 App 自己的对象（`sqlite_master` 还会列出运行时的 `_cf_` 表）。
- 用量计数在内存中累计、至多每 10 s 落盘一次，读请求不因此变成写。
- 已知限制（来自 SQLite DO）：单行或单个 BLOB 最大 2 MB；单库大小受平台限制。

### 8.4 迁移

`migrate(tenant, app, binding, migrations, { dryRun })`：按文件名排序；已执行的迁移按 SHA-256 比对，被改动或从包里消失 → `E_MIGRATION_CHANGED`；所有待执行迁移在**一个事务**里执行，任一失败 → `E_MIGRATION_FAILED`（`detail.migration`），库保持原状——因此不需要迁移前快照。`dryRun` 执行后回滚（草稿 promote 前在生产库上试跑）。迁移内同样不允许事务语句。schemaVersion = 已执行迁移数。

### 8.5 KV 与 Blob

- KV：文档语义为最终一致、后写胜出、无 CAS（本实现碰巧是强一致，App 不应依赖）。键 ≤ 512 B，值 ≤ 25 MiB（> 1 MiB 的值分块存储），元数据 ≤ 1 KiB JSON，TTL ≥ 60 s（到期惰性删除 + alarm 清理），list 每页 ≤ 1000，游标不透明。
- Blob：R2 子集。写入 = 预留内容 id → 写内容 → 在元数据 DO 中按 `onlyIf` 与配额提交；条件不满足返回 `null`。被替换或删除的内容延迟 60 s 回收（已开始的读可以读完），预留后未提交的内容 1 小时后回收。etag 即内容 id。`get` 支持 range 与 `onlyIf`（不满足时只返回元数据，与 R2 相同）；`list` 支持 `prefix`、`delimiter: "/"`、游标。R2 需要已知长度：没有长度的流最多缓冲 32 MiB（Blob 会带上 size）。

### 8.6 队列与调度

- `send`/`sendBatch` 写入 `AppStateObject`：消息 ≤ 128 KiB（JSON）、每批 ≤ 100 条且 ≤ 256 KiB、`delaySeconds` ≤ 12 h、每 App 积压 ≤ 10 万条；`dedupKey` 10 分钟内去重。消息体必须可 JSON 序列化。
- alarm 按队列每批 ≤ 10 条投递，经 runtime 的 `EventsEntrypoint.deliver`（`POST /__rootstock/events/queue`，格式见 `protocol/src/events.ts`）。投递时 attempts+1 并加租约（10 分钟 + 1 分钟），平台崩溃后租约到期即重投——至少一次。未列入 `retry` 的消息视为 ack；非 2xx 视为全部重试（显式 ack 的除外）。重试延迟为 App 指定值或 10 s × 2^(n-1)（上限 15 分钟）；投递次数超过 `maxRetries`+1 后进入死信（`deadLetter` 默认 true），否则丢弃。管理 API 可列出、重放、删除死信。
- 调度：`activate` 同步清单的 `schedules`；下一次运行时间按五字段 cron 与 IANA 时区计算（不存在的本地时间跳过，重复的本地时间只运行一次）。到期时投递 `scheduled`；上一次仍在运行则本次跳过（`lastStatus: "skipped"`），从不重叠；停机期间错过的多次只补最近一次；失败在 1、2 分钟后重试，共 3 次。
- 同一 alarm 内各队列与各调度并发投递；长时间运行的调度不阻塞队列（队列在此期间每秒轮询）。投递超时 10 分钟。
- `uninstall` 停止调度与投递，数据保留。

### 8.7 Secrets

值由 Host 经 `PUT /v1/apps/{id}/secrets/{name}`（`{ value }`，≤ 64 KiB）写入，不可读回；列表只给 `set`、`updatedAt` 与 `fingerprint`（租户密钥的 HMAC 前 6 字节，不能用来猜短 secret）。存储为 AES-256-GCM，密钥由 `ROOTSTOCK_KEK` 经 HKDF 按租户派生，AAD = 租户、App、名字，密文不能挪给别的 App 或名字。只注入清单声明了的 secrets；必需的未设置时 `appEnv` 报 `E_SECRET_MISSING`，App 无法加载。

### 8.8 用量与导出

`GET /v1/apps/{id}/usage` 汇总各私有资源的字节、对象数、读写行数、队列积压与配额。`GET /v1/apps/{id}/export` 流式生成 ZIP（不压缩、数据描述符、无 ZIP64，≤ 4 GiB）：`rootstock-export.json`、`sql/<binding>.sql`（schema 与 INSERT）、`kv/<binding>.jsonl`、`blob/<binding>/index.jsonl` 与 `files/<n>`；secrets 只有名字。各资源边读边写，不是跨资源快照；共享资源属于租户，不在 App 导出里。

### 8.9 测试

`packages/server/test/infra.workerd.test.ts` 在真实 workerd 中运行 infra（`test/workerd-harness.ts` 用 esbuild 打包、生成配置、启动进程；auth 以替身代替）：经 shim 调用全部绑定、迁移、管理 API、队列与调度的投递、重启后的持久性。纯函数（SQL 检查、cron、加密、ZIP、shim）在 `infra.unit.test.ts`。

