# Rootstock 实现设计

> 状态：**实现设计 v1（开发中）**。依据：[可行性分析与设计报告](../feasibility/README.md)。本文记录从报告到实现时做出的具体决定；与报告冲突时以本文为准，行为变化在同一个 PR 中更新本文。英文译文：[en/README.md](en/README.md)（逐节标注所据的中文版本，以本文为准）。

## 1. 一套 Worker 代码，两个平台

Rootstock 的平台部分（网关、控制面、基础设施服务、调度器）本身就是一组 Worker 与 Durable Object，用 `workerd` 与 Cloudflare 共同支持的能力写成。同一份构建产物：

- **自部署**：一个数据目录，`rootstock serve` 生成 workerd 配置并启动它：默认把平台拆成几个 `workerd` 进程（控制进程、SQL 进程、`--workers N` 个工作进程，见 §5），`--single-process` 为一个进程；`rootstock dev` 是同一路径的开发模式（默认一个进程）。
- **Cloudflare**：同一组 Worker 用 wrangler 部署到 Cloudflare 账户。

已在 workerd 1.20261223（单进程）与 Cloudflare（Workers Paid 账户，wrangler 4.177，2026-12）上用 `packages/conformance/probe` 验证的积木：

| 积木 | 用途 |
|---|---|
| Worker Loader（workerd `workerLoader` 绑定，wrangler `worker_loaders`；`env.LOADER.get(name, () => ({ mainModule, modules, env, globalOutbound, limits }))`） | 按 `(tenant, app, deployment)` 动态加载 App Worker；名字含部署 id 与 infra 的 envRevision，切换部署或 secrets/裁决变化即换名，旧实例自然回收。同一名字必须始终返回同一份代码。`limits` 只有 `{ cpuMs, subRequests }`（WorkerCode 或 `getEntrypoint(name, { limits })`，取较小者），只有 `subRequests` 生效（见下表与 §8.4） |
| `globalOutbound: null` 或指向 egress 入口 | App Worker 的全局 `fetch` 默认断网；出站只经平台的 egress 入口（按 Grant 的 `net:*` 判定） |
| `ctx.exports.<Entrypoint>({ props })`（compatibility date ≥ 2025-11-17 默认开启，即 `enable_ctx_exports`） | 把平台的 `WorkerEntrypoint` 作为绑定交给 App Worker，`props` 由平台固定（绑定：tenant、app、binding；`env.RS`：每请求一个 stub，props 含该请求的 principal）。App 代码无法改写 props，因此无法冒充别的 App 或租户 |
| SQLite Durable Object（`enableSql`，`ctx.storage.sql`；workerd 用 `localDisk` 落盘） | 每 (租户, App, 绑定) 一个 SQL 库；注册表、Grant、调度、队列状态也存于 DO |
| DO alarm | Cron 与队列投递，两端同一实现 |
| R2 | Cloudflare 上的 Blob 存储（put/get/head/list/delete、customMetadata） |

因此报告中"CF 用 D1、自部署用 SQLite"的两套实现合并为一套：**SQL 绑定 = 每库一个 SQLite Durable Object**，两端行为完全相同；绑定接口仍是报告中的 D1 子集（`@graftweb/rootstock-protocol` 的 `SqlDatabase`）。D1 适配作为可选项保留，不进 MVP。

平台差异只剩：

| 差异 | 自部署（workerd） | Cloudflare |
|---|---|---|
| 加载 App Worker | Worker Loader | Worker Loader，需 Workers Paid 计划。Workers for Platforms 不需要，不做第二个 `RuntimeAdapter` |
| Blob 存储 | workerd `disk` 服务（可写目录）+ 元数据在 DO | R2 |
| CPU 限额 | loader 的 `cpuMs` 被忽略，忙循环占住整个进程 | loader 的 `cpuMs` 实测不生效（WorkerCode、`getEntrypoint`、`load()` 与穿插 I/O 四种写法都跑完了约 2 s 的计算）；平台 Worker 自身的 `limits.cpu_ms`（实测 50）也不约束它加载的 dynamic worker |
| 子请求限额 | loader 不强制；由包装模块按调用计数（见下）：绑定调用、`env.RS` 调用与全局 `fetch()`，超出时抛 "Too many subrequests" | `subRequests` 生效：App 调平台入口（绑定 RPC）也计数，超出时调用方收到异常 "Too many subrequests"；包装模块的计数同样生效，两者取先到者 |
| 并发 | 不限 | 同一个请求上下文里最多 4 个不同的 dynamic worker 同时在途（DO 内 10），第 5 个抛 "Dynamic worker concurrency limit exceeded"（probe 实测）。Rootstock 的每次 App 调用（网关请求、`env.RS.app()`、事件）都是进入平台入口的新上下文，每个上下文只加载一个 dynamic worker，所以链式调用（6 层实测通过）与扇出（一个请求里同时调 8 个不同 App、各挂起 1 s，实测全部并发成功）都不受此限 |
| 计费 | — | 按每日唯一的 (名字, 代码) 计数：名字含部署 id，不用 `load()` 或随机名字 |
| 部署 | `rootstock serve` | `rootstock deploy-cloudflare`（`packages/cli/src/cloudflare.ts`：wrangler，用已安装的 `@graftweb/rootstock-server` 包内同一个 `dist/worker.js` 与 `wrangler.jsonc`）；仓库里的 `packages/server/scripts/deploy-cloudflare.mjs` 先构建再调用它 |
| 时间点恢复（SQLite DO） | `getCurrentBookmark` 给出书签，`onNextSessionRestoreBookmark` 报 "does not implement point-in-time recovery"（probe `pitr`）：用数据目录备份（`rootstock backup`） | 30 天内任意书签可恢复（§10.10） |
| Host 调用（`env.RS.host()`） | 平台的 `fetch()` 发往任意 `hostUrl` | 同样是平台 Worker 的 `fetch()`：Cloudflare 拒绝发往同一账户下另一个 `*.workers.dev` Worker 的请求（错误 1042，App 收到 404），所以同账户的 Host Worker 须以自定义域名作为 `hostUrl`，或者走服务绑定：`ROOTSTOCK_SERVICE_ORIGINS`（JSON，源 → 平台 Worker 的服务绑定名，`src/outbound.ts`；`rootstock deploy-cloudflare --service <源>=<Worker>` 生成绑定与该变量）列出的源，平台自己的请求（`hostUrl`、`jwksUri`、webhook、App 的 egress）经绑定的 `fetch()` 发出，URL 与头不变。平台 Worker 带兼容标志 `global_fetch_strictly_public`：发往本账户某个 zone（包括网关所在的 zone）下主机名的请求像来自外网一样经过该 zone 的 Worker 路由与安全规则；没有它时，同 zone 的请求直接发往源站，绕过路由（只靠 Worker 路由、DNS 为 `100::` 占位的主机名因此失败） |

由此：

- **CPU 兜底**：两端都没有可用的 CPU 硬上限（loader 的 `cpuMs` 与平台 Worker 的 `cpu_ms` 都不约束 App）。网关对每次 App 调用设墙钟超时，超时返回 `E_LIMIT_EXCEEDED` 并不再等待（§8.4）；自部署另需进程级看门狗（忙循环会阻塞同一线程上的其他请求）。
- **子请求**：清单的 `limits.subrequests`（缺省 1000，`DEFAULT_SUBREQUESTS`：绑定调用也计数，缺省值给一次请求读写几百个键留出余量）映射到 loader 的 `subRequests`。workerd 不执行 loader 的这项限额，所以包装模块（`runtime/wrapper.ts`）自己按调用计数：每次调用（请求、cron、队列批次）在 `AsyncLocalStorage`（每个 App Worker 都加 `nodejs_als` 兼容标志）里有一个计数器，绑定 stub 的每次方法调用、`env.RS` 的每次 `fetch` 与全局 `fetch()` 各计 1，超过上限即抛 "Too many subrequests"，网关映射为 `E_LIMIT_EXCEEDED`。这是近似值：App 在模块顶层保存的 `fetch` 引用、调用之外（模块初始化）的子请求不计入；Cloudflare 上 loader 的计数仍然生效。
- **扇出**：一个 App 请求里并行调用多个不同 App（`Promise.all` 多个 `env.RS.app()`）两端都不受 dynamic worker 并发上限影响（见上表）；chain 上限 4 跳是 Rootstock 自己的规则。conformance 的扇出项同时调 8 个 App 防止回归。

**Cloudflare 上的升级约定**（`wrangler.jsonc`、`rootstock deploy-cloudflare`）：

- **Durable Object 类只增不改名。** 类名是 Cloudflare 上存储的身份：改名或删除而不写迁移会让部署失败，写错迁移会丢掉该类的全部数据。确需改名时追加一条带下一个标签的迁移（`{ "tag": "v2", "renamed_classes": [{ "from": "旧名", "to": "新名" }] }`），同时改 `env.ts` 的 `DURABLE_OBJECT_CLASSES` 与绑定；已部署的迁移条目永不修改（Cloudflare 对每个标签只执行一次，修改只会让新旧部署分叉）。新类用 `new_sqlite_classes`。`packages/conformance/test/wrangler-config.test.ts` 把已部署的迁移固定为 `DEPLOYED_MIGRATIONS`，检查标签依次为 v1、v2……，并按迁移推算出的类集合与 `DURABLE_OBJECT_CLASSES` 一致；新增迁移时同时追加到该常量。
- **部署前 dry-run 与版本对比。** 部署脚本每次先用 `wrangler deploy --dry-run` 校验配置与产物（不上传、不建资源），再打印当前在线的版本（版本 id 与其消息）和即将上传的版本；版本消息从仓库部署时为 `rootstock <git describe>`（工作区有改动时带 `-dirty`），从 npm 包部署时为 `rootstock-server <版本>`，所以 Cloudflare 的版本历史记录着每次部署来自哪个提交或版本。回退用 `wrangler rollback`，但它不回退 DO 迁移与存储：涉及迁移的发布先在 staging 上验证。
- **每个部署有自己的 R2 桶**（`--bucket`）：Blob 键还不带部署前缀，共用桶的两个部署会互相看到对方的数据。
- **`ROOTSTOCK_URL` 即令牌的 issuer**（也是 admin JWT 的 `aud`）：更换它会使所有已签发的访问令牌失效，Host 的 admin 断言也须改用新地址。换域名时先加新域名、改 `--url`，并预期在途令牌全部重新换取。
- **staging**：`.github/workflows/cloudflare-conformance.yml`（每晚与手动）把同一产物部署为 `rootstock-staging`（独立的 Worker、DO 与 R2 桶 `rootstock-staging-blobs`），跑远端 conformance（含慢速项），最后删除测试租户（§9）。

## 2. 包与目录

| 包 | 路径 | 内容 |
|---|---|---|
| `@graftweb/rootstock-protocol` | `packages/protocol` | 清单、Principal、Grant/Consent、断言与令牌、绑定接口、管理 API 形状、错误码、名字。无运行时依赖 |
| `@graftweb/rootstock` | `packages/worker` | App 作者用的 Worker SDK：`defineWorker`（`ctx.principal`、scheduled/queue 映射）、`requireScope`、`router`（路径参数、按路由的 scope/用户检查、404/405）、类型；`@graftweb/rootstock/testing`：Node 中的单元测试（内存版绑定，SQL 用 `node:sqlite`，迁移照 `rootstock.json` 执行；测试主体；队列投递与调度；`env.RS` 的替身） |
| `@graftweb/rootstock-server` | `packages/server` | 平台 Worker：`src/gateway`（入口、路由、principal 注入）、`src/ratelimit.ts` 与 `RateLimitObject`（限流，网关、auth 与 App→App 调用共用）、`src/control`（包、部署、迁移编排、回滚、promote、注册表）、`src/auth`（租户、JWKS、令牌交换、Grant/Consent、有效权力）、`src/infra`（SQL/KV/Blob/Secrets/Queue/Cron 的入口与 DO，每队列一个 `QueueObject`）、`src/runtime`（`RuntimeAdapter`：Worker Loader、egress） |
| `@graftweb/rootstock-host` | `packages/host` | Host 后端用：签用户断言、令牌交换客户端、管理 API 客户端（Node / Workers / Deno 通用，只用 WebCrypto 与 fetch） |
| `@graftweb/rootstock-graft` | `packages/graft` | Graft 集成：Host 侧代理（azp 取自 `ctx.caller`）、App 侧 `backend(app).fetch`、describe 合并 |
| `@graftweb/rootstock-cli` | `packages/cli` | `rootstock` 命令：`build`（.rootstock 包）、`check`、`types`、`dev`、`serve`（生成 workerd 配置并启动）、`deploy`、管理命令、`logs` |
| — | `packages/conformance` | 一致性测试：同一组 fixture 在 workerd 与 Cloudflare 上跑 |

## 3. 内部约定

- 平台 Worker 之间用 `WorkerEntrypoint` RPC；对外只有 HTTP（网关）。
- App Worker 拿到的绑定全部是平台入口的 RPC stub，`props` 固定身份；共享物理资源的隔离在入口内强制（键规范化、前缀），不在 App 代码中。
- principal 的 `target` 由运行时在调用 App Worker（请求与事件）时设为该 App 的 id。
- principal 经 `Rootstock-Principal` 头（principal UTF-8 JSON 的 base64url，`encodePrincipal`）传给 App Worker（网关先剥离所有入站 `Rootstock-*` 头）。需要按调用者判定的操作（`env.RS.app/host/asUser/audit`）不信任 App 传回的任何对象：运行时每个请求创建一个 `PlatformEntrypoint` stub，其 `props` 固定该请求已验证的 principal，作为 RPC 参数交给 App Worker 的包装模块（§8.3）。
- 错误一律 `RootstockError` → `{ error: { code, message, hint, detail, requestId } }`。新错误码先加进 `packages/protocol/src/errors.ts`。平台自己答复 `E_INTERNAL` 时，网关另在 console 打一行 `{"rootstock":"error",requestId,method,path,code,cause}`（workerd 的 stderr、Cloudflare 的 Workers Logs），原因不只在答复里。
- 对 DO 的只读调用（auth 状态除 `useJti` 外的读、注册表的活动指针与包文件）遇到 Cloudflare 标为 `retryable` 的错误（对象被重置、连接中断）时用新 stub 再试一次（`src/retry.ts`）；`overloaded` 不重试，免得加重负载；写不重试（可能已经生效，如 `useJti` 记下的 jti）。
- 时间一律 epoch 毫秒，选项时长以 `Ms`/`Seconds` 结尾。

## 4. 包格式

`.rootstock` 是一个 ZIP，内含 `rootstock.json`、Worker 模块（默认入口 `worker/index.js`）与各 SQL 资源的迁移目录（默认 `migrations/`）。

- **digest** 只由文件内容决定，与 ZIP 字节无关：`hex(sha256(L))`，`L` 按路径排序，每个文件一行 `hex(sha256(内容)) + "  " + 路径 + "\n"`（即 `sha256sum` 的输出格式）。实现：`packageDigest()`（`@graftweb/rootstock-protocol`）。控制面在 `PUT /v1/apps/{appId}/packages/{digest}` 时重算并比对，不符返回 `E_PACKAGE_INVALID`。
- **路径**：相对、`/` 分隔、无空段/`.`/`..`、无反斜杠与控制字符、NFC、≤ 512 字符（`isPackagePath()`）。目录项不计入 digest。
- **迁移**：`<目录>/NNNN_<name>.sql`（序号至少四位，`listMigrations()`），按序号执行；`schemaVersion` = 最大序号（`schemaVersion()`），不在清单中手写。
- **源码**（`source/`，`SOURCE_DIR`）：包构建自的文件，给修改 App 的工具用（如自我改进找到产物对应的源码）。计入 digest、可以下载（§8.2），但从不当作模块、迁移或 API 描述加载，其中的 JSON 也不检查；入口与迁移目录不得在其下。`sourceDigest()` 即 `source/` 下文件（路径相对于它）的 `packageDigest()`，所以同样的文件在别处（检出、归档）digest 相同。清单的 `provenance?: { source?: { digest, url? }, builder? }` 说明来源：包里有 `source/` 文件时 `source.digest` 须与之相符（上传时检查，否则 `E_PACKAGE_INVALID`）；没有时它指向别处保存的源码（`url`）。`builder` 为构建工具（如 `@graftweb/rootstock-cli@0.4.0`）。Rootstock 只检查、不解释这些字段。
- **清单校验**：`validateManifest()` 解释 `manifestSchema`（随包发布为 `schema/rootstock.v1.json`）并补充 schema 表达不了的检查；CLI 的 `check` 与控制面的上传校验用同一个函数。

## 5. CLI

`rootstock`（`@graftweb/rootstock-cli`）的源目录约定：`rootstock.json`、Worker 入口（默认依次找 `server/index.ts`、`server/index.js`、`server/index.mjs`、`src/worker.ts`、`src/worker.js`，或 `--entry`）、各 SQL 资源的迁移目录。

