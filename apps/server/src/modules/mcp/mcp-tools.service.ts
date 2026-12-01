import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  McpServer,
  fromJsonSchema,
  type StandardSchemaWithJSON,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ChartsService } from '../charts/charts.service';
import { DatasetsService } from '../datasets/datasets.service';
import { ExecutionsService } from '../executions/executions.service';
import { type InvocationIdentity } from '../auth/invocation';
import { KNOWLEDGE_MUTATION_SCOPES, type McpScope } from '../api-keys/api-key-scopes';
import { chartKinds } from '../charts/chart-spec';
import {
  createKnowledgeInput,
  deleteKnowledgeInput,
  KnowledgeMutationsService,
  updateKnowledgeInput,
} from '../knowledge/knowledge-mutations.service';
import { KnowledgeService } from '../knowledge/knowledge.service';
import {
  knowledgeKinds,
  knowledgeReference,
  type KnowledgeKind,
} from '../knowledge/knowledge.types';

const chartKindsEnum = [...chartKinds];

const nullableString = { type: ['string', 'null'] };
const scalar = { type: ['string', 'number', 'boolean', 'null'] };

const parameterDefinitionSchema = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['string', 'number', 'boolean', 'date'] },
    default: scalar,
    description: { type: 'string' },
  },
  required: ['type'],
  additionalProperties: false,
} as const;

const sqlSpecSchema = {
  type: 'object',
  properties: {
    source: { const: 'sql' },
    datasetId: { type: 'string', minLength: 1, maxLength: 120 },
    sql: { type: 'string', minLength: 1, maxLength: 30_000 },
    parameters: {
      type: 'object',
      additionalProperties: parameterDefinitionSchema,
    },
    window: {
      type: 'object',
      properties: { days: { type: 'integer', minimum: 1, maximum: 3660 } },
      required: ['days'],
      additionalProperties: false,
    },
    mapping: {
      type: 'object',
      properties: {
        label: { type: 'string' },
        value: { type: 'string' },
        x: { type: 'string' },
        longitude: { type: 'string' },
        latitude: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  required: ['source', 'datasetId', 'sql'],
  additionalProperties: false,
} as const;

const displaySchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: chartKindsEnum },
    dataset: { type: 'string', minLength: 1, maxLength: 120 },
  },
  required: ['kind', 'dataset'],
  additionalProperties: false,
} as const;

const datasetFieldSchema = {
  type: 'object',
  properties: {
    key: { type: 'string' },
    name: { type: 'string' },
    dataType: { type: 'string' },
    unit: nullableString,
    description: nullableString,
  },
  required: ['key', 'name', 'dataType', 'unit', 'description'],
  additionalProperties: false,
} as const;

const datasetSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    key: { type: 'string' },
    name: { type: 'string' },
    kind: { type: 'string' },
    queryable: { type: 'boolean' },
    table: nullableString,
    timeField: nullableString,
    fields: { type: 'array', items: datasetFieldSchema },
  },
  required: ['id', 'key', 'name', 'kind', 'queryable', 'table', 'timeField', 'fields'],
  additionalProperties: false,
} as const;

const chartSummarySchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    kind: { type: 'string' },
    dataset: { type: 'string' },
    source: { type: 'string', enum: ['sql', 'js'] },
    origin: { type: 'string' },
    queryVersionId: { type: 'string' },
    revision: { type: 'integer' },
    archived: { type: 'boolean' },
    url: { type: 'string' },
  },
  required: [
    'id',
    'name',
    'kind',
    'dataset',
    'source',
    'origin',
    'queryVersionId',
    'revision',
    'archived',
    'url',
  ],
  additionalProperties: false,
} as const;

const rowSchema = {
  type: 'object',
  additionalProperties: { type: ['string', 'number', 'boolean', 'null'] },
} as const;

const timeRangeSchema = {
  type: 'object',
  properties: { start: { type: 'string' }, end: { type: 'string' } },
  required: ['start', 'end'],
  additionalProperties: false,
} as const;

const executionStatus = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'denied',
  'cancelled',
];

