import { Module } from '@nestjs/common';
import { DatasetsModule } from '../datasets/datasets.module';
import { McpSettingsModule } from '../mcp/mcp-settings.module';
import { ExecutionsController } from './executions.controller';
import { ExecutionsService } from './executions.service';

@Module({
  imports: [DatasetsModule, McpSettingsModule],
  controllers: [ExecutionsController],
  providers: [ExecutionsService],
  exports: [ExecutionsService],
})
export class ExecutionsModule {}