| 命令 | 行为 |
|---|---|
| `build [dir]` | esbuild 把入口打成单个 ESM 模块（`platform: neutral`，`conditions: workerd, worker, browser`，外部化 `cloudflare:*`，`compat: ["nodejs"]` 时也外部化 `node:*`，默认内联 source map），写到清单的 `main`；加上 `rootstock.json` 与迁移，打成确定性的 ZIP（按路径排序、固定时间戳），输出 `<dir>/.rootstock/<id>-<version>.rootstock` 并打印 digest。`--source` 把源码放进包的 `source/`（§4）：`rootstock.json`、`package.json`、锁文件与 `tsconfig.json`（存在时）、迁移，以及打进 bundle 的 App 自身文件（esbuild metafile 中不在 `node_modules` 下的输入；在 dir 之外的只警告、不放入），并把 `provenance.source.digest` 与 `builder`（CLI 的包名与版本，清单已有则保留）写进包里的清单（`source/rootstock.json` 保持原样）；`--source-url <url>` 为 `provenance.source.url`，只能与 `--source` 同用 |
| `check [dir]` | 清单校验 + 构建 + 源码检查 + 迁移 lint。源码检查只看 App 自己的源文件（esbuild metafile 中不在 `node_modules` 下的输入）：`env.X`/`env["X"]` 的 X 不是清单的资源、secret、var 或 `RS` 时警告（运行时为 undefined）；`requireScope(…)`/`hasScope(…)` 参数中的字符串字面量不是 `auth.scopes` 声明的 scope（也不是 `*`）时报错（没有调用方能拥有它）；只认字面量，动态名字与解构不检查。迁移 lint：`DROP TABLE/VIEW/COLUMN`、`RENAME` 警告（expand/contract），事务语句报错（每个迁移本就是一个原子 batch）；`--against <包或源目录|active>`：已应用的迁移被修改、删除或在其后插入更小序号时报错；`active` 用与 deploy 相同的凭据经 `GET /v1/apps/{id}/packages/active` 下载线上活动部署的包来比较（`--app` 缺省为清单的 id）；`--strict` 把警告也当失败 |
| `types [dir]` | 由清单生成 `<dir>/rootstock-env.d.ts`（`--out`）：`export interface Env`，每个资源一个成员（`SqlDatabase`/`KvStore`/`BlobStore`/`Queue`，共享资源注明名字与权限），secret 为 `string`（非 `required` 的可选），var 为 `string`。内容不变时不写文件。`dev` 每次部署前，若该文件存在就重新生成，且文件监视忽略它。`--host-api <文件|gateway>` 另写 `<dir>/rootstock-host.d.ts`（`src/host-types.ts`）：由 Host 的 OpenAPI 描述（文件，或 `gateway`：用与 deploy 相同的凭据取 `GET /v1/host-api`，§7）生成 `HostClient`——每个操作一个 `fetch` 重载（路径参数为模板字面量类型，可带查询串或任意 origin；GET 的 `init` 可省，其他方法须写 `method`），`json()` 为首个 2xx 响应的 JSON 类型，未描述的调用落到最后一个无类型的重载；另有 `HostSchemas`（`components.schemas`）与 `HostApi`（每个操作的 request、response）。JSON Schema 中表达不了的部分为 `unknown`。Worker 里写 `env.RS.host() as HostClient`，运行时不多任何代码。Markdown 描述没有类型，报错。`dev` 不重写这个文件 |
| `deploy [dir\|file]` | `PUT /v1/apps/{id}/packages/{digest}` → `POST /v1/apps/{id}/deployments`，轮询到 `active`/`failed`（金丝雀为 `canary`）。`--canary <percent>` 即 `canary.percent`，`--canary-requests`、`--canary-error-rate`、`--canary-minutes` 为其余三项（只在给了 `--canary` 时有效）。`--app <id>--draft-<n>` 部署为草稿：包归属其清单所写的 App，所以 CLI 把包内清单的 `id` 改为草稿 id 再打包（digest 随之改变）；不是本 App 草稿的 id 直接报错。`--expect` 即 `expectedActive`。认证：静态 admin key（`Authorization: Bearer`），或 `--tenant` + `--private-key`（private_key_jwt） |
| `deploy-cloudflare` | 把 Rootstock 本身部署到 Cloudflare（不是发布 App）：已安装的 `@graftweb/rootstock-server` 的 `dist/worker.js` 与 `wrangler.jsonc` 复制到临时目录（`main` 改为绝对路径，`--bucket` 换桶，`--app-origin` 加通配路由），经项目自己的 wrangler 先 `--dry-run` 校验，再打印在线版本、按需建 R2 桶、生成缺少的 `ROOTSTOCK_KEK` 与 `ROOTSTOCK_OPERATOR_KEY`（写入 `.rootstock/cloudflare-<name>.secrets.json`，权限 600；环境变量里有 operator key 时用它）、`wrangler deploy`（`--var ROOTSTOCK_URL`）。缺 server 包或 wrangler 时报错并给出安装命令 |
| `deployments` | `GET /deployments?limit`（默认 20），新的在前，`*` 标出活动部署 |
| `rollback` | `POST /rollback`；`--to` 缺省为当前活动部署之前活动过的那个（历史中比它旧、状态 `superseded`、digest 不同的最新一个）；`--allow-schema-mismatch` 即 `allowSchemaMismatch` |
| `promote <draft>` | `POST /v1/apps/{draftId}/promote` |
| `canary promote\|abort` | `POST /canary { action }`；`deployments` 的状态列对金丝雀显示 `canary <percent>% (<served>/<requests>, <failed> failed)` |
| `describe` | `GET /describe` |
| `secrets list` / `secrets set <NAME> [value]` | `GET /secrets` / `PUT /secrets/{name}`；不给 value 时从 stdin 读（去掉末尾一个换行），避免值进入 shell 历史 |
| `grant show` | `GET /grant` 与 `GET /auth-requests`：当前授权，以及活动版本申请而授权缺少的部分（无活动部署时只显示授权） |
| `logs` | `GET /logs`（§8.6）：先打印最新的 `--limit`（默认 50）条，每条一行（`--json` 为条目原样）；`--follow`/`-f` 之后每秒以上次的 `cursor` 为 `after` 取新条目，网络错误时提示并继续，Ctrl-C 结束；`--type`、`--request` 过滤 |
| `metrics` | `GET /metrics`（§8.6）：`--since`（默认 `24h`）内每 `--step`（默认 `1h`）一行：请求、4xx、5xx、平均墙钟、事件、各绑定调用、egress 次数与字节，末行合计；`--json` 为 `MetricsSeries` 原样 |
| `serve` | 用 `@graftweb/rootstock-server/workerd` 生成配置并启动 npm 包 `workerd` 的二进制：默认拆成多进程（`workerdTopology()`，每个进程一份 `<data>/workerd-<名字>.capnp`，见下「进程拆分」），`--single-process` 为一个进程（`workerdConfig()`，`<data>/workerd.capnp`）。KEK 与 operator key 未由环境变量给出时，首次运行生成并存于数据目录（权限 600）。`--retention-days`（或 `ROOTSTOCK_RETENTION_DAYS`）设卸载后数据的保留期（§10.9）。每个进程各在一个看门狗下运行（见下） |
| `export` / `import <file>` | `GET /export` 写到 `--out`（默认 `<app>.rsdata.zip`）；`import` 按 §10.8 把导出送回一个已卸载或从未部署的 App（`src/data.ts`），之后照常 `deploy` |
| `backup` | `--data` 的一致副本写到新目录 `--out`，workerd 运行时也可以：每个 DO 的 SQLite 文件（WAL 模式）用 `VACUUM INTO` 快照，然后复制 blob 内容与数据目录里的密钥文件（§10.10）。`serve --backup-dir <dir> [--backup-every <h>] [--backup-keep <n>]` 定期备份到 `<dir>/<时间>` 并只保留最新 n 份 |
| `dev [dir]` | `serve` + 本地租户（默认 `dev`），启动时打印管理命令所需的 `ROOTSTOCK_URL`/`ROOTSTOCK_TENANT`/`ROOTSTOCK_ADMIN_KEY`：用 operator key 登记租户（issuer 为本地 Host 的地址，Ed25519 密钥存于数据目录），源目录变化时重建并部署；部署后把应用申请的权限与资源全部授予，`.dev.vars`（`KEY=VALUE`）写为 secrets。本地 Host（默认 `:8788`，仅监听回环地址）：`POST /token` 签断言并换取访问令牌，`/apps/<appId>/<path>` 以默认用户转发请求。部署因 `E_MIGRATION_CHANGED` 失败时提示两条出路：新增迁移，或 `--reset` 重启；`--reset` 在启动 workerd 前删除数据目录中的 `do/` 与 `blobs/`（`workerdDirectories()`），密钥文件保留。dev 接管 workerd 的 stdout（`ServeOptions.onLine`）：`{"rootstock":"log",…}` 行由 `formatLogLine()` 格式化为与 `logs` 相同的一行（时间只到时分秒毫秒；源目录之外的 App 带上 App id），其余行原样输出 |

**Vite 插件**（`@graftweb/rootstock-cli/vite`，`src/vite.ts`）：`plugins: [graft(), rootstock()]`，`vite build` 一次得到 `.graft` 与 `.rootstock`。插件只在 build 时生效，在 `closeBundle` 的 `order: "post", sequential: true` 中运行（在 Graft 插件写出 `graft.json` 与 `.graft` 之后），调用 `build()`（`dir` 缺省为 Vite root，`entry`、`minify`、`sourcemap`、`source` 同 CLI），默认把 `<id>-<version>.rootstock` 写在 outDir 旁、与 `.graft` 并列（`out` 可改或设 false）；outDir 中的 `graft.json` 与 `rootstock.json` 的 id 或版本不同时警告，后端构建失败则构建失败。Graft 不依赖 Rootstock：两个插件各自独立。开发时 `vite` 与 `rootstock dev` 并行运行。

管理命令（`src/manage.ts`）共用 `src/admin.ts` 的 `ADMIN_OPTIONS` 与 `adminTarget()`：`--url`、`--key`、`--tenant`、`--private-key`，缺省取 `ROOTSTOCK_URL`、`ROOTSTOCK_ADMIN_KEY`、`ROOTSTOCK_TENANT`、`ROOTSTOCK_PRIVATE_KEY`；`--app` 缺省为当前目录 `rootstock.json` 的 `id`；`--json` 输出网关的原始答复。网关错误变成带 `code` 的 `CliError`。测试：`test/manage.workerd.test.ts`、`test/logs.test.ts`（真实 workerd；需先 `npm run build`）。

**看门狗**（`src/watchdog.ts`，`serve` 与 `dev`）：workerd 不强制 CPU 限额（§1、§8.4），App 的死循环或无界 SQL 查询（§10.3）会占住整个进程。看门狗每 `--watchdog-interval`（默认 5 s）并行探测 `GET /` 与 `GET /.well-known/jwks.json`（经 `AuthObject`，所以 DO 卡住也能发现），超过 `--watchdog-timeout`（默认 5 s）或答复不对即本轮失败，连续 `--watchdog-failures`（默认 3）轮失败就 SIGTERM、2 s 后 SIGKILL（忙循环中的进程不响应 SIGTERM，实测如此）并立即重启。workerd 自行退出时退避重启：1 s 起倍增至 30 s，连续运行 60 s 后复位；连续 5 次启动失败则放弃并以状态 1 退出。`--no-watchdog` 关闭。事件为 stderr 上每行一个 JSON（`source: "rootstock-watchdog"`，见 cli README）。重启会让在途请求失败，数据在磁盘上不受影响。workerd 不会比命令活得久（`src/reaper.ts`）：命令退出时直接杀掉它；命令自身被杀（SIGKILL、测试运行器回收进程）时，由命令启动的一个小 reaper 进程收尾——它持有来自命令的管道，管道关闭即 SIGKILL 已登记的 workerd，免得孤儿进程占着端口与数据目录。**归因**：看门狗下 workerd 配置带 `ROOTSTOCK_INFLIGHT_LOG=stdout`，运行时每次调用 App（请求、App→App、事件）前后各向 stdout 写一行 JSON（`source: "rootstock-inflight"`，`phase: start|end`，isolate 内编号的调用 id 与租户、App、部署、请求 id、类型）；serve 用管道读 stdout，吞掉这些行，其余行原样转发（或交给 `onLine`）。死循环或无界查询会让进程停在肇事调用的 end 行之前，此后也不会再有调用开始，所以未结束调用里**最近开始的那个**就是嫌疑者（忙于等待 I/O 的其他调用也会停在途中，因此不按"全部在途"归因）。进程无响应或崩溃（SIGTERM/SIGINT/SIGHUP 以外的信号或非零退出码）被替换时记下嫌疑者，新进程就绪后以 operator key 调 `POST /v1/tenants/{t}/apps/{a}/strikes { kind: "restart" }`，事件 `attributed`、`suspended`、`strike-failed`。同一 App 1 小时内 2 次被归因即被熔断（§8.4），之后它的请求不再进入 Worker，进程不会再被它卡住。测试：`test/watchdog.test.ts`（用会挂起或退出的替身进程，含钩子）、`test/inflight.test.ts`、`test/watchdog.workerd.test.ts`（真实 workerd 中部署一个死循环的 App，确认进程被卡住、被重启、归因到该 App、第二次后被暂停、恢复后可用；需先 `npm run build`）。

**进程拆分**（`serve` 默认；`dev --split`；`src/workerd.ts` 的 `workerdTopology()`、server 的 `src/objects.ts` 与 `src/state.ts`）：单进程时一个死循环或无界查询会卡住所有租户的所有请求，重启也让所有在途请求失败。拆分后：

| 进程 | 内容 | 监听 |
|---|---|---|
| 控制进程（`control`） | `REGISTRY`、`AUTH`、`KV`、`APPSTATE`、`QUEUES`、`LOGS`、`RATELIMIT` 的 DO | `<run>/control.sock`（Cap'n Proto RPC）、`<run>/control-health.sock`（HTTP） |
| SQL 进程（`sql`） | `SQL` 的 DO | `<run>/sql.sock`、`<run>/sql-health.sock` |
| 工作进程 × N（`worker-0` …，`--workers`，默认 1） | 网关、`LOADER` 与 App isolate、绑定入口；没有 DO | `--port` … `--port`+N−1（HTTP；N>1 时前面放反向代理）、`<run>/events-<i>.sock` |

- 进程之间只经数据目录下 `run/`（权限 700；路径超过 100 字节时改用 `/tmp/rootstock-<数据目录的散列>`）里的 Unix socket，配置里两端都是 `http = (capnpConnectHost = "capnp")`（socket 与 `external` 服务），所以 JSRPC 可以跨进程：结构化数据、字节数组与 `ReadableStream` 都能传，DO stub 不能。被杀掉的进程留下的 socket 文件在启动前删除（否则 workerd 报 `Address already in use`）。
- **对象调用**：平台代码取 DO stub 一律经 `objectStub(env, binding, name)`。进程持有该命名空间时就是命名空间自己的 stub；否则 `ROOTSTOCK_OBJECTS`（文本绑定，JSON：绑定名 → 持有它的进程的服务绑定 `STATE_CONTROL`/`STATE_SQL`）给出去处，返回的代理把每次方法调用按名字转给 `StateEntrypoint.call(binding, name, method, args)`，由那个进程取本地 stub 调用（代理不是 thenable；`_` 开头的方法与 `constructor` 拒绝）。Cloudflare 与单进程不设 `ROOTSTOCK_OBJECTS`，行为不变。
- **事件投递**：调度与队列由控制进程里的 DO alarm 驱动，投递经 `ROOTSTOCK_EVENTS` 列出的 `EVENTS_<i>`（各工作进程的 `EventsEntrypoint`）轮流进行，连不上的（正在重启）交给下一个（`src/infra/delivery.ts`）；没有 `ROOTSTOCK_EVENTS` 时用本 Worker 的 `ctx.exports`。
- **数据目录兼容**：各进程共用 `<data>/do`（每个命名空间在自己的 `uniqueKey` 子目录，各进程持有的命名空间不相交）与 `<data>/blobs`（内容 id 随机），与单进程同一布局，两种方式可以来回切换。
- **看门狗**：每个进程各自一个看门狗，只重启卡住的那个；事件多一个 `process` 字段。工作进程只探测 `GET /`（不探测 JWKS，否则控制进程卡住时会连带重启所有工作进程）；控制与 SQL 进程探测 health socket 上的 `GET /health`（对其每个命名空间的一个保留名对象做一次只读调用）。启动顺序：控制、SQL、各工作进程；任一进程的看门狗放弃时整体退出。
- **归因**：工作进程沿用在途日志。控制与 SQL 进程对每次转发来的调用写同样的 start/end 行，租户与 App 从对象名（`app:`、`appstate:`、`logs:` 开头）解析，没有部署 id（strike 缺省计到活动部署）、`kind` 为 `sql.query` 这样的「命名空间.方法」。无界查询卡住 SQL 进程时，它最后开始的调用就是肇事者；strike 经任一可达的工作进程的 operator API 记入。
- **一致性**：熔断与全局限流在控制进程的 DO 里，跨工作进程一致；指针、权限、租户 auth 上下文与 KV 读缓存以及每调用方的限流桶在各工作进程的 isolate 里（≤1 s、5 s、`ROOTSTOCK_AUTH_CACHE_MS`、2 s，与 Cloudflare 多 isolate 相同；每调用方最多 N 倍）。
- **隔离到哪一步**：死循环只卡住它所在的工作进程（N>1 时其他工作进程照常服务，包括它们的 SQL 与 KV）；无界查询只卡住 SQL 进程（KV、令牌交换、管理 API 照常，所有 App 的 SQL 暂停直到重启）。SQL 进程内仍是所有租户共用一个线程；按租户把 SQL 分到多个进程留待以后。
- 测试：server `test/split.test.ts`（对象代理、对象名归属、拓扑配置）；cli `test/split.workerd.test.ts`（真实 workerd：两个工作进程时一个被死循环卡住，另一个继续为其他租户读写 SQL 与 KV，被卡住的那个被重启并归因；无界递归 CTE 卡住 SQL 进程时 KV、令牌与管理 API 照常，SQL 进程被重启、归因，第二次后 App 被暂停）；conformance `CONFORMANCE_TOPOLOGY=split`（控制 + SQL + 两个工作进程，前面一个轮转代理，整套 suite）。