function okSchema(properties: Record<string, unknown>, required: string[]) {
  return {
    type: 'object',
    properties: { ok: { const: true }, ...properties },
    required: ['ok', ...required],
    additionalProperties: false,
  };
}

const listDatasetsOutput = okSchema(
  {
    datasets: { type: 'array', items: datasetSchema },
    nextCursor: nullableString,
  },
  ['datasets', 'nextCursor'],
);

const listChartsOutput = okSchema(
  {
    charts: { type: 'array', items: chartSummarySchema },
    nextCursor: nullableString,
  },
  ['charts', 'nextCursor'],
);

const getChartOutput = okSchema(
  {
    chart: chartSummarySchema,
    display: displaySchema,
    referencedBy: { type: 'integer', minimum: 0 },
    spec: { anyOf: [sqlSpecSchema, { type: 'null' }] },
    specRedacted: { type: 'boolean' },
  },
  ['chart', 'display', 'referencedBy', 'spec', 'specRedacted'],
);

const writeOutput = okSchema(
  {
    chartId: { type: 'string' },
    revision: { type: 'integer', minimum: 1 },
    queryVersionId: { type: 'string' },
    url: { type: 'string' },
  },
  ['chartId', 'revision', 'queryVersionId', 'url'],
);

const deleteOutput = okSchema(
  {
    chartId: { type: 'string' },
    revision: { type: 'integer', minimum: 1 },
    archived: { type: 'boolean' },
    archivedAt: nullableString,
    referencedBy: { type: 'integer', minimum: 0 },
    recoverable: { type: 'boolean' },
    url: { type: 'string' },
  },
  ['chartId', 'revision', 'archived', 'archivedAt', 'referencedBy', 'recoverable', 'url'],
);

const runOutput = okSchema(
  {
    executionId: { type: 'string' },
    status: { type: 'string', enum: executionStatus },
  },
  ['executionId', 'status'],
);

const knowledgeText = { type: 'string' };
const knowledgeId = { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,79}$' };
const versionNumber = { type: 'integer', minimum: 1, maximum: 2147483647 };
const knowledgeWriteOutput = okSchema(
  {
    topic: knowledgeId,
    version: versionNumber,
    archived: { type: 'boolean' },
    url: knowledgeText,
  },
  ['topic', 'version', 'archived', 'url'],
);
const knowledgeRefSchema = {
  type: 'object',
  properties: { topic: knowledgeId, version: versionNumber, key: knowledgeId },
  required: ['topic', 'version', 'key'],
  additionalProperties: false,
};
const knowledgeCitationSchema = {
  type: 'object',
  properties: {
    reference: knowledgeRefSchema,
    url: knowledgeText,
    queryVersionId: knowledgeText,
    mappingVersionId: knowledgeText,
    snapshotId: knowledgeText,
    ordersAsOf: knowledgeText,
    refundsAsOf: knowledgeText,
    statisticalPeriod: timeRangeSchema,
  },
  required: [
    'reference',
    'url',
    'queryVersionId',
    'mappingVersionId',
    'snapshotId',
    'ordersAsOf',
    'refundsAsOf',
    'statisticalPeriod',
  ],
  additionalProperties: false,
};

const getResultOutput = {
  oneOf: [
    okSchema(
      {
        executionId: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'running'] },
      },
      ['executionId', 'status'],
    ),
    okSchema(
      {
        executionId: { type: 'string' },
        status: { type: 'string', enum: ['failed', 'timed_out', 'denied', 'cancelled'] },
        errorCode: nullableString,
      },
      ['executionId', 'status', 'errorCode'],
    ),
    okSchema(
      {
        executionId: { type: 'string' },
        status: { const: 'succeeded' },
        columns: { type: 'array', items: { type: 'string' } },
        rows: { type: 'array', items: rowSchema },
        truncated: { type: 'boolean' },
        returnedRowCount: { type: 'integer', minimum: 0 },
        actualTimeRange: { anyOf: [timeRangeSchema, { type: 'null' }] },
        expiresAt: { type: 'string' },
        knowledge: knowledgeCitationSchema,
      },
      [
        'executionId',
        'status',
        'columns',
        'rows',
        'truncated',
        'returnedRowCount',
        'actualTimeRange',
        'expiresAt',
      ],
    ),
  ],
};

