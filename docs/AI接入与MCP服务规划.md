# DataCube AI 接入与 MCP 服务规划

> 状态：待实施。本文约定首版范围、工具契约、授权与上线验收。
> 版本：v1.7 · 2026-11-30。明确工具响应、授权、SQL 兼容、数据迁移及试点验收。

## 1. 首版目标

用户在外部 AI 客户端连接 DataCube 后，可以查找数据集和图表、读取详情、创建图表、更新配置、归档图表，并通过返回的链接回到 DataCube 核对结果。对已保存的 SQL 图表，还可以按日期等已声明的参数查询数据并读取有限的结果。

- **删除沿用归档。** 归档后的图表从默认列表移除，引用它的看板保留卡片并显示已归档状态。用户可以在图表管理页恢复；MCP 首版不提供恢复。
- **SQL 图表**支持查询、创建、更新和归档。创建和更新必须通过 SQL 作用域、参数、数据集及字段授权校验；在字段级隔离完成前，不开放任意 SQL 写入。**现有 JS 图表**支持列表、详情、改名和归档；AI 写入或执行 JS 脚本留待单独设计发布和执行机制。
- 首版交付真实的「AI接入」页面、远程 MCP 服务和图表工具。业务知识工具、看板工具、Skill 包、OAuth 授权发现、执行取消和实时订阅进入后续迭代。外部客户端负责模型与对话。 [产品方案](./产品方案.md)

## 2. 现状与复用点

下表区分「现有能力」和「首版必须补齐」。不能把后者当作已具备的复用能力。

| 现有能力                                                                                                                                                                                                                                                                                                                                                                                                                               | 首版需要补齐的工作                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 图表 REST API 支持列表、详情、创建、更新和归档。修改查询定义会创建新的 `QueryDefinition`，修改查询或归档会清理最近结果指针。创建和更新当前硬编码 `origin='web'`，更新没有 `expectedRevision`。 [ChartsService](../apps/server/src/modules/charts/charts.service.ts)                                                                                                                                                                    | 抽出 Web/MCP 共用的图表服务；补充分页、过滤、详情投影、`revision`、`expectedRevision`、幂等、归档/恢复语义，并让 `origin` 成为服务入参。                                                                                                                                                                         |
| 数据集服务提供目录和结构化读取，结构化读取按数据集与字段授权过滤。SQL 执行目前只有数据集级授权；`assertSqlScope` 只做表名正则检查，不做列白名单，创建/更新图表时也不校验 SQL。执行记录和结果已异步存储（最多 10,000 行/10 MB），Web 读取和下载历史结果只复核数据集权限。 [DatasetsService](../apps/server/src/modules/datasets/datasets.service.ts) · [ExecutionsService](../apps/server/src/modules/executions/executions.service.ts) | 新增 SQL 表/列授权；执行记录写入来源与 Key；MCP 执行归属校验；Web/MCP 共用结果依赖复核；MCP 读取截断；持久化排队、认领和超时回收。                                                                                                                                                                               |
| Prisma 已有 `ApiKey`、`ApiKeyScope`、`AuditEvent`、`IdempotentMutation`，但没有 Key 服务或路由。Web 通过会话 Cookie 鉴权，`SessionGuard` 是全局 `APP_GUARD`；「AI接入」页仍是演示地址和模拟 Key。                                                                                                                                                                                                                                      | 接通 Key 发放、列表、撤销和校验；抽出 Web 会话与 MCP Key 共用的调用身份；MCP 入口绕过 Cookie 守卫；替换页面演示数据；补齐审计字段。 [Prisma Schema](../apps/server/prisma/schema.prisma) · [SessionGuard](../apps/server/src/modules/auth/session.guard.ts) · [AI接入页](../apps/web/src/pages/AiAccessPage.tsx) |

## 3. MCP 服务与接入页面

### 3.1 挂载、前缀与中间件

