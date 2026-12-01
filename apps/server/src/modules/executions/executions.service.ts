import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type QueryExecution } from '@prisma/client';
import {
  DatasetsService,
  QueryTimeoutException,
  type Cell,
  type QueryRow,
} from '../datasets/datasets.service';
import {
  canonicalParameters,
  effectiveParameters,
  parseStoredSpec,
  readDisplay,
  record,
  type ChartSpec,
  type SqlChartSpec,
} from '../charts/chart-spec';
import { PrismaService } from '../../prisma/prisma.service';
import { type InvocationIdentity } from '../auth/invocation';
import { McpSettingsService } from '../mcp/mcp-settings.service';
import { KnowledgeService } from '../knowledge/knowledge.service';
import {
  knowledgeReference,
  knowledgeUrl,
  type KnowledgeReference,
} from '../knowledge/knowledge.types';

const resultTtlMs = 7 * 24 * 60 * 60_000;
const cleanupIntervalMs = 6 * 60 * 60_000;
const cleanupBatch = 500;
const runIdempotencyWindowMs = 24 * 60 * 60_000;
const claimBatch = 3;
const maxMcpRows = 100;
const maxMcpResultBytes = 64 * 1024;

export interface ExecutionEnqueueOptions {
  origin: 'web' | 'mcp';
  idempotencyKey?: string;
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stable(item)]),
    );
  }
  return value;
}

function errorCode(error: unknown) {
  if (error instanceof QueryTimeoutException) return 'QUERY_TIMEOUT';
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === 'object' && response && 'code' in response) {
      const code = (response as { code?: unknown }).code;
      if (typeof code === 'string') {
        return mapErrorCode(code);
      }
    }
    const status = error.getStatus();
    if (status === 401 || status === 403) return 'FORBIDDEN';
    if (status === 404) return 'NOT_FOUND';
    if (status === 400) return 'INVALID_QUERY';
    if (status === 502) return 'QUERY_FAILED';
    if (status === 503) return 'DATASET_UNAVAILABLE';
    if (status === 504) return 'QUERY_TIMEOUT';
    return `HTTP_${status}`;
  }
  return 'QUERY_FAILED';
}

function mapErrorCode(code: string) {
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
    case 'IDEMPOTENCY_CONFLICT':
    case 'REVISION_CONFLICT':
    case 'RESULT_EXPIRED':
    case 'RESULT_METADATA_TOO_LARGE':
    case 'KNOWLEDGE_BINDING_STALE':
    case 'KNOWLEDGE_VERSION_NOT_FOUND':
    case 'KNOWLEDGE_PARAMETER_UNSUPPORTED':
      return code;
    default:
      return 'INVALID_QUERY';
  }
}

function timedOut(error: unknown) {
  return error instanceof QueryTimeoutException || errorCode(error) === 'QUERY_TIMEOUT';
}

function denied(error: unknown) {
  const code = errorCode(error);
  return code === 'FORBIDDEN' || code === 'NOT_FOUND';
}

function mappingOf(spec: SqlChartSpec) {
  return {
    label: spec.mapping?.label ?? 'label',
    value: spec.mapping?.value ?? 'value',
    x: spec.mapping?.x,
    longitude: spec.mapping?.longitude,
    latitude: spec.mapping?.latitude,
  };
}

function validateRows(
  kind: string,
  spec: SqlChartSpec,
  result: { columns: string[]; rows: QueryRow[] },
) {
  const mapping = mappingOf(spec);
  const required = ['label', 'value'] as const;
  for (const column of required) {
    if (!result.columns.includes(mapping[column])) {
      throw new BadRequestException({
        code: 'INVALID_RESULT',
        message: `查询结果须包含 ${mapping[column]} 列。`,
      });
    }
  }
  if (kind === 'scatter' && (!mapping.x || !result.columns.includes(mapping.x))) {
    throw new BadRequestException({ code: 'INVALID_RESULT', message: '散点图需要 x 字段。' });
  }
  if (
    kind === 'map' &&
    (!mapping.longitude ||
      !mapping.latitude ||
      !result.columns.includes(mapping.longitude) ||
      !result.columns.includes(mapping.latitude))
  ) {
    throw new BadRequestException({ code: 'INVALID_RESULT', message: '地图需要经纬度字段。' });
  }
  for (const [index, row] of result.rows.entries()) {
    const label = row[mapping.label];
    if ((typeof label !== 'string' && typeof label !== 'number') || !String(label).trim()) {
      throw new BadRequestException({
        code: 'INVALID_RESULT',
        message: `第 ${index + 1} 行的标签无效。`,
      });
    }
    const value = row[mapping.value];
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new BadRequestException({
        code: 'INVALID_RESULT',
        message: `第 ${index + 1} 行的数值无效。`,
      });
    }
  }
  return result;
}

