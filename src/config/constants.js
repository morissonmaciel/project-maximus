import path from 'path';

export const SETTINGS_DIR = path.join(process.env.HOME || process.cwd(), '.maximus');
export const SETTINGS_PATH = path.join(SETTINGS_DIR, 'settings.json');
export const DEFAULT_MODEL = 'claude-sonnet-4-20250514';
export const DEFAULT_MAX_TOKENS = 4096;
export const DEFAULT_OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
export const DEFAULT_OPENAI_CODEX_MODEL = 'gpt-5.1-codex-mini';