- 在 `apps/server/src/modules/mcp/` 增加 Nest 模块，对外提供 **`/mcp`**，不套用 `API_PREFIX`。当前全局前缀是 `api`，`SessionGuard` 又是全局守卫且要求会话 Cookie；因此 MCP 不能直接作为普通 Nest 控制器挂载。
- 采用 Express adapter 在 Nest 守卫和前缀之外挂载 SDK handler，并在阶段 1 用真实 HTTP 验证。`SessionGuard` 在处理 `@Public()` 前检查 Web Origin，`/mcp` 在独立入口处理 Origin、CORS 和 Bearer 鉴权。
- Nest 默认 `express.json` 会消费 body。SDK v2 的 `toNodeHandler` 需要原始 body 或显式 `parsedBody`；阶段 1 需确定 `bodyParser: false`、路由级 body parser 或传参方案。
- 服务使用 Streamable HTTP，由 SDK 接管协议请求、响应和错误。首版使用 JSON 响应（`responseMode: 'json'`）及无会话部署；校验传入的 `Origin`，无效时返回 403。GET/DELETE 返回 405。[Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
- TLS 在反向代理终止，转发 `Authorization`、`Origin`、`Content-Type`、`Accept`、`MCP-Protocol-Version`、`Mcp-Method`、`Mcp-Name`。`/mcp` 对传入的 Origin 精确匹配 `MCP_ALLOWED_ORIGINS`，无 Origin 的非浏览器请求继续走 Bearer 鉴权。`OPTIONS` 预检在鉴权前响应，允许配置的来源、`POST` 和上述请求头，暴露 `WWW-Authenticate` 和 `Retry-After`，设置 `Vary: Origin`，不启用 Cookie。入口统一限制请求体和超时。
- 新增环境配置：`MCP_ENABLED`（未设置时默认开启，设为 `false` 关闭）、`MCP_SPACE_SCOPES`（空间 ID 到已启用 scope 列表的 JSON 映射，默认空；留空时所有空间默认拥有全部 scope，配置后仅列出的空间可用）、`MCP_PUBLIC_URL`、`WEB_BASE_URL`、`MCP_ALLOWED_ORIGINS`（逗号分隔的完整 Origin，默认空）、`MCP_PREAUTH_RATE_LIMIT_PER_MINUTE`、`MCP_MAX_BODY_BYTES`、`MCP_REQUEST_TIMEOUT_MS`、`MCP_RATE_LIMIT_PER_MINUTE`，并写入 `apps/server/.env.example`。启动时校验映射格式和 scope 枚举。所有 API 实例和工作进程使用同一份配置。

### 3.2 SDK 与协议基线

- 使用官方 TypeScript SDK v2：`@modelcontextprotocol/server`、`@modelcontextprotocol/node`，按需使用 `@modelcontextprotocol/express`。截至 2026-11-30 的稳定版本分别为 `2.4.0`、`2.1.2`、`2.0.2`；这些包独立发版，不能用一个版本号锁全部，需分别固定精确版本。
- 在现有 CommonJS、TypeScript 7、Nest/Express 环境验证：`tsconfig` 为 `module: commonjs`；`server`/`node` 包已提供 `require` 导出，但仍需确认 TS7 对 `exports.require` 的解析。若解析失败，调整 `moduleResolution` 或使用动态 `import()`；在阶段 1 记录结论后再锁定依赖。
- 以 `2026-07-28` 为协议基线。`server/discover` 是服务端 MUST，`tools/list`/`tools/call` 支持分页和结构化结果。SDK v2 默认以 `legacy: 'stateless'` 兼容 2025-era 客户端；若试点客户端仍使用 `initialize` 握手，验证该路径并记录客户端实测版本。[协议版本说明](https://modelcontextprotocol.io/docs/2026-07-28/learn/versioning) · [Discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover) · [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- 联调必须覆盖：`server/discover`、`tools/list`（含 `nextCursor`）、`tools/call`、`structuredContent`、`MCP-Protocol-Version`/`Mcp-Method`/`Mcp-Name` 与 `_meta` 一致性、无效 Origin、GET/DELETE、旧版 `initialize`。`tools/list` 可按 Key scope 只返回可用工具，但顺序需确定（规范允许按授权变化）。
- 在 `server/discover` 的 `instructions` 中说明图表 ID、链接、归档语义和删除确认要求，帮助外部模型正确调用。

### 3.3 接入页面与 Key

- 「AI接入」页展示当前部署的 `MCP_PUBLIC_URL`、从工具注册表生成的已上线工具、试点客户端连接示例和 `AuditEvent` 调用记录。地址和工具不得再写死演示值。
- 用现有 Web 会话保护 Key 列表、创建和撤销接口。Key 绑定当前空间与本人，创建时按工具选择授权范围（`dataset:read`、`chart:read`、`chart:create`、`chart:update`、`chart:archive`、`chart:execute`）和到期时间；完整值仅展示一次，数据库保存摘要和展示前缀，列表显示掩码、到期时间、`lastUsedAt` 与状态。轮换流程为创建新 Key、更新客户端、撤销旧 Key。
- 接入页从服务端读取当前空间可签发的 scope。创建接口以会话中的空间为准，按 §5.1 检查提交的全部 scope，拒绝包含未开放 scope 的请求，且不创建 Key。空间退出试点后，成员仍可查看和撤销自己的旧 Key。
- 首版面向支持自定义 `Authorization: Bearer <DATACUBE_API_KEY>` 请求头的受控客户端。无效/过期/撤销 Key 返回 HTTP 401，并给出 Bearer challenge；首版不实现 OAuth 发现元数据，避免客户端误入半成品流程。对仅支持 OAuth 授权发现的客户端，扩展阶段再接入企业身份提供方，补齐受保护资源元数据、令牌受众与成员映射。[MCP 授权规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
- 试点启动前确定一个实际使用的外部 AI 客户端，验收记录注明版本和凭据配置方式。

## 4. 工具契约

知识库工具 `search_knowledge`、`get_knowledge`、`create_knowledge`、`update_knowledge`、`delete_knowledge` 及 `run_chart` 的可选版本绑定见 [业务知识库方案](业务知识库方案.md#webmcp-与权限)。

工具通过 `tools/list` 提供描述、输入/输出 Schema 和注解。`tools/call` 独立校验身份、scope、参数及业务权限。成功和业务错误均用 HTTP 200，格式见附录 A。认证、scope 和限流失败使用 HTTP 状态码。跨空间和无权发现的资源统一返回工具错误 `NOT_FOUND`。 [MCP Tools 规范](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)

读工具设置 `readOnlyHint: true`。写工具设置 `readOnlyHint: false`，在约定的幂等期限内支持同参数重试，设置 `idempotentHint: true`。`create_chart` 仅新增记录，设置 `destructiveHint: false`。`update_chart`、`delete_chart` 会修改已有图表状态，`run_chart` 可能替换最近结果指针，这三个工具设置 `destructiveHint: true`。`delete_chart` 的描述和输出均说明操作可恢复。 [MCP ToolAnnotations](https://modelcontextprotocol.io/specification/2026-07-28/schema#toolannotations)

| 工具               | 主要输入                                                 | 主要输出与行为                                                                                                                                                                                                                                                       | Key 授权                       |
| ------------------ | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `list_datasets`    | `cursor?`、`limit?`                                      | 分页返回可用数据集及字段。字段含 `key`、`name`、`dataType`、`unit`、`description`；数据集含 `id`、`key`、`name`、`kind`、`queryable`、`table`、`timeField`。默认 20 条，最多 100 条，游标按 `createdAt ASC, id ASC`。                                                | `dataset:read`                 |
| `list_charts`      | `keyword?`、`status?`、`cursor?`、`limit?`               | 返回 ID、名称、类型、来源、状态、`revision`、查询版本和 Web 链接。`status` 默认 `active`，另支持 `archived`、`all`；`keyword` 按名称包含匹配。返回元数据，不返回 SQL 定义或 JS 脚本。默认 20 条，最多 100 条；`updatedAt DESC, id DESC` 游标，先授权和筛选，再分页。 | `chart:read`                   |
| `get_chart`        | `chartId`                                                | 返回元数据、`display`、看板卡片引用数和链接。具备全部数据依赖权限时返回 SQL 定义；否则返回 `spec: null, specRedacted: true`。JS 图表仅返回允许的元数据，`spec` 固定为 `null`，`specRedacted` 为 `true`。支持按 ID 读取已归档图表。                                   | `chart:read`                   |
| `create_chart`     | `name`、`display`、`spec`、`idempotencyKey`              | 仅创建 SQL 图表。校验 spec、SQL 表/列作用域、参数、数据集及字段授权后保存；服务标记 `origin=mcp`，返回 ID、`revision`、`queryVersionId` 和链接。                                                                                                                     | `chart:create`                 |
| `update_chart`     | `chartId`、`expectedRevision`、`patch`、`idempotencyKey` | 按 `expectedRevision` 原子更新。SQL 可改名称、展示配置或完整查询定义；JS 仅改名。`patch` 不接受 `archived`，归档必须走 `delete_chart`。省略的顶层字段沿用原值；提供的 `display`/`spec` 按完整对象校验。返回新 `revision`；冲突返回 `REVISION_CONFLICT`。             | `chart:update`                 |
| `delete_chart`     | `chartId`、`expectedRevision`、`idempotencyKey`          | 归档。已归档且版本匹配时保留时间和版本；否则按版本冲突处理。返回归档状态、`revision`、看板卡片引用数及管理链接。MCP 不提供恢复。                                                                                                                                     | `chart:archive` + `chart:read` |
| `run_chart`        | `chartId`、`parameters?`、`idempotencyKey`               | 按 §5.2 校验已保存 SQL，符合 MCP 子集且授权通过时受理。超出子集返回 `UNSUPPORTED_SQL_SCOPE`。标记 `origin=mcp` 和 `apiKeyId`，同 Key 同参数重试复用原执行。                                                                                                          | `chart:execute`                |
| `get_chart_result` | `executionId`                                            | 读取同一 Key 发起的 MCP 执行。成功时按当前数据依赖权限提供列、截断后的结果行、实际时间范围和有效期。各执行状态的返回字段见附录 A。                                                                                                                                   | `chart:execute`                |

补充规则：

- `display` 实际只支持 `kind` 和 `dataset` 两个字段（`readDisplay` 会丢弃其他展示配置），工具 Schema 必须如实声明，不能承诺任意图表库配置。
- `list_charts` 与 `get_chart` 按空间和 `chart:read` 提供允许披露的元数据。MCP 使用附录 A 的字段白名单，省略 `latest` 和 JS 脚本。Web 列表和详情通过 §5.2 历史依赖复核后才披露 `latest`。共享图表详情显式加载 `_count.cards`，归档在事务内读取同空间内仍引用该图表的看板卡片数。
- `create_chart` 仅接受 `source='sql'`；`api_snapshot`/`api_query` 数据集 `queryable: false`，不得创建 SQL 图表。`update_chart` 不得把 SQL 图表改为 JS 或接受 `archived`。`run_chart` 只执行未归档 SQL 图表。
- `get_chart_result` 返回最多 100 行，且整个成功结果对象的 UTF-8 JSON 不超过 64 KiB（65,536 字节）。取满足两项上限的最长连续行前缀。`truncated` 表示有行被省略，`returnedRowCount` 等于实际返回行数。空行投影也超限时返回 `RESULT_METADATA_TOO_LARGE`。该预算按一份结果对象计量，兼容文本和协议封套另计。超过执行的 10,000 行/10 MB 上限时，任务失败并记录 `RESULT_TOO_LARGE`。
- 将执行参数 `parameters.startDay/endDay` 记录为请求的日期窗口。只有可从结果时间列可靠推导时，才返回实际时间范围并写入 `provenance`，否则实际范围返回 `null`。
- 成功结果及其来源按 §5.2 复核。字段授权不足时返回 `FORBIDDEN`，数据集不可见时返回 `NOT_FOUND`。排队、运行和失败等状态按附录 A 返回最小字段集。
- 业务错误码固定如下；现有异常需按下表映射，未知异常返回 `INTERNAL_ERROR` 并记录日志：

| 场景                          | MCP 错误码                  |
| ----------------------------- | --------------------------- |
| 具备所需 scope 但业务权限不足 | `FORBIDDEN`                 |
| 资源不存在、跨空间、无权发现  | `NOT_FOUND`                 |
| 参数、spec、display 不合法    | `INVALID_ARGUMENT`          |
| 非 SQL 图表创建/执行          | `UNSUPPORTED_CHART_SOURCE`  |
| API 数据集执行 SQL            | `UNSUPPORTED_DATASET_KIND`  |
| SQL 结构超出 MCP 子集         | `UNSUPPORTED_SQL_SCOPE`     |
| 图表已归档仍执行              | `CHART_ARCHIVED`            |
| `expectedRevision` 不匹配     | `REVISION_CONFLICT`         |
| 幂等键同键异参                | `IDEMPOTENCY_CONFLICT`      |
| 结果过期                      | `RESULT_EXPIRED`            |
| 结果超过执行行数或存储上限    | `RESULT_TOO_LARGE`          |
| 零行投影的元数据仍超过 64 KiB | `RESULT_METADATA_TOO_LARGE` |
| 查询结果不满足图表映射        | `INVALID_RESULT`            |
| 查询超时                      | `QUERY_TIMEOUT`             |
| 查询失败                      | `QUERY_FAILED`              |
| 数据集或连接不可用            | `DATASET_UNAVAILABLE`       |
| 其他                          | `INTERNAL_ERROR`            |

现有异常映射：`QUERY_KIND_UNSUPPORTED` → `UNSUPPORTED_CHART_SOURCE`；`INVALID_SPEC`/`INVALID_QUERY`/无 `code` 的 400 → `INVALID_ARGUMENT`；`INVALID_RESULT` 保留；`PERMISSION_DENIED` → `FORBIDDEN`；`DATASET_NOT_FOUND`/无 `code` 的 404 → `NOT_FOUND`；`DATASET_UNAVAILABLE`/`RESULT_TOO_LARGE`/`QUERY_TIMEOUT`/`QUERY_FAILED` 原样保留。

## 5. 权限、版本与审计

### 5.1 调用身份

- 每次请求从 Key 解析空间、用户和当前成员角色，检查 Key 到期、撤销和成员停用。空间和操作者由服务端确定。
- **灰度授权。** `MCP_ENABLED` 控制入口和新 Key 签发。有效 scope 取 Key scope 与 `MCP_SPACE_SCOPES` 配置的交集，资源访问另按实时业务权限判断。空间不在映射内时不能签发 Key，已有有效 Key 请求 `/mcp` 返回 HTTP 403。发现、直接调用和工作进程均使用当前生效范围。需要即时吊销时使用 Key 撤销接口。
- **Scope 依赖。** `delete_chart` 要求同时具备有效的 `chart:archive` 和 `chart:read`。空间配置和签发 API 拒绝只有 `chart:archive` 的组合，接入页同步提示。发现和直接调用使用同一组所需 scope，缺少 scope 时按附录 A 返回 403。创建、更新和执行可独立授权，持仅执行 Key 的受控任务可用预配置图表 ID 调用。更新和执行仍校验图表可见性和各自的业务权限。
- 抽出共享的 `InvocationIdentity`（`spaceId`、`userId`、`role`、`keyId`、`origin`），供 Web 会话和 MCP Key 共用；业务服务不再读取 Cookie。
- 创建图表校验数据集权限；更新和归档沿用创建者或空间管理员规则；执行记录写入 `origin` 与 `apiKeyId`。

### 5.2 数据可见性（首版必须补齐）

- **字段授权语义。** Web 与 MCP 共用字段授权规则。普通成员先通过数据集授权检查，再按 `FieldGrant` 过滤，空名单不给予字段权限。管理员可访问空间内的非敏感字段，敏感字段也须显式授权。只为原先依赖空名单回退的有效 `DatasetGrant` 回填非敏感字段，保留已有显式名单，更新 seed 和新建授权流程。切换和回滚按 §5.2.1 执行。 [DatasetsService](../apps/server/src/modules/datasets/datasets.service.ts)
- **MCP SQL 子集。** 三库使用相同的语法白名单和各自的标识符解析规则。支持单条只读 `SELECT`，读取主数据集绑定的单一基表或已核验视图。支持显式列、带引号标识符、列别名、`:name` 参数、比较、布尔条件、`IN` 字面量或参数列表、`BETWEEN`、按列分组及按列或输出别名排序、`LIMIT` 限制返回行数（结果仍受 MCP 返回行数和字节上限约束）。聚合支持 `SUM`、`COUNT(列)`、`AVG`、`MIN`、`MAX`。日期条件使用日期字段和绑定参数。`COUNT(*)`、`COUNT(DISTINCT ...)`、`CASE`、算术、日期函数、通配符、JOIN、CTE、子查询及集合运算超出 MCP 子集。
- **共用权限校验。** Web 与 MCP 共用目标方言的解析、对象绑定、依赖提取和字段授权。Web 保存 SQL、执行图表和 SQL 模式即时读取可使用附录 C 验证过的存量结构。MCP 创建、修改 SQL 或执行额外检查 MCP 子集。依赖提取覆盖投影、函数参数、筛选、分组、排序及影响行集合的依赖。源库使用最小权限的只读账号或 SQLite 只读连接，并限制文件、网络和系统能力。

| 查询情况                              | Web 保存或执行             | MCP `run_chart`                     |
| ------------------------------------- | -------------------------- | ----------------------------------- |
| 属于 MCP 子集且依赖可证明             | 按当前权限执行             | 按当前权限受理                      |
| Web 支持的 CTE、JOIN 或其他子集外语法 | 按当前权限执行             | `UNSUPPORTED_SQL_SCOPE`，受理前拒绝 |
| 无法解析、绑定或证明完整依赖          | 拒绝并提示迁移或重新绑定   | `INVALID_ARGUMENT`，受理前拒绝      |
| 所需数据集不可见或字段权限不足        | `NOT_FOUND` 或 `FORBIDDEN` | 同一权限规则，受理前拒绝            |

先检查资源可见性，再解析并证明完整依赖。依赖可证明时先复核数据权限，再报告子集限制。MCP `get_chart` 可按共享详情规则披露依赖已证明且授权通过的 Web SQL。仅改名称或展示时保留原定义。工作进程按受理入口的规则重新校验已绑定的查询版本。

- **图表与脚本。** Web 和 MCP 共用接收调用身份的 SQL 图表详情投影。每次响应前复核当前数据集及全部查询依赖字段权限。权限不足或无法证明依赖时，返回图表元数据及 `spec: null, specRedacted: true`。规则覆盖 Web `GET /charts/:id`、`POST /charts`、`PATCH /charts/:id` 和其他返回完整图表详情的路径，以及 MCP `get_chart`。脱敏时省略整份定义，包括 SQL 字面量、参数声明及默认值。有编辑权限的用户仍可仅提交名称或展示变更。`list_charts` 只返回元数据，JS 图表的 `definition`/`scripts` 不通过 MCP 返回。
- **执行来源。** 发起查询前解析并校验依赖，从同一份已校验的数据源配置发起查询。记录绑定的 `queryId`、数据集 ID、实际连接 ID、物理表或视图标识、数据源映射版本和实际依赖的 `DatasetField.id`。依赖覆盖影响输出值、行集合和聚合的字段。映射版本覆盖连接指向、表或视图绑定及字段到物理列的映射。成功时将依赖与结果一并提交。映射变更按 §5.2.2 执行。
- **历史结果。** MCP 结果读取、Web 结果与 CSV 下载共用校验，复核存储的映射版本、稳定字段 ID 及当前数据集和字段授权。映射变更或无法验证时，结果与下载接口返回 `RESULT_EXPIRED` 并要求重跑。存量结果仅在有可靠的执行时映射证据、可用绑定的查询版本重建完整依赖、且当前映射一致时可读。现有 `provenance.fields` 记录执行时可见字段，无法单独作为实际依赖证据。Web 执行状态和图表最近结果摘要披露参数、行数和来源前也须通过同一依赖校验。权限不足时执行状态按资源可见性返回 `FORBIDDEN` 或 `NOT_FOUND`。来源无法验证时，执行状态可提示重跑，省略参数、行数和来源。上述两种情况下均隐藏整个最近结果摘要。MCP 另查执行来源及 Key 归属。结果行、鉴权头、Key、连接凭据和 SQL 字面量不写入日志。
- 复用数据库驱动的查询超时和结果限额，并按 §5.6 设置覆盖排队到落库的执行截止时间。

- **绑定视图。** 首版支持经人工审核登记的视图。数据维护人员按附录 C 核验实际视图定义，逐层登记各输出列的底层依赖及影响结果的筛选、连接、去重、分组和聚合依赖，绑定到连接、物理对象和已登记的 `DatasetField.id`。服务运行时核验发布的定义指纹及依赖版本，复核视图和底层数据集及字段授权。定义变化或无法证明完整依赖时，拒绝执行并脱敏定义。成功结果记录完整依赖和映射版本，历史读取按相同规则复核。

#### 5.2.1 字段授权切换与回滚

1. 先部署数据库的向前兼容迁移，准备回填脚本、权限差异报告和具备新授权规则的回滚版本。按 §5.2.3 完成存量查询盘点和兼容性演练。
2. 生产切换使用维护窗口。关闭 MCP 入口和新 Key 签发，在入口暂停 Web 数据读取和查询提交，并冻结数据授权写入，包括管理接口、seed 和运维脚本。停止旧进程认领任务，等在途请求和查询排空或取消后下线旧 API 实例和工作进程。确认任何旧进程都无法访问业务数据库后，再根据冻结后的授权快照执行回填，核对显式授权保留情况与预期权限差异。
3. 启动使用显式字段授权、Web SQL 依赖校验、详情脱敏和历史结果复核的新实例。解除维护前，用受控测试成员和数据集验证撤销最后一条字段授权后无法继续读取字段及受影响的 SQL 定义，核对旧实例不可达，并执行存量看板回归。通过后恢复 Web 流量及授权写入，再按 §6 开放 MCP。
4. 切换后回滚时先关闭 MCP，并用同一维护方式隔离请求和任务。恢复服务的版本必须保留切换后的授权变更，继续执行空名单无字段权限、Web SQL 依赖校验、详情脱敏和历史结果复核，并通过存量看板回归。回滚版本无法满足这些条件时，相关入口继续处于维护状态，直到兼容版本通过验收。

#### 5.2.2 数据源映射切换

首版使用受影响数据源的维护窗口。修改连接目标、表或视图绑定、字段映射、视图定义或同名替换底层对象前，暂停相关 Web/MCP 查询提交、即时读取、SQL 定义与历史结果披露，并暂停工作进程认领相关任务。暂停范围包括经视图间接依赖变更对象的数据集。等待已开始的请求和查询完成或取消，确认旧查询无法再发往数据源或提交结果后，再修改物理对象。

物理变更完成后发布新映射版本，视图映射版本绑定已核验的定义和底层依赖。刷新或重建各 API 实例及工作进程的连接和映射缓存。所有实例确认使用新版本且实际目标核验通过后恢复服务。维护前尚未认领的任务恢复时按当前映射重新解析和授权，记录实际使用的版本。发布或核验失败时保持受影响入口暂停。回退物理变更也按相同步骤发布新版本，每个版本只对应一次生效的映射。

#### 5.2.3 存量 Web SQL 兼容性

阶段 2 盘点生产启用的 Web SQL 图表和现有种子看板，按数据库方言和查询结构记录处理方式。能证明完整字段依赖的查询，由 Web 校验器继续支持。无法证明依赖的查询，提前迁移到可校验的 SQL 或满足 §5.2 底层依赖登记与授权要求的绑定视图，并校验迁移后数据权限和结果。每张仍启用的图表在切换前都须有已验证的处理方式。

将现有库存看板含 CTE、子查询和 JOIN 的定版查询纳入回归。用固定数据、日期窗口和有授权成员，核对切换前基准与切换及回滚后的结果列、关键聚合值和图表渲染。撤销参与计算或筛选的字段权限后，验证查询在访问数据源前被拒绝。

### 5.3 版本与归档

- 给 `Chart` 增加整数 `revision @default(1)` 并为现有图表初始化。Web 与 MCP 的图表写入均递增版本。
- REST 列表、详情及 MCP 图表工具返回 `revision`。Web 编辑、归档和恢复都在 `PATCH /charts/:id` 中提交所读取的 `expectedRevision`，与 MCP 共用 CAS。复用 `DashboardsService.bump` 的条件更新模式。冲突时 Web 返回 HTTP 409 和 `REVISION_CONFLICT`，MCP 返回 HTTP 200、`isError: true` 和同一业务错误码。客户端重新读取后再提交。 [DashboardsService](../apps/server/src/modules/dashboards/dashboards.service.ts)
- 更新、归档和恢复在事务内按 `spaceId + chartId + expectedRevision` 原子实施状态变更并递增版本。需要修改查询时，同一事务创建新的 `QueryDefinition` 并更新关联。已归档且版本匹配的重复归档保留原 `archivedAt` 和版本。恢复仅通过 Web。
- **Web 编辑与保存。** 编辑器以详情中的完整 SQL `spec` 和加载草稿时的 `revision` 为基准。仅改名称或展示时，`PATCH` 只提交变更字段与 `expectedRevision`，保留原查询定义。修改查询时从原 `spec` 应用用户的显式编辑，保留未改动的参数声明、结果映射和日期窗口，校验完整定义及相关数据绑定后一并保存。若原配置与新 SQL 不兼容，提示用户修正后再保存。用户主动重新载入草稿时，才用最新详情替换草稿及其基准版本。 [ChartEditorPage](../apps/web/src/pages/ChartEditorPage.tsx)
- 详情返回 `specRedacted: true` 时，编辑器只开放该用户有权保存的名称和展示字段，查询编辑区域提示权限受限。后续读取或保存响应变为脱敏时，清除编辑器已有的 SQL 草稿及定义缓存。
- **Web 看板结果失效。** 刷新、重新获取详情或轮询结果时，若收到 `specRedacted: true`、权限拒绝、资源不可见或 `RESULT_EXPIRED`，立即移除受影响的结果行、图形、最近结果摘要和客户端结果缓存，并取消相关在途读取，忽略失效前发起的迟到响应。权限或可见性失效时显示相应提示。结果过期时清空旧结果后可重新执行，只有新请求成功后才恢复渲染。暂时性网络故障仍可沿用上一次成功结果。 [BoardChart](../apps/web/src/components/BoardChart.tsx)
- **最近结果指针。** 给图表增加 `executionRevision @default(1)`。实际归档、恢复或变更 `display.kind` 时，在同一事务递增该版本并清理最近结果指针。Web 和 MCP 受理执行时，从同一次图表读取取得并持久化 `queryId`、`executionRevision` 和规范化后的 `display.kind`。成功终态事务仅在查询版本和执行版本仍匹配且图表未归档时更新最近结果指针。条件检查和指针写入通过对同一图表行加锁或等效的原子条件写入与图表变更串行化。旧任务可保存自身成功结果供 §5.2 授权后的历史读取。缺少受理快照的旧任务不能更新指针。

### 5.4 删除交互

- 试点客户端在归档前根据 `get_chart` 的结果向用户展示图表名称、链接、`revision` 及引用数并确认。用真实客户端验收该交互后再发放归档 scope，服务端通过工具描述和 `destructiveHint: true` 提示操作影响。
- 已有会话登录用户可通过图表管理恢复；MCP 不提供恢复工具。

### 5.5 幂等

- 图表写入复用 `IdempotentMutation`，按空间、操作者、操作和客户端请求键去重。`run_chart` 使用附录 B 的 `RunChartIdempotency`，去重范围包含 `apiKeyId`。请求摘要包含适用的目标 ID、`expectedRevision` 和规范化输入。对象键排序，区分 `null` 与省略，数字按 JSON 稳定序列化。动态日期默认值只在首次受理时求值，并随执行记录保存。
- 业务写入、幂等记录与成功受理审计同事务提交。同键同请求先重新鉴权，再返回已登记的资源或执行。同键异参返回 `IDEMPOTENCY_CONFLICT`，并发重试由唯一约束收敛。归档后的同键旧请求只读取当前资源状态，即使图表后来恢复也不再次归档。
- 首版幂等窗口为受理后的 24 小时，工具描述须公布该期限。`IdempotentMutation.expiresAt` 已存在，新增过期清理任务。执行记录至少保留至对应幂等记录过期，结果载荷按自己的有效期清理。窗口内的同键重试复用原执行及其状态，失败后重新执行需使用新请求键。

### 5.6 异步执行

- 把已提交的 `QueryExecution(queued)` 作为持久化队列。工作进程启动时并定期扫描，通过条件更新原子认领任务。请求进程可唤醒工作进程，提交后即使退出，已入队任务仍可被认领。
- 任务持久化执行截止时间。在认领后、发起数据库查询前，重新校验成员及数据集和字段权限，MCP 任务还须复核灰度授权和 Key。执行使用受理时绑定的查询版本和参数，结果校验使用受理时保存的 `display.kind`。缺少类型快照的待认领旧任务结束为 `failed`，错误码为 `INVALID_RESULT`，提示重新提交。权限失效时结束为 `denied` 并记录 `FORBIDDEN`，图表已归档时结束为 `failed` 并记录 `CHART_ARCHIVED`。
- 工作进程以条件更新将 `queued` 转为 `running`，并保存唯一的 `claimToken`。扫描回收逾期的 `queued` 或 `running` 任务，将其置为 `timed_out` 并记录 `QUERY_TIMEOUT`。在终态事务内，凭执行 ID、`claimToken`、`running` 和数据库当前时间早于截止时间的条件更新记录。命中一行后才可写入结果和最近结果指针。已发往源库的查询仍受驱动超时和可用的取消能力约束。首版逾期终止，已认领任务无需续租或重新认领。

### 5.7 审计与限流

- 记录请求标识、空间、操作者、Key ID、工具、目标 ID、结果状态、错误码和耗时。建议给 `AuditEvent` 增加 `requestId`、`errorCode` 列；至少写入 `details` JSON。创建图表、执行任务均标记 `origin=mcp`。[Prisma Schema](../apps/server/prisma/schema.prisma)
- 每次调用更新 `ApiKey.lastUsedAt`，可做分钟级节流，避免写放大。审计页面按当前成员和 Key 查询调用历史；无有效身份的认证失败只写脱敏服务日志。
- 审计和日志共享安全字段投影，允许记录请求标识、空间或 Key ID、工具、目标 ID、数据库类型、稳定错误码、状态和耗时。驱动异常只用于内部分类，日志禁止传入原始 `message`、`stack`、异常对象、SQL、参数、结果、凭据或请求头。替换 `DatasetsService` 现有查询异常日志，并检查应用、SDK、代理和审计写入路径。 [DatasetsService](../apps/server/src/modules/datasets/datasets.service.ts)
- `/mcp` 在校验 Key 前按可信代理确定的客户端地址限流。直连时使用连接对端地址，只在信任代理配置命中时采用代理转发的地址。认证后再独立按 Key 限流。两种限额均返回 HTTP 429、`RATE_LIMITED` 和 `Retry-After`。单实例可使用进程内计数，多实例使用共享计数。

## 6. 实施顺序

| 阶段                | 工程任务                                                                                                                                                                                                                                | 完成条件                                                                                                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 接通 MCP 和身份  | 在测试环境验证 SDK 和挂载方式，实施 Key、空间 scope 配置、共享调用身份和审计，接通只读工具。                                                                                                                                            | 测试空间的客户端用 Bearer 调用只读工具，非试点空间、未开放 scope、失效 Key 和停用成员被拒绝。                                                                                                               |
| 2. 打通图表增删改查 | 实施共享图表服务、分页和投影、SQL 子集、Web/MCP CAS、Web SQL 编辑保存、幂等和归档流程。落实 §5.2 的数据库最小权限、SQL 依赖校验、详情脱敏、执行来源记录和历史结果复核。盘点并处理存量 Web SQL，演练字段授权切换与回滚及数据源映射切换。 | 测试环境可查找、创建、更新和归档，Web 可恢复。并发冲突符合契约，归档确认通过客户端验收。Web 保存保留完整 SQL 配置，撤权后详情及写入响应脱敏，映射切换期间查询与结果版本一致，切换和回滚均通过库存看板回归。 |
| 3. 查询数据与灰度   | 实施持久化队列、身份复核、截止时间和终态更新，接通执行来源、Key 归属、最近结果指针条件写入、MCP 共享结果复核和截断、限流及接入页。按 §5.2 完成字段授权切换，再按空间逐批开启 scope。                                                    | 真实客户端完成图表及结果流程。验证同用户不同 Key、撤权、空间退出试点、任务中断和超时，Web、CSV 与 MCP 读取采用一致的数据授权规则。                                                                          |

阶段 1 完成附录 C 的解析器验证并锁定依赖，阶段 2 按附录 B 实施和演练迁移，并通过绑定视图底层字段授权和已打开看板的旧结果清理验收。阶段 3 须通过 Web/MCP 执行快照、展示类型变更后的最近结果指针和三库验收。

先在测试环境联调。通过 §5.2.1–§5.2.3 的切换、回滚和兼容性验收，并完成生产字段授权切换后，为试点空间配置 `dataset:read` 和 `chart:read`。完成 Web 保存兼容、共享结果读取和异步执行验收后，再在空间配置中开放 `chart:create`、`chart:update` 和 `chart:execute`。归档确认交互验收通过后开放 `chart:archive`。配置在各实例生效后，成员才可签发带对应 scope 的 Key。出现异常时可收回空间的 scope、关闭入口或撤销受影响的 Key。已创建图表可继续在 Web 管理。

## 7. 验收清单

- [ ] 用真实 Key 在试点 AI 客户端连接 MCP、发现工具并完成调用。接入页面显示实际地址、Key 最后使用时间和调用记录，撤销后下一次调用即失效。
- [ ] 现代 `2026-07-28` 客户端完成 `server/discover`、`tools/list`、`tools/call` 和结构化结果；旧版 `initialize` 客户端走兼容路径；`MCP-Protocol-Version`/`Mcp-Method`/`Mcp-Name`/`_meta` 校验通过。
- [ ] 无 Cookie 的 Bearer 请求可以穿过全局 SessionGuard 和 `API_PREFIX`；无效 Origin 返回 403，GET/DELETE 返回 405，超限 body 和限流返回预期状态。
- [ ] 从数据集目录找到有权限的日期和指标字段，创建一张销售趋势图。在 Web 打开返回链接，核对名称、图形和查询定义。
- [ ] AI 按名称查找图表，按 ID 读取详情并改名或更新 SQL。Web 编辑、归档或恢复先提交时，MCP 使用旧版本得到 HTTP 200、`isError: true` 和 `REVISION_CONFLICT`。MCP 先修改时，使用旧版本的 Web 写入得到 HTTP 409 和同一错误码。重复提交同一创建请求只生成一张图。
- [ ] 用 MCP 创建带自定义参数、结果映射及非默认日期窗口的 SQL 图表。在 Web 只改名称或展示后，查询版本、配置和执行结果保持一致。编辑兼容的 SQL 后保留原参数、映射和窗口。原配置与新 SQL 不兼容时，提示修正并保留已保存版本。草稿打开后由 MCP 修改 SQL，确认后台重新拉取详情后旧草稿仍收到版本冲突。
- [ ] AI 在用户确认后归档有看板引用的图表。默认列表隐藏该图表，看板卡片提示已归档。在 Web 恢复后重新出现在默认列表；同 Key 旧请求重试保持幂等且不重写 `archivedAt`。
- [ ] 分别提交 Web 与 MCP 执行，让图表在旧任务完成前归档并恢复。旧任务成功后最近结果指针保持为空或仍指向恢复后提交的新任务。并发完成与归档时，归档后指针为空。
- [ ] 分别提交 Web 与 MCP 执行，在认领前变更 `display.kind` 并保持 `queryId` 不变。验证已存在的最近结果指针被清除，旧任务仍按受理时的类型校验，成功结果仅可通过历史读取。覆盖类型改回原值、旧任务晚于新任务完成，以及仅改名后任务仍可更新指针。
- [ ] AI 执行已保存的 SQL 图表并读取结果。验证参数无效、查询超时、结果过期、权限收回、101–10,000 行截断和超过 10,000 行/10 MB 失败。
- [ ] 在 SQLite、MySQL 和 PostgreSQL 分别执行附录 C 的矩阵。MCP 创建或更新 SQL、运行图表时，拒绝超出子集、无法绑定或引用未授权字段的查询。Web 兼容查询按 §5.2 的矩阵验收。
- [ ] 字段迁移保留原有显式名单，旧空名单只回填非敏感字段，回填后空名单不给予字段权限，管理员也须显式获得敏感字段授权。
- [ ] 在测试环境演练切换与回滚。回填期间验证旧实例无法处理数据请求、授权写入已冻结。切换后撤销最后一条字段授权，验证回滚前后均无法读取该数据集的字段。
- [ ] 上线切换前在测试环境验证撤权。收回参与投影、筛选、分组、排序或聚合的字段权限后，Web 保存图表执行和数据集 `mode: 'sql'` 即时查询在发起数据库查询前被拒绝。Web 结果、CSV 和 MCP 结果读取被拒绝，Web 执行状态和图表最近结果摘要不披露参数、行数及来源。无法重建依赖的旧结果要求重新执行。
- [ ] 对绑定视图保留输出字段授权，撤销一个仅参与嵌套视图内部筛选的底层字段授权。验证 Web/MCP 执行在访问数据源前被拒绝，SQL 详情脱敏，已有 Web/MCP 结果及 CSV 下载被拒绝。保持输出列不变并变更视图定义后，验证旧结果需要重跑。缺少完整底层依赖的视图不可用于执行。
- [ ] 对有编辑权的图表创建者撤销 SQL 依赖字段权限。Web `GET /charts/:id`、仅改名或展示的 `PATCH /charts/:id` 和 MCP `get_chart` 均返回 `spec: null, specRedacted: true`。验证改名和展示变更仍可保存，查询版本保持原值，页面清除旧 SQL 草稿。Web 创建和更新成功时均经过共享详情投影，具备完整授权时仍返回完整定义。
- [ ] 保持数据集 ID 和字段名称不变，更换底层表、视图或连接目标。验证新结果可按新映射生成，旧结果和 CSV 要求重跑，执行状态省略参数、行数和来源，图表响应隐藏整个最近结果摘要。对存量结果分别验证具有完整执行时映射证据和缺少该证据的情况。
- [ ] 保持 Web 看板打开且已显示结果，分别模拟字段撤权和数据源映射切换，再刷新或重新获取详情。验证收到脱敏、权限拒绝或结果过期响应后，旧图形、行、摘要和缓存立即清空。随后送达的旧请求响应无法恢复显示，映射切换后只有新查询成功才重新渲染。
- [ ] 在旧查询运行时启动同名视图替换演练，同时保留一条尚未认领的任务。验证物理变更前旧查询已排空或取消，维护期间相关入口暂停且工作进程不认领任务。恢复后各实例使用新版本，待执行任务重新校验，结果记录实际使用的版本。模拟核验失败，确认入口保持暂停。
- [ ] 核对存量 Web SQL 盘点记录。用同一数据和日期窗口在切换前、切换后及回滚后运行库存看板，核对结果列、关键聚合和渲染。撤销参与聚合或筛选的字段权限后，验证新版本和回滚版本均在发起查询前拒绝执行。
- [ ] 非试点空间无法签发 Key。仅开放读 scope 时，直接调用 Web 签发接口申请写入、执行或归档 scope 被拒绝。缩减空间 scope 后，已有 Key 的工具清单随之收缩，直接调用对应工具返回 HTTP 403，排队中的执行任务在查询前进入 `denied`。空间退出试点后，已有 Key 调用 `/mcp` 返回 HTTP 403。
- [ ] 同一 Key 并发重试只创建一条执行。同用户不同 Key 使用同一请求键各自获得自己的执行记录，交叉读取返回 `NOT_FOUND`。
- [ ] 只读 Key 无法写入；非创建者/非管理员无法修改或归档他人图表；跨空间 ID 返回 `NOT_FOUND`；无权成员不通过 `list_charts`/`get_chart` 获取 SQL 定义或 JS 脚本。
- [ ] 模拟入队事务提交后、认领前退出，重启后未超时任务可认领。排队期间撤销 Key 或字段权限后任务进入 `denied`。运行中超时的任务在进程在线时也能回收，迟到的工作进程不能写入成功结果或最近结果指针。
- [ ] 运行 `pnpm --filter datacube-server run test`、`pnpm lint`、`pnpm type-check`，补充基于真实 HTTP 和临时数据库的 MCP 集成测试，并记录试点客户端与 Web 的联调结果。
- [ ] 对八个工具校验 `outputSchema`、结构化结果和旧版客户端实际读到的 JSON 文本。检查业务错误没有结构化结果，认证及限流响应没有工具结果封套。覆盖结果轮询各状态和三种 64 KiB 边界（刚好达限、首行超限、零行元数据超限），并用多字节文本检查字节计数。
- [ ] 用独立于 Web 白名单的 MCP Origin 验证 `OPTIONS` 与 `POST`，检查 MCP 请求头、跨域错误响应及 challenge 可见性。验证无效 Key 在未触及认证前限额时返回 401，触及限额后返回 429，合法 Key 单独触及按 Key 限额时返回 429。检查 `Retry-After`、scope 不足的 403 和业务拒绝的 HTTP 200。
- [ ] 拒绝孤立归档 scope 的配置和签发。合法归档 Key 的 `get_chart`、`delete_chart` 与 Web 详情均返回真实引用数，至少验证两个看板各有一张卡片。MCP 列表和详情均无 `latest`。验证仅执行 Key 可执行授权图表，并拒绝跨空间 ID。
- [ ] 让工作进程认领后退出，确认任务至截止时间进入 `timed_out`，不重新认领。分别用错误的认领标识和超时前取得的合法标识尝试提交，确认两者都不能落库结果或更新指针。按附录 B 从旧库跑迁移及兼容回滚。
- [ ] 注入包含专用标记的驱动异常（分别放在消息和堆栈），核对应用、SDK、代理日志和审计详情。安全诊断字段可用于关联请求，SQL 字面量、参数、结果及凭据标记均未写入。

## 附录 A 工具结果与 HTTP 契约

**工具成功。** HTTP 200 返回 `CallToolResult`。工具注册表为每个工具注册一个成功对象 `outputSchema`。`structuredContent` 为该对象，`content` 包含一个 `{type: "text", text: JSON.stringify(structuredContent)}` 文本块，便于旧客户端取得完整结果。支持 `resultType` 的协议版本使用 `"complete"`，旧版封套由 SDK 兼容。

**业务错误。** HTTP 200 返回 `isError: true`，`content` 的单个文本块为序列化的 `{"ok":false,"error":{"code":"…","message":"…"}}`，省略 `structuredContent`。成功 Schema 只接收 `ok: true`。未注册的工具或错误的 JSON-RPC 请求结构走 SDK 的协议错误；已注册工具的参数值校验失败走 `INVALID_ARGUMENT` 工具错误。错误文案经安全投影。

### A.1 成功 Schema

下表定义注册表的必填字段和类型。成功 Schema 的根为对象，所有分支均要求 `ok` 为常量 `true`，并禁止表中未声明的字段。可空字段使用 JSON `null`，状态分支使用 `oneOf`。共享对象同样按字段白名单生成 Schema。

| 工具                           | 除 `ok` 外的字段                                                                                                                                                                                                                                                                                                 |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_datasets`                | `datasets: Dataset[]`，`nextCursor: string \| null`                                                                                                                                                                                                                                                              |
| `list_charts`                  | `charts: ChartSummary[]`，`nextCursor: string \| null`                                                                                                                                                                                                                                                           |
| `get_chart`                    | `chart: ChartSummary`，`display: Display`，`referencedBy: integer`，`spec: SqlChartSpec \| null`，`specRedacted: boolean`。有可披露定义时 `specRedacted` 为 `false`，其余情况为 `true`。                                                                                                                         |
| `create_chart`、`update_chart` | `chartId: string`，`revision: integer`，`queryVersionId: string`，`url: string`                                                                                                                                                                                                                                  |
| `delete_chart`                 | `chartId: string`，`revision: integer`，`archived: boolean`，`archivedAt: string \| null`，`referencedBy: integer`，`recoverable: boolean`，`url: string`。幂等重放按当前状态返回。                                                                                                                              |
| `run_chart`                    | `executionId: string`，`status: ExecutionStatus`                                                                                                                                                                                                                                                                 |
| `get_chart_result`             | 每个分支都有 `executionId: string` 和 `status: ExecutionStatus`。排队和运行仅返回这两项。失败、超时、拒绝和取消另返回 `errorCode: string \| null`。成功另返回 `columns: string[]`、`rows: Row[]`、`truncated: boolean`、`returnedRowCount: integer`、`actualTimeRange: TimeRange \| null`、`expiresAt: string`。 |

- `Dataset` 含字符串 `id`、`key`、`name`、`kind`，布尔值 `queryable`，可空字符串 `table`、`timeField`，以及 `fields` 数组。每个字段含字符串 `key`、`name`、`dataType` 和可空字符串 `unit`、`description`。
- `ChartSummary` 含字符串 `id`、`name`、`kind`、`dataset`、`queryVersionId`、`url`、`origin`，`source` 为 `sql` 或 `js`，另含 `archived: boolean`、`revision: integer`。`Display` 只含字符串 `kind` 和 `dataset`。`SqlChartSpec` 沿用服务端的 `source`、`datasetId`、`sql` 及可选的 `parameters`、`window`、`mapping`，以仓库内的图表定义约束生成 Schema。 [ChartSpec](../apps/server/src/modules/charts/chart-spec.ts)
- `ExecutionStatus` 取 `queued`、`running`、`succeeded`、`failed`、`timed_out`、`denied` 或 `cancelled`。`Row` 是以返回列为键的对象，单元值为字符串、数字、布尔值或 `null`。`TimeRange` 含 `start` 和 `end` 字符串，值为 ISO 日期或时间。有效期与归档时间使用 ISO 时间戳。
- 轮询先校验有效 Key、scope 和同空间同 Key 归属，再读取状态。非成功状态只披露上述最小字段，不依赖成功时才写入的来源证据。成功分支必须通过 §5.2 依赖复核和结果有效期检查。缺少结果或可信来源时返回业务错误 `RESULT_EXPIRED`。

### A.2 各工具示例

以下成功对象进入 `structuredContent`，失败对象进入 `isError: true` 的文本块。

| 工具               | 成功对象                                                                                                                                                                                                                                                                                               | 业务错误对象                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `list_datasets`    | `{"ok":true,"datasets":[],"nextCursor":null}`                                                                                                                                                                                                                                                          | `{"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"游标无效。"}}`                            |
| `list_charts`      | `{"ok":true,"charts":[],"nextCursor":null}`                                                                                                                                                                                                                                                            | `{"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"状态无效。"}}`                            |
| `get_chart`        | `{"ok":true,"chart":{"id":"c1","name":"销量","kind":"line","dataset":"销售","source":"sql","origin":"web","archived":false,"revision":1,"queryVersionId":"q1","url":"https://bi.example/charts/c1/edit"},"display":{"kind":"line","dataset":"销售"},"referencedBy":2,"spec":null,"specRedacted":true}` | `{"ok":false,"error":{"code":"NOT_FOUND","message":"图表不存在。"}}`                                 |
| `create_chart`     | `{"ok":true,"chartId":"c1","revision":1,"queryVersionId":"q1","url":"https://bi.example/charts/c1/edit"}`                                                                                                                                                                                              | `{"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"参数声明无效。"}}`                        |
| `update_chart`     | `{"ok":true,"chartId":"c1","revision":2,"queryVersionId":"q1","url":"https://bi.example/charts/c1/edit"}`                                                                                                                                                                                              | `{"ok":false,"error":{"code":"REVISION_CONFLICT","message":"请重新读取图表。"}}`                     |
| `delete_chart`     | `{"ok":true,"chartId":"c1","revision":3,"archived":true,"archivedAt":"2026-11-30T09:00:00Z","referencedBy":2,"recoverable":true,"url":"https://bi.example/charts"}`                                                                                                                                    | `{"ok":false,"error":{"code":"FORBIDDEN","message":"你无权归档该图表。"}}`                           |
| `run_chart`        | `{"ok":true,"executionId":"e1","status":"queued"}`                                                                                                                                                                                                                                                     | `{"ok":false,"error":{"code":"UNSUPPORTED_SQL_SCOPE","message":"此图表的 SQL 超出 MCP 执行范围。"}}` |
| `get_chart_result` | `{"ok":true,"executionId":"e1","status":"succeeded","columns":["value"],"rows":[{"value":23}],"truncated":false,"returnedRowCount":1,"actualTimeRange":null,"expiresAt":"2026-11-30T10:00:00Z"}`                                                                                                       | `{"ok":false,"error":{"code":"RESULT_EXPIRED","message":"请重新执行查询。"}}`                        |

### A.3 传输拒绝

这些拒绝使用 HTTP 状态和 JSON 错误体 `{"error":{"code":"…","message":"…"}}`。SDK 的协议错误保留 SDK 的 JSON-RPC 格式。

| 条件                            | HTTP | 错误码和响应头                                                                                                               |
| ------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------- |
| Origin 无效                     | 403  | `INVALID_ORIGIN`                                                                                                             |
| 缺少 Key                        | 401  | `UNAUTHENTICATED`，`WWW-Authenticate: Bearer`                                                                                |
| Key 无效、过期、撤销或成员停用  | 401  | `INVALID_KEY`，`WWW-Authenticate: Bearer error="invalid_token"`                                                              |
| 空间退出试点                    | 403  | `MCP_SPACE_DISABLED`                                                                                                         |
| 有效 scope 不满足已注册工具要求 | 403  | `INSUFFICIENT_SCOPE`，`WWW-Authenticate: Bearer error="insufficient_scope", scope="所需 scopes"`，按稳定顺序提供完整最小集合 |
| 触及认证前或按 Key 限额         | 429  | `RATE_LIMITED`，`Retry-After` 为可重试前的秒数                                                                               |

Bearer challenge 手段沿用标准头部。首版凭据为 DataCube 静态 Key，challenge 不包含 OAuth 发现参数，受控客户端按接入说明更换或重新签发 Key。 [MCP 授权规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#scope-challenge-handling)

## 附录 B 数据模型与迁移

平台元数据迁移以仓库的 Prisma SQLite schema 为基线。附录 C 的三种数据库是查询数据源。 [Prisma Schema](../apps/server/prisma/schema.prisma)

| 表                                          | 增量字段和索引                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Chart`                                     | 新增 `revision Int @default(1)`、`executionRevision Int @default(1)`，现有行初始化为 1。写入按空间、图表 ID 和读取的 `revision` 做条件更新，执行版本按 §5.3 递增。                                                                                                                                                                      |
| `QueryExecution`                            | 新增可空的 `deadlineAt DateTime?`、`claimToken String? @unique`、`acceptedDisplayKind String?`、`acceptedExecutionRevision Int?`。新任务受理必须写入截止时间和两个快照字段，认领时才写入 token。沿用 `queryId`、`origin`、`apiKeyId` 和 `parameters`。新增 `[status, deadlineAt]` 用于回收，沿用 `[status, createdAt]` 扫描待认领任务。 |
| `IdempotentMutation`、`RunChartIdempotency` | 图表创建、更新和归档沿用原主键。新增 `RunChartIdempotency`，主键为 `[spaceId, userId, apiKeyId, key]`，均非空，操作由表名固定。另存 `requestHash`、`executionId`、`createdAt`、`expiresAt`，索引 `expiresAt`。外键约束 Key 属于同一空间和用户、执行属于同一空间。在同一事务写入受理、幂等记录及审计，并由唯一约束收敛并发重试。         |
| `DatasetMappingVersion`                     | 新表保存不可变映射，主键为 `id`，唯一键为 `[spaceId, datasetId, version]`。保存连接 ID、类型、规范化物理对象标识、字段 ID 到物理列的映射 JSON、非密钥的目标指纹，视图另存定义指纹和审核记录。按空间和数据集建立外键。`Dataset.activeMappingVersionId` 可空，发布时原子切换，运行时要求表或视图数据集已有可验证的生效版本。              |
| `ViewDependency`                            | 新表保存审核后的依赖边。每条边含 `spaceId`、视图映射版本 ID、作用范围（`output` 或 `rows`）、适用的视图输出字段 ID（`rows` 为空）、底层映射版本 ID 和底层字段 ID。对视图版本和底层映射版本分别建索引。发布前验证同空间、字段归属、依赖完整、无环且每条链可到达基表。视图或底层对象变化时，为受影响的上层视图一并发布新版本。            |
| `AuditEvent`                                | 沿用现有表，`details` 固定包含 `requestId`、`errorCode` 和 `durationMs`，其余字段遵循 §5.7 允许列表。                                                                                                                                                                                                                                   |

`QueryExecution.provenance` 使用版本化 JSON。无实际时间范围时写入 `null`。`sources` 包含直接绑定的对象和实际依赖的底层对象，各对象分别记录自身映射版本和字段集合。出现未知版本或证据缺失时，按 §5.2 处理。该对象中的内部映射及字段 ID 供授权复核，MCP 结果按附录 A 投影。

```json
{
  "schemaVersion": 1,
  "queryId": "q1",
  "sources": [
    {
      "datasetId": "d1",
      "connectionId": "conn1",
      "object": { "kind": "table", "parts": ["sales_daily"] },
      "mappingVersionId": "map1",
      "fieldIds": ["f_day", "f_units"]
    }
  ],
  "requestedTimeRange": { "start": "2026-11-01", "end": "2026-11-30" },
  "actualTimeRange": null,
  "executedAt": "2026-11-30T09:00:00Z"
}
```

1. **扩展 schema。** 先添加表、可空字段和有默认值的版本列，保留现有幂等主键。用旧库副本验证旧版本可启动和读写，以及目标版本可识别旧记录。此时使用旧执行路径，关闭 MCP 及新队列入口。
2. **准备并核验回填。** 核验图表初始版本，盘点实际连接、表、视图和字段，写入初始映射版本及审核后的视图依赖。在 §5.2.1 维护窗口冻结授权并回填字段授权。历史执行仅在具有可靠的执行时证据时迁移来源。当前映射和当前授权不能当作历史证据。
3. **切换。** 按 §5.2.1 排空旧 API 和工作进程。对尚未结束且无法重建受理快照的旧记录按 §5.6 结束并提示重提，过期任务标记为超时。新工作进程只认领有完整受理快照和截止时间的任务。验证旧进程无法查询或落库，完成回归后恢复 Web，再开启 MCP 灰度。
4. **回滚。** 关闭 MCP 和新任务受理，排空或取消在途任务，隔离旧工作进程。保留增量列、表和已生效的字段授权、映射版本以及幂等记录。恢复服务的兼容版本必须保留字段授权、视图依赖核验、结果失效及 CAS 语义，并处理新版遗留任务。未满足 §5.2.1 回归门槛时，相关入口保持维护状态。

## 附录 C SQL 方言与验收矩阵

阶段 1 使用真实数据源选定并锁定解析器及方言适配。先验证实际驱动和服务使用的三种数据库版本、引用规则与参数绑定。验收原型必须针对驱动执行的语句证明对象解析一致，能区分 CTE、子查询、物理对象及别名，并能识别未支持的语法及节点。仅完成语法解析不足以开放数据源，必须验证字段授权和执行所用对象一致。各方言通过矩阵后才对生产启用。任何方言未通过时，首版三库目标仍未达成，变更支持范围须同步修订交付与验收。

| 数据源     | 核对对象与标识符                                                      | 用于人工审核登记的证据                                                |
| ---------- | --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| SQLite     | 实际只读连接指向的文件、数据库名、对象名和带引号列                    | 从绑定数据库的 `sqlite_schema` 读取实际视图定义。                     |
| MySQL      | 当前实例、明确的数据库名、带引号标识符及服务器大小写规则              | 用审核账号读取明确数据库下的 `SHOW CREATE VIEW`，核验定义及依赖对象。 |
| PostgreSQL | 当前实例、数据库、明确 schema 及实际 `search_path` 和标识符大小写规则 | 以实际对象标识读取 `pg_get_viewdef`，核对嵌套对象及其 schema。        |

用于执行与复核的证据须对应同一个物理目标。若读取定义需要单独的审核或元数据凭据，保持查询账号最小权限，并通过受控核验路径验证实际定义指纹。首版视图只接受逐个审核通过并发布依赖记录的对象。依赖不透明的函数或动态对象引用不进入首版视图清单。

| 必跑场景           | SQLite                                                                                    | MySQL                                      | PostgreSQL                                 |
| ------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------ |
| MCP 白名单         | 比较、绑定日期窗口、`IN`、`BETWEEN`、聚合、引号与别名                                     | 同左，含反引号和保留字                     | 同左，含双引号及大小写标识符               |
| 表列权限与失败语义 | 未授权物理列、限定名冲突、子集外语法、无法绑定                                            | 同左，增加同表名的不同数据库               | 同左，增加同表名的不同 schema              |
| Web 存量兼容       | 用库存和加工种子验证 CTE、JOIN、子查询、`CASE`、`BETWEEN`、`COUNT(*)`、聚合结果和权限拒绝 | 搭建等价数据和查询，用该方言验证结果及权限 | 搭建等价数据和查询，用该方言验证结果及权限 |
| Web 与 MCP 分流    | 同一 Web 合法 CTE/JOIN 在 Web 执行，MCP 拒绝受理并返回 `UNSUPPORTED_SQL_SCOPE`            | 同左                                       | 同左                                       |
| 视图与历史结果     | 嵌套筛选字段撤权、同名替换、旧映射失效、不完整依赖拒绝                                    | 同左                                       | 同左                                       |

Web 若保留 `COUNT(*)` 等行数聚合，必须登记并验证影响行集合的依赖，且数据集显式允许行数聚合。测试覆盖只有数据集权限、无相关字段权限的调用。存量查询走 §5.2.3 的盘点和迁移验收，未验证的方言或查询构造不可启用。
