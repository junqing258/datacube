import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { digestToken } from '../auth/password';
import { type InvocationIdentity } from '../auth/invocation';
import { McpSettingsService } from '../mcp/mcp-settings.service';
import {
  MCP_SCOPES,
  MCP_SCOPE_LABELS,
  canUseMcpScope,
  isMcpScope,
  scopeDependenciesMissing,
  sortScopes,
  type McpScope,
} from './api-key-scopes';

export interface ApiKeyView {
  id: string;
  name: string;
  prefix: string;
  scopes: McpScope[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  status: 'active' | 'expired' | 'revoked';
}

export interface AuthenticatedApiKey {
  id: string;
  spaceId: string;
  userId: string;
  name: string;
  scopes: McpScope[];
  effectiveScopes: McpScope[];
  role: string;
}

const keyNameMax = 80;
const keyLifetimeDays = 90;
const lastUsedThrottleMs = 60_000;

function keyToken() {
  return `dc_${randomBytes(32).toString('base64url')}`;
}

function prefixOf(token: string) {
  return token.slice(0, 11);
}

@Injectable()
export class ApiKeysService {
  private readonly lastTouched = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: McpSettingsService,
  ) {}

  private view(key: {
    id: string;
    name: string;
    prefix: string;
    scopes: { scope: string }[];
    expiresAt: Date | null;
    revokedAt: Date | null;
    lastUsedAt: Date | null;
    createdAt: Date;
  }): ApiKeyView {
    const now = Date.now();
    return {
      id: key.id,
      name: key.name,
      prefix: key.prefix,
      scopes: sortScopes(key.scopes.map(({ scope }) => scope)) as McpScope[],
      expiresAt: key.expiresAt?.toISOString() ?? null,
      revokedAt: key.revokedAt?.toISOString() ?? null,
      lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
      createdAt: key.createdAt.toISOString(),
      status: key.revokedAt
        ? 'revoked'
        : key.expiresAt && key.expiresAt.getTime() <= now
          ? 'expired'
          : 'active',
    };
  }

  availableScopes(identity: InvocationIdentity) {
    const available = this.settings
      .availableScopes(identity.spaceId)
      .filter((scope) => canUseMcpScope(scope, identity.role));
    return available.map((scope) => ({ value: scope, label: MCP_SCOPE_LABELS[scope] }));
  }

  async list(identity: InvocationIdentity): Promise<ApiKeyView[]> {
    const keys = await this.prisma.apiKey.findMany({
      where: { spaceId: identity.spaceId, userId: identity.userId, revokedAt: null },
      include: { scopes: true },
      orderBy: { createdAt: 'desc' },
    });
    return keys.map((key) => this.view(key));
  }

  private expiry(value: unknown, fallbackDays: number) {
    if (value === undefined || value === null) {
      return new Date(Date.now() + fallbackDays * 24 * 60 * 60_000);
    }
    if (typeof value === 'number') {
      if (!Number.isInteger(value) || value < 1 || value > 3650) {
        throw new BadRequestException('到期天数须为 1 至 3650 的整数。');
      }
      return new Date(Date.now() + value * 24 * 60 * 60_000);
    }
    if (typeof value === 'string') {
      const parsed = new Date(value);
      if (!Number.isFinite(parsed.getTime())) {
        throw new BadRequestException('到期时间无效。');
      }
      if (parsed.getTime() <= Date.now()) {
        throw new BadRequestException('到期时间须晚于当前时间。');
      }
      return parsed;
    }
    throw new BadRequestException('到期时间无效。');
  }

