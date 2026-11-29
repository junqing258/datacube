# DataCube AI 接入与 MCP 服务规划

> 状态：待实施。本文约定首版范围、工具契约与上线验收。

## 1. 首版目标

用户在外部 AI 客户端连接 DataCube 后，可以查找图表、读取详情、创建图表、更新配置、删除图表，并通过返回的链接回到 DataCube 核对结果。对已保存的 SQL 图表，还可以按日期等已声明的参数查询数据并读取有限的结果。

- **删除沿用归档。** 归档后的图表从默认列表移除，引用它的看板保留卡片并显示已归档状态。用户可以在图表管理页恢复。
- **SQL 图表**支持完整的查询、创建、更新和归档流程。**现有 JS 图表**支持列表、详情、改名和归档。AI 写入或执行 JS 脚本留待单独设计发布和执行机制。
- 首版交付真实的「AI接入」页面、远程 MCP 服务和图表工具。业务知识工具、看板写入和独立 Skill 包进入后续迭代。外部客户端负责模型与对话。[产品方案](./产品方案.md)

## 2. 现状与复用点

| 现有能力                                                                                                                                    | 首版需要补齐的工作                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 图表 REST API 已支持列表、详情、创建、更新和归档。修改查询定义会创建新的 `QueryDefinition`，修改查询或归档会清理最近结果指针。              | MCP 直接调用 Nest 服务。补充授权后的查询投影、分页、共享归档逻辑和并发校验。创建时由服务标记 `origin=mcp`。 [ChartsService](../apps/server/src/modules/charts/charts.service.ts)                                                                                                     |
| 数据集服务按空间成员、数据集及字段授权提供目录和执行。SQL 图表已有异步执行和结果存储，JS 图表在浏览器取数并处理。                           | 复用数据集目录、SQL 校验及执行服务。补齐 MCP 对已保存图表、执行记录及历史结果的权限检查和来源标记。 [DatasetsService](../apps/server/src/modules/datasets/datasets.service.ts) · [ExecutionsService](../apps/server/src/modules/executions/executions.service.ts)                    |
| Prisma 已有 `ApiKey`、`ApiKeyScope`、`AuditEvent`、`IdempotentMutation`。Web 当前通过会话 Cookie 鉴权，「AI接入」页使用演示地址和模拟 Key。 | 接通 Key 的发放、管理和验证，替换页面演示数据。抽出业务服务所需的调用身份，供 Web 会话和 MCP Key 共用。 [Prisma Schema](../apps/server/prisma/schema.prisma) · [SessionGuard](../apps/server/src/modules/auth/session.guard.ts) · [AI接入页](../apps/web/src/pages/AiAccessPage.tsx) |

## 3. MCP 服务与接入页面