## 6. Graft 集成

`@graftweb/rootstock-graft` 以 `@graftweb/host`、`@graftweb/app` 为可选 peer 依赖，只用其公开 API。

- **Host 侧** `rootstockProxy(host, { gateway, getToken, direct?, allow? })` 注册 Host 方法 `rootstock.fetch`：`azp` 只取自 `ctx.caller.appId`（非 App 调用者拒绝），`target` 缺省为调用者自身；路径解析后必须仍在 `<gateway>/<target>/` 之下；剥离 App 设置的 `Authorization`、`Cookie`、逐跳头与所有 `Rootstock-*` 头，写入 `Graft-App-Version`（`ctx.callerVersion`）。令牌按 `(user, azp, target, scope)` 缓存到过期前 30 s（`user` 由 Host 提供；不提供时 Host 须在会话变化时调用 `clear()`）；`scope` 来自 App，Host 后端只能用它收窄令牌，不能作为用户上限，网关返回 401 时换新令牌重试一次。网关返回 403 时，若提供了 `onDenied`，它会收到调用方 App、目标、用户和解析出的 Rootstock 错误；Host 可以请用户授权或调整签发的内容，再返回 `"retry"`：丢弃 `(user, azp, target)` 的令牌，用新令牌把请求再发一次（以 `streamUploads` 直传的请求体除外）。`invalidate({ azp?, target?, user? })` 丢弃匹配的缓存令牌（包括正在获取的），用于 Host 为用户签发的内容发生变化时。响应体以 `ReadableStream` 返回，由 Graft 作为 PortStream 传给 App；请求流默认缓冲（上限 32 MiB，`streamUploads` 可改为直传）。`direct` 允许时另注册 `rootstock.token`（直连路径，Host 需为 App 放宽 `connect-src`）。
- **App 侧** `backend(app, { target? }).fetch(path | Request, init)` 是 `app.call("host", "rootstock.fetch", …)` 的薄封装，返回标准 `Response`；`backend(app).token()` 取直连令牌。构建时另用 esbuild 把 App 侧打成单个自包含 ESM `dist/app.bundle.js`（导出 `./app.bundle.js`），无构建步骤的 App 把这一个文件放进包里按路径导入，Host 不再替 App 复制文件。
- **流** 请求体与响应体在帧之间都由 Graft 编码为 PortStream（MessagePort + 信用流控），不依赖可转移流，三种引擎行为一致。examples 的 e2e 在 Chromium、Firefox、WebKit 上验证：分段到达的流式响应（`GET /notes/export?pace`，断言各块到达时间确实分散）与超过 5 MiB 的流式请求体（`POST /notes/import`，`File.stream()` → PortStream → Host 缓冲 → 网关）。
- **安装描述** `describeInstall({ graft, rootstock?, graftGrant?, backends? })` 把 `graft.json`（或 Graft 的 ResolvedManifest，`backend` 在 `extra` 中）的 `uses`、`exports`、`permissions`、`storage`、`csp` 与 Rootstock 的 `AuthRequests`（`requested` 的 app、delegate、offline、egress、public）合成一份只读清单：每项 `{ source, kind, label, detail?, granted? }`，Rootstock 项按 `missing` 标出未授予的，Graft 项在给出 `graftGrant` 时与之比较（`uses` 由 Host 按方法的 allow 决定，不标）；`backends` 提供其他 App 的 scope 描述。另给出 `warnings`（前后端 id 不同、版本不同、调用 `rootstock.fetch` 却没有后端、有后端却未在 `uses.methods` 中列出、`backend.required` 而无后端、使用 `rootstock.token` 需放宽 `connect-src`）、`needsDecision` 与 Markdown。它不做决定：Graft 授权仍由 registry 的 `decide`，Rootstock 授权仍由 `PUT /grant`。
- **AI 描述** `describeForAI(host, { forApp, describe, host? })` 在 `host.describeForAI()` 之后追加各后端的版本、scope、公开路径与 API（`AppDescription`，Host 经其后端调用 `GET /v1/apps/{id}/describe`），给出 `host` 时再追加「Host API」一节（`HostDescription { scopes?, api? }`，Host 经其后端调用 `GET /v1/host-scopes` 与 `GET /v1/host-api`）：后端如何用 `env.RS.host()` 调用 Host（代用户与 `{ as: "app" }`）、在 `rootstock.json` 中如何以 `host:<scope>` 申请、各 Host scope 的说明，以及 API（OpenAPI 列出各端点与 summary，Markdown 原样）。scope 与 API 都没有时不加这一节。

## 7. 身份与授权（`src/auth`、`@graftweb/rootstock-host`）

**存储**：`AuthObject`（SQLite DO）。每个租户一个实例（按 tenantId 命名）：登记信息、policy、AppGrant、UserConsent、按用户的 revokedBefore（与按 (用户, App) 的 `app_revocations`）、Host scope 与 Host API 描述、断言/管理 JWT 的 jti 重放缓存。另有一个平台实例 `__platform`（租户 id 不含 `_`，不会冲突）：issuer → 租户的索引（UserAssertion 只带 iss），以及 Rootstock 签名密钥。令牌交换在 isolate 内缓存这个索引 60 s（`IssuerCache`，只记有租户的 issuer，读失败不记），平台实例因此不必承受每一次交换的读；issuer 换了租户而缓存过时时，交换发现租户登记的 issuer 不符，丢掉这一项再读一次。网关每个请求至多对租户实例做一次 RPC（`context`：Grant、Consent、revokedBefore、policy、Host scope 一并取回）。结果在 isolate 内按 (租户, 用户, App 集合) 缓存 `ROOTSTOCK_AUTH_CACHE_MS`（默认 2000 ms，`0` 关闭；`src/auth/cache.ts`），所以每个租户实例每个窗口、每个键只承受一次读，而不是每个请求一次。经本 isolate 的写（`watchWrites` 包住 backend，凡不属于只读方法的调用完成后）立即丢弃该租户的全部缓存，包括在途的读；其他 isolate 的写在窗口内生效。因此 **Grant/Consent/撤销对已签发令牌在 ≤ `ROOTSTOCK_AUTH_CACHE_MS` 内生效**。令牌交换（`/v1/token`）不走缓存：它本来就要为 jti 访问租户实例，被撤销的用户换不到新令牌。管理 JWT 的校验也不走缓存。conformance 中的 revocation 用例检查撤销在窗口内生效。

**租户登记**：运营端点 `PUT /v1/tenants/{id}`（`ROOTSTOCK_OPERATOR_KEY`）。issuer 全局唯一，先在平台实例占用新 issuer、再写租户、最后释放旧 issuer。JWKS 内联或 `jwksUri`（https；http 仅限 localhost），后者在 isolate 内缓存 5 分钟，遇到未知 kid 至多每 30 秒重取一次。只接受 Ed25519（EdDSA）与 P-256（ES256）。`DELETE /v1/tenants/{id}` 删除 auth 的租户状态并释放 issuer，然后经 `AuthDeps.tenantDeleted` 交给控制面级联删除该租户的 App 与数据（§10.9）。

**管理认证**：`Authorization: Bearer` 后是 JWT 则按 private_key_jwt 验证（iss = sub = tenantId，aud = 网关 URL，exp − iat ≤ 300 s，jti 一次性，租户 JWKS 验签）；否则与 `ROOTSTOCK_ADMIN_KEYS` 逐个常数时间比较（`tenant:key` 或 `tenant:key:到期时间`，到期时间为 ISO 8601 日期或带时区的日期时间，过期即拒绝；到期时间无法解析的条目永不接受）。静态 Key 不要求租户已登记（开发期先拿 Key 再登记），且只用于 `/v1`。管理 JWT 出现在 App 路径上时得到 `kind: "host"` 的 principal（只限本租户）；静态 Key 出现在 App 路径上得到 `E_UNAUTHENTICATED`。

**签名密钥**：Ed25519，由第一个需要它的 isolate 生成，私钥（PKCS#8）用 `ROOTSTOCK_KEK` 做 AES-GCM（AAD = kid）封存后写入平台实例；平台实例只存不解，且只在“最新密钥早于 30 天”时接受新密钥（多个 isolate 同时轮换时只有一个生效）。保留并公布最新两把，令牌 TTL ≤ 1 h，故轮换不会使在途令牌失效。kid 为公钥指纹。

**令牌交换**（`POST /v1/token`，表单或 JSON）：
1. issuer → 租户；租户 JWKS 验签；aud 为 `"rootstock"` 或网关 URL；iat 不晚于现在 + 60 s、未过期、exp − iat ≤ 300 s；jti 在 exp 之前只能用一次；`target` 若有须等于 audience。
2. 主体类型：无 `via`、无 `azp`、有 `sub` → Host 后端代用户（令牌带 `act: { sub: "host" }`，principal `user-delegated`，不受 client 策略约束）；否则是 client，`via` 缺省为 `"direct"`，按 policy 检查匿名（无 sub）、无来源 App、direct。
3. 断言 scope 与交换请求的 scope 各自不超过 16 KiB（UTF-8 字节，`MAX_SCOPE_BYTES`；超出分别为 `E_ASSERTION_INVALID` 与 `E_REQUEST_INVALID`，`detail.limit`）。上限 = 断言 scope 规范化（裸名 → `app:<target>:<name>`，`role:<name>` 原样保留，其他类型的条目丢弃）∩ 交换请求的 scope；引用的命名上限至多 32 个（`MAX_CEILING_REFS`），不存在的即 `E_ASSERTION_INVALID`（`detail.ceilings`）。有交换 scope 时先展开命名上限再求交集，令牌带展开后的结果。令牌的 `scope` 存**上限全名**（供以后委托求交集），响应的 `scope` 是此刻在目标上的有效本地名。有效为空时拒绝，错误见下文“授权错误”。
4. TTL = policy.accessTokenTtlSeconds，限制在 [30, 3600] s。

**命名上限**（`PUT|GET|DELETE /v1/ceilings/{name}`、`GET /v1/ceilings`，`NamedCeiling { name, scope, updatedAt }`，存于租户 `AuthObject` 的 `ceilings` 表）：名字同 `CEILING_NAME`（字母数字开头，`.`、`_`、`-`，≤ 64），内容只接受全名（不接受裸名，也不接受 `role:`，即不嵌套），≤ 16 KiB，每租户至多 1000 个。令牌里的 `role:<name>` 不展开；网关每次求有效权力（`principalFromToken`、`delegate`、`hostToken`）前，把令牌（或传播的 principal）上限中引用的名字随 `context()` 一并取回（缓存键含这些名字）并展开（`expandCeiling`，不存在的展开为空）。所以令牌大小与角色的条目数无关，修改或删除角色在 `ROOTSTOCK_AUTH_CACHE_MS` 内对在途令牌生效；principal 的 `ceiling` 保持未展开的形式。令牌约为上限 scope 的 4/3 加 450 字节，16 KiB 的上限约得 22 KB 的令牌：反向代理的请求头上限须容得下（nginx 默认单行 8 KB），否则用命名上限。审计动作 `ceiling.put|delete`。

**Host API 描述**（`PUT|GET|DELETE /v1/host-api`，`ApiDescription`：`{ format: "openapi", document }` 或 `{ format: "markdown", text }`，与包内 `api/openapi.json`、`api/README.md` 给出的 `AppDescription.api` 同一形状）：Host 后端的 API，即 App 经 `env.RS.host()` 调用的那些端点。存于租户 `AuthObject` 的 `kv` 表，不随 `context()` 取回；请求体 ≤ 512 KiB（`MAX_HOST_API_BYTES`，超出为 `E_REQUEST_INVALID`，`detail.limit`），OpenAPI 文档须有 `openapi` 版本字段，Markdown 不能为空；未写过时 GET 与 DELETE 为 `E_NOT_FOUND`。它只是描述：网关不据此检查请求，读它的是 `describeForAI` 的 `host`（§6）与 `rootstock types --host-api gateway`（§5）。Host 库：`getHostApi`、`putHostApi`、`deleteHostApi`。审计动作 `host-api.put|delete`。

**有效权力**（`scopes.ts`，纯函数）：目标声明的 scope 先按 `principals` 过滤（用户 = `user`，匿名 client = `anonymous`，应用身份 = `app`，缺省 `["user","app"]`），再依次 ∩ 上限（应用身份不看上限）、∩ 经由 App 的 Grant（代用户看 `delegate`，应用身份看 `app`；经由 App 就是目标自己时不需要 Grant）、∩ Consent（离线时；`requireConsentForClient` 或 `requireConsentForDelegation` 且来源 App 不是目标时；`requireConsentForDelegation` 时还有代用户的跨资源委托，见下文“委托”）。在线 Consent 过了 `expiresAt` 即视为没有。通配：Grant 的 `access: ["*"]`、资源 `app:*` / `host:*` / `*`；上限的 `*`、`app:<id>:*`、`app:*:<scope>`、`host:*`。请求在每次到达网关时重新求交集。**没有声明任何 scope 的 App 不能被带令牌访问**（只能被 Host 管理凭据与公开路径访问）。

**授权错误**：有效权力的每一步记下它去掉了哪些声明的 scope（`Effective.denied`：本地名 → `ceiling` | `grant` | `consent`，记在第一个去掉它的步骤上；不向该类 principal 声明的 scope 不算）。有多个原因时只报一个，顺序固定为 consent、grant、ceiling、principal（`AUTHORIZATION_REASON_ORDER`：用户当场就能补 Consent，Host 询问并重试之后，下一次再报 grant 或 ceiling；principal 是任何决定都给不了的，排在最后）。有效为空时按此报告：错误码随原因——`ceiling` → `E_FORBIDDEN`，`grant` → `E_SCOPE_NOT_GRANTED`（另带 `notGranted`，本地名），`consent` → `E_CONSENT_REQUIRED`，`principal` → `E_FORBIDDEN`——`detail` 统一为 `AuthorizationDenied { permissions, appId?, userId?, reason, principal?, offline? }`：`permissions` 是该原因去掉的 scope 的全名（`app:<目标>:<scope>`），`appId` 是请求经由的 App（client 的来源 App、App→App 的调用方），`userId` 是用户。没有任何 scope 被去掉时，是目标不向这类调用方提供任何 scope（`Effective.notOffered`：只向其他类声明的 scope）：`E_FORBIDDEN`，`reason: "principal"`，`principal` 为 `user`、`anonymous` 或 `app`，`permissions` 为只向其他类提供的 scope 的全名（目标一个 scope 都没声明时为空）。离线调用缺 Grant `offline` 或缺有效 Consent 时仍是 `E_CONSENT_REQUIRED`（为兼容保留，是错误码不随原因的唯一例外），`reason` 分别为 `grant` 与 `consent`，`offline: true`，`permissions` 为调用方 Grant 中 `delegate` 的全名。放行的请求也带上被去掉的部分：principal 的 `denied`（非空时），Host 令牌的 `denied` 声明（Host 本地名，`createHostVerifier` 作为 `HostCall.denied` 给出），供 `requireScope` 与 Host 说明缺什么。App→App 调用在网关被拒时，调用方拿到的就是这个错误响应；被调方的 `requireScope` 抛出的错误同样带全名，调用方原样可读。错误码只取决于原因，所以同一缺失在网关和 Worker 里得到同一个码。

**公开路径**：无凭据且路径落在 `auth.public` 的某个前缀下，且 Grant 的 `app` 有 `{ resource: "public:<prefix>", access: ["anonymous"] }` 时得到 `kind: "anonymous"`、`scopes: []`。前缀以 `/` 结尾按字符串前缀，否则按路径段（`/status` 匹配 `/status` 与 `/status/x`，不匹配 `/statusx`）。带了凭据的请求总是按凭据认证。

