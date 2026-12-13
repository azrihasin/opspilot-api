import { BadRequestException, Injectable } from '@nestjs/common';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

/** Default OpenAI model for Ask AI (fast and inexpensive). */
export const ASK_AI_DEFAULT_MODEL = 'gpt-5.4-mini';

type StoredSettings = { apiKey?: string; model?: string; updatedAt?: string };

/** What the browser may see: never the key itself. */
export type AskAiPublicSettings = {
  configured: boolean;
  /** Where the active key comes from. */
  source: 'settings' | 'env' | null;
  /** Masked hint, e.g. "sk-…a1b2". */
  keyHint: string | null;
  model: string;
  updatedAt: string | null;
};

export type AskAiResolvedConfig = { apiKey: string; model: string; baseURL?: string };

/**
 * Ask AI provider settings (OpenAI API key + model).
 *
 * Stored on the API host in `.opspilot/ask-ai.json` (git-ignored, mode 0600),
 * so the key never lives in the browser. Falls back to OPENAI_API_KEY /
 * OPENAI_MODEL from .env when nothing was saved from the UI.
 */
@Injectable()
export class AskAiSettingsService {
  private readonly file = join(process.cwd(), '.opspilot', 'ask-ai.json');

  private read(): StoredSettings {
    try {
      if (!existsSync(this.file)) return {};
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as StoredSettings;
      return data && typeof data === 'object' ? data : {};
    } catch {
      return {};
    }
  }

  private write(data: StoredSettings) {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* best effort on Windows */
    }
  }

  private envKey(): string | null {
    const key = process.env.OPENAI_API_KEY?.trim() || '';
    // Cursor keys share OPENAI_API_KEY in this repo but are not OpenAI keys.
    if (!key || key.startsWith('crsr_')) return null;
    return key;
  }

  /** Key + model to use for a request, or null when Ask AI isn't set up. */
  resolve(): AskAiResolvedConfig | null {
    const stored = this.read();
    const apiKey = stored.apiKey?.trim() || this.envKey();
    if (!apiKey) return null;
    return {
      apiKey,
      model: stored.model?.trim() || process.env.OPENAI_MODEL?.trim() || ASK_AI_DEFAULT_MODEL,
      baseURL: process.env.OPENAI_BASE_URL?.trim() || undefined,
    };
  }

  getPublic(): AskAiPublicSettings {
    const stored = this.read();
    const fromSettings = stored.apiKey?.trim() || '';
    const fromEnv = this.envKey();
    const key = fromSettings || fromEnv;
    return {
      configured: Boolean(key),
      source: fromSettings ? 'settings' : fromEnv ? 'env' : null,
      keyHint: key ? maskKey(key) : null,
      model: stored.model?.trim() || process.env.OPENAI_MODEL?.trim() || ASK_AI_DEFAULT_MODEL,
      updatedAt: stored.updatedAt ?? null,
    };
  }

  /** Save a new key and/or model. An omitted or empty key keeps the saved one. */
  save(input: { apiKey?: unknown; model?: unknown }): AskAiPublicSettings {
    const stored = this.read();
    const next: StoredSettings = { ...stored };
    if (input.apiKey !== undefined && input.apiKey !== null && String(input.apiKey).trim()) {
      next.apiKey = validateKey(input.apiKey);
    }
    if (input.model !== undefined && input.model !== null) {
      next.model = validateModel(input.model);
    }
    next.updatedAt = new Date().toISOString();
    this.write(next);
    return this.getPublic();
  }

  private readonly secretFile = join(process.cwd(), '.opspilot', 'ask-ai-approval.key');
  private secret: string | undefined;

  /**
   * Secret for signing fix approval requests (AI SDK
   * `experimental_toolApprovalSecret`), so the browser can't forge an
   * approval for a fix the model never proposed. Created on first use and
   * kept next to the settings so pending approvals survive a restart.
   */
  approvalSecret(): string {
    if (this.secret) return this.secret;
    try {
      const saved = existsSync(this.secretFile) ? readFileSync(this.secretFile, 'utf8').trim() : '';
      if (saved.length >= 32) return (this.secret = saved);
    } catch {
      /* fall through and create one */
    }
    const created = randomBytes(32).toString('hex');
    try {
      mkdirSync(dirname(this.secretFile), { recursive: true });
      writeFileSync(this.secretFile, created, { encoding: 'utf8', mode: 0o600 });
    } catch {
      /* read-only disk: keep it in memory for this process */
    }
    return (this.secret = created);
  }

  /** Forget the key saved from the UI (an .env key, if any, still applies). */
  clearKey(): AskAiPublicSettings {
    const stored = this.read();
    delete stored.apiKey;
    if (stored.model) {
      stored.updatedAt = new Date().toISOString();
      this.write(stored);
    } else if (existsSync(this.file)) {
      rmSync(this.file);
    }
    return this.getPublic();
  }
}

export function validateKey(value: unknown): string {
  const key = String(value ?? '').trim();
  if (key.length < 20 || key.length > 400 || /\s/.test(key)) {
    throw new BadRequestException('That does not look like an OpenAI API key.');
  }
  if (key.startsWith('crsr_')) {
    throw new BadRequestException('That is a Cursor key. Ask AI needs an OpenAI API key (sk-…).');
  }
  return key;
}

export function validateModel(value: unknown): string {
  const model = String(value ?? '').trim();
  if (!model) return ASK_AI_DEFAULT_MODEL;
  if (model.length > 100 || !/^[\w.:/-]+$/.test(model)) {
    throw new BadRequestException('Model id may only contain letters, digits and . _ : / -');
  }
  return model;
}

function maskKey(key: string): string {
  const prefix = key.startsWith('sk-proj-') ? 'sk-proj-' : key.startsWith('sk-') ? 'sk-' : '';
  return `${prefix}…${key.slice(-4)}`;
}