export interface McpToolDescriptor {
  name: string;
  title: string;
  description: string;
  scopes: McpScope[];
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
  handler: (identity: InvocationIdentity, args: Record<string, unknown>) => Promise<object>;
}

export const MCP_TOOL_SCOPES: Record<string, McpScope[]> = {
  list_datasets: ['dataset:read'],
  list_charts: ['chart:read'],
  get_chart: ['chart:read'],
  create_chart: ['chart:create'],
  update_chart: ['chart:update'],
  delete_chart: ['chart:archive', 'chart:read'],
  run_chart: ['chart:execute'],
  get_chart_result: ['chart:execute'],
  search_knowledge: ['knowledge:read'],
  get_knowledge: ['knowledge:read'],
  create_knowledge: [KNOWLEDGE_MUTATION_SCOPES.create_knowledge],
  update_knowledge: [KNOWLEDGE_MUTATION_SCOPES.update_knowledge],
  delete_knowledge: [KNOWLEDGE_MUTATION_SCOPES.delete_knowledge],
};

export const MCP_INSTRUCTIONS = [
  '先用 search_knowledge 查找业务口径，再按确切版本调用 get_knowledge。存在多个口径时先澄清。仅在返回可执行引用时提交知识绑定。',
  'update_knowledge 和 delete_knowledge 须使用最近读取的当前版本作为 expectedVersion。删除会下架主题，历史版本链接仍可访问。',
  'DataCube 提供企业的数据集和图表。图表 ID 与返回的 url 一一对应，请在回答中给出链接便于用户核对。',
  '归档（delete_chart）会从默认列表移除图表，但看板卡片仍保留并显示已归档状态；操作可恢复，请在归档前向用户确认图表名称、revision 与 referencedBy。',
  '写工具要求在 24 小时内使用同一 idempotencyKey 重试；参数变化时必须更换幂等键。',
  'update_chart 与 delete_chart 必须携带从最近一次读取得到的 revision；冲突时请重新读取后重试。',
  'executionId 只可由发起执行的同一个 Key 读取；查询结果最长返回 100 行并受 64 KiB 限制。',
].join('\n');

function structured(value: Record<string, unknown>) {
  return { ok: true as const, ...value };
}

function failure(code: string, message: string) {
  return {
    isError: true as const,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ ok: false, error: { code, message } }),
      },
    ],
  };
}

