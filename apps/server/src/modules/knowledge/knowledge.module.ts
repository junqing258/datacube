import { Module } from '@nestjs/common';
import { DatasetsModule } from '../datasets/datasets.module';
import { KnowledgeController } from './knowledge.controller';
import { KnowledgeMutationsService } from './knowledge-mutations.service';
import { KnowledgeService } from './knowledge.service';

@Module({
  imports: [DatasetsModule],
  controllers: [KnowledgeController],
  providers: [KnowledgeService, KnowledgeMutationsService],
  exports: [KnowledgeService, KnowledgeMutationsService],
})
export class KnowledgeModule {}
