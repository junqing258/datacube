# DataCube AI 接入与 MCP 服务规划

> 状态：待实施。本文约定首版范围、工具契约、授权与上线验收。
> 版本：v1.5 · 2026-11-30。补充 Web SQL 定义脱敏、数据源映射切换和存量 Web SQL 兼容验收。

## 1. 首版目标

用户在外部 AI 客户端连接 DataCube 后，可以查找数据集和图表、读取详情、创建图表、更新配置、归档图表，并通过返回的链接回到 DataCube 核对结果。对已保存的 SQL 图表，还可以按日期等已声明的参数查询数据并读取有限的结果。

- **删除沿用归档。** 归档后的图表从默认列表移除，引用它的看板保留卡片并显示已归档状态。用户可以在图表管理页恢复；MCP 首版不提供恢复。
- **SQL 图表**支持查询、创建、更新和归档。创建和更新必须通过 SQL 作用域、参数、数据集及字段授权校验；在字段级隔离完成前，不开放任意 SQL 写入。**现有 JS 图表**支持列表、详情、改名和归档；AI 写入或执行 JS 脚本留待单独设计发布和执行机制。
- 首版交付真实的「AI接入」页面、远程 MCP 服务和图表工具。业务知识工具、看板写入、Skill 包、OAuth 授权发现、执行取消和实时订阅进入后续迭代。外部客户端负责模型与对话。[产品方案](./产品方案.md)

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
- 采用以下任一方式，并在阶段 1 用真实 HTTP 验证：
  1. 通过 Express adapter 在 Nest 守卫和前缀之外挂载 SDK handler；或
  2. `setGlobalPrefix(..., { exclude: ['mcp'] })` + `@Public()` + 独立 `ApiKeyGuard`，并确保 Key 鉴权先于业务控制器执行。
