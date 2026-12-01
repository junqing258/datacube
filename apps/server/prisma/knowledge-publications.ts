import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PrismaClient, type Prisma } from '@prisma/client';
import { z } from 'zod';
import { parseStoredSpec } from '../src/modules/charts/chart-spec';
import { analyzeSql } from '../src/modules/datasets/sql-analysis';
import {
  datasetReference,
  knowledgeKey,
  knowledgeKinds,
  knowledgeMarkdownMaxBytes,
  knowledgeVersion,
  parseKnowledgeMarkdown,
  type KnowledgeContent,
  type KnowledgeObject,
} from '../src/modules/knowledge/knowledge.types';

const text = z.string().trim().min(1).max(1000);
const fieldReference = datasetReference.extend({ fieldKeys: z.array(knowledgeKey).min(1) });
const facts = z.array(z.object({ label: text, value: text })).min(1);
const item = z.object({ key: knowledgeKey, aliases: z.array(text).default([]) });
const metricDefinition = z.object({
  formula: text,
  unit: text,
  filters: text,
  timeRule: text,
  dimensions: z.array(text).min(1),
  aggregation: text,
  missingValues: text,
});
const object = z.discriminatedUnion('kind', [
  item.extend({
    kind: z.literal('metric'),
    dataset: datasetReference.omit({ fieldKeys: true }),
    metricKey: knowledgeKey,
    dependencies: z.array(fieldReference).min(1),
    execution: z
      .object({
        chartId: text,
        queryId: text,
        mappingVersionId: text,
        snapshotId: text,
        parameters: z.array(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,79}$/)),
        allowedValues: z
          .record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,79}$/), z.array(text).min(1))
          .default({}),
        ordersAsOf: z.iso.datetime(),
      })
      .optional(),
  }),
  item.extend({ kind: z.literal('dataset'), dataset: fieldReference }),
  item.extend({
    kind: z.literal('relationship'),
    title: text,
    summary: text,
    facts,
    dependencies: z.array(fieldReference).min(1),
  }),
]);
const demoObject = item.strict().extend({
  kind: z.enum(knowledgeKinds.filter((kind) => kind !== 'topic')),
  title: text,
  summary: text,
  facts,
});
const activation = z.object({ topic: knowledgeKey, version: knowledgeVersion });
const publication = activation.extend({
  owner: text,
  aliases: z.array(text).default([]),
  demo: z.boolean(),
  reviewedBy: text,
  sourceVersion: knowledgeVersion.optional(),
  objects: z.array(object).default([]),
  demoObjects: z.array(demoObject).default([]),
});
const manifest = z.object({
  versions: z.array(publication).default([]),
  activate: z.array(activation).min(1),
});

type Transaction = Prisma.TransactionClient;
type ObjectSpec = z.infer<typeof object>;

async function dataset(tx: Transaction, spaceId: string, ref: z.infer<typeof datasetReference>) {
  const result = await tx.dataset.findFirst({
    where: {
      spaceId,
      connectionId: ref.connectionId,
      key: ref.datasetKey,
      disabledAt: null,
      connection: { disabledAt: null },
    },
    include: {
      fields: true,
      connection: { select: { kind: true } },
      activeMappingVersion: true,
      activeSnapshot: { include: { snapshot: true } },
    },
  });
  if (!result) throw new Error(`数据集未登记或已停用：${ref.connectionId}/${ref.datasetKey}`);
  const fields = ref.fieldKeys.map((key) => {
    const field = result.fields.find((field) => field.key === key);
    if (!field) throw new Error(`数据集 ${ref.datasetKey} 缺少字段 ${key}。`);
    return field;
  });
  return {
    result,
    fields,
    dependency: { datasetId: result.id, fieldIds: fields.map(({ id }) => id) },
  };
}

