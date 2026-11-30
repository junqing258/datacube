import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  MCP_SCOPES,
  isMcpScope,
  scopeDependenciesMissing,
  sortScopes,
  type McpScope,
} from '../api-keys/api-key-scopes';

export interface McpSettingsSnapshot {
  enabled: boolean;
  publicUrl: string;
  webBaseUrl: string;
  allowedOrigins: string[];
  preAuthRateLimitPerMinute: number;
  rateLimitPerMinute: number;
  maxBodyBytes: number;
  requestTimeoutMs: number;
  executionTimeoutMs: number;
  spaceScopes: Record<string, McpScope[]>;
  /** Scopes granted to spaces omitted from MCP_SPACE_SCOPES. */
  defaultScopes: McpScope[];
}

function positiveInt(value: string | undefined, fallback: number, max: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

function parseSpaceScopes(raw: string | undefined) {
  if (!raw || !raw.trim()) return {} as Record<string, McpScope[]>;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('MCP_SPACE_SCOPES 须为 JSON 对象。');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('MCP_SPACE_SCOPES 须为 JSON 对象。');
  }
  const result: Record<string, McpScope[]> = {};
  for (const [spaceId, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!spaceId.trim() || !Array.isArray(value)) {
      throw new Error(`MCP_SPACE_SCOPES 中空间 ${spaceId} 的授权须为数组。`);
    }
    const scopes: string[] = [];
    for (const scope of value) {
      if (typeof scope !== 'string' || !isMcpScope(scope)) {
        throw new Error(`MCP_SPACE_SCOPES 中空间 ${spaceId} 包含未知 scope。`);
      }
      if (!scopes.includes(scope)) scopes.push(scope);
    }
    const missing = scopeDependenciesMissing(scopes);
    if (missing.length) {
      throw new Error(
        `MCP_SPACE_SCOPES 中空间 ${spaceId} 的 chart:archive 需要同时启用 ${missing.join('、')}。`,
      );
    }
    if (scopes.length) result[spaceId] = sortScopes(scopes);
  }
  return result;
}

@Injectable()
export class McpSettingsService {
  private readonly settings: McpSettingsSnapshot;

  constructor(config: ConfigService) {
    const spaceScopes = parseSpaceScopes(config.get<string>('MCP_SPACE_SCOPES'));
    const disabled = ['false', '0'].includes(
      (config.get<string>('MCP_ENABLED') ?? '').trim().toLowerCase(),
    );
    this.settings = {
      // Enabled unless explicitly disabled, so deployments have MCP on by default.
      enabled: !disabled,
      publicUrl: (config.get<string>('MCP_PUBLIC_URL') ?? '').trim(),
      webBaseUrl: (config.get<string>('WEB_BASE_URL') ?? 'http://localhost:5173').replace(
        /\/+$/,
        '',
      ),
      allowedOrigins: (config.get<string>('MCP_ALLOWED_ORIGINS') ?? '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
      preAuthRateLimitPerMinute: positiveInt(
        config.get<string>('MCP_PREAUTH_RATE_LIMIT_PER_MINUTE'),
        60,
        10_000,
      ),
      rateLimitPerMinute: positiveInt(config.get<string>('MCP_RATE_LIMIT_PER_MINUTE'), 120, 10_000),
      maxBodyBytes: positiveInt(
        config.get<string>('MCP_MAX_BODY_BYTES'),
        512 * 1024,
        8 * 1024 * 1024,
      ),
      requestTimeoutMs: positiveInt(config.get<string>('MCP_REQUEST_TIMEOUT_MS'), 20_000, 120_000),
      executionTimeoutMs: positiveInt(
        config.get<string>('MCP_EXECUTION_TIMEOUT_MS'),
        120_000,
        600_000,
      ),
      spaceScopes,
      // An empty map grants every space the full scope set; a configured map
      // restricts MCP to the spaces listed in it.
      defaultScopes: Object.keys(spaceScopes).length ? [] : sortScopes(MCP_SCOPES),
    };
  }

  get enabled() {
    return this.settings.enabled;
  }

  get publicUrl() {
    return this.settings.publicUrl;
  }

  get webBaseUrl() {
    return this.settings.webBaseUrl;
  }

  get allowedOrigins() {
    return this.settings.allowedOrigins;
  }

  get preAuthRateLimitPerMinute() {
    return this.settings.preAuthRateLimitPerMinute;
  }

  get rateLimitPerMinute() {
    return this.settings.rateLimitPerMinute;
  }

  get maxBodyBytes() {
    return this.settings.maxBodyBytes;
  }

  get requestTimeoutMs() {
    return this.settings.requestTimeoutMs;
  }

  get executionTimeoutMs() {
    return this.settings.executionTimeoutMs;
  }

  /** Configured scopes for a space, empty when the space has left the pilot. */
  availableScopes(spaceId: string): McpScope[] {
    return this.settings.spaceScopes[spaceId] ?? this.settings.defaultScopes;
  }

  isSpaceEnabled(spaceId: string) {
    return this.availableScopes(spaceId).length > 0;
  }

  effectiveScopes(spaceId: string, keyScopes: Iterable<string>): McpScope[] {
    const available = new Set<string>(this.availableScopes(spaceId));
    return sortScopes([...keyScopes].filter((scope) => available.has(scope)) as McpScope[]);
  }

  allScopes() {
    return [...MCP_SCOPES];
  }
}
