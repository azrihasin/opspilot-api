import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module';
import { IncidentsModule } from '../incidents/incidents.module';
import { AskAiController } from './ask-ai.controller';
import { AskAiSettingsService } from './ask-ai-settings.service';
import { AskAiService } from './ask-ai.service';

@Module({
  imports: [AgentsModule, IncidentsModule],
  controllers: [AskAiController],
  providers: [AskAiSettingsService, AskAiService],
})
export class AskAiModule {}
