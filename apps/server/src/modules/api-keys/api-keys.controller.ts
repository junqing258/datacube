import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post } from '@nestjs/common';
import { ApiKeysService } from './api-keys.service';
import { CurrentSession, CurrentSpace, type RequestSession } from '../auth/session.types';
import { sessionIdentity } from '../auth/invocation';

@Controller('api-keys')
export class ApiKeysController {
  constructor(private readonly keys: ApiKeysService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentSpace() spaceId: string, @CurrentSession() session: RequestSession) {
    return this.keys.list(sessionIdentity(session, spaceId));
  }

  @Post()
  create(
    @Body() body: unknown,
    @CurrentSpace() spaceId: string,
    @CurrentSession() session: RequestSession,
  ) {
    return this.keys.create(sessionIdentity(session, spaceId), body);
  }

  @Delete(':id')
  @HttpCode(200)
  delete(
    @Param('id') id: string,
    @CurrentSpace() spaceId: string,
    @CurrentSession() session: RequestSession,
  ) {
    return this.keys.delete(sessionIdentity(session, spaceId), id);
  }
}