- 在 `apps/server/src/modules/mcp/` 增加 Nest 模块，对外提供 HTTPS `/mcp`，在 Nest/Express 中显式处理全局 API 前缀。服务使用 Streamable HTTP，由 SDK 接管协议请求、响应和错误。首版使用 JSON 响应及无会话部署，校验传入的 `Origin`，按当前请求验证身份。统一接入请求体上限、超时和按 Key 限流。[Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
- 在现有 CommonJS、TypeScript 7 和 Nest/Express 环境验证官方 TypeScript SDK v2，再锁定依赖版本。联调覆盖 `server/discover`、`tools/list`、`tools/call` 和结构化结果。以 `2026-07-28` 为协议基线，若试点客户端仍使用 `initialize` 握手，验证 SDK 的兼容路径并记录客户端实测版本。[协议版本说明](https://modelcontextprotocol.io/docs/2026-07-28/learn/versioning) · [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- 「AI接入」页展示当前部署的服务地址、已上线工具、试点客户端连接示例和调用记录。用现有 Web 会话保护 Key 列表、创建和撤销接口。Key 绑定当前空间与本人，创建时选择授权范围和到期时间，完整值仅展示一次，数据库保存摘要和展示前缀。轮换流程为创建新 Key、更新客户端、撤销旧 Key。
- 首版面向支持自定义 `Authorization: Bearer <DATACUBE_API_KEY>` 请求头的受控客户端。对仅支持 OAuth 授权发现的客户端，扩展阶段再接入企业身份提供方，补齐受保护资源元数据、令牌受众与成员映射。试点启动前确定一个实际使用的外部 AI 客户端，验收记录注明版本和凭据配置方式。[MCP 授权规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)

## 4. 工具契约

工具通过 `tools/list` 提供描述、输入输出 Schema 和只读、破坏性及幂等提示。服务端在 `tools/call` 时独立校验身份、范围和参数。成功返回 `structuredContent` 和简短文字，业务错误用 `isError` 和稳定错误码表达，传输及 JSON-RPC 错误由协议适配层处理。[MCP Tools 规范](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)

| 工具               | 主要输入                                                 | 主要输出与行为                                                                                       | Key 授权        |
| ------------------ | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------- |
| `list_datasets`    | `cursor?`、`limit?`                                      | 分页返回可用数据集、可用字段及类型、时间字段和生成 SQL 所需的最小表信息                              | `dataset:read`  |
| `list_charts`      | `keyword?`、`status?`、`cursor?`、`limit?`               | 分页返回图表 ID、名称、类型、状态、版本和 Web 链接。状态默认 `active`，另支持 `archived`、`all`      | `chart:read`    |
| `get_chart`        | `chartId`                                                | 返回图表详情、`revision`、查询版本、展示配置、归档状态、看板卡片引用数和链接。已归档图表可按 ID 读取 | `chart:read`    |
| `create_chart`     | `name`、`display`、`spec`、`idempotencyKey`              | 校验后创建 SQL 图表，返回 ID、`revision`、`queryVersionId` 和链接                                    | `chart:create`  |
| `update_chart`     | `chartId`、`expectedRevision`、`patch`、`idempotencyKey` | 更新提供的字段并返回新版本。SQL 可改名称、展示配置或完整查询定义。JS 支持改名                        | `chart:update`  |
| `delete_chart`     | `chartId`、`expectedRevision`、`idempotencyKey`          | 归档图表，返回归档状态、版本、受影响的看板卡片引用数和管理链接                                       | `chart:archive` |
| `run_chart`        | `chartId`、`parameters?`、`idempotencyKey`               | 对未归档的 SQL 图表提交异步执行，返回执行 ID 和状态。重复提交复用原执行记录                          | `chart:execute` |
| `get_chart_result` | `executionId`                                            | 返回状态。成功时附带列、有限的结果行、实际时间范围、截断标记和结果有效期                             | `chart:execute` |

- 列表默认每页 20 条，最多 100 条。图表使用 `updatedAt DESC, id DESC` 游标，先应用授权和筛选，再计算分页。重名操作由 AI 使用精确 ID 定位。链接基于服务端配置的 Web 外部地址生成。
- SQL `spec` 沿用 `source`、`datasetId`、`sql`、`parameters`、`window`、`mapping`。创建或替换定义时，复用参数、单数据集只读 SQL 和字段权限校验，保存后可独立调用 `run_chart` 验证数据。更新省略的顶层字段沿用原值，提供的 `display` 或 `spec` 按完整对象校验。归档通过专用工具提交。[图表定义校验](../apps/server/src/modules/charts/chart-spec.ts)
- 图表详情可返回经授权的 SQL 定义。现有 JS 图表返回受限详情，包含名称、类型、数据集和归档信息。结果工具面向本空间、由调用人发起的 MCP 执行，并在读取时按该执行绑定的查询版本复核数据集及字段权限。结果容量初始上限为 100 行且不超过 64 KiB，超过时明确标记截断。
- 未知工具或协议格式错误按 MCP 返回。业务层建议使用 `NOT_FOUND`、`FORBIDDEN`、`INVALID_ARGUMENT`、`UNSUPPORTED_CHART_SOURCE`、`CHART_ARCHIVED`、`REVISION_CONFLICT`、`IDEMPOTENCY_CONFLICT`、`RESULT_EXPIRED`、`RATE_LIMITED`。跨空间和无权发现的资源统一返回 `NOT_FOUND`。版本冲突由 AI 重新读取并复核改动后再提交。

## 5. 权限、版本与审计

- **调用身份。** 每次请求从 Key 解析空间、用户和当前成员角色，检查 Key 是否到期、撤销及成员是否停用。最终权限取 Key 范围与实时业务权限交集。创建校验数据集权限。更新和归档沿用创建者或空间管理员规则。空间和操作者由服务端确定。
- **数据可见性。** 现有图表列表和详情主要按空间查询。MCP 发布前补齐数据集和字段授权。SQL 按当前查询定义校验引用，JS 至少按主数据集和所有绑定筛选并仅返回受限详情。历史结果按执行时记录的查询版本复核字段，已收回的权限即时生效。使用现有只读连接、查询超时和结果限额。日志、响应及连接示例均采用受控字段，排除连接凭据、鉴权头和原始结果行的日志记录。
- **版本。** 给 `Chart` 增加整数 `revision` 并为现有图表初始化。Web 与 MCP 的图表写入均递增版本，MCP 更新和归档对 `spaceId + chartId + expectedRevision` 原子比较后提交。版本冲突时回滚同事务中的查询定义和关联写入。重复归档保持已有状态。执行任务按捕获的查询版本处理，写入最近结果前核对当前查询版本及归档状态。
- **删除交互。** 试点客户端在归档前根据 `get_chart` 的结果向用户展示图表名称、链接及引用数并确认。服务端使用独立的归档授权和版本校验。已有会话登录用户可通过图表管理恢复。
- **幂等。** 复用 `IdempotentMutation`，以空间、操作者、操作和客户端生成的键去重，将目标 ID、预期版本和规范化参数纳入摘要。业务写入、幂等记录与成功写入审计同事务提交。同键同请求返回已登记的资源或执行 ID，并重新鉴权后生成当前响应。同键异参返回冲突。并发重试由唯一约束收敛。执行只在首次提交后启动。补充对长时间停留在排队或运行状态的任务的处理，在超过执行时限后标记为失败或超时，避免重启后客户端一直轮询。
- **审计。** 记录请求标识、空间、操作者、Key ID、工具、目标 ID、结果状态、错误码和耗时。创建图表、执行任务均标记 `origin=mcp`。使用 `AuditEvent` 支持页面按当前成员和 Key 查看调用历史，无有效身份的认证失败由脱敏服务日志记录。

## 6. 实施顺序

| 阶段                | 工程任务                                                                               | 完成条件                                                                            |
| ------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1. 接通 MCP 和身份  | SDK 兼容验证，新增 MCP 入口，接通 Key 创建、列表、撤销和调用审计。先实现数据集目录读取 | SDK 客户端和一个外部 AI 客户端可发现并调用只读工具。无效、过期和撤销的 Key 均被拒绝 |
| 2. 打通图表增删改查 | 补齐分页与可见性，接入共享图表服务，上线版本迁移、事务幂等和归档流程                   | AI 可完成查找、创建、更新和归档，Web 可打开同一张图表并恢复归档项                   |
| 3. 查询数据与灰度   | 接通 SQL 图表执行和结果读取，替换「AI接入」演示页，补齐限额、日志和客户端配置说明      | 从外部客户端完成 SQL 图表的创建、执行、查看结果、更新和归档，Web 与 MCP 状态一致    |

用部署开关控制 `/mcp` 开放状态，先在测试空间联调，再为试点空间开启读权限，最后发放写入和归档授权。出现异常时关闭入口或撤销受影响的 Key，已创建图表可继续在 Web 管理。

## 7. 验收清单

- [ ] 用真实 Key 在试点 AI 客户端连接 MCP、发现工具并完成调用。接入页面显示实际地址和调用记录，撤销后下一次调用即失效。
- [ ] 从数据集目录找到有权限的日期和指标字段，创建一张销售趋势图。在 Web 打开返回链接，核对名称、图形和查询定义。
- [ ] AI 按名称查找图表，按 ID 读取详情并改名或更新 SQL。另一个用户先在 Web 修改时，提交旧版本得到冲突。重复提交同一创建请求只生成一张图。
- [ ] AI 在用户确认后归档有看板引用的图表。默认列表隐藏该图表，看板卡片提示已归档。在 Web 恢复后重新出现在默认列表，旧请求重试保持幂等。
- [ ] AI 执行已保存的 SQL 图表并读取结果。验证参数无效、查询超时、结果截断、结果过期和权限收回场景。
- [ ] 验证只读 Key 无法写入、成员无法修改他人图表、跨空间 ID 无法读取、无权字段及 JS 脚本不会从工具响应泄露。
- [ ] 运行 `pnpm --filter datacube-server run test`、`pnpm lint`、`pnpm type-check`，补充基于真实 HTTP 和临时数据库的 MCP 集成测试，并记录试点客户端与 Web 的联调结果。
