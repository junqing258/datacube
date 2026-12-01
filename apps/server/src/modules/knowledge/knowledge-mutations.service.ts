import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { KNOWLEDGE_MUTATION_SCOPES } from '../api-keys/api-key-scopes';
import { hasScope, type InvocationIdentity } from '../auth/invocation';
import {
  knowledgeCatalogEntry,
  knowledgeKey,
  knowledgeMarkdownMaxBytes,
  knowledgeUrl,
  knowledgeVersion,
  parseKnowledgeMarkdown,
  type KnowledgeCatalogEntry,
  type KnowledgeContent,
  type KnowledgeObject,
} from './knowledge.types';

const text = z.string().trim().min(1).max(1000);
const metadata = {
  markdown: z.string().min(1).max(knowledgeMarkdownMaxBytes),
  owner: text,
  aliases: z.array(text).max(100),
  demo: z.boolean(),
  catalog: z.array(knowledgeCatalogEntry).max(100),
};
const target = {
  topic: knowledgeKey,
  idempotencyKey: z.string().trim().min(1).max(200),
};
export const createKnowledgeInput = z.strictObject({
  ...target,
  ...metadata,
  aliases: metadata.aliases.optional(),
  demo: metadata.demo.optional(),
  catalog: metadata.catalog.optional(),
});
export const updateKnowledgeInput = z.strictObject({
  ...target,
  expectedVersion: knowledgeVersion,
  patch: z.strictObject(metadata).partial(),
});
export const deleteKnowledgeInput = z.strictObject({
  ...target,
  expectedVersion: knowledgeVersion,
});

type Mutation =
  | { operation: 'create_knowledge'; input: z.infer<typeof createKnowledgeInput> }
  | { operation: 'update_knowledge'; input: z.infer<typeof updateKnowledgeInput> }
  | { operation: 'delete_knowledge'; input: z.infer<typeof deleteKnowledgeInput> };

function validated<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new BadRequestException({ code: 'INVALID_ARGUMENT', message: '知识写入参数无效。' });
  }
  return result.data;
}

function markdownMetadata(markdown: string) {
  const result = parseKnowledgeMarkdown(markdown);
  if (!result) {
    throw new BadRequestException({
      code: 'INVALID_ARGUMENT',
      message: 'Markdown 须以一级标题和摘要开头，正文上限为 128 KiB。',
    });
  }
  return result;
}

function conflict(code: string, message: string) {
  return new ConflictException({ code, message });
}

function unavailable() {
  return new NotFoundException({ code: 'NOT_FOUND', message: '业务知识不可见。' });
}