function success(value: object) {
  const result = structured(value as Record<string, unknown>);
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

/**
 * The SDK validates arguments before invoking the handler and would report a
 * schema violation as plain text. We validate with the same schema inside our
 * handler instead, so callers get the documented `INVALID_ARGUMENT` business
 * error while `tools/list` still advertises the real input schema.
 */
function validatingSchema(schema: Record<string, unknown>) {
  const base = fromJsonSchema(schema as never) as StandardSchemaWithJSON;
  const validate = (value: unknown) =>
    (base['~standard'] as { validate: (input: unknown) => unknown }).validate(value);
  const permissive = {
    '~standard': {
      ...base['~standard'],
      validate: (value: unknown) => ({ value }),
    },
  } as StandardSchemaWithJSON;
  return { schema: permissive, validate };
}

function argumentFailure(value: unknown) {
  const result = value as { issues?: { message?: unknown }[] } | undefined;
  if (!result?.issues?.length) return null;
  const message = result.issues
    .map((issue) => (typeof issue.message === 'string' ? issue.message : '参数无效'))
    .join('；');
  return failure('INVALID_ARGUMENT', `参数无效：${message}`);
}

function businessCode(error: unknown) {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === 'object' && response && 'code' in response) {
      const code = (response as { code?: unknown }).code;
      if (typeof code === 'string') {
        switch (code) {
          case 'QUERY_KIND_UNSUPPORTED':
            return 'UNSUPPORTED_CHART_SOURCE';
          case 'INVALID_SPEC':
          case 'INVALID_QUERY':
            return 'INVALID_ARGUMENT';
          case 'PERMISSION_DENIED':
          case 'FORBIDDEN':
            return 'FORBIDDEN';
          case 'DATASET_NOT_FOUND':
          case 'NOT_FOUND':
            return 'NOT_FOUND';
          case 'DATASET_UNAVAILABLE':
          case 'RESULT_TOO_LARGE':
          case 'QUERY_TIMEOUT':
          case 'QUERY_FAILED':
          case 'INVALID_RESULT':
          case 'UNSUPPORTED_SQL_SCOPE':
          case 'UNSUPPORTED_DATASET_KIND':
          case 'UNSUPPORTED_CHART_SOURCE':
          case 'CHART_ARCHIVED':
          case 'RESULT_EXPIRED':
          case 'REVISION_CONFLICT':
          case 'IDEMPOTENCY_CONFLICT':
          case 'RESULT_METADATA_TOO_LARGE':
          case 'KNOWLEDGE_VERSION_NOT_FOUND':
          case 'KNOWLEDGE_TOPIC_EXISTS':
          case 'KNOWLEDGE_BINDING_STALE':
          case 'KNOWLEDGE_PARAMETER_UNSUPPORTED':
            return code;
          default:
            break;
        }
      }
    }
    const status = error.getStatus();
    if (status === 404) return 'NOT_FOUND';
    if (status === 403 || status === 401) return 'FORBIDDEN';
    if (status >= 500) return 'INTERNAL_ERROR';
    return 'INVALID_ARGUMENT';
  }
  if (error instanceof NotFoundException) return 'NOT_FOUND';
  if (error instanceof ForbiddenException) return 'FORBIDDEN';
  if (error instanceof ConflictException) return 'REVISION_CONFLICT';
  if (error instanceof GoneException) return 'RESULT_EXPIRED';
  if (error instanceof BadRequestException) return 'INVALID_ARGUMENT';
  return 'INTERNAL_ERROR';
}

function businessMessage(error: unknown, code: string) {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === 'object' && response && 'message' in response) {
      const message = (response as { message?: unknown }).message;
      if (typeof message === 'string' && message.trim()) return message;
    }
    return error.message;
  }
  if (error instanceof Error && code !== 'INTERNAL_ERROR') return error.message;
  switch (code) {
    case 'NOT_FOUND':
      return '资源不存在。';
    case 'FORBIDDEN':
      return '无权执行该操作。';
    case 'INVALID_ARGUMENT':
      return '参数无效。';
    default:
      return '服务内部错误。';
  }
}

@Injectable()
export class McpToolsService {
  private readonly logger = new Logger(McpToolsService.name);

  constructor(
    private readonly charts: ChartsService,
    private readonly datasets: DatasetsService,
    private readonly executions: ExecutionsService,
    private readonly knowledge: KnowledgeService,
    private readonly knowledgeMutations: KnowledgeMutationsService,
  ) {}

