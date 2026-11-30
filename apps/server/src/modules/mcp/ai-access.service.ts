import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ApiKeysService } from '../api-keys/api-keys.service';
import { type InvocationIdentity } from '../auth/invocation';
import { McpSettingsService } from './mcp-settings.service';
import { McpToolsService } from './mcp-tools.service';

@Injectable()
export class AiAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: McpSettingsService,
    private readonly tools: McpToolsService,
    private readonly keys: ApiKeysService,
  ) {}

  overview(identity: InvocationIdentity) {
    const scopes = this.keys.describeScopes(identity);
    const enabled = scopes.filter(({ enabled }) => enabled).map(({ value }) => value);
    const publicUrl = this.settings.publicUrl;
    return {
      enabled: this.settings.enabled,
      spaceEnabled: this.settings.enabled && this.settings.isSpaceEnabled(identity.spaceId),
      publicUrl,
      publicUrlConfigured: Boolean(publicUrl),
      webBaseUrl: this.settings.webBaseUrl,
      scopes,
      tools: this.tools.catalog(enabled),
      idempotencyWindowHours: 24,
      clientConfig: {
        mcpServers: {
          datacube: {
            url: publicUrl || '${MCP_PUBLIC_URL}',
            headers: { Authorization: 'Bearer <DATACUBE_API_KEY>' },
          },
        },
      },
    };
  }

  async audit(
    identity: InvocationIdentity,
    { page = 1, pageSize = 20 }: { page?: number; pageSize?: number } = {},
  ) {
    const size = Math.min(Math.max(Math.trunc(pageSize) || 20, 1), 100);
    const current = Math.max(Math.trunc(page) || 1, 1);
    const where = { spaceId: identity.spaceId, userId: identity.userId, origin: 'mcp' };
    const select = {
      id: true,
      action: true,
      targetId: true,
      status: true,
      errorCode: true,
      requestId: true,
      durationMs: true,
      apiKeyId: true,
      createdAt: true,
      apiKey: { select: { name: true, prefix: true } },
    };
    const [total, events] = await this.prisma.$transaction([
      this.prisma.auditEvent.count({ where }),
      this.prisma.auditEvent.findMany({
        where,
        select,
        orderBy: { createdAt: 'desc' },
        skip: (current - 1) * size,
        take: size,
      }),
    ]);
    return {
      items: events.map((event) => ({
        id: event.id,
        action: event.action,
        tool: event.targetId,
        status: event.status,
        errorCode: event.errorCode,
        requestId: event.requestId,
        durationMs: event.durationMs,
        keyId: event.apiKeyId,
        keyName: event.apiKey?.name ?? null,
        keyPrefix: event.apiKey?.prefix ?? null,
        createdAt: event.createdAt.toISOString(),
      })),
      total,
      page: current,
      pageSize: size,
    };
  }
}
