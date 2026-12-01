import { api } from './api';

export type KnowledgeKind = 'topic' | 'metric' | 'dataset' | 'relationship';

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
  versions: number[];
  title: string;
  summary: string;
  owner: string;
  demo: boolean;
  markdown: string;
  objects: Array<
    Pick<KnowledgeHit, 'key' | 'kind' | 'title' | 'summary' | 'executable'> & {
      facts: { label: string; value: string }[];
    }
  >;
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
  const path = `/knowledge/${encodeURIComponent(topic)}`;
  const response = await api.get<KnowledgeDetail>(
    version ? `${path}/${encodeURIComponent(version)}` : path,
    { params: { space }, signal },
  );
  return response.data;
}

export function knowledgeDownloadUrl(space: string, topic: string, version: number) {
  return api.getUri({
    url: `/knowledge/${encodeURIComponent(topic)}/v${version}/source`,
    params: { space },
  });
}