  private descriptors(): McpToolDescriptor[] {
    return [
      {
        name: 'search_knowledge',
        title: '搜索业务知识',
        description: '搜索当前空间已授权的业务知识，按关键词、别名和常见问法查询。',
        scopes: MCP_TOOL_SCOPES.search_knowledge,
        inputSchema: {
          type: 'object',
          properties: {
            q: { type: 'string', maxLength: 200 },
            topic: knowledgeId,
            kind: { type: 'string', enum: [...knowledgeKinds] },
            offset: { type: 'integer', minimum: 0, maximum: 10000 },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
          additionalProperties: false,
        },
        outputSchema: okSchema(
          {
            items: { type: 'array', items: { type: 'object', additionalProperties: true } },
            total: { type: 'integer' },
            nextOffset: { type: ['integer', 'null'] },
          },
          ['items', 'total', 'nextOffset'],
        ),
        annotations: { readOnlyHint: true, idempotentHint: true },
        handler: (identity, args) =>
          this.knowledge.search(identity, {
            q: args.q as string | undefined,
            topic: args.topic as string | undefined,
            kind: args.kind as KnowledgeKind | undefined,
            offset: args.offset as number | undefined,
            limit: args.limit as number | undefined,
          }),
      },
      {
        name: 'get_knowledge',
        title: '读取业务知识',
        description:
          '按主题及确切版本读取正文或指标。对象键省略时读取整个主题。确切版本可直接使用搜索结果中的 version。',
        scopes: MCP_TOOL_SCOPES.get_knowledge,
        inputSchema: {
          type: 'object',
          properties: knowledgeRefSchema.properties,
          required: ['topic'],
          additionalProperties: false,
        },
        outputSchema: okSchema(
          {
            topic: knowledgeId,
            version: versionNumber,
            currentVersion: { ...versionNumber, type: ['integer', 'null'] },
            versions: { type: 'array', items: versionNumber },
            title: knowledgeText,
            summary: knowledgeText,
            owner: knowledgeText,
            aliases: { type: 'array', items: knowledgeText },
            demo: { type: 'boolean' },
            url: knowledgeText,
            markdown: nullableString,
            objects: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
          [
            'topic',
            'version',
            'currentVersion',
            'versions',
            'title',
            'summary',
            'owner',
            'aliases',
            'demo',
            'url',
            'markdown',
            'objects',
          ],
        ),
        annotations: { readOnlyHint: true, idempotentHint: true },
        handler: (identity, args) =>
          this.knowledge.detail(
            identity,
            String(args.topic),
            args.version as number | undefined,
            args.key === args.topic ? undefined : (args.key as string | undefined),
          ),
      },
      {
        name: 'create_knowledge',
        title: '新建业务知识',
        description:
          '空间管理员以 Markdown 新建并发布主题 v1。正文以一级标题和摘要开头，可用 catalog 加入指标口径、数据模型和业务关联。目录条目仅供阅读。发布者自动获得主题授权。',
        scopes: MCP_TOOL_SCOPES.create_knowledge,
        inputSchema: z.toJSONSchema(createKnowledgeInput, { io: 'input' }),
        outputSchema: knowledgeWriteOutput,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        handler: (identity, args) => this.knowledgeMutations.create(identity, args),
      },
      {
        name: 'update_knowledge',
        title: '修改业务知识',
        description:
          '空间管理员以 expectedVersion 修改已授权主题并发布新版本。patch.catalog 是可编辑目录的完整列表，省略则沿用，空列表则清空。可从 get_knowledge 的 objects 中用 referenceOnly=true 识别可编辑条目。已登记的绑定条目继续沿用。',
        scopes: MCP_TOOL_SCOPES.update_knowledge,
        inputSchema: z.toJSONSchema(updateKnowledgeInput, { io: 'input' }),
        outputSchema: knowledgeWriteOutput,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        handler: (identity, args) => this.knowledgeMutations.update(identity, args),
      },
      {
        name: 'delete_knowledge',
        title: '下架业务知识',
        description:
          '空间管理员以 expectedVersion 下架已授权主题。从页面列表和搜索移除主题，保留已发布的精确版本链接。',
        scopes: MCP_TOOL_SCOPES.delete_knowledge,
        inputSchema: z.toJSONSchema(deleteKnowledgeInput, { io: 'input' }),
        outputSchema: knowledgeWriteOutput,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        handler: (identity, args) => this.knowledgeMutations.delete(identity, args),
      },
      {
        name: 'list_datasets',
        title: '列出数据集',
        description:
          '分页返回当前空间可用的数据集及其已授权字段（key、name、dataType、unit、description）。默认 20 条，最多 100 条。',
        scopes: MCP_TOOL_SCOPES.list_datasets,
        inputSchema: {
          type: 'object',
          properties: {
            cursor: { type: ['string', 'null'] },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
          additionalProperties: false,
        },
        outputSchema: listDatasetsOutput,
        annotations: { readOnlyHint: true, idempotentHint: true },
        handler: (identity, args) =>
          this.datasets.catalog(identity, {
            cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          }),
      },
      {
        name: 'list_charts',
        title: '查找图表',
        description:
          '按名称和状态查找图表。status 默认 active，另支持 archived、all。返回元数据与 Web 链接，不返回 SQL 定义或 JS 脚本。最多 100 条。',
        scopes: MCP_TOOL_SCOPES.list_charts,
        inputSchema: {
          type: 'object',
          properties: {
            keyword: { type: 'string', maxLength: 80 },
            status: { type: 'string', enum: ['active', 'archived', 'all'] },
            cursor: { type: ['string', 'null'] },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
          additionalProperties: false,
        },
        outputSchema: listChartsOutput,
        annotations: { readOnlyHint: true, idempotentHint: true },
        handler: (identity, args) =>
          this.charts.mcpList(identity, {
            keyword: typeof args.keyword === 'string' ? args.keyword : undefined,
            status: typeof args.status === 'string' ? args.status : undefined,
            cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          }),
      },
      {
        name: 'get_chart',
        title: '读取图表详情',
        description:
          '按 ID 读取图表元数据、展示配置、引用看板数和 Web 链接。具备全部数据依赖权限时返回 SQL 定义；否则 spec 为 null 且 specRedacted 为 true。JS 图表不返回脚本。',
        scopes: MCP_TOOL_SCOPES.get_chart,
        inputSchema: {
          type: 'object',
          properties: { chartId: { type: 'string', minLength: 1 } },
          required: ['chartId'],
          additionalProperties: false,
        },
        outputSchema: getChartOutput,
        annotations: { readOnlyHint: true, idempotentHint: true },
        handler: (identity, args) => this.charts.mcpGet(identity, String(args.chartId)),
      },
      {
        name: 'create_chart',
        title: '创建 SQL 图表',
        description:
          '仅创建 SQL 图表。服务端校验 SQL 子集、数据集及字段授权后保存，并标记来源为 mcp。返回图表 ID、revision、查询版本和 Web 链接。相同 idempotencyKey 的 24 小时内重试只创建一张图。',
        scopes: MCP_TOOL_SCOPES.create_chart,
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 80 },
            display: displaySchema,
            spec: sqlSpecSchema,
            idempotencyKey: { type: 'string', minLength: 1, maxLength: 200 },
          },
          required: ['name', 'display', 'spec', 'idempotencyKey'],
          additionalProperties: false,
        },
        outputSchema: writeOutput,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        handler: (identity, args) => this.charts.create(identity, args, 'mcp'),
      },
      {
        name: 'update_chart',
        title: '更新图表',
        description:
          '按 expectedRevision 原子更新。SQL 图表可改名称、展示配置或完整查询定义；JS 图表仅可改名。冲突返回 REVISION_CONFLICT，请重新读取后提交。',
        scopes: MCP_TOOL_SCOPES.update_chart,
        inputSchema: {
          type: 'object',
          properties: {
            chartId: { type: 'string', minLength: 1 },
            expectedRevision: { type: 'integer', minimum: 1 },
            patch: {
              type: 'object',
              properties: {
                name: { type: 'string', minLength: 1, maxLength: 80 },
                display: displaySchema,
                spec: sqlSpecSchema,
              },
              additionalProperties: false,
            },
            idempotencyKey: { type: 'string', minLength: 1, maxLength: 200 },
          },
          required: ['chartId', 'expectedRevision', 'patch', 'idempotencyKey'],
          additionalProperties: false,
        },
        outputSchema: writeOutput,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        handler: (identity, args) => this.charts.mcpUpdate(identity, String(args.chartId), args),
      },
      {
        name: 'delete_chart',
        title: '归档图表',
        description:
          '归档图表（可恢复）。已归档且 revision 匹配时重复调用保留原归档时间。归档前请向用户展示名称、链接、revision 和 referencedBy 并确认。MCP 不提供恢复。',
        scopes: MCP_TOOL_SCOPES.delete_chart,
        inputSchema: {
          type: 'object',
          properties: {
            chartId: { type: 'string', minLength: 1 },
            expectedRevision: { type: 'integer', minimum: 1 },
            idempotencyKey: { type: 'string', minLength: 1, maxLength: 200 },
          },
          required: ['chartId', 'expectedRevision', 'idempotencyKey'],
          additionalProperties: false,
        },
        outputSchema: deleteOutput,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        handler: (identity, args) => this.charts.mcpDelete(identity, String(args.chartId), args),
      },
      {
        name: 'run_chart',
        title: '执行已保存图表',
        description:
          '受理已保存 SQL 图表的查询。参数与日期窗口按图表定义校验；超出 MCP SQL 子集前拒绝。同一 Key 同参数重试复用原执行。',
        scopes: MCP_TOOL_SCOPES.run_chart,
        inputSchema: {
          type: 'object',
          properties: {
            chartId: { type: 'string', minLength: 1 },
            parameters: { type: 'object', additionalProperties: scalar },
            knowledge: knowledgeRefSchema,
            idempotencyKey: { type: 'string', minLength: 1, maxLength: 200 },
          },
          required: ['chartId', 'idempotencyKey'],
          additionalProperties: false,
        },
        outputSchema: runOutput,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        handler: async (identity, args) => {
          const execution = await this.executions.create(
            identity,
            String(args.chartId),
            { parameters: args.parameters },
            {
              origin: 'mcp',
              idempotencyKey: String(args.idempotencyKey),
              knowledge:
                args.knowledge === undefined ? undefined : knowledgeReference.parse(args.knowledge),
            },
          );
          return { executionId: execution.id, status: execution.status };
        },
      },
      {
        name: 'get_chart_result',
        title: '读取执行结果',
        description:
          '读取同一 Key 发起的 MCP 执行。排队和运行返回状态；失败返回错误码；成功返回最多 100 行且不超过 64 KiB 的结果、实际时间范围与有效期。结果过期需重新执行。',
        scopes: MCP_TOOL_SCOPES.get_chart_result,
        inputSchema: {
          type: 'object',
          properties: { executionId: { type: 'string', minLength: 1 } },
          required: ['executionId'],
          additionalProperties: false,
        },
        outputSchema: getResultOutput,
        annotations: { readOnlyHint: true, idempotentHint: true },
        handler: (identity, args) => this.executions.mcpResult(identity, String(args.executionId)),
      },
    ];
  }

  /** Tools visible on the AI-access page for the space's enabled scopes. */
  catalog(scopes: Iterable<string>) {
    const available = new Set(scopes);
    return this.descriptors()
      .filter((tool) => tool.scopes.every((scope) => available.has(scope)))
      .map((tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        scopes: tool.scopes,
        readOnly: Boolean(tool.annotations.readOnlyHint),
        destructive: Boolean(tool.annotations.destructiveHint),
        idempotent: Boolean(tool.annotations.idempotentHint),
      }));
  }