async function resolveObject(
  tx: Transaction,
  spaceId: string,
  entry: ObjectSpec,
): Promise<KnowledgeObject> {
  const { key, aliases, kind } = entry;
  if (kind === 'dataset') {
    const { result, fields, dependency } = await dataset(tx, spaceId, entry.dataset);
    return {
      key,
      aliases,
      kind,
      title: result.name,
      summary: result.grain,
      facts: fields.map(({ key, name, dataType, unit }) => ({
        label: key,
        value: [name, dataType, unit].filter(Boolean).join(' · '),
      })),
      dependencies: [dependency],
    };
  }

  const dependencies = await Promise.all(
    entry.dependencies.map((ref) => dataset(tx, spaceId, ref)),
  );
  if (kind === 'relationship') {
    return {
      key,
      aliases,
      kind,
      title: entry.title,
      summary: entry.summary,
      facts: entry.facts,
      dependencies: dependencies.map(({ dependency }) => dependency),
    };
  }

  const { result } = await dataset(tx, spaceId, { ...entry.dataset, fieldKeys: [] });
  if (!dependencies.some((item) => item.result.id === result.id)) {
    throw new Error(`指标 ${entry.metricKey} 须声明所属数据集及依赖字段。`);
  }
  const metric = await tx.metric.findUniqueOrThrow({
    where: { spaceId_datasetId_key: { spaceId, datasetId: result.id, key: entry.metricKey } },
  });
  const definition = metricDefinition.parse(JSON.parse(metric.definition));
  const resolved: KnowledgeObject = {
    key,
    aliases,
    kind,
    title: metric.name,
    summary: definition.formula,
    facts: [
      { label: '单位', value: definition.unit },
      { label: '过滤条件', value: definition.filters },
      { label: '时间归属', value: definition.timeRule },
      { label: '适用维度', value: definition.dimensions.join('、') },
      { label: '聚合规则', value: definition.aggregation },
      { label: '缺失值', value: definition.missingValues },
    ],
    dependencies: dependencies.map(({ dependency }) => dependency),
  };

  const executable = entry.execution;
  if (!executable) return resolved;
  const { chartId, queryId, mappingVersionId, snapshotId, parameters, allowedValues, ordersAsOf } =
    executable;
  const chart = await tx.chart.findFirst({
    where: { id: chartId, spaceId, archivedAt: null, queryId },
    include: { query: { include: { bindings: true } } },
  });
  const mapping = result.activeMappingVersion;
  const snapshot = result.activeSnapshot?.snapshot;
  if (
    !chart ||
    chart.query.datasetId !== result.id ||
    chart.query.kind !== 'sql' ||
    chart.query.bindings.some(({ datasetId }) => datasetId !== result.id) ||
    !mapping ||
    mapping.id !== mappingVersionId ||
    mapping.objectKind !== 'table' ||
    result.kind !== 'table' ||
    !snapshot ||
    snapshot.id !== snapshotId ||
    snapshot.status !== 'succeeded' ||
    !snapshot.dataAsOf
  )
    throw new Error(`指标 ${key} 需要绑定已登记的快照、物理表映射及确切 SQL 图表版本。`);

  const spec = parseStoredSpec(chart.query.spec);
  if (spec.source !== 'sql' || !spec.window || spec.datasetId !== result.id) {
    throw new Error(`指标 ${key} 的查询数据集与绑定不一致。`);
  }
  const table = (JSON.parse(mapping.objectParts) as string[]).join('.');
  if (snapshot.storageRef !== table) {
    throw new Error(`指标 ${key} 的快照存储对象须与物理映射一致。`);
  }
  const dialect =
    result.connection.kind === 'mysql' || result.connection.kind === 'postgresql'
      ? result.connection.kind
      : 'sqlite';
  const analyzed = analyzeSql(
    spec.sql,
    {
      table,
      fields: result.fields.map(({ key }) => key),
      subsetOnly: true,
    },
    dialect,
  );
  const declared = new Set(
    dependencies
      .filter((item) => item.result.id === result.id)
      .flatMap(({ fields }) => fields.map(({ key }) => key)),
  );
  if (!analyzed.ok || !analyzed.analysis.requiredFields.every((field) => declared.has(field))) {
    throw new Error(`指标 ${key} 的查询超出 MCP SQL 范围或引用了未声明字段。`);
  }
  const supported = new Set(['startDay', 'endDay', ...Object.keys(spec.parameters ?? {})]);
  if (
    !parameters.includes('startDay') ||
    !parameters.includes('endDay') ||
    new Set(parameters).size !== parameters.length ||
    parameters.some((parameter) => !supported.has(parameter))
  ) {
    throw new Error(`指标 ${key} 声明了重复或未登记的查询参数。`);
  }
  for (const [parameter, values] of Object.entries(allowedValues)) {
    const definition = spec.parameters?.[parameter];
    if (
      !parameters.includes(parameter) ||
      definition?.type !== 'string' ||
      (definition.default !== undefined && !values.includes(String(definition.default)))
    )
      throw new Error(`指标 ${key} 的参数 ${parameter} 可选值与查询定义不匹配。`);
  }
  return {
    ...resolved,
    binding: {
      chartId,
      queryId,
      datasetId: result.id,
      mappingVersionId,
      snapshotId,
      parameters,
      allowedValues,
      sources: { ordersAsOf, refundsAsOf: snapshot.dataAsOf.toISOString() },
    },
  };
}

