import { z } from 'zod';

export const knowledgeKey = z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/);
export const knowledgeVersion = z.number().int().min(1).max(2_147_483_647);
export const knowledgeReference = z.object({
  topic: knowledgeKey,
  version: knowledgeVersion,
  key: knowledgeKey,
});
export type KnowledgeReference = z.infer<typeof knowledgeReference>;

export const knowledgeKinds = ['topic', 'metric', 'dataset', 'relationship'] as const;
export type KnowledgeKind = (typeof knowledgeKinds)[number];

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

export interface KnowledgeObject {
  key: string;
  kind: Exclude<KnowledgeKind, 'topic'>;
  title: string;
  summary: string;
  aliases: string[];
  facts: { label: string; value: string }[];
  dependencies: KnowledgeDependency[];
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