  requires(name: string) {
    return MCP_TOOL_SCOPES[name] ?? null;
  }

  buildServer(identity: InvocationIdentity) {
    const server = new McpServer(
      { name: 'datacube', version: '0.1.0' },
      { instructions: MCP_INSTRUCTIONS },
    );
    const available = new Set(identity.scopes);
    for (const tool of this.descriptors()) {
      if (!tool.scopes.every((scope) => available.has(scope))) continue;
      const inputSchema = validatingSchema(tool.inputSchema);
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: inputSchema.schema,
          outputSchema: fromJsonSchema(tool.outputSchema as never),
          annotations: tool.annotations,
        } as never,
        (async (args: unknown) => {
          const input = (args ?? {}) as Record<string, unknown>;
          const invalid = argumentFailure(await inputSchema.validate(input));
          if (invalid) return invalid;
          const missing = this.requires(tool.name)?.filter(
            (scope) => !identity.scopes.includes(scope),
          );
          if (missing?.length) {
            return failure('FORBIDDEN', `缺少授权范围 ${missing.join('、')}。`);
          }
          try {
            return success(await tool.handler(identity, input));
          } catch (error) {
            const code = businessCode(error);
            if (code === 'INTERNAL_ERROR') {
              this.logger.error(JSON.stringify({ event: 'mcp.tool.error', tool: tool.name, code }));
            }
            return failure(code, businessMessage(error, code));
          }
        }) as never,
      );
    }
    return server;
  }
}