**委托**（`delegate` / `hostToken`）：`userId` → 离线；`as: "app"`、或入站 principal 不是 client / user-delegated（host、app、anonymous、cron）→ 应用身份；否则传播入站 principal 的 `ceiling` 与 `claims`。租户 policy `requireConsentForDelegation`（缺省 false）打开时，传播且有用户的跨资源委托——调用另一个 App（目标不是调用方自己）与所有 Host 调用——再 ∩ 该用户对调用方 App 的 Consent（`UserConsent(u, 调用方)`，在线即可）；缺的部分按“授权错误”报 `E_CONSENT_REQUIRED`。Consent 与其他授权状态一样经 `context()` 缓存读取，所以写入或删除在 `ROOTSTOCK_AUTH_CACHE_MS` 内对在途令牌生效。应用身份、离线（本来就要离线 Consent）与匿名不受影响。chain 追加调用方，超过 4 个即 `E_CHAIN_TOO_LONG`（Cloudflare 的 dynamic worker 并发限制按上下文计，而每次 App 调用都是新的上下文，所以既不影响链深也不影响扇出，见 §1）。离线要求：调用方 Grant `offline`、用户 Consent `offline`、未过期（`expiresAt`，缺省为写入时间 + `offlineConsentMaxDays`）、写入时间不早于该用户的 revokedBefore 与该用户对此 App 的撤销时间——**撤销用户同时作废此前写入的 Consent 的离线使用**。`POST /v1/users/{u}/revoke { before?, apps? }` 给出 `apps` 时只记 (用户, App) 的撤销：`azp` 或 `aud` 是其中之一、签发早于它的令牌（以及签发早于它的断言）作废，这些 App 的离线 Consent 同理；其他 App 不受影响。网关为此把目标 App 也放进 `context()` 的 App 集合。离线 Consent 也不得早于该用户的 ceiling 变更时间（`POST /v1/users/{u}/ceiling-changed { at? }`，存于 `ceiling_changes`，随 `context()` 取回）：离线时 Consent 就是上限，用户角色变了，旧 Consent 须由 Host 重新写入（缺省时 `E_CONSENT_REQUIRED`，`reason: "consent"`，`offline: true`）；在线令牌不受影响，它们的上限是 Host 当时签的。Host 令牌：`aud: "host"`、`azp` 与 `act.sub = "app:<调用方>"`、`scope` 为有效 Host 本地名（Host 声明 ∩ 上限 ∩ Grant），可以为空（由 Host 决定是否接受；但为空是因为 Consent 拿走了全部时报 `E_CONSENT_REQUIRED`，`permissions` 为 `host:<scope>`），TTL ≤ 300 s；发往租户登记的 `hostUrl`，未登记时 `E_NOT_FOUND`。

**appPrincipal**（cron、queue 等平台事件）：`kind: "app"`，`scopes: ["*"]`——App 对自己的后端不受限。

**Host 库**（`@graftweb/rootstock-host`）：`generateSigningKey` / `importSigningKey`（kid 缺省为 RFC 7638 指纹）、`signAssertion`、`signAdminJwt`、`createTokenClient`（按请求参数缓存到过期前 30 s；`scope` 是断言里的用户上限，`narrow` 是交换时的进一步收窄）、`createAdminClient`（每次调用签一个新的管理 JWT，或用静态 Key）、`createOperatorClient`、`createHostVerifier`（Host 后端验证 App 经 `env.RS.host()` 发来的令牌，取 `/.well-known/jwks.json` 并缓存）。只用 WebCrypto 与 fetch。JWS 的签名与验证在 `@graftweb/rootstock-protocol` 的 `jose` 中，服务端与 Host 库共用。

## 8. 网关、控制面与运行时（`src/gateway`、`src/control`、`src/runtime`、`@graftweb/rootstock`）

### 8.1 网关

- 路由：`/.well-known/jwks.json` 与 `/v1/*` 先交给 auth（令牌、运营端点、auth 的管理 API），`/v1/tenants/{t}/apps/…`（operator key）交给 control 的运营端点，其余管理 API 先经 `auth.admin` 得到租户，再依次交给 control、infra、observe 与审计（`GET /v1/audit`）；成功的变更由网关统一记入审计（§8.7）；`/<tenant>/<appId>/<path>` 是 App；`/` 返回 `{"rootstock":1}`（就绪检测）。每个响应带 `Rootstock-Request-Id`，错误一律 `RootstockError` 体。
- App 请求：查活动部署：从未部署过的 App（包括不存在的租户）`E_NOT_FOUND`，部署过但当前没有活动部署（卸载后）`E_NO_DEPLOYMENT`；剥离入站 `Rootstock-*` 头并写入本请求的 id 后调用 `auth.authenticate`；按调用方、再按 App 限流（见下）；请求体上限 100 MB（按实际字节计数，不只看 `Content-Length`；管理 API 的包上传 10 MB、JSON 体 1 MB 同样计数）。路径段的坏转义按不存在处理。
- 限流（`src/ratelimit.ts`）：令牌桶，超出时 429 `E_RATE_LIMITED`，`detail.limit` 为桶名、`detail.retryAfter` 与 `Retry-After` 头为秒数。
  - **总量桶是全局的**：每 App（`app`：所有请求 100/s、突发 200；`anonymous`：无凭据请求 20/s、突发 40）与每租户（`token`：`POST /v1/token` 100/s、突发 200，在断言验签之后计数，别人伪造的断言用不掉租户的额度；`admin`：管理 API 50/s、突发 100，在管理凭据验证之后计数）。桶在 `RateLimitObject`（SQLite DO 类，但只在内存里计数）里，按 `app:<tenant>:<app>` 与 `tenant:<tenant>` 命名；每个 isolate 一次租借 5% 秒速率的令牌（至少 1 个），1 s 内用完或作废，所以多数请求不需要往返。令牌在租借时就从桶里扣除，因此总量不会被超过，作废只会少放行。DO 拒绝后 isolate 在等待期内直接拒绝，不再询问；DO 不可达时退回 isolate 内计数。DO 被驱逐或重启后桶重新装满，最多多放行一个突发。
  - **调用方桶在 isolate 内**：每 (App, 调用方) 一桶（`caller`：50/s、突发 100），调用方是用户（`user-delegated` 与 `client` 的 userId）、应用身份（`app` 的 appId）或没有用户的 client 的地址；匿名请求按地址（`anonymousCaller`：5/s、突发 10）。Host 管理凭据不算调用方，只受 App 总量约束。先查调用方桶再取总量，被拒的调用方不消耗 App 的总量，所以一个调用方用不完整个 App。调用方数量多、生命周期短，全局计数要每个请求一次往返；它们的作用是在调用方之间公平分配，硬上限是 App 总量。workerd 上平台只有一个 isolate，调用方桶同样精确；Cloudflare 上一个调用方落在 N 个 isolate 时至多得到 N 倍，但仍受 App 总量约束。
  - **认证失败按地址计数**（`failure`：1/s、突发 20，isolate 内）：任何路径上，带了凭据却得到平台 401 的请求算一次；没带凭据（链接、CORS 预检）与签名有效但已过期或已撤销的令牌（`detail.reason` 为 `expired`、`revoked`）不算。桶空时该地址的请求在验签之前就被拒绝。
  - App→App 调用（`env.RS.app()`）按委托后的 principal 计入目标 App 的调用方桶与总量；平台事件（cron、队列）不限流。
  - App 写审计（`env.RS.audit`，§8.7）另有两个桶：每 App 的总量 `audit`（20/s、突发 100，全局，对象名 `audit:<tenant>:<app>`）与每 (App, 调用方) 的 `auditCaller`（2/s、突发 20，isolate 内；调用方同 `caller`，没有用户的 client 与平台事件算作该 App 自己）。先查调用方桶再取总量。
  - 地址只取自 `ROOTSTOCK_CLIENT_IP_HEADER` 指定的请求头（列表取最后一项，即最近的代理加上的那一项；IPv6 按 /64 计）：Cloudflare 上是 `cf-connecting-ip`（wrangler 配置），自部署在反向代理后面设为代理写入的头（如 `x-real-ip`）。没有配置时不按地址计数：匿名请求与没有用户的 client 只受 App 的总量约束，认证失败不计数。
  - `ROOTSTOCK_RATE_LIMITS`（JSON，`{ "<桶名>": { "rate": n, "burst": n } }`）覆盖默认值；无效时每个请求都以 `E_INTERNAL` 报错，便于发现。
  - **按 App 的限额**：租户管理员可为单个 App 设置 `app`、`anonymous`、`caller`、`anonymousCaller` 四个桶（`PUT /v1/apps/{appId}/rate-limits`，`AppRateLimitSettings`，整体替换；`GET` 返回 `AppRateLimits { limits, overrides, ceiling }`；`DELETE` 回到平台值），API 里每个桶写作 `{ ratePerSecond, burst }`，每项不得高于上限（否则 `E_REQUEST_INVALID`，`detail` 带 `name`、`limit`、`ceiling`）。上限：运营方为该 App 设的（operator API `PUT|DELETE /v1/tenants/{t}/apps/{a}/rate-limit-ceiling`），否则 `ROOTSTOCK_RATE_LIMITS` 的 `ceiling` 键（与该变量其余部分同样的 `{ rate, burst }` 格式，只含这四个桶），否则平台的限额本身（即默认只能调低）。上限之后被调低时，已设的值在使用时按上限截取。设置存在 `RegistryObject` 的 `apps.rate_limits`，随活动指针（缓存约 1 s）到达网关与 `env.RS.app`；限额改变时 isolate 内的租约按新值重新开始，所以调低立即生效。审计动作 `rate-limits.put|delete`（租户）与 `rate-limits.ceiling.put|delete`（actor `operator`）。host 客户端 `admin.getRateLimits/putRateLimits/deleteRateLimits`，operator 客户端 `putRateLimitCeiling/deleteRateLimitCeiling`。
- App 看到的请求：URL = 网关源 + App 自己的路径（去掉 `/<tenant>/<appId>`）+ 查询串，以给 `pathname` 赋值的方式构造（`//host/x` 之类的路径不能改变 host），最终路径落在 `EVENTS_PATH` 下时 404，把连续的 `/` 合并、`%2F`/`%5F`（不分大小写）解码后落在其下的也 404（App 自己的路由可能做同样的归一化）；去掉 `Authorization`、`Cookie` 与全部入站 `Rootstock-*` 头，加上 `Rootstock-Principal` 与 `Rootstock-Request-Id`。所有 App 共享网关的源，所以 App 的响应不能作用于这个源：删除 `Set-Cookie`（否则一个 App 的 Cookie 会发给所有 App），加 `X-Content-Type-Options: nosniff`，并追加 `Content-Security-Policy: sandbox`（App 返回的文档在不透明源中运行；App 自己的 CSP 只能再收紧）。网关源不应承载任何可信页面。
- CORS：网关源上的 App 路径（`/<tenant>/<appId>/…`）对任何源开放、不带凭据。带 `Access-Control-Request-Method` 的 `OPTIONS` 由网关在认证、限流与日志之前直接答复 204（`Access-Control-Allow-Origin: *`，`Allow-Methods` 为 `GET, HEAD, POST, PUT, PATCH, DELETE`，`Allow-Headers` 回显请求所列的头，因为 `*` 不覆盖 `Authorization`；`Max-Age` 600），与 App 是否存在无关；其余答复（含平台错误）一律设置 `Access-Control-Allow-Origin: *` 与 `Access-Control-Expose-Headers: *`、删除 `Access-Control-Allow-Credentials`，覆盖 App 自己的 CORS 头。这些路径只认 Bearer 令牌、从不认 Cookie，所以跨源读取不给页面任何它本来没有的东西。`/`、`/.well-known/jwks.json` 与 `/v1`（管理与运营接口）不发 CORS 头。App 独立源上由 App 自己决定：preflight（带 `Access-Control-Request-Method`、无 `Authorization` 的 `OPTIONS`）不经认证，以 `anonymous`（空 scopes）交给 App，不需要 public 授权，也不计认证失败；网关不加任何 CORS 头。App 对 preflight 只能回头部，它宣告的请求随后照常认证。
- **App 独立源**（可选，`ROOTSTOCK_APP_ORIGIN` = `https://{key}.<domain>`，`src/gateway/origins.ts`，guide/app-origins.md）：key 是单个 DNS 标签，共 26 个 base32 字符：前 8 个取自 SHA-256(租户 id)，后 18 个取自 SHA-256(租户 id + App id)（protocol 的 `appOriginKey`）。不用 `<app>.<tenant>.<domain>`，原因有三：App id 含 "."；长度最多 128，超过单个标签的 63；两级通配要为每个租户签证书。用单标签时，一张 `*.<domain>` 证书即可覆盖全部，与 Graft 的 runtime 源命名同法。key 是哈希，所以网关反查：先从全部租户（已登记的 issuer 与 `ROOTSTOCK_ADMIN_KEYS`）算出租户部分，再从该租户的 App 列表算出 App 部分；两张表都缓存在 isolate 内，查不到时最多每 2 s 重新加载一次（新租户、新 App 几秒内即可从独立源访问），无需额外的写路径或回填。Host 命中模板：key 对应的 App 获得全部路径（`/v1`、jwks 也归 App，平台接口不在独立源上提供）；该域下其他名字以及查不到的 key 都返回 `E_NOT_FOUND`。认证、限流、日志与路径访问完全相同。响应只放宽两点：不加 `CSP: sandbox`；`Set-Cookie` 与入站 `Cookie` 只保留 `__Host-` 前缀的条目（这类 Cookie 浏览器只接受 Secure、Path=/ 且无 Domain 的形式，不能写到父域，也就无法被兄弟 App 通过 cookie tossing 影响）。`nosniff` 照旧。路径访问保持 sandbox 并去掉 Cookie。令牌仍只走 Bearer（aud 绑定 App），平台层不使用 Cookie，因此没有 CSRF 面；`ROOTSTOCK_URL` 仍是 issuer。

### 8.2 控制面