function timeRangeOf(
  timeField: string | undefined,
  result: { columns: string[]; rows: QueryRow[] },
) {
  if (!timeField || !result.columns.includes(timeField)) return null;
  const values = result.rows
    .map((row) => row[timeField])
    .filter((value): value is string => typeof value === 'string');
  if (!values.length) return null;
  const sorted = [...values].sort();
  return { start: sorted[0], end: sorted.at(-1)! };
}

function requestedRange(parameters: Record<string, Cell>) {
  const start = parameters.startDay;
  const end = parameters.endDay;
  if (typeof start === 'string' && typeof end === 'string') return { start, end };
  return null;
}

type LoadedExecution = QueryExecution & {
  chart: {
    id: string;
    name: string;
    display: string;
    queryId: string;
    executionRevision: number;
    archivedAt: Date | null;
    createdById: string;
  } | null;
  query: { id: string; spec: string; datasetId: string; kind: string };
  actor: { role: string; disabledAt: Date | null };
  apiKey: {
    id: string;
    revokedAt: Date | null;
    expiresAt: Date | null;
    scopes: { scope: string }[];
  } | null;
};

@Injectable()
export class ExecutionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExecutionsService.name);
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private workerTimer?: ReturnType<typeof setInterval>;
  private ticking = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly datasets: DatasetsService,
    private readonly settings: McpSettingsService,
    private readonly knowledge: KnowledgeService,
  ) {}

  onModuleInit() {
    this.cleanupTimer = setInterval(() => {
      void this.cleanup().catch(() =>
        this.logger.error(JSON.stringify({ event: 'execution.cleanup.failed' })),
      );
    }, cleanupIntervalMs);
    this.cleanupTimer.unref?.();
    this.workerTimer = setInterval(() => this.wake(), 1000);
    this.workerTimer.unref?.();
    this.wake();
  }

  onModuleDestroy() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    if (this.workerTimer) clearInterval(this.workerTimer);
  }

  wake() {
    if (this.ticking) return;
    this.ticking = true;
    setImmediate(() => {
      void this.tick()
        .catch(() => this.logger.error(JSON.stringify({ event: 'execution.worker.error' })))
        .finally(() => {
          this.ticking = false;
        });
    });
  }

  private executionInclude = {
    chart: {
      select: {
        id: true,
        name: true,
        display: true,
        queryId: true,
        executionRevision: true,
        archivedAt: true,
        createdById: true,
      },
    },
    query: { select: { id: true, spec: true, datasetId: true, kind: true } },
    actor: { select: { role: true, disabledAt: true } },
    apiKey: { include: { scopes: true } },
  } as const;

  private async chartContext(spaceId: string, chartId: string) {
    const chart = await this.prisma.chart.findFirst({
      where: { spaceId, id: chartId },
      include: { query: true },
    });
    if (!chart) throw new NotFoundException({ code: 'NOT_FOUND', message: '图表不存在。' });
    let spec: ChartSpec;
    try {
      spec = parseStoredSpec(chart.query.spec);
    } catch {
      throw new BadRequestException({ code: 'INVALID_SPEC', message: '图表查询定义无效。' });
    }
    let kind = 'line';
    try {
      kind = readDisplay(JSON.parse(chart.display), chart.name).kind;
    } catch {
      // Keep the stored query runnable with the default display kind.
    }
    return { chart, spec, kind };
  }

  private async findRunIdempotency(identity: InvocationIdentity, key: string, hash: string) {
    if (!identity.keyId) return null;
    const existing = await this.prisma.runChartIdempotency.findUnique({
      where: {
        spaceId_userId_apiKeyId_key: {
          spaceId: identity.spaceId,
          userId: identity.userId,
          apiKeyId: identity.keyId,
          key,
        },
      },
    });
    if (!existing) return null;
    if (existing.expiresAt.getTime() <= Date.now()) {
      await this.prisma.runChartIdempotency.delete({
        where: {
          spaceId_userId_apiKeyId_key: {
            spaceId: identity.spaceId,
            userId: identity.userId,
            apiKeyId: identity.keyId,
            key,
          },
        },
      });
      return null;
    }
    if (existing.requestHash !== hash) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_CONFLICT',
        message: '同一幂等键已用于不同的执行请求。',
      });
    }
    return existing;
  }

  private async replayExecution(identity: InvocationIdentity, executionId: string) {
    const execution = await this.prisma.queryExecution.findFirst({
      where: { spaceId: identity.spaceId, id: executionId },
      select: { id: true, status: true, chartId: true, queryId: true, createdAt: true },
    });
    if (!execution) throw new NotFoundException({ code: 'NOT_FOUND', message: '执行记录不存在。' });
    return {
      id: execution.id,
      status: execution.status,
      chartId: execution.chartId,
      queryVersionId: execution.queryId,
      createdAt: execution.createdAt.toISOString(),
    };
  }

  /** Submits a saved SQL chart execution. The browser path keeps its old shape. */
  async create(
    identity: InvocationIdentity,
    chartId: string,
    body: unknown,
    options: {
      origin?: 'web' | 'mcp';
      idempotencyKey?: string;
      knowledge?: KnowledgeReference;
    } = {},
  ) {
    const origin = options.origin ?? 'web';
    const { chart, spec } = await this.chartContext(identity.spaceId, chartId);
    if (chart.archivedAt) {
      throw new BadRequestException({ code: 'CHART_ARCHIVED', message: '图表已归档，不能刷新。' });
    }
    if (spec.source !== 'sql') {
      throw new BadRequestException(
        origin === 'mcp'
          ? { code: 'UNSUPPORTED_CHART_SOURCE', message: 'MCP 只执行 SQL 图表。' }
          : {
              code: 'QUERY_KIND_UNSUPPORTED',
              message: 'JS 图表的取数暂由浏览器执行，服务端保存图表定义。',
            },
      );
    }
    const provided = record(body) ? body.parameters : undefined;
    const context = options.knowledge
      ? await this.knowledge.binding(identity, options.knowledge, chartId, chart.queryId)
      : undefined;
    if (
      context &&
      Object.keys(record(provided) ? provided : {}).some(
        (name) => !context.binding.parameters.includes(name),
      )
    ) {
      throw new BadRequestException({
        code: 'KNOWLEDGE_PARAMETER_UNSUPPORTED',
        message: '该口径不支持请求的查询参数。',
      });
    }
    const parameters = effectiveParameters(spec, provided);
    if (
      context &&
      Object.entries(context.binding.allowedValues).some(
        ([name, values]) =>
          typeof parameters[name] !== 'string' || !values.includes(parameters[name]),
      )
    ) {
      throw new BadRequestException({
        code: 'KNOWLEDGE_PARAMETER_UNSUPPORTED',
        message: '该口径不支持请求的查询维度或参数值。',
      });
    }
    const subsetOnly = origin === 'mcp';
    await this.datasets.authorizeSpec(identity, spec.datasetId, spec.sql, { subsetOnly });
    const deadlineAt = new Date(Date.now() + this.settings.executionTimeoutMs);
    let key: string | undefined;
    let hash: string | undefined;
    if (origin === 'mcp') {
      if (!identity.keyId) {
        throw new ForbiddenException({ code: 'FORBIDDEN', message: 'MCP 调用缺少 Key 身份。' });
      }
      if (typeof options.idempotencyKey !== 'string' || !options.idempotencyKey.trim()) {
        throw new BadRequestException({
          code: 'INVALID_ARGUMENT',
          message: '缺少 idempotencyKey。',
        });
      }
      key = options.idempotencyKey.trim();
      hash = digest({
        chartId,
        parameters: stable(canonicalParameters(parameters)),
        knowledge: options.knowledge,
      });
      const existing = await this.findRunIdempotency(identity, key, hash);
      if (existing) {
        await this.authorizeRunKey(identity);
        return this.replayExecution(identity, existing.executionId);
      }
    }

    let execution;
    try {
      execution = await this.prisma.$transaction(async (tx) => {
        const created = await tx.queryExecution.create({
          data: {
            spaceId: identity.spaceId,
            queryId: chart.queryId,
            chartId: chart.id,
            userId: identity.userId,
            apiKeyId: identity.keyId,
            origin,
            status: 'queued',
            parameters: JSON.stringify(parameters),
            knowledgeBinding: options.knowledge ? JSON.stringify(options.knowledge) : undefined,
            deadlineAt,
            acceptedDisplayKind: readDisplaySafe(chart.display, chart.name).kind,
            acceptedExecutionRevision: chart.executionRevision,
          },
        });
        if (origin === 'mcp' && key && hash && identity.keyId) {
          await tx.runChartIdempotency.create({
            data: {
              spaceId: identity.spaceId,
              userId: identity.userId,
              apiKeyId: identity.keyId,
              key,
              requestHash: hash,
              executionId: created.id,
              expiresAt: new Date(Date.now() + runIdempotencyWindowMs),
            },
          });
        }
        return created;
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002' &&
        key &&
        hash
      ) {
        const again = await this.findRunIdempotency(identity, key, hash);
        if (again) return this.replayExecution(identity, again.executionId);
      }
      throw error;
    }
    this.wake();
    return {
      id: execution.id,
      status: execution.status,
      chartId: chart.id,
      queryVersionId: chart.queryId,
      createdAt: execution.createdAt.toISOString(),
    };
  }

  private async tick() {
    const now = new Date();
    // Reclaim tasks that missed their deadline, including workers that died
    // after claiming. Late completions can no longer match the terminal guard.
    await this.prisma.queryExecution.updateMany({
      where: {
        status: { in: ['queued', 'running'] },
        deadlineAt: { lte: now },
      },
      data: {
        status: 'timed_out',
        errorCode: 'QUERY_TIMEOUT',
        completedAt: now,
      },
    });
    await this.prisma.queryExecution.updateMany({
      where: { status: 'running', deadlineAt: null },
      data: {
        status: 'failed',
        errorCode: 'INVALID_RESULT',
        completedAt: now,
      },
    });
    const candidates = await this.prisma.queryExecution.findMany({
      where: { status: 'queued' },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: claimBatch,
    });
    for (const candidate of candidates) {
      const token = randomUUID();
      const claimed = await this.prisma.queryExecution.updateMany({
        where: { id: candidate.id, status: 'queued' },
        data: { status: 'running', startedAt: new Date(), claimToken: token },
      });
      if (claimed.count === 1) {
        await this.run(candidate.id, token);
      }
    }
  }

  private async authorizeRunKey(identity: InvocationIdentity) {
    if (!identity.keyId) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'MCP 调用缺少 Key 身份。' });
    }
    const key = await this.prisma.apiKey.findFirst({
      where: {
        id: identity.keyId,
        spaceId: identity.spaceId,
        userId: identity.userId,
        revokedAt: null,
      },
      include: { scopes: true },
    });
    if (!key || (key.expiresAt && key.expiresAt.getTime() <= Date.now())) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'API Key 已失效。' });
    }
    if (!this.settings.enabled || !this.settings.isSpaceEnabled(identity.spaceId)) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: '空间已退出试点。' });
    }
    const effective = this.settings.effectiveScopes(
      identity.spaceId,
      key.scopes.map(({ scope }) => scope),
    );
    if (!effective.includes('chart:execute')) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'API Key 缺少执行授权。' });
    }
  }

  private async run(executionId: string, claimToken: string) {
    const execution = (await this.prisma.queryExecution.findFirst({
      where: { id: executionId },
      include: this.executionInclude,
    })) as LoadedExecution | null;
    const finish = async (status: string, error?: string) => {
      await this.prisma.queryExecution.updateMany({
        where: { id: executionId, claimToken, status: 'running' },
        data: {
          status,
          errorCode: error ?? null,
          completedAt: new Date(),
          ...(error === 'QUERY_TIMEOUT' ? {} : {}),
        },
      });
    };
    if (!execution) return;
    if (
      !execution.deadlineAt ||
      !execution.acceptedDisplayKind ||
      execution.acceptedExecutionRevision === null ||
      !execution.chart
    ) {
      await finish('failed', 'INVALID_RESULT');
      return;
    }
    if (execution.deadlineAt.getTime() <= Date.now()) {
      await finish('timed_out', 'QUERY_TIMEOUT');
      return;
    }
    if (execution.actor.disabledAt) {
      await finish('denied', 'FORBIDDEN');
      return;
    }
    let scopes: string[] = [];
    if (execution.apiKeyId) {
      const key = execution.apiKey;
      if (!key || key.revokedAt) {
        await finish('denied', 'FORBIDDEN');
        return;
      }
      if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) {
        await finish('denied', 'FORBIDDEN');
        return;
      }
      const member = await this.prisma.spaceMember.findFirst({
        where: { spaceId: execution.spaceId, userId: execution.userId, disabledAt: null },
      });
      if (!member) {
        await finish('denied', 'FORBIDDEN');
        return;
      }
      if (!this.settings.enabled || !this.settings.isSpaceEnabled(execution.spaceId)) {
        await finish('denied', 'FORBIDDEN');
        return;
      }
      scopes = this.settings.effectiveScopes(
        execution.spaceId,
        key.scopes.map(({ scope }) => scope),
      );
      if (!scopes.includes('chart:execute')) {
        await finish('denied', 'FORBIDDEN');
        return;
      }
    }
    if (execution.chart.archivedAt) {
      await finish('failed', 'CHART_ARCHIVED');
      return;
    }
    let spec: ChartSpec;
    try {
      spec = parseStoredSpec(execution.query.spec);
    } catch {
      await finish('failed', 'INVALID_RESULT');
      return;
    }
    if (spec.source !== 'sql') {
      await finish('failed', 'UNSUPPORTED_CHART_SOURCE');
      return;
    }
    const identity: InvocationIdentity = {
      spaceId: execution.spaceId,
      userId: execution.userId,
      role: execution.actor.role,
      keyId: execution.apiKeyId,
      origin: execution.apiKeyId ? 'mcp' : execution.origin === 'api' ? 'api' : 'web',
      scopes,
    };
    let parameters: Record<string, Cell>;
    try {
      parameters =
        execution.parameters && record(JSON.parse(execution.parameters))
          ? (JSON.parse(execution.parameters) as Record<string, Cell>)
          : {};
    } catch {
      await finish('failed', 'INVALID_RESULT');
      return;
    }
    try {
      const authorized = await this.datasets.authorizeSpec(identity, spec.datasetId, spec.sql, {
        subsetOnly: execution.apiKeyId !== null,
      });
      const knowledge = execution.knowledgeBinding
        ? await this.knowledge.binding(
            identity,
            knowledgeReference.parse(JSON.parse(execution.knowledgeBinding)),
            execution.chart.id,
            execution.queryId,
          )
        : undefined;
      const result = await this.datasets.executeSql(
        identity,
        spec.datasetId,
        spec.sql,
        parameters,
        { subsetOnly: execution.apiKeyId !== null, knowledge: knowledge?.binding },
      );
      const validated = validateRows(execution.acceptedDisplayKind, spec, {
        columns: result.columns,
        rows: result.rows,
      });
      void authorized;
      const payload = JSON.stringify(validated.rows);
      const sizeBytes = Buffer.byteLength(payload);
      const parameterDigest = digest(canonicalParameters(parameters));
      const scopeDigest = digest(result.fieldIds.slice().sort());
      const expiresAt = new Date(Date.now() + resultTtlMs);
      const completedAt = new Date();
      const provenance = JSON.stringify({
        schemaVersion: 1,
        queryId: execution.queryId,
        sources: [
          {
            datasetId: result.dataset.id,
            connectionId: result.dataset.connectionId,
            object: {
              kind: result.dataset.objectKind,
              parts: result.dataset.table.split('.'),
            },
            mappingVersionId: result.dataset.mappingVersionId,
            fieldIds: result.fieldIds,
          },
        ],
        requestedTimeRange: requestedRange(parameters),
        actualTimeRange: timeRangeOf(result.dataset.timeField, validated),
        knowledge: knowledge && {
          reference: knowledge.reference,
          url: knowledgeUrl(
            identity.spaceId,
            knowledge.reference.topic,
            knowledge.reference.version,
            knowledge.reference.key,
          ),
          queryVersionId: execution.queryId,
          mappingVersionId: knowledge.binding.mappingVersionId,
          snapshotId: knowledge.binding.snapshotId,
          ...knowledge.binding.sources,
          statisticalPeriod: requestedRange(parameters),
        },
        executedAt: execution.startedAt?.toISOString() ?? completedAt.toISOString(),
      });
      await this.prisma.$transaction(async (tx) => {
        const updated = await tx.queryExecution.updateMany({
          where: {
            id: executionId,
            claimToken,
            status: 'running',
            deadlineAt: { gt: new Date() },
          },
          data: {
            status: 'succeeded',
            resultRef: null,
            resultExpiresAt: expiresAt,
            rowCount: validated.rows.length,
            completedAt,
            provenance,
            parameters: JSON.stringify(parameters),
          },
        });
        if (updated.count === 0) return;
        const stored = await tx.queryResult.create({
          data: {
            spaceId: execution.spaceId,
            executionId,
            columns: JSON.stringify(validated.columns),
            rows: payload,
            rowCount: validated.rows.length,
            sizeBytes,
            expiresAt,
          },
        });
        await tx.queryExecution.update({
          where: { id: executionId },
          data: { resultRef: stored.id },
        });
        const chart = await tx.chart.findFirst({
          where: { spaceId: execution.spaceId, id: execution.chart!.id },
          select: {
            queryId: true,
            executionRevision: true,
            archivedAt: true,
          },
        });
        if (
          !chart ||
          chart.archivedAt ||
          chart.queryId !== execution.queryId ||
          chart.executionRevision !== execution.acceptedExecutionRevision
        ) {
          return;
        }
        // A later-started execution owns the pointer; an older one may finish later.
        const existing = await tx.chartLatestResult.findUnique({
          where: {
            spaceId_chartId_queryId_parameterDigest_scopeDigest: {
              spaceId: execution.spaceId,
              chartId: execution.chart!.id,
              queryId: execution.queryId,
              parameterDigest,
              scopeDigest,
            },
          },
          include: { execution: { select: { startedAt: true } } },
        });
        const startedAt = execution.startedAt ?? completedAt;
        if (existing?.execution.startedAt && existing.execution.startedAt > startedAt) return;
        await tx.chartLatestResult.upsert({
          where: {
            spaceId_chartId_queryId_parameterDigest_scopeDigest: {
              spaceId: execution.spaceId,
              chartId: execution.chart!.id,
              queryId: execution.queryId,
              parameterDigest,
              scopeDigest,
            },
          },
          create: {
            spaceId: execution.spaceId,
            chartId: execution.chart!.id,
            queryId: execution.queryId,
            parameterDigest,
            scopeDigest,
            executionId,
          },
          update: { executionId },
        });
      });
    } catch (error) {
      const code = errorCode(error);
      await finish(timedOut(error) ? 'timed_out' : denied(error) ? 'denied' : 'failed', code);
    }
  }

  async get(identity: InvocationIdentity, id: string) {
    const execution = await this.prisma.queryExecution.findFirst({
      where: { spaceId: identity.spaceId, id },
      include: { chart: { select: { id: true, name: true, archivedAt: true } } },
    });
    if (!execution) throw new NotFoundException({ code: 'NOT_FOUND', message: '执行记录不存在。' });
    if (identity.role !== 'admin' && execution.userId !== identity.userId) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: '没有读取该执行的权限。' });
    }
    let provenance: Record<string, unknown> | null = null;
    let resultExpired = false;
    if (execution.status === 'succeeded') {
      const checked = await this.datasets.validateProvenance(identity, execution.provenance);
      if (checked.ok) {
        provenance = { ...checked.provenance };
        if (!(await this.visibleKnowledgeCitation(identity, checked.provenance))) {
          delete provenance.knowledge;
        }
      } else if (checked.reason === 'not_found') {
        throw new NotFoundException({ code: 'NOT_FOUND', message: '执行记录不存在。' });
      } else if (checked.reason === 'forbidden') {
        throw new ForbiddenException({ code: 'FORBIDDEN', message: '没有读取该结果的权限。' });
      } else {
        resultExpired = true;
      }
    }
    return {
      id: execution.id,
      chartId: execution.chartId,
      chartName: execution.chart?.name ?? null,
      queryVersionId: execution.queryId,
      status: execution.status,
      errorCode: execution.errorCode,
      rowCount: resultExpired ? null : execution.rowCount,
      truncated: resultExpired ? false : execution.truncated,
      parameters: resultExpired
        ? null
        : execution.parameters
          ? JSON.parse(execution.parameters)
          : null,
      resultRef: resultExpired ? null : execution.resultRef,
      resultExpiresAt: execution.resultExpiresAt?.toISOString() ?? null,
      resultExpired,
      createdAt: execution.createdAt.toISOString(),
      startedAt: execution.startedAt?.toISOString() ?? null,
      completedAt: execution.completedAt?.toISOString() ?? null,
      provenance,
    };
  }

  private async readableExecution(
    identity: InvocationIdentity,
    spaceId: string,
    executionId: string,
  ) {
    const execution = await this.prisma.queryExecution.findFirst({
      where: { spaceId, id: executionId },
      include: { chart: { select: { id: true, name: true, archivedAt: true } } },
    });
    if (!execution) throw new NotFoundException({ code: 'NOT_FOUND', message: '执行记录不存在。' });
    if (identity.role !== 'admin' && execution.userId !== identity.userId) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: '没有读取该执行的权限。' });
    }
    if (execution.status !== 'succeeded') {
      throw new GoneException({ code: 'RESULT_EXPIRED', message: '查询结果不可用，请重新执行。' });
    }
    const checked = await this.datasets.validateProvenance(identity, execution.provenance);
    if (!checked.ok) {
      if (checked.reason === 'not_found') {
        throw new NotFoundException({ code: 'NOT_FOUND', message: '执行记录不存在。' });
      }
      if (checked.reason === 'forbidden') {
        throw new ForbiddenException({ code: 'FORBIDDEN', message: '没有读取该结果的权限。' });
      }
      throw new GoneException({ code: 'RESULT_EXPIRED', message: '查询结果已失效，请重新执行。' });
    }
    const stored = await this.prisma.queryResult.findUnique({
      where: { spaceId_executionId: { spaceId, executionId } },
    });
    if (!stored || stored.expiresAt.getTime() <= Date.now()) {
      throw new GoneException({ code: 'RESULT_EXPIRED', message: '查询结果已过期，请重新执行。' });
    }
    return { execution, stored };
  }

  async result(identity: InvocationIdentity, spaceId: string, executionId: string) {
    const { execution, stored } = await this.readableExecution(identity, spaceId, executionId);
    await this.prisma.auditEvent.create({
      data: {
        spaceId,
        userId: identity.userId,
        apiKeyId: identity.keyId,
        origin: identity.origin,
        action: 'query_result.read',
        targetType: 'QueryExecution',
        targetId: execution.id,
        status: execution.status,
        details: JSON.stringify({ rowCount: stored.rowCount, truncated: stored.truncated }),
      },
    });
    return {
      executionId: execution.id,
      columns: JSON.parse(stored.columns) as string[],
      rows: JSON.parse(stored.rows) as QueryRow[],
      rowCount: stored.rowCount,
      truncated: stored.truncated,
      expiresAt: stored.expiresAt.toISOString(),
      executedAt: (execution.completedAt ?? execution.createdAt).toISOString(),
      dataAsOf: null,
    };
  }

  async download(identity: InvocationIdentity, spaceId: string, executionId: string) {
    const { execution, stored } = await this.readableExecution(identity, spaceId, executionId);
    await this.prisma.auditEvent.create({
      data: {
        spaceId,
        userId: identity.userId,
        apiKeyId: identity.keyId,
        origin: identity.origin,
        action: 'query_result.download',
        targetType: 'QueryExecution',
        targetId: execution.id,
        status: execution.status,
        details: JSON.stringify({ rowCount: stored.rowCount, truncated: stored.truncated }),
      },
    });
    return {
      columns: JSON.parse(stored.columns) as string[],
      rows: JSON.parse(stored.rows) as QueryRow[],
    };
  }

  private async visibleKnowledgeCitation(
    identity: InvocationIdentity,
    provenance: Record<string, unknown>,
  ) {
    const citation = provenance.knowledge;
    if (!record(citation)) return undefined;
    const checked = knowledgeReference.safeParse(citation.reference);
    if (!checked.success || !(await this.knowledge.canReadReference(identity, checked.data)))
      return undefined;
    return citation;
  }

  /** MCP result projection with same-key ownership, dependency checks and truncation. */
  async mcpResult(identity: InvocationIdentity, executionId: string) {
    const execution = await this.prisma.queryExecution.findFirst({
      where: {
        spaceId: identity.spaceId,
        id: executionId,
        apiKeyId: identity.keyId,
      },
      include: { result: true, chart: { select: { id: true } } },
    });
    if (!execution) throw new NotFoundException({ code: 'NOT_FOUND', message: '执行记录不存在。' });
    if (execution.status === 'queued' || execution.status === 'running') {
      return { executionId: execution.id, status: execution.status };
    }
    if (execution.status !== 'succeeded') {
      return {
        executionId: execution.id,
        status: execution.status,
        errorCode: execution.errorCode,
      };
    }
    if (!execution.result || execution.result.expiresAt.getTime() <= Date.now()) {
      throw new GoneException({ code: 'RESULT_EXPIRED', message: '查询结果已过期，请重新执行。' });
    }
    const checked = await this.datasets.validateProvenance(identity, execution.provenance);
    if (!checked.ok) {
      if (checked.reason === 'not_found') {
        throw new NotFoundException({ code: 'NOT_FOUND', message: '执行记录不存在。' });
      }
      if (checked.reason === 'forbidden') {
        throw new ForbiddenException({ code: 'FORBIDDEN', message: '没有读取该结果的权限。' });
      }
      throw new GoneException({ code: 'RESULT_EXPIRED', message: '查询结果已失效，请重新执行。' });
    }
    const knowledge = await this.visibleKnowledgeCitation(identity, checked.provenance);
    const citation = knowledge ? { knowledge } : {};
    const columns = JSON.parse(execution.result.columns) as string[];
    const rows = JSON.parse(execution.result.rows) as QueryRow[];
    let returned: QueryRow[] = [];
    let truncated = false;
    for (const row of rows) {
      if (returned.length >= maxMcpRows) {
        truncated = true;
        break;
      }
      const candidate = {
        ok: true as const,
        executionId: execution.id,
        status: 'succeeded' as const,
        columns,
        rows: [...returned, row],
        truncated: false,
        returnedRowCount: returned.length + 1,
        actualTimeRange: actualRange(checked.provenance),
        ...citation,
        expiresAt: execution.result.expiresAt.toISOString(),
      };
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxMcpResultBytes) {
        truncated = true;
        break;
      }
      returned = candidate.rows;
    }
    if (!returned.length) {
      const empty = {
        ok: true as const,
        executionId: execution.id,
        status: 'succeeded' as const,
        columns,
        rows: returned,
        truncated: rows.length > 0,
        returnedRowCount: 0,
        actualTimeRange: actualRange(checked.provenance),
        ...citation,
        expiresAt: execution.result.expiresAt.toISOString(),
      };
      if (Buffer.byteLength(JSON.stringify(empty), 'utf8') > maxMcpResultBytes) {
        throw new BadRequestException({
          code: 'RESULT_METADATA_TOO_LARGE',
          message: '结果元数据超过 64 KiB。',
        });
      }
      return empty;
    }
    if (rows.length > returned.length) truncated = true;
    return {
      executionId: execution.id,
      status: 'succeeded' as const,
      columns,
      rows: returned,
      truncated,
      returnedRowCount: returned.length,
      ...citation,
      actualTimeRange: actualRange(checked.provenance),
      expiresAt: execution.result.expiresAt.toISOString(),
    };
  }

  private quote(value: string, sanitizeFormula = false) {
    // Guard against spreadsheet formula injection from text cells.
    const safe = sanitizeFormula && /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
  }

  toCsv(columns: string[], rows: QueryRow[]) {
    const header = columns.map((column) => this.quote(column, true)).join(',');
    const lines = rows.map((row) =>
      columns
        .map((column) => {
          const value = row[column];
          return value === null ? '' : this.quote(String(value), typeof value === 'string');
        })
        .join(','),
    );
    return [header, ...lines].join('\r\n');
  }

  async cleanup() {
    const now = new Date();
    await this.prisma.idempotentMutation.deleteMany({ where: { expiresAt: { lte: now } } });
    await this.prisma.runChartIdempotency.deleteMany({ where: { expiresAt: { lte: now } } });
    const pointers = await this.prisma.chartLatestResult.findMany({
      where: { execution: { resultExpiresAt: { lte: now } } },
      select: { executionId: true },
    });
    if (pointers.length) {
      await this.prisma.chartLatestResult.deleteMany({
        where: { execution: { resultExpiresAt: { lte: now } } },
      });
      // Results released from pointers keep the normal TTL from release time.
      await this.prisma.queryResult.updateMany({
        where: { executionId: { in: pointers.map(({ executionId }) => executionId) } },
        data: { expiresAt: new Date(Date.now() + resultTtlMs) },
      });
    }
    let deleted = 0;
    while (deleted < cleanupBatch) {
      const stale = await this.prisma.queryResult.findMany({
        where: { expiresAt: { lte: now } },
        select: { id: true, spaceId: true, executionId: true },
        take: 50,
      });
      if (!stale.length) break;
      deleted += stale.length;
      await this.prisma.$transaction(async (tx) => {
        await tx.queryExecution.updateMany({
          where: { resultRef: { in: stale.map(({ id }) => id) } },
          data: { resultRef: null },
        });
        await tx.queryResult.deleteMany({ where: { id: { in: stale.map(({ id }) => id) } } });
      });
    }
  }
}

function readDisplaySafe(value: string, name: string) {
  try {
    return readDisplay(JSON.parse(value), name);
  } catch {
    return { kind: 'line' as const, dataset: name };
  }
}

function actualRange(provenance: Record<string, unknown>) {
  const value = provenance.actualTimeRange;
  if (typeof value !== 'object' || value === null) return null;
  const start = (value as { start?: unknown }).start;
  const end = (value as { end?: unknown }).end;
  if (typeof start !== 'string' || typeof end !== 'string') return null;
  return { start, end };
}