export async function publishKnowledge(
  prisma: PrismaClient,
  spaceId: string,
  manifestPath: string,
) {
  return prisma.$transaction((tx) => applyKnowledgeManifest(tx, spaceId, manifestPath), {
    timeout: 15_000,
  });
}

export async function applyKnowledgeManifest(
  tx: Transaction,
  spaceId: string,
  manifestPath: string,
) {
  const input = manifest.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
  const sourceRoot = dirname(manifestPath);
  const sources = await Promise.all(
    input.versions.map(async (entry) => {
      if (entry.demoObjects.length && !entry.demo) {
        throw new Error(`${entry.topic}/v${entry.version} 的演示目录仅可随演示版本发布。`);
      }
      const markdown = await readFile(
        join(sourceRoot, entry.topic, `v${entry.sourceVersion ?? entry.version}.md`),
        'utf8',
      );
      if (Buffer.byteLength(markdown, 'utf8') > knowledgeMarkdownMaxBytes) {
        throw new Error(`${entry.topic}/v${entry.version} 超出正文大小限制。`);
      }
      const metadata = parseKnowledgeMarkdown(markdown);
      if (!metadata) {
        throw new Error(`${entry.topic}/v${entry.version} 须以一级标题和摘要开头。`);
      }
      const keys = [...entry.objects, ...entry.demoObjects].map(({ key }) => key);
      if (new Set(keys).size !== keys.length || keys.includes(entry.topic)) {
        throw new Error(`${entry.topic}/v${entry.version} 对象标识重复或与主题标识冲突。`);
      }
      return { entry, markdown, ...metadata };
    }),
  );
  if (new Set(input.activate.map(({ topic }) => topic)).size !== input.activate.length) {
    throw new Error('发布批次为同一主题提供了多个启用版本。');
  }

  for (const { entry, markdown, title, summary } of sources) {
    const { topic, version, owner, aliases, demo, reviewedBy } = entry;
    const content: KnowledgeContent = {
      title,
      summary,
      owner,
      aliases,
      markdown,
      demo,
      reviewedBy,
      objects: [
        ...(await Promise.all(entry.objects.map((item) => resolveObject(tx, spaceId, item)))),
        ...entry.demoObjects.map((item): KnowledgeObject => ({
          ...item,
          dependencies: [],
          referenceOnly: true,
        })),
      ],
    };
    const json = JSON.stringify(content);
    const digest = createHash('sha256').update(json).digest('hex');
    const selection = { spaceId, topic, version };
    const previous = await tx.knowledgeVersion.findUnique({
      where: { spaceId_topic_version: selection },
      select: { digest: true },
    });
    if (!previous)
      await tx.knowledgeVersion.create({ data: { ...selection, content: json, digest } });
    else if (previous.digest !== digest)
      throw new Error(`${topic}/v${version} 已发布，请使用新版本。`);
  }
  for (const { topic, version } of input.activate) {
    await tx.activeKnowledgeVersion.upsert({
      where: { spaceId_topic: { spaceId, topic } },
      create: { spaceId, topic, version },
      update: { version },
    });
  }
}
