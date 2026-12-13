import { Body, Controller, Delete, Get, HttpCode, Post, Put, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AskAiSettingsService } from './ask-ai-settings.service';
import { AskAiService } from './ask-ai.service';

/** Backend for the Ask AI widget (ask-ai-ui): provider settings + streaming chat. */
@Controller('v1/ask-ai')
export class AskAiController {
  constructor(
    private readonly settings: AskAiSettingsService,
    private readonly askAi: AskAiService,
  ) {}

  /** Current settings. The API key itself is never returned, only a masked hint. */
  @Get('settings')
  getSettings() {
    return this.settings.getPublic();
  }

  @Put('settings')
  saveSettings(@Body() body: { apiKey?: string; model?: string }) {
    return this.settings.save(body ?? {});
  }

  @Delete('settings/key')
  clearKey() {
    return this.settings.clearKey();
  }

  @Post('settings/test')
  @HttpCode(200)
  testSettings(@Body() body: { apiKey?: string; model?: string }) {
    return this.askAi.test(body ?? {});
  }

  /** AI SDK UI message stream for `useChat` (DefaultChatTransport). */
  @Post('chat')
  async chat(@Body() body: { messages?: unknown; incidentId?: unknown }, @Res() res: Response) {
    await this.askAi.chat(body ?? {}, res);
  }
}
