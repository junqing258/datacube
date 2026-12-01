import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { createMcpHandler, type AuthInfo, type McpHttpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { ApiKeysService, type AuthenticatedApiKey } from '../api-keys/api-keys.service';
import { type InvocationIdentity } from '../auth/invocation';
import { PrismaService } from '../../prisma/prisma.service';
import { McpSettingsService } from './mcp-settings.service';
import { McpToolsService } from './mcp-tools.service';

interface McpAuthInfo extends AuthInfo {
  identity: InvocationIdentity;
  key: AuthenticatedApiKey;
}

interface Window {
  count: number;
  resetAt: number;
}

function requestIdOf() {
  return randomUUID();
}

function bodyOf(request: Request): Promise<{ tooLarge: true } | { tooLarge: false; text: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const limit = Number(request.headers['content-length'] ?? 0);
    if (limit > 0 && limit > mcpBodyLimit(request)) {
      resolve({ tooLarge: true });
      request.resume();
      return;
    }
    request.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > mcpBodyLimit(request)) {
        settled = true;
        resolve({ tooLarge: true });
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (settled) return;
      settled = true;
      resolve({ tooLarge: false, text: Buffer.concat(chunks).toString('utf8') });
    });
    request.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

// Set by the middleware on the request before reading the body.
const bodyLimits = new WeakMap<Request, number>();
function mcpBodyLimit(request: Request) {
  return bodyLimits.get(request) ?? 512 * 1024;
}

@Injectable()
export class McpHttpService implements OnModuleDestroy {
  private readonly logger = new Logger(McpHttpService.name);
  private readonly handler: McpHttpHandler;
  private readonly nodeHandler: ReturnType<typeof toNodeHandler>;
  private readonly preAuth: Map<string, Window> = new Map();
  private readonly perKey: Map<string, Window> = new Map();

  constructor(
    private readonly settings: McpSettingsService,
    private readonly keys: ApiKeysService,
    private readonly tools: McpToolsService,
    private readonly prisma: PrismaService,
  ) {
    this.handler = createMcpHandler(
      (context) => {
        const auth = context.authInfo as McpAuthInfo | undefined;
        if (!auth?.identity) {
          throw new Error('MCP request reached the server without an identity.');
        }
        return this.tools.buildServer(auth.identity);
      },
      {
        legacy: 'stateless',
        responseMode: 'json',
        maxRequestBodySize: settings.maxBodyBytes,
        onerror: () => {
          this.logger.error(JSON.stringify({ event: 'mcp.protocol.error' }));
        },
      },
    );
    this.nodeHandler = toNodeHandler(this.handler, {
      maxRequestBodySize: settings.maxBodyBytes,
      onerror: () => {
        this.logger.error(JSON.stringify({ event: 'mcp.adapter.error' }));
      },
    });
  }

  async onModuleDestroy() {
    await this.handler.close();
  }

  middleware() {
    return (request: Request, response: Response, next: NextFunction) => {
      response.setHeader('Cache-Control', 'private, no-store');
      void this.handle(request, response).catch(next);
    };
  }

  private cors(response: Response, origin: string | undefined, allowed: boolean) {
    response.setHeader('Vary', 'Origin');
    if (origin && allowed) {
      response.setHeader('Access-Control-Allow-Origin', origin);
    }
    response.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Retry-After');
  }

  private reject(response: Response, status: number, code: string, message: string) {
    response.status(status).json({ error: { code, message } });
  }