function sha256(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function replaceCatalog(
  topic: string,
  catalog: KnowledgeCatalogEntry[],
  previous: KnowledgeObject[] = [],
): KnowledgeObject[] {
  const published = previous.filter((entry) => !entry.referenceOnly);
  const importedKeys = new Set(
    previous
      .filter((entry) => entry.referenceOnly && entry.demoOnly !== false)
      .map(({ key }) => key),
  );
  const keys = new Set([topic, ...published.map(({ key }) => key)]);
  if (Buffer.byteLength(JSON.stringify(catalog), 'utf8') > 128 * 1024) {
    throw new BadRequestException({
      code: 'INVALID_ARGUMENT',
      message: '分类目录上限为 128 KiB。',
    });
  }
  return [
    ...published,
    ...catalog.map((entry): KnowledgeObject => {
      if (keys.has(entry.key)) {
        throw new BadRequestException({
          code: 'INVALID_ARGUMENT',
          message: '目录条目标识须唯一，且不能与主题或已发布的绑定条目标识相同。',
        });
      }
      keys.add(entry.key);
      return {
        ...entry,
        dependencies: [],
        referenceOnly: true,
        demoOnly: importedKeys.has(entry.key) ? undefined : false,
      };
    }),
  ];
}

@Injectable()
export class KnowledgeMutationsService {
  constructor(private readonly prisma: PrismaService) {}

  create(identity: InvocationIdentity, value: unknown) {
    return this.mutate(identity, {
      operation: 'create_knowledge',
      input: validated(createKnowledgeInput, value),
    });
  }

  update(identity: InvocationIdentity, value: unknown) {
    const input = validated(updateKnowledgeInput, value);
    if (!Object.keys(input.patch).length) {
      throw new BadRequestException({ code: 'INVALID_ARGUMENT', message: '至少修改一个字段。' });
    }
    return this.mutate(identity, { operation: 'update_knowledge', input });
  }

  delete(identity: InvocationIdentity, value: unknown) {
    return this.mutate(identity, {
      operation: 'delete_knowledge',
      input: validated(deleteKnowledgeInput, value),
    });
  }

  private async mutate(identity: InvocationIdentity, mutation: Mutation) {
    const { operation, input } = mutation;
    const { spaceId, userId } = identity;
    const { idempotencyKey: key, ...request } = input;
    const { topic } = request;
    if (identity.role !== 'admin' || !hasScope(identity, KNOWLEDGE_MUTATION_SCOPES[operation])) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: '仅授权的空间管理员可维护业务知识。',
      });
    }

    const id = { spaceId, userId, operation, key };
    const where = { spaceId_userId_operation_key: id };
    const requestHash = sha256(JSON.stringify(request));
    const now = new Date();
    const archived = operation === 'delete_knowledge';
    const respond = (version: number) => ({
      topic,
      version,
      archived,
      url: knowledgeUrl(spaceId, topic, version),
    });
    const grant = { spaceId, userId, topic };
    const target = { spaceId, topic };
    const activeWhere = { spaceId_topic: target };

    const apply = () =>
      this.prisma.$transaction(async (tx) => {
        // Take the SQLite write lock before reading publication state.
        await tx.idempotentMutation.deleteMany({ where: { ...id, expiresAt: { lte: now } } });
        const member = await tx.spaceMember.findFirst({
          where: { spaceId, userId, disabledAt: null, role: 'admin' },
          select: { user: { select: { name: true } } },
        });
        if (!member) {
          throw new ForbiddenException({
            code: 'FORBIDDEN',
            message: '仅授权的空间管理员可维护业务知识。',
          });
        }
        const topicGrant = await tx.knowledgeGrant.findUnique({
          where: { spaceId_userId_topic: grant },
        });
        if (!topicGrant && operation !== 'create_knowledge') throw unavailable();

        const prior = await tx.idempotentMutation.findUnique({ where });
        if (prior) {
          if (prior.requestHash !== requestHash) {
            throw conflict('IDEMPOTENCY_CONFLICT', '同一幂等键已用于不同的请求。');
          }
          if (!topicGrant) throw unavailable();
          return respond(Number(prior.resourceId));
        }

        const record = async (version: number) => {
          await tx.idempotentMutation.create({
            data: {
              ...id,
              requestHash,
              resourceId: String(version),
              expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
            },
          });
          return respond(version);
        };

        let version = 1;
        let content: KnowledgeContent;
        const reviewedBy = member.user.name;
        if (mutation.operation === 'create_knowledge') {
          const latest = await tx.knowledgeVersion.findFirst({
            where: target,
            select: { version: true },
          });
          if (latest) throw conflict('KNOWLEDGE_TOPIC_EXISTS', '主题标识已被使用。');
          const { markdown, owner, aliases = [], demo = false, catalog = [] } = mutation.input;
          content = {
            ...markdownMetadata(markdown),
            owner,
            aliases,
            markdown,
            demo,
            reviewedBy,
            objects: replaceCatalog(topic, catalog),
          };
          await tx.knowledgeGrant.upsert({
            where: { spaceId_userId_topic: grant },
            create: grant,
            update: {},
          });
        } else {
          const active = await tx.activeKnowledgeVersion.findUnique({
            where: activeWhere,
            include: { publication: true },
          });
          if (!active) throw unavailable();
          if (active.version !== mutation.input.expectedVersion) {
            throw conflict('REVISION_CONFLICT', '当前知识版本已变更，请重新读取主题。');
          }
          if (mutation.operation === 'delete_knowledge') {
            await tx.activeKnowledgeVersion.delete({
              where: { spaceId_topic_version: { ...target, version: active.version } },
            });
            return record(active.version);
          }
          const latest = await tx.knowledgeVersion.findFirstOrThrow({
            where: target,
            orderBy: { version: 'desc' },
            select: { version: true },
          });
          version = latest.version + 1;
          if (!knowledgeVersion.safeParse(version).success) {
            throw conflict('REVISION_CONFLICT', '主题已达版本上限。');
          }
          const previous = JSON.parse(active.publication.content) as KnowledgeContent;
          const { catalog, ...patch } = mutation.input.patch;
          const objects =
            catalog === undefined
              ? previous.objects
              : replaceCatalog(topic, catalog, previous.objects);
          if (
            !(patch.demo ?? previous.demo) &&
            objects.some((object) => object.referenceOnly && object.demoOnly !== false)
          ) {
            throw new BadRequestException({
              code: 'INVALID_ARGUMENT',
              message: '包含演示目录的知识版本须保留演示标记。',
            });
          }
          const metadata = patch.markdown === undefined ? {} : markdownMetadata(patch.markdown);
          content = { ...previous, ...patch, ...metadata, reviewedBy, objects };
        }

        const json = JSON.stringify(content);
        await tx.knowledgeVersion.create({
          data: { ...target, version, content: json, digest: sha256(json) },
        });
        if (mutation.operation === 'create_knowledge') {
          await tx.activeKnowledgeVersion.create({ data: { ...target, version } });
        } else {
          await tx.activeKnowledgeVersion.update({
            where: {
              spaceId_topic_version: { ...target, version: mutation.input.expectedVersion },
            },
            data: { version },
          });
        }
        return record(version);
      });

    try {
      return await apply();
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        ['P2002', 'P2034'].includes(error.code)
      ) {
        return apply();
      }
      throw error;
    }
  }
}