  async create(identity: InvocationIdentity, body: unknown) {
    if (!identity.spaceId) throw new BadRequestException('请先选择业务空间。');
    if (!this.settings.enabled) {
      throw new BadRequestException({
        code: 'MCP_DISABLED',
        message: '当前部署尚未开放 MCP 接入。',
      });
    }
    const available = this.settings.availableScopes(identity.spaceId);
    if (!available.length) {
      throw new ForbiddenException({
        code: 'MCP_SPACE_DISABLED',
        message: '当前空间尚未加入 MCP 试点。',
      });
    }
    if (typeof body !== 'object' || body === null) {
      throw new BadRequestException('API Key 配置无效。');
    }
    const input = body as Record<string, unknown>;
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > keyNameMax) {
      throw new BadRequestException(`API Key 名称须为 1 至 ${keyNameMax} 个字符。`);
    }
    const requested = Array.isArray(input.scopes) ? input.scopes : [];
    if (!requested.length) throw new BadRequestException('请至少选择一个授权范围。');
    const scopes: McpScope[] = [];
    for (const scope of requested) {
      if (typeof scope !== 'string' || !isMcpScope(scope)) {
        throw new BadRequestException('授权范围包含未知的 scope。');
      }
      if (!available.includes(scope) || !canUseMcpScope(scope, identity.role)) {
        throw new ForbiddenException({
          code: 'INSUFFICIENT_SCOPE',
          message: `当前空间或角色未开放 ${scope}。`,
        });
      }
      if (!scopes.includes(scope)) scopes.push(scope);
    }
    const missing = scopeDependenciesMissing(scopes);
    if (missing.length) {
      throw new BadRequestException({
        code: 'INVALID_SCOPE',
        message: `归档授权需要同时选择 ${missing.join('、')}。`,
      });
    }
    const expiresAt = this.expiry(input.expiresInDays, keyLifetimeDays);
    const token = keyToken();
    const created = await this.prisma.apiKey.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        name,
        prefix: prefixOf(token),
        digest: digestToken(token),
        expiresAt,
        scopes: { create: sortScopes(scopes).map((scope) => ({ scope })) },
      },
      include: { scopes: true },
    });
    return {
      key: token,
      record: this.view(created),
    };
  }

  async delete(identity: InvocationIdentity, id: string) {
    const where = { spaceId: identity.spaceId, userId: identity.userId, id };
    // Keep the row for audit and query history. The timestamp also invalidates the key.
    await this.prisma.apiKey.updateMany({
      where: { ...where, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const key = await this.prisma.apiKey.findFirst({
      where,
      include: { scopes: true },
    });
    if (!key) throw new NotFoundException('API Key 不存在。');
    return this.view(key);
  }

  /**
   * Resolves a bearer token to its space, user and effective MCP scopes.
   * Returns a code instead of throwing so the HTTP entry can shape the
   * Bearer challenge.
   */
  async authenticate(
    token: string,
  ): Promise<
    | { ok: true; key: AuthenticatedApiKey }
    | { ok: false; code: 'INVALID_KEY' | 'MCP_SPACE_DISABLED' }
  > {
    if (!token || token.length > 200) return { ok: false, code: 'INVALID_KEY' };
    const stored = await this.prisma.apiKey.findUnique({
      where: { digest: digestToken(token) },
      include: { scopes: true },
    });
    if (!stored || stored.revokedAt) return { ok: false, code: 'INVALID_KEY' };
    if (stored.expiresAt && stored.expiresAt.getTime() <= Date.now()) {
      return { ok: false, code: 'INVALID_KEY' };
    }
    const member = await this.prisma.spaceMember.findFirst({
      where: { spaceId: stored.spaceId, userId: stored.userId, disabledAt: null },
    });
    if (!member) return { ok: false, code: 'INVALID_KEY' };
    if (!this.settings.enabled || !this.settings.isSpaceEnabled(stored.spaceId)) {
      return { ok: false, code: 'MCP_SPACE_DISABLED' };
    }
    const effective = this.settings.effectiveScopes(
      stored.spaceId,
      stored.scopes.map(({ scope }) => scope),
    );
    return {
      ok: true,
      key: {
        id: stored.id,
        spaceId: stored.spaceId,
        userId: stored.userId,
        name: stored.name,
        scopes: sortScopes(stored.scopes.map(({ scope }) => scope)) as McpScope[],
        effectiveScopes: effective.filter((scope) => canUseMcpScope(scope, member.role)),
        role: member.role,
      },
    };
  }

  /** Minutes-level throttling keeps a chatty client from amplifying writes. */
  async touch(keyId: string) {
    const now = Date.now();
    const previous = this.lastTouched.get(keyId);
    if (previous && now - previous < lastUsedThrottleMs) return;
    this.lastTouched.set(keyId, now);
    await this.prisma.apiKey.updateMany({
      where: { id: keyId, revokedAt: null },
      data: { lastUsedAt: new Date(now) },
    });
  }

  /** Page-facing descriptions of every scope available to the active space. */
  describeScopes(identity: InvocationIdentity) {
    const available = new Set(this.settings.availableScopes(identity.spaceId));
    return MCP_SCOPES.map((scope) => ({
      value: scope,
      label: MCP_SCOPE_LABELS[scope],
      enabled: available.has(scope) && canUseMcpScope(scope, identity.role),
    }));
  }
}