  private limit(
    map: Map<string, Window>,
    key: string,
    perMinute: number,
  ): { ok: true } | { ok: false; retryAfter: number } {
    const now = Date.now();
    const current = map.get(key);
    if (!current || current.resetAt <= now) {
      map.set(key, { count: 1, resetAt: now + 60_000 });
      return { ok: true };
    }
    if (current.count >= perMinute) {
      return { ok: false, retryAfter: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
    }
    current.count += 1;
    return { ok: true };
  }

  private clientAddress(request: Request) {
    // Only trust forwarded headers when an operator opts in through the proxy
    // configuration; otherwise use the direct peer address.
    const forwarded = request.headers['x-forwarded-for'];
    if (process.env.TRUST_PROXY === 'true' && typeof forwarded === 'string') {
      return forwarded.split(',')[0]!.trim();
    }
    return request.socket.remoteAddress ?? 'unknown';
  }

  private async audit(input: {
    identity: InvocationIdentity;
    requestId: string;
    action: string;
    targetId: string | null;
    status: string;
    errorCode: string | null;
    durationMs: number;
    details: Record<string, unknown>;
  }) {
    try {
      await this.prisma.auditEvent.create({
        data: {
          spaceId: input.identity.spaceId,
          userId: input.identity.userId,
          apiKeyId: input.identity.keyId,
          origin: 'mcp',
          action: input.action,
          targetType: input.targetId ? 'McpTool' : 'McpRequest',
          targetId: input.targetId,
          status: input.status,
          requestId: input.requestId,
          errorCode: input.errorCode,
          durationMs: input.durationMs,
          details: JSON.stringify({
            ...input.details,
            requestId: input.requestId,
            errorCode: input.errorCode,
            durationMs: input.durationMs,
          }),
        },
      });
    } catch {
      // Auditing must not change the tool outcome; the failure is logged by the caller path only.
      this.logger.error(JSON.stringify({ event: 'mcp.audit.failed', requestId: input.requestId }));
    }
  }

  private async handle(request: Request, response: Response) {
    const startedAt = Date.now();
    const requestId = requestIdOf();
    response.setHeader('X-Request-Id', requestId);
    const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
    const originAllowed = Boolean(origin && this.settings.allowedOrigins.includes(origin));
    this.cors(response, origin, originAllowed);

    const method = request.method.toUpperCase();
    if (method === 'OPTIONS') {
      if (origin && !originAllowed) {
        this.reject(response, 403, 'INVALID_ORIGIN', '请求来源无效。');
        return;
      }
      if (origin) {
        response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        response.setHeader(
          'Access-Control-Allow-Headers',
          'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
        );
        response.setHeader('Access-Control-Max-Age', '600');
      }
      response.status(204).end();
      return;
    }
    if (method !== 'POST') {
      response.setHeader('Allow', 'POST, OPTIONS');
      this.reject(response, 405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
      return;
    }
    if (origin && !originAllowed) {
      this.reject(response, 403, 'INVALID_ORIGIN', '请求来源无效。');
      return;
    }
    if (!this.settings.enabled) {
      this.reject(response, 403, 'MCP_DISABLED', 'MCP 服务未启用。');
      return;
    }
    const preAuthLimit = this.limit(
      this.preAuth,
      this.clientAddress(request),
      this.settings.preAuthRateLimitPerMinute,
    );
    if (!preAuthLimit.ok) {
      response.setHeader('Retry-After', String(preAuthLimit.retryAfter));
      this.reject(response, 429, 'RATE_LIMITED', '请求过于频繁。');
      return;
    }

    const header = request.headers.authorization;
    if (typeof header !== 'string' || !header.trim()) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      this.reject(response, 401, 'UNAUTHENTICATED', '缺少 API Key。');
      return;
    }
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      this.reject(response, 401, 'UNAUTHENTICATED', 'Authorization 须使用 Bearer API Key。');
      return;
    }
    const authenticated = await this.keys.authenticate(match[1]!.trim());
    if (!authenticated.ok) {
      if (authenticated.code === 'MCP_SPACE_DISABLED') {
        this.reject(response, 403, 'MCP_SPACE_DISABLED', '当前空间已退出 MCP 试点。');
        return;
      }
      response.setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
      this.reject(response, 401, 'INVALID_KEY', 'API Key 无效或已失效。');
      return;
    }
    const key = authenticated.key;
    const keyLimit = this.limit(this.perKey, key.id, this.settings.rateLimitPerMinute);
    if (!keyLimit.ok) {
      response.setHeader('Retry-After', String(keyLimit.retryAfter));
      this.reject(response, 429, 'RATE_LIMITED', '请求过于频繁。');
      return;
    }

    const contentType = request.headers['content-type'] ?? '';
    if (!/^application\/json\b/i.test(contentType)) {
      this.reject(response, 415, 'UNSUPPORTED_MEDIA_TYPE', '请求体须为 application/json。');
      return;
    }
    bodyLimits.set(request, this.settings.maxBodyBytes);
    let body: unknown;
    try {
      const read = await bodyOf(request);
      if (read.tooLarge) {
        this.reject(response, 413, 'PAYLOAD_TOO_LARGE', '请求体超过限制。');
        return;
      }
      body = read.text.length ? JSON.parse(read.text) : undefined;
    } catch {
      this.reject(response, 400, 'INVALID_ARGUMENT', '请求体须为合法 JSON。');
      return;
    }

    const toolCall = this.toolCallOf(body);
    if (toolCall) {
      const required = toolCall.name ? this.tools.requires(toolCall.name) : null;
      const missing = required?.filter((scope) => !key.effectiveScopes.includes(scope));
      if (missing?.length) {
        response.setHeader(
          'WWW-Authenticate',
          `Bearer error="insufficient_scope", scope="${missing.join(' ')}"`,
        );
        this.reject(response, 403, 'INSUFFICIENT_SCOPE', `缺少授权范围 ${missing.join('、')}。`);
        await this.audit({
          identity: {
            spaceId: key.spaceId,
            userId: key.userId,
            role: key.role,
            keyId: key.id,
            origin: 'mcp',
            scopes: key.effectiveScopes,
          },
          requestId,
          action: 'mcp.call',
          targetId: toolCall.name,
          status: 'rejected',
          errorCode: 'INSUFFICIENT_SCOPE',
          durationMs: Date.now() - startedAt,
          details: { method: toolCall.method },
        });
        return;
      }
    }

    const identity: InvocationIdentity = {
      spaceId: key.spaceId,
      userId: key.userId,
      role: key.role,
      keyId: key.id,
      origin: 'mcp',
      scopes: key.effectiveScopes,
    };
    const authInfo: McpAuthInfo = {
      token: match[1]!.trim(),
      clientId: key.id,
      scopes: key.effectiveScopes,
      identity,
      key,
    };
    (request as Request & { auth?: McpAuthInfo }).auth = authInfo;
    await this.keys.touch(key.id);

    const originalEnd = response.end.bind(response);
    const originalWrite = response.write.bind(response);
    const chunks: Buffer[] = [];
    const capture = (chunk: unknown) => {
      if (typeof chunk === 'string') chunks.push(Buffer.from(chunk));
      else if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
    };
    response.write = ((chunk: unknown, ...rest: unknown[]) => {
      capture(chunk);
      return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as Response['write'];
    response.end = ((chunk?: unknown, ...rest: unknown[]) => {
      capture(chunk);
      return (originalEnd as (...args: unknown[]) => Response)(chunk, ...rest);
    }) as Response['end'];

    request.setTimeout(this.settings.requestTimeoutMs, () => {
      if (!response.headersSent) {
        this.reject(response, 504, 'QUERY_TIMEOUT', '请求处理超时。');
      }
    });

    let errorCode: string | null = null;
    try {
      await this.nodeHandler(request, response, body);
    } catch {
      errorCode = 'INTERNAL_ERROR';
      if (!response.headersSent) this.reject(response, 500, 'INTERNAL_ERROR', '服务内部错误。');
    } finally {
      const payload = Buffer.concat(chunks).toString('utf8');
      if (!errorCode) {
        try {
          // Modern responses are plain JSON; the legacy stateless path frames
          // them as SSE (`event: message` + `data: {...}`).
          const text = payload.trim().startsWith('{')
            ? payload
            : payload
                .split('\n')
                .map((line) => line.trim())
                .find((line) => line.startsWith('data:'));
          if (text) {
            const parsed = JSON.parse(
              text.startsWith('data:') ? text.slice(5).trim() : text,
            ) as unknown;
            const envelope =
              typeof parsed === 'object' && parsed !== null && 'result' in parsed
                ? (parsed as { result?: unknown }).result
                : parsed;
            const direct = (parsed as { error?: { code?: unknown } } | undefined)?.error;
            if (typeof direct?.code === 'string') errorCode = direct.code;
            if (
              typeof envelope === 'object' &&
              envelope !== null &&
              (envelope as { isError?: unknown }).isError === true
            ) {
              const content = (envelope as { content?: { text?: unknown }[] }).content;
              const body = content?.[0]?.text;
              if (typeof body === 'string') {
                const business = JSON.parse(body) as { error?: { code?: unknown } };
                if (typeof business.error?.code === 'string') errorCode = business.error.code;
              }
            }
          }
        } catch {
          // Non-JSON responses (protocol errors) are recorded without a code.
        }
      }
      const durationMs = Date.now() - startedAt;
      const status = response.statusCode >= 400 ? 'rejected' : errorCode ? 'error' : 'ok';
      await this.audit({
        identity,
        requestId,
        action: 'mcp.call',
        targetId: toolCall?.name ?? null,
        status,
        errorCode,
        durationMs,
        details: { method: toolCall?.method ?? null, statusCode: response.statusCode },
      });
    }
  }

  private toolCallOf(body: unknown) {
    const messages = Array.isArray(body) ? body : [body];
    for (const message of messages) {
      if (typeof message !== 'object' || message === null) continue;
      const candidate = message as { method?: unknown; params?: { name?: unknown } };
      if (candidate.method === 'tools/call' && typeof candidate.params?.name === 'string') {
        return { method: 'tools/call', name: candidate.params.name };
      }
      if (typeof candidate.method === 'string') {
        return { method: candidate.method, name: null as string | null };
      }
    }
    return null;
  }
}
