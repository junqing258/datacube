import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { DatasetsService } from '../datasets/datasets.service';
import { readChartSpec, readDisplay, type ChartSpec, type SqlChartSpec } from './chart-spec';
import { KnowledgeService } from '../knowledge/knowledge.service';
import { type InvocationIdentity, isMcp } from '../auth/invocation';

const idempotencyWindowMs = 24 * 60 * 60_000;
const operations = {
  create: 'chart.create',
  update: 'chart.update',
  archive: 'chart.archive',
  restore: 'chart.restore',
} as const;

type ChartRow = {
  id: string;
  name: string;
  spaceId: string;
  queryId: string;
  createdById: string;
  origin: string;
  display: string;
  revision: number;
  executionRevision: number;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  query: { id: string; spec: string; datasetId: string; kind: string; createdAt: Date };
  latestResults?: {
    executionId: string;
    updatedAt: Date;
    execution: {
      id: string;
      status: string;
      rowCount: number | null;
      truncated: boolean;
      errorCode: string | null;
      completedAt: Date | null;
      parameters: string | null;
      provenance: string | null;
    };
  }[];
  knowledge?: { topic: string; version: number }[];
  _count?: { cards: number };
};

export interface ChartSummaryView {
  id: string;
  name: string;
  kind: string;
  dataset: string;
  source: string;
  origin: string;
  queryVersionId: string;
  revision: number;
  archived: boolean;
  url: string;
}

export interface ChartArchiveView {
  chartId: string;
  revision: number;
  archived: boolean;
  archivedAt: string | null;
  referencedBy: number;
  recoverable: boolean;
  url: string;
}

interface Idempotency {
  key?: string;
  hash?: string;
}

function readDisplaySafe(value: string, name: string) {
  try {
    return readDisplay(JSON.parse(value), name);
  } catch {
    return { kind: 'line' as const, dataset: name };
  }
}

function readJsonSafe(text: string | null) {
  if (!text) return null;
  try {
    return JSON.parse(text) as Record<string, string | number | boolean | null>;
  } catch {
    return null;
  }
}

function readChartSpecSafe(spec: string) {
  try {
    return JSON.parse(spec) as ChartSpec;
  } catch {
    return null;
  }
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

function digest(value: unknown) {
  return createHash('sha256')
    .update(JSON.stringify(stable(value)))
    .digest('base64url');
}

function hasOwn(record: Record<string, unknown>, key: string) {
  return Object.prototype.hasOwnProperty.call(record, key);
}

const aliasPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

type BindingInput = { alias: string; datasetId: string };

function readBindings(value: unknown): BindingInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 10) {
    throw new BadRequestException('数据绑定须为最多 10 项的数组。');
  }
  const aliases = new Set<string>();
  return value.map((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new BadRequestException('数据绑定配置无效。');
    }
    const record = entry as Record<string, unknown>;
    const { alias, datasetId } = record;
    if (
      typeof alias !== 'string' ||
      !aliasPattern.test(alias) ||
      typeof datasetId !== 'string' ||
      !datasetId ||
      aliases.has(alias)
    ) {
      throw new BadRequestException('数据绑定的别名须为唯一标识符，并指定数据集。');
    }
    aliases.add(alias);
    return { alias, datasetId };
  });
}

function chartName(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 80) {
    throw new BadRequestException('图表名称须为 1 至 80 个字符。');
  }
  return value.trim();
}

function expectedRevision(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new BadRequestException({ code: 'INVALID_ARGUMENT', message: 'expectedRevision 无效。' });
  }
  return value;
}

function idempotencyKey(value: unknown, required: boolean) {
  if (value === undefined || value === null) {
    if (!required) return undefined;
    throw new BadRequestException({ code: 'INVALID_ARGUMENT', message: '缺少 idempotencyKey。' });
  }
  if (typeof value !== 'string' || !value.trim() || value.length > 200) {
    throw new BadRequestException({ code: 'INVALID_ARGUMENT', message: 'idempotencyKey 无效。' });
  }
  return value.trim();
}