- `RegistryObject`：每租户一个 SQLite DO，存包（按 digest 去重，文件按 1 MB 分块存行）、App、部署与活动指针。指针切换是 DO 内的本地事务，即部署状态机依赖的 CAS。DO 的方法用 `{ ok, value | error }` 返回可预期的失败（RPC 不保留错误码）。
- 上传 `PUT /v1/apps/{appId}/packages/{digest}`：≤ 10 MB、≤ 1000 个文件、解压后 ≤ 50 MB；ZIP（stored/deflate，无 ZIP64、无加密，逐项校验 CRC）；按 §4 重算 digest；`validateManifest`；清单 `id` 须为该 App；入口模块须存在；`__rootstock/` 前缀保留给平台；JSON 文件须可解析（`source/` 下的除外）；有 `source/` 文件且清单有 `provenance.source.digest` 时二者须相符；迁移目录不得有重号。已存在的 digest 直接 200。内存：内存里只有 ZIP 本身和正在解压的一个文件，文件解压后即按 1 MB 分块、每批约 4 MB 暂存到 `RegistryObject`（`package_uploads` 与以上传 id 为 digest 的 `package_files` 行），全部校验通过后在一个事务里提交为该 digest，失败则丢弃，一小时未提交的暂存也被清掉。上传属于大操作（`src/largeops.ts`）：每个 isolate 同时至多 `ROOTSTOCK_LARGE_OPS` 个（默认 2，与 R2 上长度未知的 blob 流共用），其余排队，30 s 轮不到即 `E_RATE_LIMITED`（`Retry-After: 5`）。
- 部署 `POST /deployments { digest, expectedActive?, canary?, grant?, requireGrant? }`：`infra.preflight`（清单的资源部分无效或超限 → `E_MANIFEST_INVALID`，必需 secret 未设置 → `E_SECRET_MISSING`；回滚与草稿 promote 同样经过，且在 dryRun 之前）→ `begin`（同一 App 有进行中的部署或金丝雀、或 `expectedActive` 不符 → `E_CONFLICT`；卡住超过 15 分钟的不再阻塞，在此时记为 `failed`（`E_INTERNAL`，“did not finish and was abandoned”），金丝雀一直阻塞到结束）→ 各 SQL 绑定的待执行迁移（infra，逐个绑定，每个绑定一个事务；之后状态 `checking`，记下 `migrated_at`）→ 冒烟检查（见下）→ `activate` 以 begin 时看到的指针做 CAS → `infra.activate`（幂等，失败时重试共 3 次；仍失败则答复 `E_INTERNAL`，部署已经活动，再部署一次即可补上调度与队列）；或者开始金丝雀（见下）。迁移、检查或 CAS 失败时部署记为 `failed`，指针不动。有多个 SQL 绑定时，迁移中途失败会留下前面已经迁移的绑定，旧部署照旧在新 schema 上运行：迁移须与旧代码兼容，否则用恢复回到该部署之前（§10.10）。`schemaVersion` = 各 SQL 绑定迁移最大序号中的最大者。
- **随部署决定授权**（`grant`、`requireGrant`）：Grant 在 auth 的 `AuthObject`，指针在 `RegistryObject`，两个 DO 之间没有事务，所以按“先授权、再切换”排序并在切换失败时撤回。`preflight` 之后、`begin` 之前：`grant` 按 `PUT /grant` 校验（`E_REQUEST_INVALID`），`ifMatch` 不是当前 revision 时 `E_CONFLICT`（缺省或 0 表示还没有 Grant）；`requireGrant` 时用 `authRequests` 把包的清单与将有的 Grant（给了 `grant` 就是它，否则当前的）比较，有缺即 `E_SCOPE_NOT_GRANTED`（`detail.missing`），不迁移、不留部署记录。冒烟检查之后、切换（或开始金丝雀）之前再来一次：`requireGrant` 再比较一次（期间 Grant 可能被改），失败则部署 `failed`；`grant` 以 `ifMatch` 写入，然后等待 `ROOTSTOCK_AUTH_CACHE_MS`（`DeployGrants.propagationMs`：其他 isolate 读到新 Grant 的最长时间），再切换，所以新部署接到的第一个请求起就有新 Grant（等待期间仍是活动部署的旧版本已经带着新 Grant 运行：它的权限随之放宽，但这正是管理员批准的 Grant）。切换的 CAS 失败（或金丝雀不能开始）时，把 Grant 写回原样（没有原 Grant 则删除），前提是期间没人再改过（尽力而为，失败只记日志）。成功时答复带 `grantRevision`（不存储），审计 `deployment.create` 的 `detail` 也记下它。control 经 `ControlDeps.grants`（auth 的 `DeployGrants`）读写 Grant。
- 包的授权申请 `GET /v1/apps/{appId}/packages/{digest}/auth-requests`（auth，经 `AuthDeps.packageManifest` 向 control 取已上传包的清单；包须属于该 App 或其草稿，否则 `E_NOT_FOUND`）：与当前 Grant 比较的 `AuthRequests`，App 从未部署过也可以。host 客户端 `getPackageAuthRequests(appId, digest)`。
- **冒烟检查**：迁移之后、切换之前，control 经 `ControlDeps.check`（`compose` 里接到 runtime）加载新部署（同一个 loader 名，检查通过后第一个请求不再冷加载），以 `appPrincipal` 投递平台事件 `health`（`HealthEvent { deployment, version }`；包装模块调用 App 的 `health()`，没有时以 `POST /__rootstock/events/health` 交给 `fetch`），墙钟 10 s（含加载）。2xx → `passed`，404 → `none`（没有健康检查，加载成功即通过），其他状态、抛出（含模块顶层的异常）、超时 → `failed`：部署 `failed`，错误 `E_DEPLOY_CHECK_FAILED`（422，`detail` 带 `deployment`、`status`、`cause`）。结果存为 `Deployment.check { result, status, wallMs, error? }`，并作为 `event` 类型 `health` 的条目写入 App 日志（App 在其中的 console 输出照常记录）。迁移已经执行，因此与切换窗口一样要求迁移对活动代码兼容（expand/contract）；`schemaHighWater` 把已迁移的部署（`migrated_at`）与激活过的一并计入，回滚的 schema 守卫因此也覆盖检查失败的部署。回滚不做检查（目标曾经活动过，紧急回滚不应被卡住）；草稿 promote 做检查。
- **金丝雀**：`canary { percent, requests?, maxErrorRate?, durationMinutes? }`（1–99；默认 100 次、0.05、30 分钟，至多 1440 分钟；越界 `E_REQUEST_INVALID`），需要已有活动部署（否则 `E_CONFLICT`）。检查通过后部署进入 `canary`：指针不变、不调用 `infra.activate`（调度与队列仍属活动部署），状态存在部署行的 `canary` 列（`CanaryState`：设置、`startedAt`、`deadline`、`served`、`failed`、结束后的 `outcome`、`endedAt`）。`RegistryObject.active` 一并返回金丝雀；网关与 `env.RS.app` 以 `control.active(t, a, { split: true })` 按比例（isolate 内 `Math.random`）选择，选中金丝雀时 `ActiveApp.canary` 为真，响应之后经 `waitUntil` 调 `control.canaryOutcome`（5xx 或抛出即失败；认证失败、限流在调用 App 之前，不计）。平台事件与 auth 仍按活动部署。`RegistryObject.canaryOutcome` 在事务中计数：失败数超过 `maxErrorRate × requests`（已不可能达标）即失败，满 `requests` 次即提升；到期由 DO alarm（`thenSchedule` 把 alarm 设在最早的期限）按已有数据决定，错误率不超过阈值（含零流量）即提升。提升 = 与 `activate` 相同的指针切换（旧的 `superseded`、清空熔断记录），之后 `infra.activate`（alarm 中由 DO 自己以 `createInfra(env)` 调用；租户 id 在开始金丝雀时存入 `meta` 表）；失败或中止 = `failed` + `E_CANARY_FAILED`，指针不动。`POST /v1/apps/{appId}/canary { action: "promote" | "abort" }` 手动结束（没有金丝雀 → `E_CONFLICT`），返回 `Deployment`；卸载中止金丝雀。平台自己做出的结束写入审计（`canary.end`，actor `platform`，`detail` 为部署 id、`outcome`、计数）。指针缓存 1 s，所以结束后其他 isolate 至多再把约 1 s 的请求分给它（不再计数）。
- **部署组**（`POST /v1/deployment-groups { items: [{ appId, digest, expectedActive? }] }`，1–32 个 App，各一次；`GET /v1/deployment-groups[/{id}]`；`DeploymentGroup { id, status: running|active|failed, items, error?, rollbackOf? }`，存于 `RegistryObject` 的 `deployment_groups` 表，组内部署带 `group`）：同一租户的指针都在一个 DO 里，所以可以在一个事务里切换多个 App。先对每个 App 做 `preflight`（找不到包、清单或 secret 的问题都带 `detail.appId`）；`beginGroup` 在一个事务里对每个 App 做与 `begin` 相同的检查，任何一个不过（进行中的部署或金丝雀、`expectedActive` 不符）就一个都不开始（`E_CONFLICT`，`detail.appId`）；然后逐个 App 迁移（记书签）与冒烟检查；`activateGroup` 在一个事务里对每个 App 做 CAS 并切换全部指针，任何一个不符就一个都不切。任何一步失败（`failGroup`）把组内所有还在进行的部署记为 `failed`（出错的 App 记它自己的错误，其他的记“同组另一个 App 失败”），组为 `failed`，`error.appId` 指出是哪个；已执行的迁移不回滚（与单个 App 相同的 expand/contract 要求）。切换之后逐个 `infra.activate`，失败的报告第一个。组不支持金丝雀。每项可以带 `grant` 与 `requireGrant`，语义同单个部署：`beginGroup` 之前逐项 `grantCheck`（`ifMatch`、`requireGrant`，出错带 `detail.appId`，一个都不开始）；冒烟检查之后、`activateGroup` 之前逐项写入 Grant 或再检查一次，全部写完只等一次 `ROOTSTOCK_AUTH_CACHE_MS`，再切换；其中任何一项失败或切换失败，已写入的 Grant 全部撤回，整组 `failed`。写入的 revision 记在答复各项的 `grantRevision`。运行中的组的 worker 消失时，它的部署按 15 分钟规则作废，读出时组即为 `failed`。`POST /v1/deployment-groups/{id}/rollback { allowSchemaMismatch? }`：组须为 `active`，每个 App 的活动部署须仍是组里的那个、且组之前有活动部署，schema 守卫同单个回滚；以这些之前的包组成一个新组（`rollbackOf`，不迁移、不检查）一起切换。审计 `deployment-group.create|rollback`。host 客户端 `deployGroup`、`getDeploymentGroup`、`listDeploymentGroups`、`rollbackDeploymentGroup`。
- 回滚 `POST /rollback { to, allowSchemaMismatch? }`：目标须曾经活动过；数据库的版本取任何激活过或已迁移的部署的最大 `schemaVersion`（迁移只前进），目标更低时 `E_SCHEMA_MISMATCH`，除非显式允许。回滚产生一条新部署（同一 digest），不执行迁移。
- 恢复 `POST /v1/apps/{appId}/restore { before, expectedActive? }`：把 SQL 库与 KV 恢复到部署 `before` 开始之前，并把当时活动的部署的包重新部署，产生一条带 `restoredBefore` 的新部署（与回滚一样不做冒烟检查；§10.10）。
- promote `POST /v1/apps/{draftId}/promote`：草稿当前活动部署的 digest 部署到正式 App：先对正式库 dry-run 全部待执行迁移，再正式部署。包清单 `id` 为草稿 id 时也接受（仅 promote）。
- 下载 `GET /v1/apps/{appId}/packages/{digest|active}`：存储的包重新打成 ZIP（按路径排序，时间戳为上传时间），`Rootstock-Package-Digest` 头给出 digest；`active` 为活动部署的包（无活动部署 `E_NO_DEPLOYMENT`）；不属于该 App（及其草稿）的包与不存在同样 `E_NOT_FOUND`。host 客户端 `getPackage(appId, digest | "active")`。`GET /v1/apps/{appId}/packages/{digest|active}/source` 只给 `source/` 下的文件（§4），打成路径相对于 `source/` 的 ZIP（`application/zip`），另有 `Rootstock-Source-Digest` 头（`sourceDigest()`）；包里没有源码为 `E_NOT_FOUND`。host 客户端 `getPackageSource(appId, digest | "active")` 返回 `{ digest, sourceDigest, zip }`。
- `DELETE /v1/apps/{appId}`：清空活动指针、`infra.uninstall`，并按保留期安排数据清除（§10.9）；历史与包保留。`GET/DELETE /v1/apps/{appId}/data`（数据状态、立即清除）与 `POST /v1/users/{userId}/purge`（用户清除）也在控制面，见 §10.9。`GET /deployments` 返回 `{ items, active }`（新的在前）。`GET /describe` 返回 `AppDescription`；包可带 `api/openapi.json` 或 `api/README.md` 作为 `api`，清单的 `provenance` 原样给出（§4）。
- `control.active` 在 isolate 内缓存指针 1 s（即切换窗口；本 isolate 部署后立即失效），包内容按 digest 永久缓存（≤ 64 个）。指针一并带回 App 的暂停状态（§8.4），所以熔断不在热路径上增加任何调用。
- 熔断的管理 API：`GET /v1/apps/{appId}/suspension` → `AppSuspension { appId, suspended, strikes }`（窗口内的 strike，旧的在前，各带调用方 `caller`；`suspended` 带 `level`、`retryAt` 与 `probes { passed, running, needed }`，§8.4）；`DELETE` 恢复并清空记录（204，幂等）。operator API：`POST /v1/tenants/{t}/apps/{a}/strikes { kind, deployment?, requestId?, cause? }`（缺省 deployment 为当前活动部署；不是活动部署 → `E_CONFLICT`），返回 `AppSuspension`。

### 8.3 运行时

- 加载：`LOADER.get("<tenant>/<appId>/<deploymentId>/<envRevision>", …)`，冷加载时才调用 `infra.appEnv`。模块 = 包内 `.js/.mjs`（文本）、`.json`（`{ json }`）、`.wasm`（`{ wasm }`），加上平台的 `__rootstock/main.js`（包装模块，为 mainModule）与 `__rootstock/bindings.js`（infra 的 `BINDINGS_SHIM_SOURCE`，导出 `wrapEnv`）。App 看到的 env 中不含 `__rootstock_` 开头的平台内部键。兼容标志：总有 `nodejs_als`（包装模块的子请求计数用，§1）；`compat: ["nodejs"]` 另加 `nodejs_compat`。`globalOutbound` = `EgressEntrypoint`（props 固定 tenant、app）。`limits`：`subRequests` 取清单的 `limits.subrequests`，缺省 1000，同一个值也交给包装模块计数；`cpuMs` 照传但不生效。
- 调用：网关（或 `env.RS.app`、事件）调用包装模块导出的 `RootstockEntry.handle(request, rs)`，`rs` = `ctx.exports.PlatformEntrypoint({ props: { tenantId, appId, deployment, principal, exp } })`。包装模块：`env = wrapEnv(原始 env)`（每个 isolate 一次）加上 `env.RS`（同步字段 `tenantId/appId/deployment/resources`，`app()/host()/asUser()` 委托给 `rs`）；`ctx` 带 `principal` 与 `waitUntil`；`handle()` 只服务请求，路径在事件前缀下一律 404；平台事件走单独的 RPC 方法 `RootstockEntry.event(type, body, principal, rs)`，只有事件入口调用它：App 导出了 `scheduled`/`queue` 时调用它们，否则以 `POST /__rootstock/events/<type>` 交给 `fetch`；`purge-user` 只交给导出的 `purgeUser`，没有时 404（兜底的 `fetch` 可能对任何路径答 2xx，不能当作已清除）。因此任何请求（无论路径如何编码）都到不了 `scheduled()`/`queue()`；未捕获的异常 → 500 `E_INTERNAL`，`detail.cause` 为异常消息（供自我修正）；带 `toResponse()` 的错误（SDK 的 `RootstockError`）按其响应返回。
- `env.RS` stub 在该请求的墙钟上限（请求 30 s、事件 10 min）后拒绝调用（`E_CONTEXT_EXPIRED`，503，`detail.expiredAt`），留到请求之外（`waitUntil`、全局变量）不能延长调用方的委托。墙钟只算到响应头，所以流式响应可以继续，但其中不能再调用其他 App 或 Host；绑定（SQL、KV、Blob、队列）不经过这个 stub，照常可用。
- `PlatformEntrypoint.appFetch`：目标的活动部署 → `auth.delegate`（默认传播用户委托、`{ as: "app" }`、`asUser`）→ 同一 `runtime.invoke`，请求 id 沿用；URL 的构造与事件路径检查同网关；转发时去掉 `Authorization`、`Cookie`、`Rootstock-*`。`hostFetch`：`auth.hostToken` → `Authorization: Bearer` 发往租户的 `hostUrl` + 路径；不跟随重定向（否则令牌会被带到重定向指向的地方），3xx 原样交给 App。`audit`：§8.7 的 App 条目；结果以 `{ status, body }` 或 null 返回（RPC 不保留 `RootstockError` 的类），包装模块据此抛出带 `code`、`status`、`detail` 与 `toResponse()` 的错误，未捕获时就是它的错误响应。
- 事件：`EventsEntrypoint.deliver(tenantId, appId, event)`（infra 的调度器经 `ctx.exports` 调用）以 `auth.appPrincipal` 调用包装模块的 `event()`，墙钟 10 分钟，返回 `PlatformEventOutcome`（非 2xx 时 `error` 取错误体的 message 与 `detail.cause`）；App 没有运行（暂停、无活动部署）时 `status: 0` 并带 `code`（`E_APP_SUSPENDED`、`E_NO_DEPLOYMENT`）。`health` 不经事件入口：control 的冒烟检查直接对尚未活动的部署调用 `runtime.deliver`，墙钟 10 s（`HEALTH_WALL_MS`，含加载）。queue：未显式处理的消息在 handler 成功时 ack；单条 `ack()/retry()` 优先于 `ackAll()/retryAll()`；handler 抛出时返回 500，只有显式 ack 的列在 `ack` 中。

### 8.4 限额与 egress

- 墙钟：请求 30 s（到响应头为止），事件 10 min（调度方等 10.5 min，运行时的超时总是先到；CF 上 alarm 处理函数最多 15 min），超时 `E_LIMIT_EXCEEDED`。平台自身的限额错误（子请求数、CPU、内存、并发；按两端的错误消息识别）无论是 App 未捕获地抛出、还是 isolate 被终止，都变为 503 `E_LIMIT_EXCEEDED`（`detail.cause` 为原消息）。CPU：Worker Loader 的 `cpuMs` 在 workerd 与 CF 上都不强制；workerd 上一个死循环会占住它所在的线程，自部署由进程级看门狗重启并归因（§5）。
- **熔断**（`src/control/breaker.ts`，记录在 `RegistryObject`）：运行时每次调用 App 遇到墙钟超时（`timeout`）或平台限额错误（`limit`：isolate 被终止，或 App 代码看到的限额错误——包装模块的 `E_LIMIT_EXCEEDED` 响应带内部头 `Rootstock-Limit-Exceeded`，运行时去掉它）时，调用 `control.strike`，对当时的活动部署记一次，请求还记下调用方 `caller`（`user:<id>`、`app:<id>`、`host`、`anonymous`；事件不带）；看门狗归因的重启（`restart`）经 operator API 记入。计数时同一调用方在窗口内至多算 `perCaller`（默认 3）次，不带调用方的各算一次。默认 5 分钟内 `timeout`+`limit` 达 10 次，或 1 小时内 `restart` 达 2 次，即在同一事务中写入暂停（`level` 1）：此后 `runtime` 在加载前拒绝该 App 的请求、App→App 调用与事件（503 `E_APP_SUSPENDED`，`detail` 带 `suspendedAt`、`reason`、`level`、`retryAt`），事件投递返回 `status: 0` 与 `code: "E_APP_SUSPENDED"`（队列消息不计尝试次数，每 15 s 再试，恢复后照常投递；调度的这次运行记为跳过）。
  - **半开自动恢复**：暂停持续该级别的冷却（默认 5、15、60 分钟，之后一直 60 分钟），到 `retryAt` 后进入半开：接下来的调用（请求或事件）作为试探运行，至多 `probes`（默认 3）个；运行时在加载前向 `RegistryObject.probe` 申请名额，名额带租约（墙钟 + 30 s，未报告的试探到期即让出）。试探里出现 strike（或试探进行中有归因的重启）即在同一事务里重新暂停，`level` 加一、`reason.probe: true`；`probes` 个试探都没有 strike 则恢复并清空记录（`level` 归零）。拿不到名额的调用照旧 `E_APP_SUSPENDED`。`retryAt` 由 `suspendedAt` 与当前策略算出，所以改策略对已有的暂停也生效；`cooldownSeconds: []` 或 `probes: 0` 关闭自动恢复。
  - **不计的情况**：只有 App 自己造成的超时与限额才计。加载 worker（冷启动、模块求值、准备 env）不在墙钟内：本 isolate 第一次用某个加载名时先调 `ready()`，单独限时，超时也不计。包装模块记录调用当前正在等的平台调用（KV、blob、队列绑定与 `env.RS` 的 App→App、Host 调用；SQL 是 App 自己写的查询，不算），墙钟将尽（差 250 ms）而仍在等时，由它自己以 `E_LIMIT_EXCEEDED` 答复并带内部头 `Rootstock-Platform-Wait`，运行时不计 strike；这些调用以限额错误失败时也不带 `Rootstock-Limit-Exceeded`。App→App 的被调方只得到调用方剩余的墙钟（减 1 s），所以慢的是被调方时由它先超时并记 strike（`caller` 为调用方 App），调用方拿到它的 503；被缩短到 10 s 以下的墙钟超时不计（那是调用方的时间）。
  - 新部署、回滚（`activate`）与卸载清空记录，`DELETE /v1/apps/{id}/suspension` 手动恢复。暂停、试探失败后的再次暂停与自动恢复都记入审计（`app.suspend`、`app.resume`，actor `platform`；手动恢复与 operator strike 由网关记为 `app.resume`、`app.strike`），写一条 App 日志的 `alert` 条目（`resource: "breaker"`，暂停时带 `suspension`），打一行 `{"rootstock":"alert",…}`，并经租户的 webhook 发送 `BreakerAlertEvent`（`app.suspended`、`app.resumed`，§8.6）。暂停随活动指针传播：触发的 isolate 立即生效，其他 isolate 在指针 TTL（约 1 s）内生效。针对旧部署的 strike 忽略。记录失败（DO 出错）不改变调用方得到的响应。`ROOTSTOCK_BREAKER`（JSON：`strikes`、`windowSeconds`、`perCaller`、`restarts`、`restartWindowSeconds`、`cooldownSeconds`（列表）、`probes`，0 关闭该组；无效值记日志并用默认值）覆盖策略；`rootstock serve` 从同名环境变量传入。