- Nest 默认 `express.json` 会消费 body。SDK v2 的 `toNodeHandler` 需要原始 body 或显式 `parsedBody`；阶段 1 需确定 `bodyParser: false`、路由级 body parser 或传参方案。
- 服务使用 Streamable HTTP，由 SDK 接管协议请求、响应和错误。首版使用 JSON 响应（`responseMode: 'json'`）及无会话部署；校验传入的 `Origin`，无效时返回 403。GET/DELETE 返回 405。[Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
- 统一接入请求体上限、超时和按 Key 限流；TLS 在反向代理终止，代理需转发 `Authorization`、`Origin`、`MCP-Protocol-Version`、`Mcp-Method`、`Mcp-Name`。CORS 放行这些请求头。
- 新增环境配置：`MCP_ENABLED`（默认关闭）、`MCP_SPACE_SCOPES`（空间 ID 到已启用 scope 列表的 JSON 映射，默认空对象）、`MCP_PUBLIC_URL`、`WEB_BASE_URL`、`MCP_MAX_BODY_BYTES`、`MCP_REQUEST_TIMEOUT_MS`、`MCP_RATE_LIMIT_PER_MINUTE`，并写入 `apps/server/.env.example`。启动时校验映射格式和 scope 枚举。所有 API 实例和工作进程使用同一份配置。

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

工具通过 `tools/list` 提供描述、输入/输出 Schema 和注解。服务端在 `tools/call` 时独立校验身份、范围、参数和当前业务权限。成功返回 `structuredContent: { ok: true, ... }` 和简短文字；业务错误返回 HTTP 200 + `isError: true` + `{ ok: false, error: { code, message } }`；认证和传输错误走 HTTP 状态码。跨空间和无权发现的资源统一返回 `NOT_FOUND`。[MCP Tools 规范](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)

读工具设置 `readOnlyHint: true`。写工具设置 `readOnlyHint: false`，在约定的幂等期限内支持同参数重试，设置 `idempotentHint: true`。`create_chart` 仅新增记录，设置 `destructiveHint: false`。`update_chart`、`delete_chart` 会修改已有图表状态，`run_chart` 可能替换最近结果指针，这三个工具设置 `destructiveHint: true`。`delete_chart` 的描述和输出均说明操作可恢复。 [MCP ToolAnnotations](https://modelcontextprotocol.io/specification/2026-07-28/schema#toolannotations)

| 工具               | 主要输入                                                 | 主要输出与行为                                                                                                                                                                                                                                                               | Key 授权        |
| ------------------ | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `list_datasets`    | `cursor?`、`limit?`                                      | 分页返回可用数据集及字段。字段含 `key`、`name`、`dataType`、`unit`、`description`；数据集含 `id`、`key`、`name`、`kind`、`queryable`、`table`、`timeField`。默认 20 条，最多 100 条，游标按 `createdAt ASC, id ASC`。                                                        | `dataset:read`  |
| `list_charts`      | `keyword?`、`status?`、`cursor?`、`limit?`               | 返回 ID、名称、类型、来源、状态、`revision`、查询版本和 Web 链接。`status` 默认 `active`，另支持 `archived`、`all`；`keyword` 按名称包含匹配。返回元数据，不返回 SQL 定义或 JS 脚本。默认 20 条，最多 100 条；`updatedAt DESC, id DESC` 游标，先授权和筛选，再分页。         | `chart:read`    |
| `get_chart`        | `chartId`                                                | 返回详情、`revision`、查询版本、`display`、归档状态、看板卡片引用数和链接。SQL 定义仅当调用者具备主数据集及所需字段授权时返回；否则返回 `spec: null, specRedacted: true`。JS 图表只返回名称、类型、数据集、归档信息，不返回 `definition`/`scripts`。已归档图表可按 ID 读取。 | `chart:read`    |
| `create_chart`     | `name`、`display`、`spec`、`idempotencyKey`              | 仅创建 SQL 图表。校验 spec、SQL 表/列作用域、参数、数据集及字段授权后保存；服务标记 `origin=mcp`，返回 ID、`revision`、`queryVersionId` 和链接。                                                                                                                             | `chart:create`  |
| `update_chart`     | `chartId`、`expectedRevision`、`patch`、`idempotencyKey` | 按 `expectedRevision` 原子更新。SQL 可改名称、展示配置或完整查询定义；JS 仅改名。`patch` 不接受 `archived`，归档必须走 `delete_chart`。省略的顶层字段沿用原值；提供的 `display`/`spec` 按完整对象校验。返回新 `revision`；冲突返回 `REVISION_CONFLICT`。                     | `chart:update`  |
| `delete_chart`     | `chartId`、`expectedRevision`、`idempotencyKey`          | 归档图表。若已归档且 `expectedRevision` 匹配，保持原 `archivedAt` 和状态，不重复递增；否则按版本冲突处理。返回归档状态、`revision`、受影响的看板卡片引用数和管理链接。MCP 不提供恢复。                                                                                       | `chart:archive` |
| `run_chart`        | `chartId`、`parameters?`、`idempotencyKey`               | 对未归档的 SQL 图表提交异步执行，返回执行 ID 和状态。执行记录标记 `origin=mcp` 和 `apiKeyId`。同一 `idempotencyKey` 重试复用原执行记录。                                                                                                                                     | `chart:execute` |
| `get_chart_result` | `executionId`                                            | 返回状态。成功时附带列、有限结果行（100 行且不超过 64 KiB，超出标记 `truncated` 并返回 `returnedRowCount`）、实际时间范围、结果有效期。仅允许读取由同一 Key 发起、`origin=mcp` 的执行。仅在调用者仍拥有该次查询的全部数据依赖权限时返回结果。                                | `chart:execute` |

补充规则：

- `display` 实际只支持 `kind` 和 `dataset` 两个字段（`readDisplay` 会丢弃其他展示配置），工具 Schema 必须如实声明，不能承诺任意图表库配置。
- `list_charts` 与 `get_chart` 的可见性：图表元数据按空间 + `chart:read` 返回（看板卡片仍需展示名称）；SQL 定义属于数据内容，必须同时具备数据集和字段授权；JS 脚本永不通过 MCP 返回。若产品要求更严格的“无数据集权限即不可见”，在阶段 1 调整 `list_charts` 过滤。
- `create_chart` 仅接受 `source='sql'`；`api_snapshot`/`api_query` 数据集 `queryable: false`，不得创建 SQL 图表。`update_chart` 不得把 SQL 图表改为 JS 或接受 `archived`。`run_chart` 只执行未归档 SQL 图表。
- 结果截断是 MCP 读取投影，不是数据库执行上限：执行仍沿用现有 10,000 行/10 MB 上限；超过则返回 `RESULT_TOO_LARGE`/失败状态，不得静默返回空结果。后续可为 `origin=mcp` 的执行设置更低存储上限。
- 将执行参数 `parameters.startDay/endDay` 记录为请求的日期窗口。只有可从结果时间列可靠推导时，才返回实际时间范围并写入 `provenance`，否则实际范围返回 `null`。
- 历史结果按 §5.2 复核全部依赖。字段授权不足时返回 `FORBIDDEN`，数据集不可见时返回 `NOT_FOUND`。响应截断在授权通过后执行。
- 业务错误码固定如下；现有异常需按下表映射，未知异常返回 `INTERNAL_ERROR` 并记录日志：

| 场景                              | MCP 错误码                         |
| --------------------------------- | ---------------------------------- |
| 无/无效 Key、过期、撤销、成员停用 | HTTP 401（传输层，不进入工具结果） |
| Key 无 scope 或业务权限不足       | `FORBIDDEN`                        |
| 资源不存在、跨空间、无权发现      | `NOT_FOUND`                        |
| 参数、spec、display 不合法        | `INVALID_ARGUMENT`                 |
| 非 SQL 图表创建/执行              | `UNSUPPORTED_CHART_SOURCE`         |
| 非表数据集执行 SQL                | `UNSUPPORTED_DATASET_KIND`         |
| 图表已归档仍执行                  | `CHART_ARCHIVED`                   |
| `expectedRevision` 不匹配         | `REVISION_CONFLICT`                |
| 幂等键同键异参                    | `IDEMPOTENCY_CONFLICT`             |
| 结果过期                          | `RESULT_EXPIRED`                   |
| 结果超过执行或响应上限            | `RESULT_TOO_LARGE`                 |
| 查询结果不满足图表映射            | `INVALID_RESULT`                   |
| 查询超时                          | `QUERY_TIMEOUT`                    |
| 查询失败                          | `QUERY_FAILED`                     |
| 数据集或连接不可用                | `DATASET_UNAVAILABLE`              |
| 超过 Key 限额                     | `RATE_LIMITED`                     |
| 其他                              | `INTERNAL_ERROR`                   |

现有异常映射：`QUERY_KIND_UNSUPPORTED` → `UNSUPPORTED_CHART_SOURCE`；`INVALID_SPEC`/`INVALID_QUERY`/无 `code` 的 400 → `INVALID_ARGUMENT`；`INVALID_RESULT` 保留；`PERMISSION_DENIED` → `FORBIDDEN`；`DATASET_NOT_FOUND`/无 `code` 的 404 → `NOT_FOUND`；`DATASET_UNAVAILABLE`/`RESULT_TOO_LARGE`/`QUERY_TIMEOUT`/`QUERY_FAILED` 原样保留。

## 5. 权限、版本与审计

### 5.1 调用身份

- 每次请求从 Key 解析空间、用户和当前成员角色，检查 Key 到期、撤销和成员停用。空间和操作者由服务端确定。
- **灰度授权。** `MCP_ENABLED` 控制整个入口和新 Key 签发，`MCP_SPACE_SCOPES` 决定每个空间已开放的 scope。未配置或已移出映射的空间不能签发 Key，其已有有效 Key 请求 `/mcp` 返回 HTTP 403。有效权限取 Key scope、当前空间已开放 scope 和实时业务权限的交集。`tools/list` 只列出 Key 与空间均已开放的工具，`tools/call` 独立校验 scope 与业务权限，缺少 scope 时返回 `FORBIDDEN`。已有 Key 在新配置生效后受新范围约束，工作进程在发起数据库查询前按同一规则复核。要求立即吊销时，使用 Key 撤销接口。
- 抽出共享的 `InvocationIdentity`（`spaceId`、`userId`、`role`、`keyId`、`origin`），供 Web 会话和 MCP Key 共用；业务服务不再读取 Cookie。
- 创建图表校验数据集权限；更新和归档沿用创建者或空间管理员规则；执行记录写入 `origin` 与 `apiKeyId`。

### 5.2 数据可见性（首版必须补齐）

- **字段授权语义。** Web 与 MCP 共用字段授权规则。普通成员先通过数据集授权检查，再按 `FieldGrant` 过滤，空名单不给予字段权限。管理员可访问空间内的非敏感字段，敏感字段也须显式授权。只为原先依赖空名单回退的有效 `DatasetGrant` 回填非敏感字段，保留已有显式名单，更新 seed 和新建授权流程。切换和回滚按 §5.2.1 执行。 [DatasetsService](../apps/server/src/modules/datasets/datasets.service.ts)
- **SQL 授权。** 首版 MCP 对 SQLite、MySQL、PostgreSQL 使用同一个受限查询子集。支持单条 `SELECT`，只读主数据集绑定的单一表或视图，支持显式字段、列别名、绑定参数、比较和布尔条件、按字段分组、按字段或输出别名排序，以及 `SUM`、`COUNT(列)`、`AVG`、`MIN`、`MAX`。连接、子查询、CTE、集合运算、通配符和未列入名单的函数均拒绝。使用可解析目标方言的校验器，按物理表列解析所有依赖，包括投影、函数参数、筛选、分组和排序。解析失败或标识符无法唯一解析时拒绝。
- **执行校验。** MCP 创建或修改 SQL 时检查上述子集、表列授权及参数声明。披露 SQL 定义和执行已保存图表前，按当前权限重新校验，包括过去由 Web 创建的图表。各数据库使用最小权限的只读账号或视图，限制可调用的文件、网络及系统能力。Web 的保存图表执行和数据集读取（含 `mode: 'sql'` 的即时查询）必须在查询前证明并校验完整字段依赖。Web 可以保留能够可靠解析和授权的既有查询结构，无法证明依赖时拒绝执行。
- **图表与脚本。** Web 和 MCP 共用接收调用身份的 SQL 图表详情投影。每次响应前复核当前数据集及全部查询依赖字段权限。权限不足或无法证明依赖时，返回图表元数据及 `spec: null, specRedacted: true`。规则覆盖 Web `GET /charts/:id`、`POST /charts`、`PATCH /charts/:id` 和其他返回完整图表详情的路径，以及 MCP `get_chart`。脱敏时省略整份定义，包括 SQL 字面量、参数声明及默认值。有编辑权限的用户仍可仅提交名称或展示变更。`list_charts` 只返回元数据，JS 图表的 `definition`/`scripts` 不通过 MCP 返回。
- **执行来源。** 发起查询前解析并校验依赖，从同一份已校验的数据源配置发起查询。记录绑定的 `queryId`、数据集 ID、实际连接 ID、物理表或视图标识、数据源映射版本和实际依赖的 `DatasetField.id`。依赖覆盖影响输出值、行集合和聚合的字段。映射版本覆盖连接指向、表或视图绑定及字段到物理列的映射。成功时将依赖与结果一并提交。映射变更按 §5.2.2 执行。
- **历史结果。** MCP 结果读取、Web 结果与 CSV 下载共用校验，复核存储的映射版本、稳定字段 ID 及当前数据集和字段授权。映射变更或无法验证时，结果与下载接口返回 `RESULT_EXPIRED` 并要求重跑。存量结果仅在有可靠的执行时映射证据、可用绑定的查询版本重建完整依赖、且当前映射一致时可读。现有 `provenance.fields` 记录执行时可见字段，无法单独作为实际依赖证据。Web 执行状态和图表最近结果摘要披露参数、行数和来源前也须通过同一依赖校验。权限不足时执行状态按资源可见性返回 `FORBIDDEN` 或 `NOT_FOUND`。来源无法验证时，执行状态可提示重跑，省略参数、行数和来源。上述两种情况下均隐藏整个最近结果摘要。MCP 另查执行来源及 Key 归属。结果行、鉴权头、Key、连接凭据和 SQL 字面量不写入日志。
- 复用数据库驱动的查询超时和结果限额，并按 §5.6 设置覆盖排队到落库的执行截止时间。

#### 5.2.1 字段授权切换与回滚

1. 先部署数据库的向前兼容迁移，准备回填脚本、权限差异报告和具备新授权规则的回滚版本。按 §5.2.3 完成存量查询盘点和兼容性演练。
2. 生产切换使用维护窗口。关闭 MCP 入口和新 Key 签发，在入口暂停 Web 数据读取和查询提交，并冻结数据授权写入，包括管理接口、seed 和运维脚本。停止旧进程认领任务，等在途请求和查询排空或取消后下线旧 API 实例和工作进程。确认任何旧进程都无法访问业务数据库后，再根据冻结后的授权快照执行回填，核对显式授权保留情况与预期权限差异。
3. 启动使用显式字段授权、Web SQL 依赖校验、详情脱敏和历史结果复核的新实例。解除维护前，用受控测试成员和数据集验证撤销最后一条字段授权后无法继续读取字段及受影响的 SQL 定义，核对旧实例不可达，并执行存量看板回归。通过后恢复 Web 流量及授权写入，再按 §6 开放 MCP。
4. 切换后回滚时先关闭 MCP，并用同一维护方式隔离请求和任务。恢复服务的版本必须保留切换后的授权变更，继续执行空名单无字段权限、Web SQL 依赖校验、详情脱敏和历史结果复核，并通过存量看板回归。回滚版本无法满足这些条件时，相关入口继续处于维护状态，直到兼容版本通过验收。

#### 5.2.2 数据源映射切换

首版使用受影响数据源的维护窗口。修改连接目标、表或视图绑定、字段映射或同名替换底层对象前，暂停相关 Web/MCP 查询提交、即时读取、SQL 定义与历史结果披露，并暂停工作进程认领相关任务。等待已开始的请求和查询完成或取消，确认旧查询无法再发往数据源或提交结果后，再修改物理对象。

物理变更完成后发布新映射版本，刷新或重建各 API 实例及工作进程的连接和映射缓存。所有实例确认使用新版本且实际目标核验通过后恢复服务。维护前尚未认领的任务恢复时按当前映射重新解析和授权，记录实际使用的版本。发布或核验失败时保持受影响入口暂停。回退物理变更也按相同步骤发布新版本，每个版本只对应一次生效的映射。

#### 5.2.3 存量 Web SQL 兼容性

阶段 2 盘点生产启用的 Web SQL 图表和现有种子看板，按数据库方言和查询结构记录处理方式。能证明完整字段依赖的查询，由 Web 校验器继续支持。无法证明依赖的查询，提前迁移到可校验的 SQL 或明确绑定的视图，并校验迁移后数据权限和结果。每张仍启用的图表在切换前都须有已验证的处理方式。

将现有库存看板含 CTE、子查询和 JOIN 的定版查询纳入回归。用固定数据、日期窗口和有授权成员，核对切换前基准与切换及回滚后的结果列、关键聚合值和图表渲染。撤销参与计算或筛选的字段权限后，验证查询在访问数据源前被拒绝。

### 5.3 版本与归档

- 给 `Chart` 增加整数 `revision @default(1)` 并为现有图表初始化。Web 与 MCP 的图表写入均递增版本。
- REST 列表、详情及 MCP 图表工具返回 `revision`。Web 编辑、归档和恢复都在 `PATCH /charts/:id` 中提交所读取的 `expectedRevision`，与 MCP 共用 CAS。复用 `DashboardsService.bump` 的条件更新模式。冲突时 Web 返回 HTTP 409 和 `REVISION_CONFLICT`，MCP 返回 HTTP 200、`isError: true` 和同一业务错误码。客户端重新读取后再提交。 [DashboardsService](../apps/server/src/modules/dashboards/dashboards.service.ts)
- 更新、归档和恢复在事务内按 `spaceId + chartId + expectedRevision` 原子实施状态变更并递增版本。需要修改查询时，同一事务创建新的 `QueryDefinition` 并更新关联。已归档且版本匹配的重复归档保留原 `archivedAt` 和版本。恢复仅通过 Web。
- **Web 编辑与保存。** 编辑器以详情中的完整 SQL `spec` 和加载草稿时的 `revision` 为基准。仅改名称或展示时，`PATCH` 只提交变更字段与 `expectedRevision`，保留原查询定义。修改查询时从原 `spec` 应用用户的显式编辑，保留未改动的参数声明、结果映射和日期窗口，校验完整定义及相关数据绑定后一并保存。若原配置与新 SQL 不兼容，提示用户修正后再保存。用户主动重新载入草稿时，才用最新详情替换草稿及其基准版本。 [ChartEditorPage](../apps/web/src/pages/ChartEditorPage.tsx)
- 详情返回 `specRedacted: true` 时，编辑器只开放该用户有权保存的名称和展示字段，查询编辑区域提示权限受限。后续读取或保存响应变为脱敏时，清除编辑器已有的 SQL 草稿及定义缓存。
- **最近结果指针。** 给图表增加归档状态版本 `archiveRevision @default(1)`，在实际归档或恢复时随状态转换递增。Web 和 MCP 提交执行时持久化同一次图表读取所得的 `queryId` 与 `archiveRevision`。成功终态事务中，仅当这两个值仍匹配且图表未归档时才更新最近结果指针。条件检查和指针写入通过对同一图表行加锁或等效的原子条件写入与图表变更串行化。条件不满足时，任务可保存自身成功结果，历史读取仍遵循 §5.2。缺少受理时归档状态版本的旧任务只允许保存自身结果。

### 5.4 删除交互

- 试点客户端在归档前根据 `get_chart` 的结果向用户展示图表名称、链接、`revision` 及引用数并确认。用真实客户端验收该交互后再发放归档 scope，服务端通过工具描述和 `destructiveHint: true` 提示操作影响。
- 已有会话登录用户可通过图表管理恢复；MCP 不提供恢复工具。

### 5.5 幂等

- 图表写入复用 `IdempotentMutation`，按空间、操作者、操作和客户端请求键去重。`run_chart` 的数据库唯一键还包含 `apiKeyId`。请求摘要包含目标 ID、适用的 `expectedRevision` 和规范化输入。对象键排序，区分 `null` 与省略，数字按 JSON 稳定序列化。动态日期默认值只在首次受理时求值，并随执行记录保存。
- 业务写入、幂等记录与成功受理审计同事务提交。同键同请求先重新鉴权，再返回已登记的资源或执行。同键异参返回 `IDEMPOTENCY_CONFLICT`，并发重试由唯一约束收敛。归档后的同键旧请求只读取当前资源状态，即使图表后来恢复也不再次归档。
- 首版幂等窗口为受理后的 24 小时，工具描述须公布该期限。`IdempotentMutation.expiresAt` 已存在，新增过期清理任务。执行记录至少保留至对应幂等记录过期，结果载荷按自己的有效期清理。窗口内的同键重试复用原执行及其状态，失败后重新执行需使用新请求键。

### 5.6 异步执行

- 把已提交的 `QueryExecution(queued)` 作为持久化队列。工作进程启动时并定期扫描，通过条件更新原子认领任务。请求进程可唤醒工作进程，提交后即使退出，已入队任务仍可被认领。
- 任务持久化执行截止时间。在认领后、发起数据库查询前，重新校验 MCP 灰度授权、Key、成员及数据集和字段权限，使用排队时绑定的查询版本和参数。权限失效时结束为 `denied` 并记录 `FORBIDDEN`，图表已归档时结束为 `failed` 并记录 `CHART_ARCHIVED`。
- 启动及运行期间回收超出截止时间的 `queued` 和 `running` 记录并标记为 `timed_out`，错误码为 `QUERY_TIMEOUT`。对已经开始的查询，沿用驱动超时并在可用时取消。工作进程仅能为自己认领且仍在截止时间内的 `running` 记录提交终态，成功结果和最近结果指针与终态同事务落库。迟到的结果不能覆盖超时状态。首版不自动重新运行已认领的任务。

### 5.7 审计与限流

- 记录请求标识、空间、操作者、Key ID、工具、目标 ID、结果状态、错误码和耗时。建议给 `AuditEvent` 增加 `requestId`、`errorCode` 列；至少写入 `details` JSON。创建图表、执行任务均标记 `origin=mcp`。[Prisma Schema](../apps/server/prisma/schema.prisma)
- 每次调用更新 `ApiKey.lastUsedAt`，可做分钟级节流，避免写放大。审计页面按当前成员和 Key 查询调用历史；无有效身份的认证失败只写脱敏服务日志。
- 按 Key 限流，超限返回 HTTP 429 和 `RATE_LIMITED`。首版若为单实例内存限流，需在文档和部署说明中注明；多实例需共享存储。

## 6. 实施顺序

| 阶段                | 工程任务                                                                                                                                                                                                                                | 完成条件                                                                                                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 接通 MCP 和身份  | 在测试环境验证 SDK 和挂载方式，实施 Key、空间 scope 配置、共享调用身份和审计，接通只读工具。                                                                                                                                            | 测试空间的客户端用 Bearer 调用只读工具，非试点空间、未开放 scope、失效 Key 和停用成员被拒绝。                                                                                                               |
| 2. 打通图表增删改查 | 实施共享图表服务、分页和投影、SQL 子集、Web/MCP CAS、Web SQL 编辑保存、幂等和归档流程。落实 §5.2 的数据库最小权限、SQL 依赖校验、详情脱敏、执行来源记录和历史结果复核。盘点并处理存量 Web SQL，演练字段授权切换与回滚及数据源映射切换。 | 测试环境可查找、创建、更新和归档，Web 可恢复。并发冲突符合契约，归档确认通过客户端验收。Web 保存保留完整 SQL 配置，撤权后详情及写入响应脱敏，映射切换期间查询与结果版本一致，切换和回滚均通过库存看板回归。 |
| 3. 查询数据与灰度   | 实施持久化队列、身份复核、截止时间和终态更新，接通执行来源、Key 归属、最近结果指针条件写入、MCP 共享结果复核和截断、限流及接入页。按 §5.2 完成字段授权切换，再按空间逐批开启 scope。                                                    | 真实客户端完成图表及结果流程。验证同用户不同 Key、撤权、空间退出试点、任务中断和超时，Web、CSV 与 MCP 读取采用一致的数据授权规则。                                                                          |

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
- [ ] AI 执行已保存的 SQL 图表并读取结果。验证参数无效、查询超时、结果过期、权限收回、101–10,000 行截断和超过 10,000 行/10 MB 失败。
- [ ] 在首版支持的数据库上验证合法销售趋势查询。创建、更新和执行均拒绝超出 SQL 子集的查询、无法解析的标识符和引用未授权字段的查询。存量 SQL 走同一 MCP 执行校验。
- [ ] 字段迁移保留原有显式名单，旧空名单只回填非敏感字段，回填后空名单不给予字段权限，管理员也须显式获得敏感字段授权。
- [ ] 在测试环境演练切换与回滚。回填期间验证旧实例无法处理数据请求、授权写入已冻结。切换后撤销最后一条字段授权，验证回滚前后均无法读取该数据集的字段。
- [ ] 上线切换前在测试环境验证撤权。收回参与投影、筛选、分组、排序或聚合的字段权限后，Web 保存图表执行和数据集 `mode: 'sql'` 即时查询在发起数据库查询前被拒绝。Web 结果、CSV 和 MCP 结果读取被拒绝，Web 执行状态和图表最近结果摘要不披露参数、行数及来源。无法重建依赖的旧结果要求重新执行。
- [ ] 对有编辑权的图表创建者撤销 SQL 依赖字段权限。Web `GET /charts/:id`、仅改名或展示的 `PATCH /charts/:id` 和 MCP `get_chart` 均返回 `spec: null, specRedacted: true`。验证改名和展示变更仍可保存，查询版本保持原值，页面清除旧 SQL 草稿。Web 创建和更新成功时均经过共享详情投影，具备完整授权时仍返回完整定义。
- [ ] 保持数据集 ID 和字段名称不变，更换底层表、视图或连接目标。验证新结果可按新映射生成，旧结果和 CSV 要求重跑，执行状态省略参数、行数和来源，图表响应隐藏整个最近结果摘要。对存量结果分别验证具有完整执行时映射证据和缺少该证据的情况。
- [ ] 在旧查询运行时启动同名视图替换演练，同时保留一条尚未认领的任务。验证物理变更前旧查询已排空或取消，维护期间相关入口暂停且工作进程不认领任务。恢复后各实例使用新版本，待执行任务重新校验，结果记录实际使用的版本。模拟核验失败，确认入口保持暂停。
- [ ] 核对存量 Web SQL 盘点记录。用同一数据和日期窗口在切换前、切换后及回滚后运行库存看板，核对结果列、关键聚合和渲染。撤销参与聚合或筛选的字段权限后，验证新版本和回滚版本均在发起查询前拒绝执行。
- [ ] 非试点空间无法签发 Key。仅开放读 scope 时，直接调用 Web 签发接口申请写入、执行或归档 scope 被拒绝。缩减空间 scope 后，已有 Key 的工具清单随之收缩，直接发起对应工具调用被拒绝，排队中的执行任务在查询前进入 `denied`。空间退出试点后，已有 Key 调用 `/mcp` 返回 HTTP 403。
- [ ] 同一 Key 并发重试只创建一条执行。同用户不同 Key 使用同一请求键各自获得自己的执行记录，交叉读取返回 `NOT_FOUND`。
- [ ] 只读 Key 无法写入；非创建者/非管理员无法修改或归档他人图表；跨空间 ID 返回 `NOT_FOUND`；无权成员不通过 `list_charts`/`get_chart` 获取 SQL 定义或 JS 脚本。
- [ ] 模拟入队事务提交后、认领前退出，重启后未超时任务可认领。排队期间撤销 Key 或字段权限后任务进入 `denied`。运行中超时的任务在进程在线时也能回收，迟到的工作进程不能写入成功结果或最近结果指针。
- [ ] 运行 `pnpm --filter datacube-server run test`、`pnpm lint`、`pnpm type-check`，补充基于真实 HTTP 和临时数据库的 MCP 集成测试，并记录试点客户端与 Web 的联调结果。
