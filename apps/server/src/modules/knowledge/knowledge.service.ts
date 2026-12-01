import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { KnowledgeVersion } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { hasScope, type InvocationIdentity } from '../auth/invocation';
import { DatasetsService } from '../datasets/datasets.service';
import {
  knowledgeKey,
  knowledgeKinds,
  knowledgeUrl,
  knowledgeVersion,
  type KnowledgeContent,
  type KnowledgeContext,
  type KnowledgeDependency,
  type KnowledgeObject,
  type KnowledgeReference,
  type KnowledgeSearch,
} from './knowledge.types';

const unavailable = () => new NotFoundException({ code: 'NOT_FOUND', message: '业务知识不可见。' });

const invalidSearch = () =>
  new BadRequestException({ code: 'INVALID_ARGUMENT', message: '知识搜索参数无效。' });

const normalize = (value: string) =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

export const staleKnowledgeBinding = () =>
  new ConflictException({
    code: 'KNOWLEDGE_BINDING_STALE',
    message: '指标查询绑定已变更或不可用，请重新读取已发布口径。',
  });

@Injectable()
export class KnowledgeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly datasets: DatasetsService,
  ) {}

  private async grants(identity: InvocationIdentity, topics?: string[]) {
    if (!hasScope(identity, 'knowledge:read')) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: '缺少知识读取权限。' });
    }
    return this.prisma.knowledgeGrant.findMany({
      where: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        topic: topics ? { in: topics } : undefined,
        member: { disabledAt: null },
      },
      select: { topic: true },
    });
  }

  async visibleReferences(
    identity: InvocationIdentity,
    references: { topic: string; version: number }[],
  ) {
    if (!references.length || !hasScope(identity, 'knowledge:read')) return [];
    const grants = await this.grants(
      identity,
      references.map(({ topic }) => topic),
    );
    const allowed = new Set(grants.map(({ topic }) => topic));
    const candidates = references.filter(({ topic }) => allowed.has(topic));
    if (!candidates.length) return [];
    return this.prisma.knowledgeVersion.findMany({
      where: { spaceId: identity.spaceId, OR: candidates },
      select: { topic: true, version: true },
      orderBy: [{ topic: 'asc' }, { version: 'desc' }],
    });
  }

  private async publication(identity: InvocationIdentity, topic: string, version?: number) {
    if (!knowledgeKey.safeParse(topic).success || !(await this.grants(identity, [topic])).length) {
      throw unavailable();
    }
    const spaceId = identity.spaceId;
    const row = await this.prisma.knowledgeVersion.findFirst({
      where: {
        spaceId,
        topic,
        version,
        current: version === undefined ? { isNot: null } : undefined,
      },
    });
    if (row) return row;
    const published = await this.prisma.knowledgeVersion.findFirst({
      where: { spaceId, topic },
      select: { version: true },
    });
    if (!published) throw unavailable();
    throw new NotFoundException({
      code: 'KNOWLEDGE_VERSION_NOT_FOUND',
      message: '所选口径版本不存在。',
    });
  }

  private visibility(identity: InvocationIdentity) {
    const fields = new Map<string, Promise<Set<string> | null>>();
    return async (dependencies: KnowledgeDependency[]) => {
      if (dependencies.length && !hasScope(identity, 'dataset:read')) return false;
      for (const { datasetId, fieldIds } of dependencies) {
        let visibility = fields.get(datasetId);
        if (!visibility) {
          visibility = this.datasets.visibleFieldIds(identity, datasetId);
          fields.set(datasetId, visibility);
        }
        const allowed = await visibility;
        if (!allowed || !fieldIds.every((id) => allowed.has(id))) return false;
      }
      return true;
    };
  }

  private projectObject(row: KnowledgeVersion, entry: KnowledgeObject) {
    const { key, kind, title, summary, aliases, facts } = entry;
    return {
      key,
      kind,
      title,
      summary,
      aliases,
      facts,
      referenceOnly: entry.referenceOnly ?? false,
      demoOnly: entry.referenceOnly === true && entry.demoOnly !== false,
      url: knowledgeUrl(row.spaceId, row.topic, row.version, key),
    };
  }

  private async executable(identity: InvocationIdentity, entry: KnowledgeObject) {
    if (!entry.binding || !hasScope(identity, 'chart:execute')) return false;
    const { chartId, queryId, datasetId, mappingVersionId, snapshotId, sources } = entry.binding;
    const [chart, dataset] = await Promise.all([
      this.prisma.chart.findFirst({
        where: { spaceId: identity.spaceId, id: chartId, queryId, archivedAt: null },
        select: { id: true },
      }),
      this.prisma.dataset.findFirst({
        where: {
          spaceId: identity.spaceId,
          id: datasetId,
          disabledAt: null,
          connection: { disabledAt: null },
          activeMappingVersionId: mappingVersionId,
          activeSnapshot: {
            snapshotId,
            snapshot: { status: 'succeeded', dataAsOf: new Date(sources.refundsAsOf) },
          },
        },
        select: { id: true },
      }),
    ]);
    return Boolean(chart && dataset);
  }

  async search(identity: InvocationIdentity, input: KnowledgeSearch) {
    const { q = '', topic, kind, offset = 0, limit = 30 } = input;
    if (
      typeof q !== 'string' ||
      q.length > 200 ||
      (topic !== undefined && !knowledgeKey.safeParse(topic).success) ||
      (kind !== undefined && !knowledgeKinds.includes(kind)) ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 10_000 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw invalidSearch();

    const grants = await this.grants(identity, topic ? [topic] : undefined);
    const rows = await this.prisma.knowledgeVersion.findMany({
      where: {
        spaceId: identity.spaceId,
        topic: { in: grants.map((grant) => grant.topic) },
        current: { isNot: null },
      },
      orderBy: { topic: 'asc' },
    });
    const query = normalize(q);
    const visible = this.visibility(identity);
    const matches = [];
    for (const row of rows) {
      const content = JSON.parse(row.content) as KnowledgeContent;
      const candidates = [
        { ...content, kind: 'topic' as const, key: row.topic, dependencies: [], facts: [] },
        ...content.objects,
      ];
      for (const candidate of candidates) {
        if ((kind && candidate.kind !== kind) || !(await visible(candidate.dependencies))) continue;
        const names = [candidate.title, ...candidate.aliases].map(normalize);
        const summary = normalize(
          [candidate.summary, ...candidate.facts.map(({ value }) => value)].join(' '),
        );
        const score = !query
          ? 1
          : names.includes(query)
            ? 3
            : names.some((name) => name && (name.includes(query) || query.includes(name)))
              ? 2
              : summary.includes(query)
                ? 1
                : summary && query.includes(summary)
                  ? 1
                  : 0;
        if (score) matches.push({ score, row, candidate });
      }
    }

    matches.sort((left, right) => right.score - left.score);
    const items = await Promise.all(
      matches.slice(offset, offset + limit).map(async ({ row, candidate }) => ({
        topic: row.topic,
        version: row.version,
        key: candidate.key,
        kind: candidate.kind,
        title: candidate.title,
        summary: candidate.summary,
        url: knowledgeUrl(
          row.spaceId,
          row.topic,
          row.version,
          candidate.kind === 'topic' ? undefined : candidate.key,
        ),
        executable: candidate.kind !== 'topic' && (await this.executable(identity, candidate)),
      })),
    );
    return {
      items,
      total: matches.length,
      nextOffset: offset + limit < matches.length ? offset + limit : null,
    };
  }

  async detail(identity: InvocationIdentity, topic: string, version?: number, key?: string) {
    if (key !== undefined && !knowledgeKey.safeParse(key).success) throw unavailable();
    const row = await this.publication(identity, topic, version);
    const content = JSON.parse(row.content) as KnowledgeContent;
    const visible = this.visibility(identity);
    const objects = [];
    for (const object of content.objects) {
      if (key && object.key !== key) continue;
      if (!(await visible(object.dependencies))) continue;
      const executable = await this.executable(identity, object);
      objects.push({
        ...this.projectObject(row, object),
        executable,
        execution:
          executable && object.binding
            ? {
                chartId: object.binding.chartId,
                parameters: object.binding.parameters,
                allowedValues: object.binding.allowedValues,
                reference: { topic, version: row.version, key: object.key },
              }
            : null,
      });
    }
    if (key && !objects.length) throw unavailable();
    const versions = await this.prisma.knowledgeVersion.findMany({
      where: { spaceId: identity.spaceId, topic },
      select: { version: true, current: { select: { version: true } } },
      orderBy: { version: 'desc' },
    });
    return {
      topic,
      version: row.version,
      currentVersion: versions.find((item) => item.current)?.version ?? null,
      versions: versions.map((item) => item.version),
      title: content.title,
      summary: content.summary,
      owner: content.owner,
      aliases: content.aliases,
      demo: content.demo,
      markdown: key ? null : content.markdown,
      url: knowledgeUrl(row.spaceId, topic, row.version, key),
      objects,
    };
  }

  async source(identity: InvocationIdentity, topic: string, version: number) {
    const row = await this.publication(identity, topic, version);
    return (JSON.parse(row.content) as KnowledgeContent).markdown;
  }

  async canReadReference(identity: InvocationIdentity, reference: KnowledgeReference) {
    if (!hasScope(identity, 'knowledge:read')) return false;
    try {
      const row = await this.publication(identity, reference.topic, reference.version);
      const content = JSON.parse(row.content) as KnowledgeContent;
      const object = content.objects.find(({ key }) => key === reference.key);
      return object ? await this.visibility(identity)(object.dependencies) : false;
    } catch (error) {
      if (error instanceof NotFoundException) return false;
      throw error;
    }
  }

  async binding(
    identity: InvocationIdentity,
    reference: KnowledgeReference,
    chartId: string,
    queryId: string,
  ): Promise<KnowledgeContext> {
    const row = await this.publication(identity, reference.topic, reference.version);
    const content = JSON.parse(row.content) as KnowledgeContent;
    const entry = content.objects.find(({ key }) => key === reference.key);
    if (!entry || !(await this.visibility(identity)(entry.dependencies))) throw unavailable();
    if (
      !entry.binding ||
      entry.binding.chartId !== chartId ||
      entry.binding.queryId !== queryId ||
      !(await this.executable(identity, entry))
    )
      throw staleKnowledgeBinding();
    return { reference, binding: entry.binding };
  }
}

export function parseKnowledgeVersion(value: string | undefined) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^v?[1-9][0-9]{0,9}$/.test(value)) throw invalidSearch();
  const parsed = knowledgeVersion.safeParse(Number(value.replace(/^v/, '')));
  if (!parsed.success) throw invalidSearch();
  return parsed.data;
}