- egress：`isBlockedHost` 拒绝非 http(s)、`localhost`/`.localhost`/`.local`/`.internal`/`.home.arpa`、私网/回环/链路本地/CGNAT/组播等 IPv4 字面量与 `::`、`::1`、`fc00::/7`、`fe80::/10`、`ff00::/8`，以及内嵌 IPv4 的 IPv6（IPv4 映射、IPv4 兼容、NAT64 `64:ff9b::/96`、6to4 `2002::/16`）按内嵌地址判断；其余要求 Grant 的 `app` 有 `{ resource: "net:<origin>", access: ["fetch"] }`（isolate 内缓存 5 s）。重定向由 egress 入口自己逐跳跟随（最多 5 跳），每一跳重新检查；`redirect: "manual"` 原样返回 3xx；带请求体的 307/308 交还给 App；跨源时去掉 `Authorization`。解析到私网的域名由下层网络拦截：workerd 上 `PUBLIC_NET` 是只允许公网地址的 network 服务；CF 本身不路由到私网（wrangler 配置 `ROOTSTOCK_EGRESS: "direct"`，允许直接用平台的 fetch），且平台带 `global_fetch_strictly_public`，所以发往本账户 zone 的主机名也经过该 zone 的路由、Access 与 WAF，不会直达源站。两者都没有时 egress 一律拒绝。
- workerd 配置：`@graftweb/rootstock-server/workerd` 的 `workerdConfig(opts)` 生成单进程的 capnp 文本，`workerdTopology({ ...opts, workers, runDir })` 生成拆分后每个进程的配置（§5），`workerdDirectories(opts)` 是启动前须存在的目录；传 `configDir` 时 embed 用相对路径（capnp 的 embed 只认相对配置文件的路径，否则需 `--import-path=/`）。平台 Worker 的单文件 bundle 是 `@graftweb/rootstock-server/worker.js`。

### 8.5 Worker SDK

`defineWorker<Env>({ fetch, scheduled, queue, health, purgeUser })`（`health(event, env, ctx)` 返回空或 `Response`，抛出的 `RootstockError` 变为其错误响应，即检查失败）：handler 的 `ctx` 为 `{ principal, waitUntil }`，`env` 为 `Env & { RS }`；ctx 上没有 principal 时（测试环境）从请求头读取；handler 抛出的 `RootstockError` 变为其 JSON 错误响应。`requireScope(ctx | principal, ...scopes)`（`"*"` 视为全部；缺少时 `detail.missing` 为本地名，`detail.permissions` 为 `app:<principal.target>:<scope>` 全名。缺少的 scope 在 principal 的 `denied` 中有原因时，按与网关相同的顺序取第一个出现的原因，不在 `denied` 中的缺失 scope 算作 `principal`（网关没有去掉它，就是目标不向这类调用方提供它），错误码与 `detail` 同 §7 授权错误，`permissions` 只列该原因的 scope）、`requireUser`、`hasScope`、`principalOf(request)`。

### 8.6 观测（`src/observe`）

- 日志条目（`LogEntry`，`@graftweb/rootstock-protocol`）五类：`request`（网关和 `env.RS.app` 的每个请求：方法、App 自己的路径（不含查询串，查询串里常有令牌）、状态、到响应头为止的墙钟、平台错误码 `code`、主体类型 `principal`，App→App 时 `callerApp` 为调用方）、`event`（每次 cron/队列投递与部署的冒烟检查 `health`：事件类型、状态，未答复为 0，抛出或失败时 `error`）、`console`、`exception`、`alert`（平台告警：队列积压达到 `backlogAlert`，`resource`、`backlog`、`threshold`、`message`；熔断暂停或恢复了 App，`resource: "breaker"`、`message`，暂停时带 `suspension`）。都带 `occurredAt`、`deployment`、`requestId`（与 `Rootstock-Request-Id` 相同；事件为投递时生成的 id）。认证失败、限流等平台答复也记入（App 存在时）；不存在的 App 不建日志。
- console：包装模块在 isolate 加载时接管 `console.debug/info/log/warn/error/trace`，参数按字符串、`Error.stack`、JSON 依次格式化，单条 ≤ 4096 字符；清单 `secrets` 中长度 ≥ 6 的值替换为 `***`（尽力而为：拆开或编码过的值不在此列）。未捕获的异常记为 `exception`（含队列 handler 抛出的）。isolate 内同时只有一个请求在途时条目带该请求的 `requestId`。每次请求/事件结束、返回响应之前，包装模块用 `rs.log(entries)`（`PlatformEntrypoint.log`）一次送出本次积累的条目，至多 99 条，超出部分记一条"已丢弃 N 行"；响应之后（流式响应体、`waitUntil`）打印的随下一次请求送出。`PlatformEntrypoint.log` 以 props 中的租户、App、部署归属，只接受 `console`/`exception` 且重新校验级别、长度与时间，所以 App 只能写自己的日志。
- 存储：`LogObject`（绑定 `LOGS`）每 (租户, App) 一个 SQLite DO（名 `logs:<tenant>:<app>`），环形缓冲：保留最近 5000 条且 ≤ 7 天，每次追加时修剪。写入在 isolate 内按 App 合批：某 App 的第一条条目安排 250 ms 后的一次写（挂在该请求的 `waitUntil` 上），其间到来的条目一起写入；每 App 积压 ≤ 1000 条。日志是尽力而为：isolate 被回收时未写入的条目丢失。CF 上新增 DO 类需要迁移标签（wrangler 的 `v2`）。
- 同时，每条条目以一行 JSON 打到平台的 console：`{"rootstock":"log","tenantId","appId",...条目}`。workerd 打到 stdout，CF 上进入 Workers Logs（`observability`），所以运维可以直接收集，不必轮询 API。
- `GET /v1/apps/{appId}/logs`：返回 `LogPage { items, cursor }`，`items` 从旧到新。无参数时为最新的 `limit`（默认 100，≤ 1000）条；`after=<id>` 返回其后的条目（跟随日志：每次以上次的 `cursor` 为 `after`）；`before=<id>` 向前翻页；`type`、`requestId` 过滤。`cursor` 是最后一条的 id，没有条目时为当前最新 id，因此空页也能接着跟随。参数非法 `E_REQUEST_INVALID`。host 客户端：`admin.listLogs(appId, { limit, after, before, type, requestId })`。
- 测试：`test/observe.workerd.test.ts`（真实 workerd：请求、console 与脱敏、异常、平台错误答复、响应后的输出、单次上限、App→App、事件、分页与过滤、stdout 的 JSON 行）。
- **计量**（`meter.ts`）：按 App 计数 `METRICS`（`@graftweb/rootstock-protocol`）：`requests`（网关与 App→App 的每个请求，含平台自己的答复）、`clientErrors`（4xx）、`errors`（5xx）、`wallMs`（到响应头的墙钟之和）、`events`/`eventErrors`/`eventWallMs`（平台事件，非 2xx 为错误；部署的冒烟检查 `health` 是平台自己的，不计）、`sqlCalls`/`kvCalls`/`blobCalls`/`queueCalls`（绑定入口的每次调用，经 `Binding.allow()`，被拒的也算；共享资源算在调用的 App 上）、`egressRequests`（egress 入口放行的每一跳）与 `egressBytes`（请求体与响应体的字节，边读边数，App 读多少算多少）。请求与事件由其日志条目在 isolate 内计数，绑定与 egress 用 `observe.count()`，与日志条目进同一批（250 ms），所以计量不增加热路径上的调用。批的计数写入 App 的 `LogObject`（不新增 DO 类）：5 分钟桶 `usage_5m` 保留 35 天，日桶 `usage_1d` 保留 400 天，按批的时间归桶（误差至多一批）。isolate 被回收时未写入的批丢失（与日志相同），所以计量是近似的运营数据，不是计费级账本。清除 App 数据（`LogObject.clear`）时一并删除。
- CF：绑定了 `METRICS`（Analytics Engine，wrangler 的 `analytics_engine_datasets`，数据集 `rootstock_usage`）时，每批的计数同时写一个数据点：`indexes` 为 `<tenant>/<app>`，`blobs` 为租户与 App，`doubles` 按 `METRICS` 的顺序。与 API 用的是同一组计数，口径一致；workerd 上没有这个绑定，API 读 DO 中的计数。
- `GET /v1/apps/{appId}/metrics?from&to&step`：`MetricsSeries { points, totals }`，`step` 为 5 分钟的倍数（`5m`、`1h`、`1d`，缺省 `1h`），整天的步长读日桶；缺省最近一天；没有活动的步不返回；至多 2000 步。host 客户端 `admin.getMetrics()`，CLI `rootstock metrics`。
- **用量告警**（`webhook.ts`）：`PUT /v1/metrics/alerts { url, rules, rotateSecret? }`（租户级，存于 `RegistryObject` 的 `usage_alerts` 表；签名密钥由平台生成，用 KEK 封存，只在创建或轮换时的答复里出现一次），`GET`、`DELETE`。URL 须 https 且不是私网地址（http 只允许 localhost）。规则 `{ id, appId?, metric, window: "1h"|"1d", threshold }`（≤ 50 条；无 `appId` 即每个 App 各自计）。每次写入计数后，`LogObject` 对涉及的指标检查本 UTC 小时/日窗口的累计值，达到阈值时每个 (规则, 窗口) 只记一次，加入投递表并由 alarm 投递：`POST` `UsageAlertEvent`，头 `Rootstock-Webhook-Id`、`Rootstock-Signature: t=<秒>,v1=<hex HMAC-SHA256("<t>.<body>")>`；2xx 即确认，否则 30 s 起倍增（上限 1 h）重试，共 12 次约一天，之后放弃并打一行错误日志。规则在 `LogObject` 内缓存 30 s，所以新规则至多 30 s 后生效。熔断的 `BreakerAlertEvent`（`app.suspended`、`app.resumed`，带部署 id，暂停时带 `suspension`）走同一张投递表与重试，不看规则：租户配了 webhook 就发。Host 用 `verifyWebhook(secret, request)`（`@graftweb/rootstock-host`，±300 s，返回 `WebhookEvent`）校验，并按 id 去重。审计动作 `alerts.put|delete`。
- 测试：`test/meter.test.ts`（计数、步长、字节计数、URL 与规则校验、签名向量）、`test/metering.workerd.test.ts`（真实 workerd：请求、错误、墙钟与各类绑定调用的计数，5 分钟与日步长，告警密钥只出现一次，越过阈值时一次签名的 webhook、500 后以同一 id 重试、同一窗口不再重复，删除）。egress 计数只在单元测试里验证（本地 workerd 的 egress 只通公网）。

### 8.7 审计（`src/audit.ts`）

- 网关在每个管理请求成功（状态 < 400）之后统一记录，模块本身不做任何事，新增的端点也自动进入审计。按方法与路径命名动作（`auditRoute()`）：`package.upload`、`deployment.create|rollback|promote|restore`、`app.uninstall`、`grant.put|delete`、`resources.put`、`secret.put|delete`、`queue.replay|purge`、`data.export`（唯一记录的 GET）、`data.purge`、`data.import`、`data.import.finish`（导入的各文件请求不记）、`alerts.put|delete`、`app.resume`、`consent.put|delete`、`user.revoke`、`user.purge`、`host-scopes.put`、`host-api.put|delete`、`policy.put`、`ceiling.put|delete`、`deployment-group.create|rollback`、`shared.put|delete`（`target` 为 `<type>/<name>`）、`tenant.put|delete`、`app.strike`、`canary.end`（`POST /canary`，`detail` 为部署 id 与 `outcome`）；没有规则的非 GET 请求记为 `admin.<method>`，`target` 为路径。`/v1/token` 与读取不记。失败的请求不记（部署失败见部署历史）。
- 条目（`AuditEntry`）：`occurredAt`、`action`、`actor`（`admin-key`；`tenant-key` 带 JWT 头的 `kid`；`operator`；`platform`，平台自己做出的变更，如熔断自动暂停 `app.suspend`，与暂停写在同一事务里，`detail` 为部署 id、`level` 与触发的阈值，以及试探通过后的自动恢复 `app.resume`；金丝雀按其数字或期限结束 `canary.end`）、`appId`、`target`（secret 名、用户 id、digest、队列绑定）、`detail`（从 JSON 答复中挑出的少数字段：部署 id/版本/digest、grant revision、secret 指纹、`replayed`/`deleted`、revoke 的 `before`、租户的 issuer；从不含 secret 值）、`requestId`、`ip`（取自 `ROOTSTOCK_CLIENT_IP_HEADER` 指定的头，与限流相同；未配置时没有）。
- 身份：`auth.admin(request)` 返回 `{ tenantId, actor }`，并按 Request 对象缓存（`WeakMap`），所以网关在 auth 自己的路由之后再问一次时不会重复校验 JWT（`jti` 只能用一次）。运营路径 `/v1/tenants/{t}…` 的租户取自路径，actor 为 `operator`。
- **App 写的条目**（`env.RS.audit({ action, target?, detail? })`，`AppAuditEntry`，校验为 protocol 的 `parseAppAuditEntry`）：App 记录自己的业务动作（审批、过账、导出）。`action` 为点分的字母、数字、`_`、`-`，≤ 64；`target` 1–256 字符；`detail` 为 JSON 对象（按 JSON 序列化后保存，`Date` 变成字符串）；整条按 JSON ≤ 4 KiB（`MAX_APP_AUDIT_BYTES`）。不合格为 `E_REQUEST_INVALID`，超出 §8.1 的 `audit`、`auditCaller` 为 `E_RATE_LIMITED`，写入失败为 `E_INTERNAL`（与管理变更不同，这里的写入就是操作本身，所以失败要告诉 App）。谁写的由平台填：`actor` 为 `{ kind: "app", appId, principal, userId?, chain? }`——取自 `PlatformEntrypoint` props 中本请求已验证的 principal（类型、用户、经过的 App），`appId` 为该 App，`requestId` 为本请求的 id；App 只能以自己的名义写，不能冒充别人，也不能修改或删除条目。这类条目的 `source` 为 `app`，`action` 是 App 自己的词，与平台的动作名不在同一命名空间：按动作筛选平台的条目时配合 `source=admin` 或 `platform`。
- 来源（`AuditSource`，`auditSource(actor)`）：`admin`（admin key、租户密钥、operator）、`platform`、`app`。`AuditEntry.source` 总是有；表里另有 `source` 列与 `(source, seq)` 索引，加列时按已有条目的 actor 回填一次（`meta` 的 `audit_source`）。
- 存储：租户的 `RegistryObject` 中的追加表 `audit`，没有修改或删除的接口；保留最近 10 万条且 ≤ 400 天，追加时修剪。写入失败只打一行错误日志，不影响已经完成的变更的答复。平台自己的变更用 `recordAudit(env, tenantId, entry)` 写入。
- `GET /v1/audit`：`AuditPage { items, cursor }`，从旧到新；`limit`（默认 100，≤ 1000）、`after`、`before`、`appId`、`action`、`source`（`admin`、`platform`、`app`），语义同 `/logs`。host 客户端：`admin.listAudit({ … })`。
- 测试：`test/audit.test.ts`（路由到动作的映射）、`test/audit.workerd.test.ts`（真实 workerd：运营 key、静态 key 与 private_key_jwt 经各模块的变更、失败与读取不记、分页过滤、租户隔离；App 以用户身份写条目、校验与按调用方限流、未捕获的错误即响应）；conformance 的 audit 用例在两个平台上检查 App 条目。

