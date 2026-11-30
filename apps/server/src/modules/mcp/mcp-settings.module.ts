import { Module } from '@nestjs/common';
import { McpSettingsService } from './mcp-settings.service';

@Module({
  providers: [McpSettingsService],
  exports: [McpSettingsService],
})
export class McpSettingsModule {}