function encodeCursor(row: { updatedAt: Date; id: string }) {
  return Buffer.from(
    JSON.stringify({ t: row.updatedAt.toISOString(), i: row.id }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(value: string | undefined) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { t?: unknown }).t !== 'string' ||
      typeof (parsed as { i?: unknown }).i !== 'string'
    ) {
      return null;
    }
    const updatedAt = new Date((parsed as { t: string }).t);
    if (!Number.isFinite(updatedAt.getTime())) return null;
    return { updatedAt, id: (parsed as { i: string }).i };
  } catch {
    return null;
  }
}

function conflict(currentRevision: number | null): never {
  throw new ConflictException({
    code: 'REVISION_CONFLICT',
    message: '图表已在其他会话更新，请重新读取。',
    currentRevision,
  });
}

@Injectable()
export class ChartsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly datasets: DatasetsService,
    private readonly knowledge: KnowledgeService,
  ) {}

  private relations = {
    query: { select: { id: true, spec: true, datasetId: true, kind: true, createdAt: true } },
    knowledge: { select: { topic: true, version: true } },
    latestResults: {
      take: 1,
      orderBy: { updatedAt: 'desc' as const },
      include: {
        execution: {
          select: {
            id: true,
            status: true,
            rowCount: true,
            truncated: true,
            errorCode: true,
            completedAt: true,
            parameters: true,
            provenance: true,
          },
        },
      },
    },
  };

  private baseUrl() {
    return (process.env.WEB_BASE_URL ?? 'http://localhost:5173').replace(/\/+$/, '');
  }

  chartUrl(id: string, edit = true) {
    return edit
      ? `${this.baseUrl()}/#/charts/${encodeURIComponent(id)}/edit`
      : `${this.baseUrl()}/#/charts`;
  }

  private canEdit(identity: InvocationIdentity, chart: { createdById: string }) {
    return identity.role === 'admin' || chart.createdById === identity.userId;
  }

  private requireEdit(identity: InvocationIdentity, chart: { createdById: string }) {
    if (!this.canEdit(identity, chart)) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: '没有编辑该图表的权限。' });
    }
  }

  private async find(spaceId: string, id: string, cards = false): Promise<ChartRow> {
    const chart = await this.prisma.chart.findFirst({
      where: { spaceId, id },
      include: {
        ...this.relations,
        ...(cards ? { _count: { select: { cards: true } } } : {}),
      },
    });
    if (!chart) throw new NotFoundException({ code: 'NOT_FOUND', message: '图表不存在。' });
    return chart as ChartRow;
  }

  private async resolveSpec(
    identity: InvocationIdentity,
    chart: ChartRow,
    options: { mcp?: boolean; subsetOnly?: boolean } = {},
  ): Promise<{ spec: ChartSpec | null; specRedacted: boolean }> {
    // JS scripts are never disclosed through MCP. SQL is only disclosed when
    // every dependency field is currently granted to the caller.
    if (chart.query.kind === 'js') {
      if (options.mcp) return { spec: null, specRedacted: true };
      const spec = readChartSpecSafe(chart.query.spec);
      if (!spec || spec.source !== 'js') return { spec: null, specRedacted: true };
      try {
        await this.datasets.detail(
          identity.spaceId,
          identity.userId,
          identity.role,
          spec.datasetId,
        );
        return { spec, specRedacted: false };
      } catch {
        return { spec: null, specRedacted: true };
      }
    }
    const spec = readChartSpecSafe(chart.query.spec) as SqlChartSpec | null;
    if (!spec || spec.source !== 'sql') return { spec: null, specRedacted: true };
    try {
      await this.datasets.authorizeSpec(identity, spec.datasetId, spec.sql, {
        subsetOnly: options.subsetOnly,
      });
      return { spec, specRedacted: false };
    } catch {
      return { spec: null, specRedacted: true };
    }
  }

  private async latestVisible(identity: InvocationIdentity, chart: ChartRow) {
    const latest = chart.latestResults?.[0];
    if (!latest) return null;
    const checked = await this.datasets.validateProvenance(identity, latest.execution.provenance);
    if (!checked.ok) return null;
    return latest;
  }

  private async serializeWeb(identity: InvocationIdentity, chart: ChartRow, withSpec: boolean) {
    const display = readDisplaySafe(chart.display, chart.name);
    const latest = await this.latestVisible(identity, chart);
    const resolved = withSpec
      ? await this.resolveSpec(identity, chart)
      : { spec: null, specRedacted: true };
    return {
      id: chart.id,
      name: chart.name,
      createdById: chart.createdById,
      origin: chart.origin,
      kind: display.kind,
      dataset: display.dataset,
      display,
      source: chart.query.kind,
      queryVersionId: chart.queryId,
      revision: chart.revision,
      executionRevision: chart.executionRevision,
      archived: Boolean(chart.archivedAt),
      archivedAt: chart.archivedAt?.toISOString() ?? null,
      referencedBy: chart._count?.cards ?? 0,
      knowledge: (await this.knowledge.visibleReferences(identity, chart.knowledge ?? [])).map(
        (reference) => ({ ...reference, spaceId: identity.spaceId }),
      ),
      createdAt: chart.createdAt.toISOString(),
      updatedAt: chart.updatedAt.toISOString(),
      ...(withSpec ? { spec: resolved.spec, specRedacted: resolved.specRedacted } : {}),
      latest: latest
        ? {
            executionId: latest.execution.id,
            status: latest.execution.status,
            rowCount: latest.execution.rowCount,
            truncated: latest.execution.truncated,
            errorCode: latest.execution.errorCode,
            parameters: readJsonSafe(latest.execution.parameters),
            completedAt: latest.execution.completedAt?.toISOString() ?? null,
            updatedAt: latest.updatedAt.toISOString(),
          }
        : null,
    };
  }

  private summary(chart: ChartRow): ChartSummaryView {
    const display = readDisplaySafe(chart.display, chart.name);
    return {
      id: chart.id,
      name: chart.name,
      kind: display.kind,
      dataset: display.dataset,
      source: chart.query.kind,
      origin: chart.origin,
      queryVersionId: chart.queryId,
      revision: chart.revision,
      archived: Boolean(chart.archivedAt),
      url: this.chartUrl(chart.id),
    };
  }

  async list(identity: InvocationIdentity, archived = false) {
    const charts = await this.prisma.chart.findMany({
      where: {
        spaceId: identity.spaceId,
        ...(archived ? {} : { archivedAt: null }),
      },
      include: { ...this.relations, _count: { select: { cards: true } } },
      orderBy: { updatedAt: 'desc' },
    });
    return Promise.all(
      charts.map((chart) => this.serializeWeb(identity, chart as ChartRow, false)),
    );
  }

  async detail(identity: InvocationIdentity, id: string) {
    return this.serializeWeb(identity, await this.find(identity.spaceId, id), true);
  }

  async mcpList(
    identity: InvocationIdentity,
    options: { keyword?: string; status?: string; cursor?: string; limit?: number },
  ) {
    const status = options.status ?? 'active';
    if (!['active', 'archived', 'all'].includes(status)) {
      throw new BadRequestException({ code: 'INVALID_ARGUMENT', message: '状态无效。' });
    }
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20) || 20, 1), 100);
    const decoded = decodeCursor(options.cursor);
    if (options.cursor && !decoded) {
      throw new BadRequestException({ code: 'INVALID_ARGUMENT', message: '游标无效。' });
    }
    const keyword =
      typeof options.keyword === 'string' && options.keyword.trim()
        ? options.keyword.trim().slice(0, 80)
        : undefined;
    const charts = await this.prisma.chart.findMany({
      where: {
        spaceId: identity.spaceId,
        ...(status === 'active' ? { archivedAt: null } : {}),
        ...(status === 'archived' ? { NOT: { archivedAt: null } } : {}),
        ...(keyword ? { name: { contains: keyword } } : {}),
        ...(decoded
          ? {
              OR: [
                { updatedAt: { lt: decoded.updatedAt } },
                { updatedAt: decoded.updatedAt, id: { lt: decoded.id } },
              ],
            }
          : {}),
      },
      include: this.relations,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = charts.slice(0, limit);
    const last = page.at(-1);
    return {
      charts: page.map((chart) => this.summary(chart as ChartRow)),
      nextCursor:
        charts.length > limit && last
          ? encodeCursor({ updatedAt: last.updatedAt, id: last.id })
          : null,
    };
  }

  async mcpGet(identity: InvocationIdentity, chartId: string) {
    const chart = await this.find(identity.spaceId, chartId, true);
    const display = readDisplaySafe(chart.display, chart.name);
    const resolved = await this.resolveSpec(identity, chart, { mcp: true });
    return {
      chart: this.summary(chart),
      display,
      referencedBy: chart._count?.cards ?? 0,
      spec: resolved.spec,
      specRedacted: resolved.specRedacted,
    };
  }

  private async validateCreate(
    identity: InvocationIdentity,
    body: Record<string, unknown>,
    origin: 'web' | 'mcp',
  ) {
    const name = chartName(body.name);
    const spec = readChartSpec(body.spec);
    if (isMcp(identity) || origin === 'mcp') {
      if (spec.source !== 'sql') {
        throw new BadRequestException({
          code: 'UNSUPPORTED_CHART_SOURCE',
          message: 'MCP 只支持创建 SQL 图表。',
        });
      }
    }
    const display = readDisplay(body.display, spec.datasetId);
    const bindings = readBindings(body.bindings);
    if (spec.source === 'js' && (!bindings || !bindings.length)) {
      throw new BadRequestException('JS 图表须提交数据集绑定。');
    }
    if (bindings && !bindings.some(({ datasetId }) => datasetId === spec.datasetId)) {
      throw new BadRequestException('数据集绑定须包含图表的主数据集。');
    }
    if (bindings) {
      for (const { datasetId } of bindings) {
        await this.datasets.detail(identity.spaceId, identity.userId, identity.role, datasetId);
      }
    } else {
      await this.datasets.detail(identity.spaceId, identity.userId, identity.role, spec.datasetId);
    }
    if (spec.source === 'sql') {
      await this.datasets.authorizeSpec(identity, spec.datasetId, spec.sql, {
        subsetOnly: origin === 'mcp' || isMcp(identity),
      });
    }
    return { name, spec, display, bindings };
  }

  private async createWithinTransaction(
    identity: InvocationIdentity,
    input: {
      name: string;
      spec: ChartSpec;
      display: { kind: string; dataset: string };
      bindings?: BindingInput[];
      origin: 'web' | 'mcp';
    },
    idempotency?: Idempotency,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const query = await tx.queryDefinition.create({
        data: {
          spaceId: identity.spaceId,
          datasetId: input.spec.datasetId,
          kind: input.spec.source,
          spec: JSON.stringify(input.spec),
        },
      });
      if (input.bindings?.length) {
        await tx.queryDatasetBinding.createMany({
          data: input.bindings.map(({ alias, datasetId }) => ({
            spaceId: identity.spaceId,
            queryId: query.id,
            alias,
            datasetId,
          })),
        });
      }
      const chart = await tx.chart.create({
        data: {
          spaceId: identity.spaceId,
          queryId: query.id,
          createdById: identity.userId,
          origin: input.origin,
          name: input.name,
          display: JSON.stringify(input.display),
          revision: 1,
          executionRevision: 1,
        },
      });
      if (idempotency?.key && idempotency.hash) {
        await tx.idempotentMutation.create({
          data: {
            spaceId: identity.spaceId,
            userId: identity.userId,
            operation: operations.create,
            key: idempotency.key,
            requestHash: idempotency.hash,
            resourceId: chart.id,
            expiresAt: new Date(Date.now() + idempotencyWindowMs),
          },
        });
      }
      return chart;
    });
  }

  private async findIdempotent(
    identity: InvocationIdentity,
    operation: string,
    key: string,
    hash: string,
  ) {
    const existing = await this.prisma.idempotentMutation.findUnique({
      where: {
        spaceId_userId_operation_key: {
          spaceId: identity.spaceId,
          userId: identity.userId,
          operation,
          key,
        },
      },
    });
    if (!existing) return null;
    if (existing.expiresAt.getTime() <= Date.now()) {
      await this.prisma.idempotentMutation.delete({
        where: {
          spaceId_userId_operation_key: {
            spaceId: identity.spaceId,
            userId: identity.userId,
            operation,
            key,
          },
        },
      });
      return null;
    }
    if (existing.requestHash !== hash) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_CONFLICT',
        message: '同一幂等键已用于不同的请求。',
      });
    }
    return existing;
  }

  private async createResponse(identity: InvocationIdentity, chartId: string) {
    const chart = await this.find(identity.spaceId, chartId);
    return {
      chartId: chart.id,
      revision: chart.revision,
      queryVersionId: chart.queryId,
      url: this.chartUrl(chart.id),
    };
  }

  async create(identity: InvocationIdentity, body: unknown, origin: 'web' | 'mcp' = 'web') {
    if (typeof body !== 'object' || body === null) {
      throw new BadRequestException('图表配置无效。');
    }
    const input = body as Record<string, unknown>;
    const validated = await this.validateCreate(identity, input, origin);
    if (origin === 'web') {
      const created = await this.createWithinTransaction(identity, {
        ...validated,
        origin,
      });
      return this.detail(identity, created.id);
    }
    const key = idempotencyKey(input.idempotencyKey, true) as string;
    const hash = digest({
      operation: operations.create,
      name: validated.name,
      display: validated.display,
      spec: validated.spec,
    });
    const existing = await this.findIdempotent(identity, operations.create, key, hash);
    if (existing) {
      const chart = await this.prisma.chart.findFirst({
        where: { spaceId: identity.spaceId, id: existing.resourceId },
      });
      if (!chart) throw new NotFoundException({ code: 'NOT_FOUND', message: '图表不存在。' });
      return this.createResponse(identity, chart.id);
    }
    try {
      const chart = await this.createWithinTransaction(
        identity,
        { ...validated, origin: 'mcp' },
        { key, hash },
      );
      return this.createResponse(identity, chart.id);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const again = await this.findIdempotent(identity, operations.create, key, hash);
        if (again) return this.createResponse(identity, again.resourceId);
      }
      throw error;
    }
  }

  private async updateCore(
    identity: InvocationIdentity,
    id: string,
    input: Record<string, unknown>,
    expected: number,
    options: {
      mcp: boolean;
      idempotency?: Idempotency;
      operation: string;
    },
  ) {
    const chart = await this.find(identity.spaceId, id, true);
    this.requireEdit(identity, chart);
    if (options.idempotency?.key && options.idempotency.hash) {
      const existing = await this.findIdempotent(
        identity,
        options.operation,
        options.idempotency.key,
        options.idempotency.hash,
      );
      if (existing) return this.createResponse(identity, existing.resourceId);
    }
    const isJs = chart.query.kind === 'js';
    if (options.mcp && isJs) {
      if (hasOwn(input, 'display') || hasOwn(input, 'spec')) {
        throw new BadRequestException({
          code: 'INVALID_ARGUMENT',
          message: 'JS 图表通过 MCP 只能修改名称。',
        });
      }
    }
    if (hasOwn(input, 'archived')) {
      throw new BadRequestException({
        code: 'INVALID_ARGUMENT',
        message: '归档请使用 delete_chart。',
      });
    }
    const data: {
      name?: string;
      display?: string;
      queryId?: string;
      revision?: { increment: number };
      executionRevision?: { increment: number };
    } = {};
    if (hasOwn(input, 'name')) data.name = chartName(input.name);
    let kindChanged = false;
    if (hasOwn(input, 'display')) {
      const nextDisplay = readDisplay(input.display, chart.name);
      const current = readDisplaySafe(chart.display, chart.name);
      kindChanged = current.kind !== nextDisplay.kind;
      if (options.mcp && isJs && kindChanged) {
        throw new BadRequestException({
          code: 'INVALID_ARGUMENT',
          message: 'JS 图表的展示类型不能通过 MCP 修改。',
        });
      }
      data.display = JSON.stringify(nextDisplay);
    }
    let nextSpec: ChartSpec | undefined;
    let bindings: BindingInput[] | undefined;
    if (hasOwn(input, 'spec')) {
      const spec = readChartSpec(input.spec);
      if (options.mcp && spec.source !== 'sql') {
        throw new BadRequestException({
          code: 'UNSUPPORTED_CHART_SOURCE',
          message: 'MCP 只能更新 SQL 图表。',
        });
      }
      if (options.mcp && chart.query.kind === 'js') {
        throw new BadRequestException({
          code: 'INVALID_ARGUMENT',
          message: '不能通过 MCP 把 JS 图表改为 SQL 图表。',
        });
      }
      if (spec.source === 'js') {
        bindings = readBindings(input.bindings);
        if (!bindings?.length) throw new BadRequestException('JS 图表须提交数据集绑定。');
      }
      if (bindings && !bindings.some(({ datasetId }) => datasetId === spec.datasetId)) {
        throw new BadRequestException('数据集绑定须包含图表的主数据集。');
      }
      if (bindings) {
        for (const { datasetId } of bindings) {
          await this.datasets.detail(identity.spaceId, identity.userId, identity.role, datasetId);
        }
      } else {
        await this.datasets.detail(
          identity.spaceId,
          identity.userId,
          identity.role,
          spec.datasetId,
        );
      }
      if (spec.source === 'sql') {
        await this.datasets.authorizeSpec(identity, spec.datasetId, spec.sql, {
          subsetOnly: options.mcp || isMcp(identity),
        });
      }
      nextSpec = spec;
    } else if (options.mcp && hasOwn(input, 'bindings')) {
      throw new BadRequestException({
        code: 'INVALID_ARGUMENT',
        message: '只能与完整查询定义一起提交数据绑定。',
      });
    }

    await this.prisma.$transaction(async (tx) => {
      if (nextSpec) {
        const query = await tx.queryDefinition.create({
          data: {
            spaceId: identity.spaceId,
            datasetId: nextSpec.datasetId,
            kind: nextSpec.source,
            spec: JSON.stringify(nextSpec),
          },
        });
        data.queryId = query.id;
        if (bindings?.length) {
          await tx.queryDatasetBinding.createMany({
            data: bindings.map(({ alias, datasetId }) => ({
              spaceId: identity.spaceId,
              queryId: query.id,
              alias,
              datasetId,
            })),
          });
        }
      }
      const updated = await tx.chart.updateMany({
        where: { spaceId: identity.spaceId, id, revision: expected },
        data: {
          ...data,
          revision: { increment: 1 },
          ...(kindChanged ? { executionRevision: { increment: 1 } } : {}),
        },
      });
      if (updated.count === 0) {
        const current = await tx.chart.findFirst({
          where: { spaceId: identity.spaceId, id },
          select: { revision: true },
        });
        conflict(current?.revision ?? null);
      }
      if (nextSpec || kindChanged) {
        await tx.chartLatestResult.deleteMany({
          where: { spaceId: identity.spaceId, chartId: id },
        });
      }
      if (options.idempotency?.key && options.idempotency.hash) {
        await tx.idempotentMutation.create({
          data: {
            spaceId: identity.spaceId,
            userId: identity.userId,
            operation: options.operation,
            key: options.idempotency.key,
            requestHash: options.idempotency.hash,
            resourceId: id,
            expiresAt: new Date(Date.now() + idempotencyWindowMs),
          },
        });
      }
    });
  }

  async update(identity: InvocationIdentity, id: string, body: unknown) {
    if (typeof body !== 'object' || body === null) {
      throw new BadRequestException('图表配置无效。');
    }
    const input = body as Record<string, unknown>;
    const expected = expectedRevision(input.expectedRevision);
    if (hasOwn(input, 'archived')) {
      if (typeof input.archived !== 'boolean') {
        throw new BadRequestException('归档状态无效。');
      }
      if (hasOwn(input, 'name') || hasOwn(input, 'display') || hasOwn(input, 'spec')) {
        throw new BadRequestException('请先保存图表内容，再单独提交归档或恢复。');
      }
      const result = input.archived
        ? await this.archive(identity, id, expected)
        : await this.restore(identity, id, expected);
      return this.detail(identity, result.chartId);
    }
    await this.updateCore(identity, id, input, expected, {
      mcp: false,
      operation: operations.update,
    });
    return this.detail(identity, id);
  }

  async mcpUpdate(identity: InvocationIdentity, id: string, body: Record<string, unknown>) {
    const expected = expectedRevision(body.expectedRevision);
    const key = idempotencyKey(body.idempotencyKey, true) as string;
    const patch = body.patch;
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      throw new BadRequestException({ code: 'INVALID_ARGUMENT', message: 'patch 须为对象。' });
    }
    const hash = digest({
      operation: operations.update,
      chartId: id,
      expectedRevision: expected,
      patch,
    });
    await this.updateCore(identity, id, patch as Record<string, unknown>, expected, {
      mcp: true,
      operation: operations.update,
      idempotency: { key, hash },
    });
    return this.createResponse(identity, id);
  }

  private archiveView(chart: ChartRow): ChartArchiveView {
    const archived = Boolean(chart.archivedAt);
    return {
      chartId: chart.id,
      revision: chart.revision,
      archived,
      archivedAt: chart.archivedAt?.toISOString() ?? null,
      referencedBy: chart._count?.cards ?? 0,
      recoverable: true,
      url: this.chartUrl(chart.id, false),
    };
  }

  async archive(
    identity: InvocationIdentity,
    id: string,
    expected: number,
    idempotency?: Idempotency,
  ) {
    const chart = await this.find(identity.spaceId, id, true);
    this.requireEdit(identity, chart);
    if (idempotency?.key && idempotency.hash) {
      const existing = await this.findIdempotent(
        identity,
        operations.archive,
        idempotency.key,
        idempotency.hash,
      );
      if (existing) {
        const current = await this.find(identity.spaceId, existing.resourceId, true);
        return this.archiveView(current);
      }
    }
    if (chart.archivedAt) {
      if (chart.revision === expected) return this.archiveView(chart);
      conflict(chart.revision);
    }
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.chart.updateMany({
        where: { spaceId: identity.spaceId, id, revision: expected, archivedAt: null },
        data: {
          archivedAt: new Date(),
          revision: { increment: 1 },
          executionRevision: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        const current = await tx.chart.findFirst({
          where: { spaceId: identity.spaceId, id },
          select: { revision: true },
        });
        conflict(current?.revision ?? null);
      }
      await tx.chartLatestResult.deleteMany({ where: { spaceId: identity.spaceId, chartId: id } });
      if (idempotency?.key && idempotency.hash) {
        await tx.idempotentMutation.create({
          data: {
            spaceId: identity.spaceId,
            userId: identity.userId,
            operation: operations.archive,
            key: idempotency.key,
            requestHash: idempotency.hash,
            resourceId: id,
            expiresAt: new Date(Date.now() + idempotencyWindowMs),
          },
        });
      }
    });
    return this.archiveView(await this.find(identity.spaceId, id, true));
  }

  async restore(identity: InvocationIdentity, id: string, expected: number) {
    const chart = await this.find(identity.spaceId, id, true);
    this.requireEdit(identity, chart);
    if (!chart.archivedAt) {
      if (chart.revision === expected) return this.archiveView(chart);
      conflict(chart.revision);
    }
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.chart.updateMany({
        where: { spaceId: identity.spaceId, id, revision: expected, NOT: { archivedAt: null } },
        data: {
          archivedAt: null,
          revision: { increment: 1 },
          executionRevision: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        const current = await tx.chart.findFirst({
          where: { spaceId: identity.spaceId, id },
          select: { revision: true },
        });
        conflict(current?.revision ?? null);
      }
      await tx.chartLatestResult.deleteMany({ where: { spaceId: identity.spaceId, chartId: id } });
    });
    return this.archiveView(await this.find(identity.spaceId, id, true));
  }

  async mcpDelete(identity: InvocationIdentity, id: string, body: Record<string, unknown>) {
    const expected = expectedRevision(body.expectedRevision);
    const key = idempotencyKey(body.idempotencyKey, true) as string;
    const hash = digest({ operation: operations.archive, chartId: id, expectedRevision: expected });
    return this.archive(identity, id, expected, { key, hash });
  }

  /** Query version captured by an execution, used for provenance snapshots. */
  async querySnapshot(spaceId: string, chartId: string) {
    const chart = await this.prisma.chart.findFirst({
      where: { spaceId, id: chartId },
      include: { query: true },
    });
    if (!chart) throw new NotFoundException({ code: 'NOT_FOUND', message: '图表不存在。' });
    return chart;
  }
}