## 9. 一致性测试（`packages/conformance`）

- **probe**（`probe/`）：独立的 Worker，逐项检查 §1 的积木并输出 JSON；`npm run probe:dev` 跑在本地 workerd，`npm run probe:deploy` 部署到 Cloudflare。平台能力有疑问时先在这里加一项检查，两端各跑一次。
- **suite**（`suite/`，`npm run conformance -w packages/conformance`）：同一组 fixture 与断言，目标由环境变量选：缺省启动一个临时数据目录的 workerd（`rootstock serve` 的同一路径）；`CONFORMANCE_TOPOLOGY=split` 改为拆分的多进程（控制 + SQL + 两个工作进程，前面一个轮转的反向代理；只有单 isolate 才成立的每调用方限流检查跳过）；`CONFORMANCE_URL` + `CONFORMANCE_OPERATOR_KEY` 指向一个已部署的网关（Cloudflare）。每次运行用 operator API 登记一个新租户（Ed25519 密钥、允许匿名 client），管理 API 用 private_key_jwt。
- **fixture**（`fixtures/`）：不用 SDK 的裸 Worker，直接解析 `Rootstock-Principal` 头、处理 `EVENTS_PATH` 上的事件，只测平台本身。覆盖：handler 与 vars、各类 principal（用户、上限收窄、匿名 client、公开路径、无凭据、伪造令牌、入站 `Rootstock-*` 头剥离）、SQL（迁移、batch 原子性、meta、raw、`E_SQL`、允许与拒绝的虚拟表模块）、KV（元数据、list、按 App 隔离、`E_QUOTA_EXCEEDED`）、Blob（range、head、delimiter、onlyIf）、队列投递与重试、批量（`maxWaitMs` 后投递不满的批、攒满即投）与积压告警（`alerting`、usage、`alert` 日志）、Cron（`CONFORMANCE_SLOW=1`）、egress 放行与 `E_EGRESS_DENIED`、App→App 委托与 chain、应用身份调用、必需 secret 与 `E_SECRET_MISSING`、扇出（同时调 8 个不同 App）、子请求限额的 `E_LIMIT_EXCEEDED`（两端都测）、墙钟超时的 `E_LIMIT_EXCEEDED`（只在远端目标上测，见 §1、§8.4）、SQL 硬配额与超额时的删除、KV 跨分片按页 list、共享资源管理（用量、授权方、资源自己的配额、有 grant 时拒绝删除与强制删除）、App 总量限流（全局），以及单个调用方先于 App 被限流（调用方桶在 isolate 内，只在 workerd 上测，见 §8.1）、熔断（fixture `stall` 等待计时器而不忙等；同一用户的 7 次超时只算 3 次，再有 4 个用户超时后被暂停；冷却后 3 个试探请求通过即自动恢复（workerd 目标把冷却设为 2 s；远端只在 `CONFORMANCE_SLOW=1` 时等 5 分钟，否则手动恢复），再经 operator strike 暂停后由重新部署清除；两端都测，约 60 s）、部署安全网（fixture `safety` 以 `vars.MODE` 切换行为，`tenant.deploy` 的 `manifest` 选项在 fixture 旁的临时副本中改写清单：健康检查失败时 `E_DEPLOY_CHECK_FAILED` 且活动部署不变；失败的金丝雀被回滚、正常的被提升，期间两个版本都出现；期限到达由 alarm 提升；手动中止）。
- 两端结果不同即为缺陷，或者是 §1 表中已记录的平台差异；后者在测试里按目标跳过并注明。
- **Cloudflare staging**（`.github/workflows/cloudflare-conformance.yml`，每晚与手动触发）：用仓库 secrets `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` 把当前提交部署为 `rootstock-staging`，每次运行换一个新的 operator key（`ROOTSTOCK_OPERATOR_KEY` 环境变量交给部署脚本），以 `CONFORMANCE_SLOW=1` 跑远端 suite。suite 把登记的租户 id 追加到 `CONFORMANCE_TENANT_LOG`，最后一步无论成败都按该文件删除这些租户。staging 地址默认是 `https://rootstock-staging.<账户子域>.workers.dev`，可用仓库变量 `ROOTSTOCK_STAGING_URL` 覆盖。
- **基准**（`bench/run.ts`，`npm run bench -w packages/conformance`，目标的选法与 suite 相同；CI 的 `bench` 作业以 `BENCH_N=50` 运行，`bench/check.mjs` 要求每项 p50 ≤ `bench/baseline.json` 的 p50 × 3 + 10 ms，界限故意放宽，只拦截数倍的退化）：fixture `bench` 每种操作一个端点；客户端在同一台机器上经 HTTP 顺序请求，每个数都包含网关、令牌校验与回环 HTTP；请求按 40/s 节流以避开网关的每调用方限流（§8.1）；先预热 20 次。冷加载 = 新部署（新的 loader 名）后的第一个请求，不含部署本身。量级参考（`BENCH_N=200`，`BENCH_COLD=5`）：

  机器：Intel Xeon（4 核，16 GiB，云沙箱虚拟机），Linux 6.18，Node 22.24，workerd 1.20261223.1。

  | 操作 | n | 平均 ms | p50 | p90 | p99 |
  |---|---|---|---|---|---|
  | 冷加载（新部署的第一个请求） | 5 | 9.3 | 9.2 | 10.1 | 10.1 |
  | 热请求（GET /ping） | 200 | 2.1 | 2.0 | 2.5 | 3.9 |
  | SQL 读（按主键取一行） | 200 | 2.5 | 2.5 | 2.9 | 5.2 |
  | SQL 写（UPDATE 一行） | 200 | 2.6 | 2.5 | 2.9 | 5.1 |
  | KV put | 200 | 2.9 | 2.8 | 3.3 | 5.6 |
  | KV get | 200 | 2.5 | 2.4 | 2.8 | 6.9 |
  | blob put 1 MiB | 50 | 13.0 | 12.2 | 16.3 | 17.7 |
  | blob get 1 MiB | 50 | 4.2 | 3.8 | 5.9 | 11.1 |
  | App → App 一跳 | 200 | 3.0 | 2.9 | 3.5 | 6.7 |

  解读：平台本身（网关 + 认证 + 加载好的 App）约 2 ms；一次绑定调用（入口 → DO）加约 0.3–0.8 ms；App → App 一跳约 1 ms；冷加载约 7 ms（App 很小，加载以模块编译为主）。1 MiB blob 写入要经过 shim → 入口 → disk 服务三段流式传输加元数据提交。这些数字只说明本地 workerd 的量级，不代表 Cloudflare 上的延迟（那里还有网络与 DO 的地理位置）。拆分的多进程（`CONFORMANCE_TOPOLOGY=split`，`BENCH_N=100`，含前面轮转代理的一跳）：热请求约 3.9 ms，SQL 读写、KV 约 4–4.7 ms，App → App 一跳约 5.4 ms，即每次跨进程调用约多 1.5–2 ms（单进程同次运行：2.5–3.2 ms）。

## 10. 基础设施服务（`src/infra`）

### 10.1 结构

| 部分 | 实现 |
|---|---|
| 绑定入口 | `SqlBinding`、`KvBinding`、`BlobBinding`、`QueueBinding`（`WorkerEntrypoint`）。`appEnv` 为每个获准的资源生成 `ctx.exports.<入口>({ props: { tenantId, appId, binding, type, shared? } })`；App 改不了 props，所以只能到达自己的对象 |
| 绑定 shim | `BINDINGS_SHIM_SOURCE`（模块 `__rootstock/bindings.js`，无依赖）。RPC stub 给不出 D1 那种同步 `prepare()`、按 type 重载的 `get()` 或带 body 的对象，所以入口只暴露简单方法，由 runtime 的包装模块在调用 App 前 `wrapEnv(env)`，按 `env.__rootstock_bindings` 把 stub 包成 `@graftweb/rootstock-protocol` 的接口。`wrapEnv` 幂等、不动未知键。包装模块在 `__rootstock/main.js` 时应 `import "./bindings.js"`：Worker Loader 的模块名按导入方路径相对解析 |
| `SqlObject` | 每 (租户, App, 绑定) 一个 SQLite DO，即 App 的数据库 |
| `KvObject` | KV 命名空间或 blob 元数据（同一个类，实例只用其一）。每个 KV 绑定、共享 KV、blob 绑定、共享 blob 按键分成 16 个分片（`shards.ts`），加一个基对象（原名）存设置（共享资源的配额）与分片之前写入的旧数据 |
| `AppStateObject` | 每 (租户, App) 一个：资源裁决、secrets（密文）、活动清单的队列设置（配置给各 `QueueObject`）与调度、调度状态；alarm 驱动调度投递 |
| `QueueObject` | 每 (租户, App, 队列绑定) 一个（绑定 `QUEUES`）：该队列的消息、去重键、死信与投递，alarm 驱动；CF 上为迁移标签 `v4` |
| `LogObject` | 不属于 infra，见 §8.6：每 (租户, App) 一个，App 的日志 |
| BLOBS | blob 内容按随机内容 id 存为 `c/<tenant>/<hh>/<id>`（CF 上 R2，workerd 上可写 disk 服务），与 App 的键无关，键到不了别的数据或存储之外的路径。元数据里的内容引用是 `<tenant>/<id>`，etag 是 `<id>`。加租户前缀之前写入的引用是裸 `<id>`，内容在 `c/<hh>/<id>`，照旧可读，见 §10.9 |

DO 名字（`names.ts`）：`app:<tenant>:<app>:<type>:<binding>`、`shared:<tenant>:<type>:<name>`、`appstate:<tenant>:<app>`；队列为 `app:<tenant>:<app>:queue:<binding>`；KV/blob 的分片为 `<命名空间名>#<0–15>`。跨 DO 与入口的返回值是 `Result`（错误作为数据传递），shim 把它还原为 `RootstockError`（`code`、`hint`、`detail`）。

### 10.2 授权、配额与生效时间

- 私有资源没有裁决时默认授予。未裁决配额的存储资源（sql、kv、blob，不含共享）**合计** 100 MiB（与 Graft 的私有存储一致）：清单申请的配额加起来放得下时各得所请，否则各得均分份额与所请的较小者；所以多声明绑定拿不到更多空间。`PUT /v1/apps/{id}/resources` 可拒绝或为单个资源指定配额（指定后该资源不再占默认份额）。一个清单至多 32 个资源、32 个调度、64 个 secrets、64 个 vars。共享资源（清单 `shared`）只在 grant 含 `infra:<type>:<name>` 时可用：`["r"]` 只读，`["r","w"]` 且清单申请 `rw` 时可写；裁决的 `access: "r"` 可以再收紧。共享资源的配额属于资源本身（默认 100 MiB，`PUT /v1/shared/{type}/{name}` 设置），对所有写入它的 App 相同；App 的裁决不能给共享绑定设配额（`E_REQUEST_INVALID`）。
- 入口每次调用现查裁决与 grant（isolate 内 5 s 缓存），所以裁决、配额、grant 的变化最多 5 s 生效，不需要重新部署或重新加载。
- secrets 与 vars 是 env 里的字符串，加载时固定。`envRevision` 在 secrets、裁决、激活或共享资源 grant 变化时改变，runtime 把它放进 loader 名，于是 App 以新 env 重新加载（同样最多约 5 s）。
- 配额：SQL 是硬上限：有写语句的 `query`、`exec`、`batch` 在一个事务里执行，执行后库比执行前大且超过配额就回滚并报 `E_QUOTA_EXCEEDED`——所以单条语句（`INSERT … SELECT`、递归 CTE）也越不过配额；不使库变大的写（`DELETE`、原地 `UPDATE`）在超额时也能执行，App 可以腾出空间（SQLite DO 删除后会收缩文件）。`exec` 因此在有配额时是原子的。KV 与 blob 按写入后的总量判断（字节数，blob 流式写入在提交时复核）：写入的分片用自己的精确用量加上其他分片的用量判断，后者是本 isolate 最多 5 s 前读到的、并随本 isolate 自己的写入更新，所以别的 isolate 同时写入时可以短暂超出它们写入的量。超出报 `E_QUOTA_EXCEEDED`，读不受影响。

### 10.3 SQL

- 接口是 D1 子集。唯一的事务是 `batch()`（`transactionSync`）。`batch(statements, { expect })` 给每条语句至多一个预期（`{ index, changes?, rows? }`，数目或 `{ min?, max? }`，`batchExpectations` 校验，不对则 `E_REQUEST_INVALID`），每条语句执行完即在同一事务中检查（`checkExpectation`），不满足就抛出、整批回滚：`E_SQL`，`detail.failedExpectation` 为 `{ index, changes 或 rows, actual }`，`detail.index` 为该语句。这给“检查后写入”（库存不足不扣、账户不存在不记账）一个原子的写法，而不开放交互式事务；`@graftweb/rootstock/testing` 用同一组函数，结果一致。执行前用一个小词法器检查语句：`BEGIN/COMMIT/END/ROLLBACK/SAVEPOINT/RELEASE` → `E_SQL_TX_UNSUPPORTED`；`ATTACH/DETACH/VACUUM`、白名单外的 PRAGMA、以 `_rootstock_` 或 `_cf_` 开头的名字 → `E_SQL`；`prepare()` 只接受一条语句。触发器的 `BEGIN … END` 与 `CASE … END` 不会被当作事务语句。
- 平台自己的记录（已执行迁移、用量计数）存在 DO 的同步 KV（`ctx.storage.kv`）里而不是表里，App 的 schema 里只有 App 自己的对象（`sqlite_master` 还会列出运行时的 `_cf_` 表）。
- 用量计数在内存中累计、至多每 10 s 落盘一次，读请求不因此变成写。
- 虚拟表模块（由 SQLite DO 的授权器决定，两端相同，conformance 的 `sql` 一项检查）：`fts5`（含 `trigram`、`unicode61` 等分词器）与 `rtree`/`rtree_i32` 可用，迁移与运行时都行；`fts3`、`fts4`、`geopoly` 报 `E_SQL`（"not authorized: SQLITE_AUTH"），`@graftweb/rootstock/testing` 同样拒绝。`json_each`/`json_tree` 等表值函数可用。中文等不以空格分词的文本用 `tokenize = 'trigram'`（匹配三个字符以上的任意子串），`unicode61` 切不开。external content 表加基表触发器可行；在虚拟表上建触发器是 SQLite 本身不允许的。
- 已知限制（来自 SQLite DO）：单行或单个 BLOB 最大 2 MB；单库大小受平台限制。查询没有时间上限：无界查询（如不终止的递归 CTE）在 Cloudflare 上由 DO 自身的 CPU 上限终止，在 workerd 上会占住它所在的线程，影响同一进程的所有租户——与 §8.4 的 CPU 限额一样，自部署需要进程级看门狗（workerd 不暴露 SQLite 的 progress 回调）。`rootstock serve` 默认把 SQL 放在单独的进程里（§5），这样的查询只暂停 SQL，不影响其余服务。

### 10.4 迁移

`migrate(tenant, app, binding, migrations, { dryRun })`：按文件名排序；已执行的迁移按 SHA-256 比对，被改动或从包里消失 → `E_MIGRATION_CHANGED`；所有待执行迁移在**一个事务**里执行，任一失败 → `E_MIGRATION_FAILED`（`detail.migration`），库保持原状——因此不需要迁移前快照。`dryRun` 执行后回滚（草稿 promote 前在生产库上试跑）。迁移内同样不允许事务语句。执行前去掉末尾的注释与空白（`executable()`；SQLite 的多语句 exec 遇到只有注释的结尾会报 "SQL code did not contain a statement"），只有注释的迁移照常记为已执行、不跑 SQL；`env.DB.exec()` 同样处理。schemaVersion = 已执行迁移数。

### 10.5 KV 与 Blob

