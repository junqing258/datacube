import { api } from './api';

export interface AiScope {
  value: string;
  label: string;
  enabled: boolean;
}

export interface AiTool {
  name: string;
  title: string;
  description: string;
  scopes: string[];
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
}

export interface AiAccessOverview {
  enabled: boolean;
  spaceEnabled: boolean;
  publicUrl: string;
  publicUrlConfigured: boolean;
  webBaseUrl: string;
  scopes: AiScope[];
  tools: AiTool[];
  idempotencyWindowHours: number;
  clientConfig: {
    mcpServers: {
      datacube: { url: string; headers: { Authorization: string } };
    };
  };
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  status: 'active' | 'expired' | 'revoked';
}

export interface AiCallRecord {
  id: string;
  action: string;
  tool: string | null;
  status: string;
  errorCode: string | null;
  requestId: string | null;
  durationMs: number | null;
  keyId: string | null;
  keyName: string | null;
  keyPrefix: string | null;
  createdAt: string;
}

export function getAiAccess() {
  return api.get<AiAccessOverview>('/ai-access').then((response) => response.data);
}

export interface AiCallsPage {
  items: AiCallRecord[];
  total: number;
  page: number;
  pageSize: number;
}

export function getAiCalls(page = 1, pageSize = 20) {
  return api
    .get<AiCallsPage>('/ai-access/calls', { params: { page, pageSize } })
    .then((response) => response.data);
}

export function listApiKeys() {
  return api.get<ApiKeyRecord[]>('/api-keys').then((response) => response.data);
}

export function createApiKey(input: { name: string; scopes: string[]; expiresInDays: number }) {
  return api
    .post<{ key: string; record: ApiKeyRecord }>('/api-keys', input)
    .then((response) => response.data);
}

export function revokeApiKey(id: string) {
  return api
    .delete<ApiKeyRecord>(`/api-keys/${encodeURIComponent(id)}`)
    .then((response) => response.data);
}
