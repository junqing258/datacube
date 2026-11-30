import { Controller, Get, Header, Query } from '@nestjs/common';
import { AiAccessService } from './ai-access.service';
import { CurrentSession, CurrentSpace, type RequestSession } from '../auth/session.types';
import { sessionIdentity } from '../auth/invocation';

@Controller('ai-access')
export class AiAccessController {
  constructor(private readonly access: AiAccessService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  overview(@CurrentSpace() spaceId: string, @CurrentSession() session: RequestSession) {
    return this.access.overview(sessionIdentity(session, spaceId));
  }

  @Get('calls')
  @Header('Cache-Control', 'no-store')
  calls(
    @CurrentSpace() spaceId: string,
    @CurrentSession() session: RequestSession,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.access.audit(sessionIdentity(session, spaceId), {
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }
}
