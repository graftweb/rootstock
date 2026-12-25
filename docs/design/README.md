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
