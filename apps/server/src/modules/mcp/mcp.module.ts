import { Module } from '@nestjs/common';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { ApiKeysModule } from '../api-keys/api-keys.module';
import { ChartsModule } from '../charts/charts.module';
import { DatasetsModule } from '../datasets/datasets.module';
import { ExecutionsModule } from '../executions/executions.module';
import { AiAccessController } from './ai-access.controller';
import { AiAccessService } from './ai-access.service';
import { McpHttpService } from './mcp-http.service';
import { McpSettingsModule } from './mcp-settings.module';
import { McpToolsService } from './mcp-tools.service';

@Module({
  imports: [
    KnowledgeModule,
    McpSettingsModule,
    ApiKeysModule,
    DatasetsModule,
    ChartsModule,
    ExecutionsModule,
  ],
  controllers: [AiAccessController],
  providers: [McpToolsService, McpHttpService, AiAccessService],
  exports: [McpHttpService, McpToolsService],
})
export class McpModule {}