- 分片（`shards.ts`）：每个 KV 命名空间与每个 blob 存储的元数据按键分到 16 个 `KvObject`（分片号 = 键的 UTF-8 字节的 FNV-1a 模 16；改分片数需要重新分片），一个忙碌的命名空间不再是一个忙碌的 DO。按键的操作只到一个分片；`list` 从各分片按页归并（只返回所有"还有更多"的分片都已越过的条目，游标仍是最后一个键）；用量、导出、删除汇总各分片。
- 升级：分片之前的数据在基对象（命名空间原名的 DO）里。基对象还有旧数据时，每次按键访问先让基对象把该键移到它的分片（`release`），`list` 把基对象也算作一个来源，基对象的 alarm 分步（≤ 500 行或约 4 MB）把其余的移走；移动在基对象内串行，所以删除过的键不会被移回，分片里已有的键保留较新的值（blob 被顶替的旧内容照常回收）。移完后各 isolate 每 60 s 才再问一次基对象。导出前先移完。
- KV：文档语义为最终一致、后写胜出、无 CAS。每个分片是强一致的；绑定在 isolate 内缓存读结果 2 s（≤ 64 KiB 的值，每 isolate 共 ≤ 16 MiB，含不存在的键），本 isolate 的写入与删除立即更新缓存，别的 isolate 的写入最多 2 s 后可见。键 ≤ 512 B，值 ≤ 25 MiB（> 1 MiB 的值分块存储），元数据 ≤ 1 KiB JSON，TTL ≥ 60 s（到期惰性删除 + alarm 清理），list 每页 ≤ 1000，游标不透明。
- Blob：R2 子集。写入 = 预留内容 id → 写内容 → 在元数据 DO 中按 `onlyIf` 与配额提交；条件不满足返回 `null`。被替换或删除的内容延迟 60 s 回收（已开始的读可以读完），预留后未提交的内容 1 小时后回收。etag 即内容 id。`get` 支持 range 与 `onlyIf`（不满足时只返回元数据，与 R2 相同）；`list` 支持 `prefix`、`delimiter: "/"`、游标。R2 需要已知长度：没有长度的流按 5 MiB 一段（R2 最小分段）以分段上传写入，内存里只有一段，不超过一段的流一次 `put`；这样的写入是大操作（§8.2，`ROOTSTOCK_LARGE_OPS`）。Blob 会带上 size。blob 元数据不做读缓存，与 R2 一样强一致（list 跨分片，不是快照）。
- 共享资源管理（租户级，`/v1/shared`）：`GET /v1/shared` 列出 grant 中出现的 `infra:kv|blob:*`；`GET /v1/shared/{type}/{name}`（名字里的 `/` 可写作 `%2F`）返回 `SharedResourceInfo`：字节、对象数、配额（`quotaSet` 表示是否设置过）、授权方（各 App grant 的 access）；`PUT` `{ quota: <字节> | null }` 设置或恢复默认配额（各 isolate 最多 5 s 生效）；`DELETE` 删除其中全部数据与设置，仍有 App 的 grant 引用它时 `E_CONFLICT`（`detail.grantees`），`?force=true` 照删。host 客户端：`admin.listSharedResources()`、`getSharedResource`、`putSharedResource`、`deleteSharedResource`；CLI：`rootstock shared list|show|quota|delete`。

### 10.6 队列与调度

- 每个队列一个 `QueueObject`，一个忙碌的队列不拖慢同一 App 的其他队列与调度。`activate` 把清单的队列设置配置给各对象（`configure`），队列离开清单或 `uninstall` 时停止投递，消息保留到再次配置。
- `send`/`sendBatch` 写入该队列的对象：消息 ≤ 128 KiB（JSON）、每批 ≤ 100 条且 ≤ 256 KiB、`delaySeconds` ≤ 12 h、每队列积压 ≤ 10 万条（`E_QUOTA_EXCEEDED`）；`dedupKey` 10 分钟内去重。消息体必须可 JSON 序列化。
- 批量与并发按 Cloudflare Queues 的语义：清单 `maxBatchSize`（1–100，默认 10）为每批上限，攒满即投；不满的批在其中最早的可投消息等了 `maxWaitMs`（0–60000，默认 0，即立即投递；CF 默认 5 s）后投递；`maxConcurrency`（1–10，默认 1）为同时在投的批数。不保证顺序。
- alarm 经 runtime 的 `EventsEntrypoint.deliver`（`POST /__rootstock/events/queue`，格式见 `protocol/src/events.ts`）投递。投递时 attempts+1 并加租约（投递超时 10.5 分钟 + 1 分钟），平台崩溃后租约到期即重投——至少一次。App 暂停或没有活动部署时（结果的 `code` 为 `E_APP_SUSPENDED`、`E_NO_DEPLOYMENT`）该批不计尝试次数，15 s 后再试。未列入 `retry` 的消息视为 ack；非 2xx 视为全部重试（显式 ack 的除外）。重试延迟为 App 指定值或 10 s × 2^(n-1)（上限 15 分钟）；投递次数超过 `maxRetries`+1 后进入死信（`deadLetter` 默认 true），否则丢弃。每队列最多保留 10 万条死信，超出时最早的删除。管理 API 可列出、重放、删除死信。一次 alarm 只在头 3 分钟内开始新的投递，之后等在投的结束，剩下的交给下一次 alarm。
- 计量与告警：`QueueInfo`（`GET /v1/apps/{id}/queues`）与 usage 给出积压、在投数、死信数、最早消息的等待时间 `oldestAgeMs` 与生效的批量设置。清单 `backlogAlert` 设了时，积压达到阈值即告警一次（`alerting` 变为 true），回落到阈值以下后复位：平台 console 打一行 `{"rootstock":"alert",...}`，App 日志记一条 `alert` 条目（§8.6）。
- 升级：此前队列消息存在 `AppStateObject` 中。旧表的消息、死信与去重键由 `AppStateObject` 分块（≤ 4 MB）移交给各 `QueueObject`（`adopt`，幂等）后删除；移交在它的下一次 alarm、第一次队列管理请求或第一次 `send` 时进行，期间消息不丢，可能重投一次。
- 调度：`activate` 同步清单的 `schedules`；下一次运行时间按五字段 cron 与 IANA 时区计算（不存在的本地时间跳过，重复的本地时间只运行一次）。到期时投递 `scheduled`；上一次仍在运行则本次跳过（`lastStatus: "skipped"`），从不重叠；停机期间错过的多次只补最近一次；失败在 1、2 分钟后重试，共 3 次。
- 各调度互不等待：一个调度运行时，其他调度到期即开始；同一调度从不重叠，运行期间错过的多次在它结束后补最近一次。投递超时 10.5 分钟。App 暂停或没有活动部署时，本次运行记为跳过、不重试。
- `uninstall` 停止调度与投递，数据保留到保留期结束（§10.9）。

### 10.7 Secrets

值由 Host 经 `PUT /v1/apps/{id}/secrets/{name}`（`{ value }`，≤ 64 KiB）写入，不可读回；列表只给 `set`、`updatedAt` 与 `fingerprint`（租户密钥的 HMAC 前 6 字节，不能用来猜短 secret）。存储为 AES-256-GCM，密钥由 `ROOTSTOCK_KEK` 经 HKDF 按租户派生，AAD = 租户、App、名字，密文不能挪给别的 App 或名字。只注入清单声明了的 secrets。必需的未设置时，`preflight`（control 在迁移前调用）报 `E_SECRET_MISSING`，部署失败、活动指针不动；之后删除必需 secret 时 `appEnv` 报同一错误，App 无法加载。

### 10.8 用量、导出与导入

`GET /v1/apps/{id}/usage` 汇总各私有资源的字节、对象数、读写行数、队列积压与配额（共享资源的用量见 `/v1/shared`，§10.5）。`GET /v1/apps/{id}/export` 流式生成 ZIP（不压缩、数据描述符、无 ZIP64，≤ 4 GiB）：`rootstock-export.json`（`DataExport`：资源列表，SQL 资源带已执行的迁移记录）、`sql/<binding>.sql`（先表与视图，再 INSERT，最后索引与触发器，所以导入时插入行不会触发触发器）、`kv/<binding>.jsonl`、`blob/<binding>/index.jsonl` 与 `files/<n>`；secrets 只有名字。各资源边读边写，不是跨资源快照；共享资源属于租户，不在 App 导出里。

导入（`src/infra/import.ts`，与导出对称）只能导入没有活动部署的 App（可以是另一个 App id，也可以从未部署过），由 CLI 的 `rootstock import` 驱动：

- `POST /v1/apps/{id}/import`，体为 `rootstock-export.json`：注册表加导入锁（`imports` 表；有活动部署、进行中的部署、清除或另一个导入时 `E_CONFLICT`），把该 App 记为已知，并把导出声明的资源记入 `imported_resources`（此后清除、删除租户都覆盖它们），然后清除该 App 现有的全部数据（§10.9），`purged_at` 置为现在（schema 高水位重新计），再按导出写入各 SQL 库的迁移记录——之后的部署只执行导出之后新增的迁移，改过的迁移照常 `E_MIGRATION_CHANGED`。
- `POST /import/sql/{binding}`、`POST /import/kv/{binding}`、`PUT /import/blob/{binding}?key=&size=&contentType=&meta=`：每个请求是导出中的一个文件（或其按语句/按行切开的一段），流式处理：SQL 用 `StatementSplitter`（`@graftweb/rootstock-protocol`，字符串、引号名、注释、`BEGIN … END`、`CASE … END` 内的 `;` 不切分）切成语句、每约 1 MiB 经 `SqlObject.exec` 执行一批（经 SQL 检查，不计配额）；KV 每约 4 MiB 一批、按键写入各自的分片，保留元数据与绝对过期时间，已过期的跳过；blob 按内容写入并提交元数据（`uploaded` 与 etag 是新的）。只接受开始时声明的资源；每个请求刷新导入锁，15 分钟没有请求即失效。
- `POST /import/finish` 解除锁，App 可以部署。

导入不是事务：失败后重新执行 `rootstock import` 即可（开始时总是先清除）。secrets 不在导出里，需要重新设置。CLI 从 ZIP 的中央目录读取条目，逐个流式读出（stored 或 deflate），SQL 与 KV 按 16 MiB 一个请求切开（落在语句或行的边界），blob 同时 4 个请求。

### 10.9 数据生命周期

- **数据范围**：一个 App 的数据 = 它的部署历史中任何清单声明过的私有资源（registry 按 digest 取各部署的清单求并集，所以后来的版本删掉的绑定也算）+ 它的各 `QueueObject`（消息、去重键、死信）+ 它的 `AppStateObject`（裁决、secrets、调度状态、活动设置，以及迁移前遗留的队列消息）+ 它的日志（`LogObject.clear`）。共享资源属于租户，只随租户删除。部署历史与包保留。
- **清除**：`SqlObject.purge` 删除整个存储（表、已执行迁移、用量计数）；KV 与 blob 命名空间的每个分片和 base（`Namespace.purge`，shards.ts）各自 `KvObject.purge`：删除所有条目、blob 元数据与设置，把所有内容（已提交、预留中、待回收）标为立即回收，由 alarm 每批 1000 个删除，删完后删除整个存储；`AppStateObject.purgeData` 删除整个存储，只保留 identity，并把 revision 加一（不复用清除前的 env）。注册表在 `lifecycle` 表记 `purging_since`、`purged_at`：清除进行中该 App 的部署 `E_CONFLICT`（卡住超过 15 分钟的不再阻塞）；回滚的 schema 高水位只算 `purged_at` 之后激活的部署，因为清除后迁移从头执行。
- **按请求**：`DELETE /v1/apps/{id}/data` 只在 App 没有活动部署、也没有进行中的部署时执行（否则 `E_CONFLICT`，不存在的 App `E_NOT_FOUND`），同步完成元数据与数据库的删除，返回 `AppDataPurge`；blob 内容在后台删除。`GET /v1/apps/{id}/data` 返回 `AppDataStatus`（是否安装、计划清除时间、上次清除时间、是否正在清除）。
- **保留期**：卸载时注册表记 `purge_at` = 现在 + `ROOTSTOCK_RETENTION_DAYS`（缺省 30 天，可为小数；`0` 表示不自动清除），由注册表的 alarm 执行，并以 actor `platform`、`detail.reason: "retention"` 记入审计（`data.purge`）；再次部署激活时取消。失败 5 分钟后重试。
- **删除租户**：注册表记 `deleting`，立即把所有 App 的活动指针清空（请求得到 `E_NO_DEPLOYMENT`），之后 alarm 每次清除 10 个 App，全部完成后清除租户所有包里声明过的共享 KV/blob，最后删除注册表自身的存储。期间该租户 id 的部署 `E_CONFLICT`；同一 id 重新登记后从空开始。删除后立即停止：网关、App→App 与事件入口都先查活动指针（isolate 内缓存至多 1 s），所以公开路径、cron 与队列投递在 1 s 内不再到达 App（投递得到 `status 0`，消息留到清除时删除）；auth 状态已删，令牌与管理 JWT 也不再通过。审计日志是租户的数据：只追加的含义是没有修改或删除单条记录的接口，删除租户时它随注册表一并删除；级联完成时平台在 console 打一行 `{"rootstock":"tenant-deleted",…}`，作为运营方的记录。注册表按租户 id 命名但不知道自己的名字，所以调用方把租户 id 传给它，它记在 `meta` 表里供 alarm 使用。
- **用户清除**：`POST /v1/users/{userId}/purge`（可选 `{ apps }`）向每个已安装的 App（经其 `AppStateObject` 与事件入口，同时至多 4 个）投递 `purge-user` 事件 `{ userId }`：2xx → `purged`，404（没有 `purgeUser`）→ `unsupported`，其他 → `failed`（带错误）。平台只知道按租户与 App 分区，不知道 App 的数据里哪些属于某个用户，所以由 App 自己删除；平台自身按用户存的只有 Consent 与撤销记录，由 Host 用 `deleteConsent`/`revokeUser` 处理。结果是同步的，Host 重试失败的 App 即可（App 的处理应当幂等）。
- **blob 路径迁移**：新内容写到 `c/<tenant>/…`，旧内容不搬迁：读取按引用格式找路径，覆盖或删除时旧内容照常回收，清除也覆盖它们（元数据记录了所有内容）。因此不需要停机迁移；旧部署里的内容会随写入逐渐换成新路径。租户前缀让运维可以在桶上按租户统计、设置生命周期规则或兜底清扫。

### 10.10 备份与恢复

- **时间点恢复（Cloudflare）**：每次部署在 `begin` 之后、迁移之前记下该 App 每个 SQL 库与 KV 命名空间（base 与每个分片各一个）的书签（`getCurrentBookmark`，资源取部署历史清单的并集，含新清单新增的绑定），存在注册表的 `bookmarks` 表；取书签失败不影响部署。`POST /v1/apps/{id}/restore { before }`：`before` 须曾激活过，且开始时有活动部署（`expected_active`），否则 `E_CONFLICT`。以那个部署的包走一次部署流程（`begin` 加锁与 `expectedActive` 的 CAS，不迁移，也不做冒烟检查）：先把每个资源恢复到书签（`onNextSessionRestoreBookmark` 后 `ctx.abort()`，对象下次启动时生效，再用新 stub 调一次确认），注册表记 `restored_at` 与当时的 schema 高水位（`before` 开始前迁移或激活过的部署的最大 `schemaVersion`），再切换指针、`infra.activate`。没有记下书签的旧部署改用 `getBookmarkForTime(before.createdAt)`。blob 不恢复（内容没有历史，回收后不可恢复），队列、secrets、裁决保持当前状态。workerd 上恢复报 501 `E_UNSUPPORTED`，部署记为 failed，数据与活动部署不变。
- **自部署备份**（`rootstock backup`，`packages/cli/src/backup.ts`）：workerd 的 DO 存储是数据目录 `do/` 下每个对象一个 WAL 模式的 SQLite 文件，另一个进程可以一致地读；`VACUUM INTO`（`node:sqlite`，Node ≥ 22.13）逐个快照，写入方不停。随后复制 `blobs/`：内容文件写入后不再改变，替换或删除后 60 s 才回收，所以元数据快照引用的内容此时仍在（复制期间消失的文件即无人引用，跳过）。顶层文件（`kek`、`operator-key` 等，不含 workerd 的配置文件 `workerd*.capnp`）一并复制：没有 KEK 打不开 secrets，备份目录须按密钥保管（权限 700）。各 DO 之间不是同一时刻的快照，与导出一样。恢复：停止 `serve`，以备份目录为 `--data` 启动。Litestream 需要逐个列出数据库文件，而 DO 文件随对象动态产生，因此不作为推荐方案；文件系统快照（ZFS、LVM）同样可用。

### 10.11 测试

导入（§10.8）：`packages/protocol/test/sql-split.test.ts`（任意切分下语句边界不变）、`packages/cli/test/data.workerd.test.ts`（真实 workerd：导出、以小请求导入另一个 App 后部署多一个迁移的包，数据、触发器、索引、KV 元数据与过期、blob 元数据与 3 MiB 内容一致；已安装时拒绝、导入期间拒绝部署、未声明的资源拒绝、结束后拒绝，卸载后导回同一 App）。备份与恢复（§10.10）：`packages/cli/test/backup.test.ts`（WAL 中未检查点的写入、保留份数）、`packages/cli/test/backup.workerd.test.ts`（运行中持续写入时备份，另起一个 workerd 以备份为数据目录，数据、blob 与 secret 都在）；conformance 的 restore 用例在 Cloudflare 上验证恢复，在 workerd 上验证 `E_UNSUPPORTED` 且数据不变。`packages/server/test/lifecycle.workerd.test.ts` 在真实 workerd 中运行整个平台，覆盖 §10.9：按请求清除（含后来删除的绑定与磁盘上的 blob 文件）、保留期到期清除与重新部署取消、用户清除、租户级联删除（含共享资源）。`packages/server/test/infra.workerd.test.ts` 在真实 workerd 中运行 infra（`test/workerd-harness.ts` 用 esbuild 打包、生成配置、启动进程；auth 以替身代替）：经 shim 调用全部绑定、迁移、管理 API、队列与调度的投递、重启后的持久性；`test/kv-shards.workerd.test.ts` 测分片的分布与跨页 list（含 delimiter）、跨分片配额、旧数据的移动（读、覆盖、删除不回来）与共享资源管理 API；`test/queue.workerd.test.ts` 测队列的批量与等待、并发、积压告警、设置列表、从 `AppStateObject` 旧表的移交与队列离开清单。纯函数（SQL 检查、cron、加密、ZIP、shim）在 `infra.unit.test.ts`。

