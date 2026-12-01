import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { sessionIdentity } from '../auth/invocation';
import { CurrentSession, CurrentSpace, type RequestSession } from '../auth/session.types';
import { KnowledgeMutationsService } from './knowledge-mutations.service';
import { KnowledgeService, parseKnowledgeVersion } from './knowledge.service';
import type { KnowledgeKind } from './knowledge.types';

function requireSpace(spaceId: string, expected: string | undefined) {
  if (expected !== undefined && expected !== spaceId) {
    throw new NotFoundException({ code: 'NOT_FOUND', message: '业务知识不可见。' });
  }
}

@Controller('knowledge')
export class KnowledgeController {
  constructor(
    private readonly knowledge: KnowledgeService,
    private readonly mutations: KnowledgeMutationsService,
  ) {}

  @Post()
  create(
    @CurrentSpace() spaceId: string,
    @CurrentSession() session: RequestSession,
    @Query('space') expectedSpace: string | undefined,
    @Body() input: unknown,
  ) {
    requireSpace(spaceId, expectedSpace);
    return this.mutations.create(sessionIdentity(session, spaceId), input);
  }

  @Patch(':topic')
  update(
    @CurrentSpace() spaceId: string,
    @CurrentSession() session: RequestSession,
    @Query('space') expectedSpace: string | undefined,
    @Param('topic') topic: string,
    @Body() input: Record<string, unknown>,
  ) {
    requireSpace(spaceId, expectedSpace);
    return this.mutations.update(sessionIdentity(session, spaceId), { ...input, topic });
  }

  @Delete(':topic')
  delete(
    @CurrentSpace() spaceId: string,
    @CurrentSession() session: RequestSession,
    @Query('space') expectedSpace: string | undefined,
    @Param('topic') topic: string,
    @Body() input: Record<string, unknown>,
  ) {
    requireSpace(spaceId, expectedSpace);
    return this.mutations.delete(sessionIdentity(session, spaceId), { ...input, topic });
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  search(
    @CurrentSpace() spaceId: string,
    @CurrentSession() session: RequestSession,
    @Query('space') expectedSpace?: string,
    @Query('q') q?: string,
    @Query('topic') topic?: string,
    @Query('kind') kind?: KnowledgeKind,
    @Query('offset') offset?: string,
  ) {
    requireSpace(spaceId, expectedSpace);
    return this.knowledge.search(sessionIdentity(session, spaceId), {
      q,
      topic,
      kind,
      offset:
        offset === undefined
          ? undefined
          : typeof offset === 'string' && /^\d+$/.test(offset)
            ? Number(offset)
            : NaN,
    });
  }

  @Get(':topic/:version/source')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async source(
    @CurrentSpace() spaceId: string,
    @CurrentSession() session: RequestSession,
    @Param('topic') topic: string,
    @Param('version') version: string,
    @Query('space') expectedSpace?: string,
  ) {
    requireSpace(spaceId, expectedSpace);
    const number = parseKnowledgeVersion(version)!;
    const markdown = await this.knowledge.source(sessionIdentity(session, spaceId), topic, number);
    return new StreamableFile(Buffer.from(markdown), {
      type: 'text/markdown; charset=utf-8',
      disposition: `attachment; filename="${topic}-v${number}.md"`,
    });
  }

  @Get([':topic', ':topic/:version'])
  @Header('Cache-Control', 'private, no-store')
  detail(
    @CurrentSpace() spaceId: string,
    @CurrentSession() session: RequestSession,
    @Param('topic') topic: string,
    @Param('version') version?: string,
    @Query('space') expectedSpace?: string,
    @Query('key') key?: string,
  ) {
    requireSpace(spaceId, expectedSpace);
    return this.knowledge.detail(
      sessionIdentity(session, spaceId),
      topic,
      parseKnowledgeVersion(version),
      key === topic ? undefined : key,
    );
  }
}
