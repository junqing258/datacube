import { api } from './api';

export type KnowledgeKind = 'topic' | 'metric' | 'dataset' | 'relationship';

export interface KnowledgeCatalogEntry {
  key: string;
  kind: Exclude<KnowledgeKind, 'topic'>;
  title: string;
  summary: string;
  aliases: string[];
  facts: { label: string; value: string }[];
}

export interface KnowledgeHit {
  topic: string;
  version: number;
  key: string;
  kind: KnowledgeKind;
  title: string;
  summary: string;
  executable: boolean;
}

export interface KnowledgeDetail {
  topic: string;
  version: number;
  currentVersion: number | null;
  versions: number[];
  title: string;
  summary: string;
  owner: string;
  aliases: string[];
  demo: boolean;
  markdown: string;
  objects: Array<
    KnowledgeCatalogEntry & {
      executable: boolean;
      referenceOnly: boolean;
      demoOnly: boolean;
    }
  >;
}

export interface KnowledgeDraft {
  markdown: string;
  owner: string;
  aliases: string[];
  demo: boolean;
  catalog?: KnowledgeCatalogEntry[];
}

interface KnowledgeWriteResult {
  topic: string;
  version: number;
}

function knowledgePath(topic: string) {
  return `/knowledge/${encodeURIComponent(topic)}`;
}

export async function createKnowledge(
  space: string,
  input: KnowledgeDraft & { topic: string; idempotencyKey: string },
) {
  const response = await api.post<KnowledgeWriteResult>('/knowledge', input, {
    params: { space },
  });
  return response.data;
}

export async function updateKnowledge(
  space: string,
  topic: string,
  input: { expectedVersion: number; patch: Partial<KnowledgeDraft>; idempotencyKey: string },
) {
  const response = await api.patch<KnowledgeWriteResult>(knowledgePath(topic), input, {
    params: { space },
  });
  return response.data;
}

export async function deleteKnowledge(
  space: string,
  topic: string,
  input: { expectedVersion: number; idempotencyKey: string },
) {
  const response = await api.delete<KnowledgeWriteResult>(knowledgePath(topic), {
    params: { space },
    data: input,
  });
  return response.data;
}

export async function searchKnowledge(
  params: {
    space: string;
    q?: string;
    kind?: KnowledgeKind;
    offset: number;
  },
  signal: AbortSignal,
) {
  const response = await api.get<{
    items: KnowledgeHit[];
    total: number;
    nextOffset: number | null;
  }>('/knowledge', { params, signal });
  return response.data;
}

export async function getKnowledge(
  space: string,
  topic: string,
  version: string | undefined,
  signal: AbortSignal,
) {
  const path = knowledgePath(topic);
  const response = await api.get<KnowledgeDetail>(
    version ? `${path}/${encodeURIComponent(version)}` : path,
    { params: { space }, signal },
  );
  return response.data;
}

export function knowledgeDownloadUrl(space: string, topic: string, version: number) {
  return api.getUri({
    url: `${knowledgePath(topic)}/v${version}/source`,
    params: { space },
  });
}
