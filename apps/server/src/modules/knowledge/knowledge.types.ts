import { z } from 'zod';

export const knowledgeMarkdownMaxBytes = 128 * 1024;

export function parseKnowledgeMarkdown(markdown: string) {
  if (Buffer.byteLength(markdown, 'utf8') > knowledgeMarkdownMaxBytes) return null;
  const [heading, paragraph] = markdown.trim().split(/\r?\n[ \t]*\r?\n/, 2);
  const title = heading.match(/^# ([^\r\n]+)$/)?.[1]?.trim();
  if (!title || !paragraph || /^[#|>-]/.test(paragraph)) return null;
  return { title, summary: paragraph.replace(/\s+/g, ' ').trim() };
}

export const knowledgeKey = z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/);
export const knowledgeVersion = z.number().int().min(1).max(2_147_483_647);
export const knowledgeReference = z.object({
  topic: knowledgeKey,
  version: knowledgeVersion,
  key: knowledgeKey,
});
export type KnowledgeReference = z.infer<typeof knowledgeReference>;

export const knowledgeCatalogKinds = ['metric', 'dataset', 'relationship'] as const;
export const knowledgeKinds = ['topic', ...knowledgeCatalogKinds] as const;
export type KnowledgeKind = (typeof knowledgeKinds)[number];

const catalogText = z.string().trim().min(1).max(1000);
export const knowledgeCatalogEntry = z.strictObject({
  key: knowledgeKey,
  kind: z.enum(knowledgeCatalogKinds),
  title: catalogText,
  summary: catalogText,
  aliases: z.array(catalogText).max(100).default([]),
  facts: z
    .array(z.strictObject({ label: catalogText, value: catalogText }))
    .max(30)
    .default([]),
});
export type KnowledgeCatalogEntry = z.infer<typeof knowledgeCatalogEntry>;

export const datasetReference = z.object({
  connectionId: z.string().min(1),
  datasetKey: knowledgeKey,
  fieldKeys: z.array(knowledgeKey),
});

export interface KnowledgeDependency {
  datasetId: string;
  fieldIds: string[];
}

export interface KnowledgeBinding {
  chartId: string;
  queryId: string;
  datasetId: string;
  mappingVersionId: string;
  snapshotId: string;
  parameters: string[];
  allowedValues: Record<string, string[]>;
  sources: { ordersAsOf: string; refundsAsOf: string };
}

export interface KnowledgeObject extends KnowledgeCatalogEntry {
  dependencies: KnowledgeDependency[];
  referenceOnly?: true;
  // Imported demonstration entries predate this flag and are demo-only by default.
  demoOnly?: false;
  binding?: KnowledgeBinding;
}

export interface KnowledgeContent {
  title: string;
  summary: string;
  owner: string;
  aliases: string[];
  markdown: string;
  demo: boolean;
  reviewedBy: string;
  objects: KnowledgeObject[];
}

export interface KnowledgeSearch {
  q?: string;
  topic?: string;
  kind?: KnowledgeKind;
  offset?: number;
  limit?: number;
}

export interface KnowledgeContext {
  reference: KnowledgeReference;
  binding: KnowledgeBinding;
}

export function knowledgeUrl(spaceId: string, topic: string, version: number, key?: string) {
  const base = (process.env.WEB_BASE_URL ?? 'http://localhost:5173').replace(/\/+$/, '');
  const parameters = new URLSearchParams({ space: spaceId });
  if (key) parameters.set('item', key);
  return `${base}/#/knowledge/${topic}/v${version}?${parameters}`;
}
