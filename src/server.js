import http from 'node:http';
import fs from 'fs';
import path from 'path';
import * as anthropicAuth from './oauth/anthropic.js';
import * as openaiCodexAuth from './oauth/openai-codex.js';
import crypto from 'node:crypto';
import { createMemoryStore } from './memory/index.js';
import { buildMemoryPrompt } from './memory/search.js';
import {
  ONE_TIME_USER_MESSAGE,
  getSystemPrompt,
  needsOnboarding
} from './prompts/index.js';

// Tools Subsystem
import { createToolRunner } from './tools/tools-executer.js';
import { runAnthropicLoop, runOpenAICodexLoop, runOllamaLoop } from './tools/loops.js';

// Provider adapters (new)
import * as providers from './providers/index.js';
import { detectCredentialType } from './providers/anthropic.js';

// Config subsystem
import * as config from './config/index.js';
import { applyAwareness } from './self-awareness/apply-awareness.js';
import {
  DEFAULT_MODEL,
  DEFAULT_MAX_TOKENS,
  DEFAULT_OPENAI_CODEX_MODEL
} from './config/constants.js';

// External Skills subsystem
import * as externalSkills from './external-skills/index.js';
import { initCron } from './cron/index.js';

// Ad-Hoc Communication Subsystem
import { ClientMessenger } from './ad-hoc/index.js';

const PORT = Number(process.env.GATEWAY_PORT) || 3000;
const MAX_EVENTS_PER_SESSION = 500;
const HOME_DIR = process.env.HOME || process.cwd();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WORKSPACE_STATE_DIRNAME = '.maximus';
const WORKSPACE_SETTINGS_FILENAME = 'settings.json';
const WORKSPACE_MEMORY_FILENAME = 'memory.db';
const ACTIVE_WORKSPACE_SESSION_TTL_MS = 15 * 60 * 1000;

let pendingOAuth = null;

// Runtime usage tracking
let runtimeStats = {
  anthropic: { usage: null, accumulatedUsage: null, model: DEFAULT_MODEL, limits: { maxTokens: DEFAULT_MAX_TOKENS }, rateLimits: null },
  claudeCode: { usage: null, accumulatedUsage: null, model: DEFAULT_MODEL, limits: { maxTokens: DEFAULT_MAX_TOKENS }, rateLimits: null },
  openaiCodex: { usage: null, accumulatedUsage: null, model: DEFAULT_OPENAI_CODEX_MODEL, limits: { maxTokens: DEFAULT_MAX_TOKENS, contextWindow: 128000 } },
  ollama: { usage: null, accumulatedUsage: null }
};

function summarizeTokenUsage(usage) {
  if (!usage) return 0;
  const input = Number(usage.input_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  const total = Number(usage.total_tokens);
  if (Number.isFinite(total)) return total;
  return input + output;
}

function compactProviderStatsForLog(stats) {
  const summary = {
    usageTokens: summarizeTokenUsage(stats?.usage),
    accumulatedTokens: summarizeTokenUsage(stats?.accumulatedUsage)
  };

  if (stats?.model) summary.model = stats.model;
  if (stats?.limits?.maxTokens) summary.maxTokens = stats.limits.maxTokens;
  if (stats?.limits?.contextWindow) summary.contextWindow = stats.limits.contextWindow;
  if (stats?.rateLimits) {
    summary.rate = {
      requestsRemaining: stats.rateLimits.requestsRemaining ?? null,
      tokensRemaining: stats.rateLimits.tokensRemaining ?? null
    };
  }

  return summary;
}

function compactRuntimeStatsForLog(stats) {
  return {
    anthropic: compactProviderStatsForLog(stats.anthropic),
    'claude-code': compactProviderStatsForLog(stats.claudeCode),
    'openai-codex': compactProviderStatsForLog(stats.openaiCodex),
    ollama: compactProviderStatsForLog(stats.ollama)
  };
}

console.log('[Gateway] Runtime stats initialized');

function accumulateUsage(current, usage) {
  if (!usage) return current || null;
  const input = Number(usage.input_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  const total = Number(usage.total_tokens) || (input + output);
  const base = current || { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  return {
    input_tokens: base.input_tokens + input,
    output_tokens: base.output_tokens + output,
    total_tokens: base.total_tokens + total
  };
}

function recordProviderStats(sessionId, provider, updates, accumulatedUsage) {
  if (!memoryStore?.insertProviderStats) return;
  const usage = updates?.usage || null;
  const limits = updates?.limits || null;
  if (!usage && !limits) return;
  try {
    memoryStore.insertProviderStats(sessionId, provider, usage, limits, accumulatedUsage || null);
  } catch (err) {
    console.warn('[Gateway] Failed to persist provider stats:', err.message);
  }
}

// Purge memory confirmation token storage
let pendingPurgeToken = null;
let pendingPurgeExpiry = null;
const PURGE_TOKEN_TTL_MS = 30000; // 30 seconds to confirm

let cronStore = null;
const sessionStates = new Map();
const sessionEventStreams = new Map();
const sessionWorkspaceDirs = new Map();
const sessionWorkspaceUuids = new Map();
const workspaceRuntimeStores = new Map();
const workspaceSessionActivity = new Map();

function expandHomePath(inputPath) {
  if (typeof inputPath !== 'string') return inputPath;
  if (inputPath === '~' || inputPath.startsWith('~/')) {
    return inputPath.replace(/^~/, HOME_DIR);
  }
  return inputPath;
}

function normalizeWorkspacePath(inputPath) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) return null;
  const expanded = expandHomePath(inputPath.trim());
  if (!path.isAbsolute(expanded)) return null;
  return path.resolve(expanded);
}

function validateWorkspacePath(inputPath) {
  const normalized = normalizeWorkspacePath(inputPath);
  if (!normalized) {
    return { valid: false, error: 'Workspace path must be a non-empty absolute path' };
  }

  try {
    if (!fs.existsSync(normalized)) {
      return { valid: false, error: `Workspace path does not exist: ${normalized}` };
    }
    const stats = fs.statSync(normalized);
    if (!stats.isDirectory()) {
      return { valid: false, error: `Workspace path must be a directory: ${normalized}` };
    }
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) };
  }

  return { valid: true, path: normalized };
}

function getGlobalWorkspaceDir() {
  const configured = config.getConfigState().systemConfig?.paths?.workspaceDir;
  const validation = validateWorkspacePath(configured);
  if (validation.valid) return validation.path;
  return HOME_DIR;
}

function requireWorkspaceRegistry() {
  if (
    !memoryStore?.registerWorkspace ||
    !memoryStore?.getWorkspaceByUuid ||
    !memoryStore?.listWorkspaces ||
    !memoryStore?.deleteWorkspaceByUuid
  ) {
    return { ok: false, error: 'Workspace registry is unavailable (memory store not initialized)' };
  }
  return { ok: true };
}

function normalizeWorkspaceUuid(input) {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (!value) return null;
  return value.toLowerCase();
}

function validateWorkspaceUuid(workspaceUuid, options = {}) {
  const { touch = false } = options;
  const registryCheck = requireWorkspaceRegistry();
  if (!registryCheck.ok) {
    return { valid: false, error: registryCheck.error };
  }

  const normalized = normalizeWorkspaceUuid(workspaceUuid);
  if (!normalized) {
    return { valid: false, error: 'workspace UUID is required' };
  }
  if (!UUID_PATTERN.test(normalized)) {
    return { valid: false, error: 'workspace UUID format is invalid' };
  }

  const workspace = memoryStore.getWorkspaceByUuid(normalized);
  if (!workspace) {
    return { valid: false, error: 'workspace UUID is invalid' };
  }

  if (touch && memoryStore.touchWorkspace) {
    const touched = memoryStore.touchWorkspace(normalized);
    return { valid: true, workspace: touched || workspace };
  }

  return { valid: true, workspace };
}

function makeWorkspaceSessionActivityKey(sessionId, workspaceUuid) {
  return `${workspaceUuid}::${sessionId}`;
}

function markWorkspaceSessionActivity(sessionId, workspaceUuid) {
  const normalizedSessionId = resolveSessionId(sessionId);
  const normalizedWorkspaceUuid = normalizeWorkspaceUuid(workspaceUuid);
  if (!normalizedWorkspaceUuid) return;
  const key = makeWorkspaceSessionActivityKey(normalizedSessionId, normalizedWorkspaceUuid);
  workspaceSessionActivity.set(key, {
    sessionId: normalizedSessionId,
    workspaceUuid: normalizedWorkspaceUuid,
    lastSeenAt: Date.now()
  });
}

function pruneExpiredWorkspaceSessionActivity() {
  const now = Date.now();
  for (const [key, entry] of workspaceSessionActivity.entries()) {
    if (!entry?.lastSeenAt || (now - entry.lastSeenAt) > ACTIVE_WORKSPACE_SESSION_TTL_MS) {
      workspaceSessionActivity.delete(key);
    }
  }
}

function clearWorkspaceSessionActivityByWorkspace(workspaceUuid) {
  const normalizedWorkspaceUuid = normalizeWorkspaceUuid(workspaceUuid);
  if (!normalizedWorkspaceUuid) return;
  for (const [key, entry] of workspaceSessionActivity.entries()) {
    if (entry?.workspaceUuid === normalizedWorkspaceUuid) {
      workspaceSessionActivity.delete(key);
    }
  }
}

function getActiveSessionIdsForWorkspace(workspaceUuid) {
  const normalizedWorkspaceUuid = normalizeWorkspaceUuid(workspaceUuid);
  if (!normalizedWorkspaceUuid) return [];

  pruneExpiredWorkspaceSessionActivity();
  const sessionIds = new Set();
  for (const entry of workspaceSessionActivity.values()) {
    if (entry?.workspaceUuid === normalizedWorkspaceUuid && entry?.sessionId) {
      sessionIds.add(entry.sessionId);
    }
  }
  return Array.from(sessionIds);
}

function getSessionWorkspaceDir(sessionId) {
  const normalizedSessionId = resolveSessionId(sessionId);
  const sessionPath = sessionWorkspaceDirs.get(normalizedSessionId);
  if (!sessionPath) return null;
  const validation = validateWorkspacePath(sessionPath);
  if (!validation.valid) {
    sessionWorkspaceDirs.delete(normalizedSessionId);
    return null;
  }
  return validation.path;
}

function getSessionWorkspaceUuid(sessionId) {
  const normalizedSessionId = resolveSessionId(sessionId);
  const workspaceUuid = sessionWorkspaceUuids.get(normalizedSessionId);
  if (!workspaceUuid) return null;
  const validation = validateWorkspaceUuid(workspaceUuid);
  if (!validation.valid) {
    sessionWorkspaceUuids.delete(normalizedSessionId);
    return null;
  }
  return workspaceUuid;
}

function getEffectiveWorkspaceDir(sessionId) {
  return getSessionWorkspaceDir(sessionId) || getGlobalWorkspaceDir();
}

function getWorkspaceScope(sessionId) {
  if (getSessionWorkspaceDir(sessionId)) return 'session';
  const configured = config.getConfigState().systemConfig?.paths?.workspaceDir;
  const validation = validateWorkspacePath(configured);
  if (validation.valid) return 'global';
  return 'default';
}

function registerWorkspaceByPath(workspacePath) {
  const registryCheck = requireWorkspaceRegistry();
  if (!registryCheck.ok) {
    return { success: false, error: registryCheck.error };
  }

  try {
    const workspace = memoryStore.registerWorkspace(workspacePath);
    if (!workspace) {
      return { success: false, error: 'Failed to register workspace' };
    }
    return { success: true, workspace };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

function getWorkspaceStoragePaths(workspacePath) {
  const stateDir = path.join(workspacePath, WORKSPACE_STATE_DIRNAME);
  return {
    workspacePath,
    stateDir,
    memoryDbPath: path.join(stateDir, WORKSPACE_MEMORY_FILENAME),
    settingsPath: path.join(stateDir, WORKSPACE_SETTINGS_FILENAME)
  };
}

function ensureWorkspaceSettingsFile(settingsPath) {
  if (fs.existsSync(settingsPath)) {
    const stats = fs.statSync(settingsPath);
    if (!stats.isFile()) {
      throw new Error(`Workspace settings path is not a file: ${settingsPath}`);
    }
    return false;
  }

  fs.writeFileSync(settingsPath, '{}\n', 'utf8');
  return true;
}

function deleteWorkspaceStorageArtifacts(workspacePath) {
  const paths = getWorkspaceStoragePaths(workspacePath);
  const deleted = {
    memoryDb: false,
    memoryDbWal: false,
    memoryDbShm: false,
    settings: false,
    stateDir: false
  };

  const deleteIfExists = (targetPath) => {
    if (!fs.existsSync(targetPath)) return false;
    fs.unlinkSync(targetPath);
    return true;
  };

  deleted.memoryDb = deleteIfExists(paths.memoryDbPath);
  deleted.memoryDbWal = deleteIfExists(`${paths.memoryDbPath}-wal`);
  deleted.memoryDbShm = deleteIfExists(`${paths.memoryDbPath}-shm`);
  deleted.settings = deleteIfExists(paths.settingsPath);

  if (fs.existsSync(paths.stateDir)) {
    const remaining = fs.readdirSync(paths.stateDir);
    if (!remaining.length) {
      fs.rmdirSync(paths.stateDir);
      deleted.stateDir = true;
    }
  }

  return { paths, deleted };
}

async function ensureWorkspaceStorage(workspaceRecord) {
  const workspacePath = workspaceRecord?.folderPath || workspaceRecord?.path;
  if (!workspacePath) {
    return { success: false, error: 'Workspace path is required for storage bootstrap' };
  }

  const workspaceUuid = workspaceRecord?.uuid || null;
  const existingRuntime = workspaceUuid ? workspaceRuntimeStores.get(workspaceUuid) : null;
  if (existingRuntime && existingRuntime.paths.workspacePath === workspacePath) {
    const hasStateDir = fs.existsSync(existingRuntime.paths.stateDir);
    const hasMemoryDb = fs.existsSync(existingRuntime.paths.memoryDbPath);
    const hasSettings = fs.existsSync(existingRuntime.paths.settingsPath);
    if (!hasStateDir || !hasMemoryDb || !hasSettings) {
      try {
        existingRuntime.cronStore?.stop?.();
      } catch {
        // best effort stop of stale cron tasks before rebuilding workspace runtime
      }
      try {
        existingRuntime.memoryStore?.db?.close?.();
      } catch {
        // best effort close before rebuilding workspace runtime
      }
      workspaceRuntimeStores.delete(workspaceUuid);
    } else {
    if (!existingRuntime.cronStore) {
      let runtimeCronStore = null;
      runtimeCronStore = initCron({
        memoryStore: existingRuntime.memoryStore,
        getConfigState: config.getConfigState,
        onNotify: async ({ sessionId, text, jobName }) => {
          const normalizedSessionId = resolveSessionId(sessionId);
          const runtime = workspaceRuntimeStores.get(workspaceUuid);
          const cronContext = {
            sessionId: normalizedSessionId,
            workspaceUuid,
            workspaceDir: workspacePath,
            folderPath: workspacePath,
            memoryStore: existingRuntime.memoryStore,
            cronStore: runtime?.cronStore || runtimeCronStore
          };
          if (memoryStore?.touchWorkspace) {
            memoryStore.touchWorkspace(workspaceUuid);
          }
          const state = sessionStates.get(normalizedSessionId);
          if (!text) return;
          if (state?.busy) {
            enqueueCronMessage(normalizedSessionId, {
              content: text,
              meta: { job: jobName || null, hidden: true },
              requestContext: cronContext
            });
            return;
          }
          await triggerCronMessage(
            normalizedSessionId,
            text,
            { job: jobName || null, hidden: true },
            cronContext
          );
        }
      });
      existingRuntime.cronStore = runtimeCronStore;
      existingRuntime.initializedAt = Date.now();
    }
    return { success: true, paths: existingRuntime.paths, reusedRuntime: true };
    }
  }

  try {
    const paths = getWorkspaceStoragePaths(workspacePath);
    fs.mkdirSync(paths.stateDir, { recursive: true });
    ensureWorkspaceSettingsFile(paths.settingsPath);

    const workspaceStore = createMemoryStore({ dbPath: paths.memoryDbPath });
    await applyAwareness(workspaceStore, () => {});
    const skillsResult = await externalSkills.bootstrapSkills(workspaceStore);
    if (!skillsResult.success) {
      console.warn(`[Workspace] Skills bootstrap incomplete for ${workspacePath}: ${skillsResult.error || 'unknown error'}`);
    }

    let workspaceCronStore = null;
    workspaceCronStore = initCron({
      memoryStore: workspaceStore,
      getConfigState: config.getConfigState,
      onNotify: async ({ sessionId, text, jobName }) => {
        const normalizedSessionId = resolveSessionId(sessionId);
        const runtime = workspaceRuntimeStores.get(workspaceUuid);
        const cronContext = {
          sessionId: normalizedSessionId,
          workspaceUuid,
          workspaceDir: workspacePath,
          folderPath: workspacePath,
          memoryStore: workspaceStore,
          cronStore: runtime?.cronStore || workspaceCronStore
        };
        if (memoryStore?.touchWorkspace) {
          memoryStore.touchWorkspace(workspaceUuid);
        }
        const state = sessionStates.get(normalizedSessionId);
        if (!text) return;
        if (state?.busy) {
          enqueueCronMessage(normalizedSessionId, {
            content: text,
            meta: { job: jobName || null, hidden: true },
            requestContext: cronContext
          });
          return;
        }
        await triggerCronMessage(
          normalizedSessionId,
          text,
          { job: jobName || null, hidden: true },
          cronContext
        );
      }
    });

    if (workspaceUuid) {
      workspaceRuntimeStores.set(workspaceUuid, {
        uuid: workspaceUuid,
        workspacePath,
        paths,
        memoryStore: workspaceStore,
        cronStore: workspaceCronStore,
        initializedAt: Date.now()
      });
    }

    return { success: true, paths, reusedRuntime: false };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

async function getWorkspaceRuntimeContext(workspaceUuid, options = {}) {
  const { touch = true } = options;
  const validation = validateWorkspaceUuid(workspaceUuid, { touch });
  if (!validation.valid) {
    return { ok: false, status: 403, error: validation.error || 'Invalid workspace UUID' };
  }

  const workspace = validation.workspace;
  const bootstrap = await ensureWorkspaceStorage(workspace);
  if (!bootstrap.success) {
    return { ok: false, status: 500, error: bootstrap.error || 'Failed to initialize workspace runtime' };
  }

  const runtime = workspaceRuntimeStores.get(workspace.uuid);
  if (!runtime?.memoryStore) {
    return { ok: false, status: 500, error: 'Workspace runtime store is unavailable' };
  }

  return {
    ok: true,
    context: {
      workspaceUuid: workspace.uuid,
      workspaceDir: workspace.folderPath,
      folderPath: workspace.folderPath,
      memoryStore: runtime.memoryStore,
      cronStore: runtime.cronStore || cronStore
    }
  };
}

function getWorkspaceUuidFromRequestHeaders(req) {
  const raw = req?.headers?.['x-workspace-uuid'];
  if (Array.isArray(raw)) {
    return raw.length ? raw[0] : null;
  }
  if (typeof raw !== 'string') return null;
  return raw;
}

async function resolveOperationalRequestContext(req, sessionId, options = {}) {
  const { required = false } = options;
  const normalizedSessionId = resolveSessionId(sessionId);
  const providedWorkspaceUuid = getWorkspaceUuidFromRequestHeaders(req);

  if (!providedWorkspaceUuid) {
    if (required) {
      return { ok: false, status: 403, error: 'X-Workspace-UUID header is required' };
    }
    const fallbackWorkspaceUuid = getSessionWorkspaceUuid(normalizedSessionId);
    if (fallbackWorkspaceUuid) {
      markWorkspaceSessionActivity(normalizedSessionId, fallbackWorkspaceUuid);
    }
    return {
      ok: true,
      context: {
        sessionId: normalizedSessionId,
        workspaceUuid: fallbackWorkspaceUuid,
        workspaceDir: getEffectiveWorkspaceDir(normalizedSessionId),
        folderPath: getEffectiveWorkspaceDir(normalizedSessionId),
        memoryStore,
        cronStore
      }
    };
  }

  const workspaceContextResult = await getWorkspaceRuntimeContext(providedWorkspaceUuid, { touch: true });
  if (!workspaceContextResult.ok) {
    return workspaceContextResult;
  }

  const context = {
    sessionId: normalizedSessionId,
    ...workspaceContextResult.context
  };

  sessionWorkspaceUuids.set(normalizedSessionId, context.workspaceUuid);
  sessionWorkspaceDirs.set(normalizedSessionId, context.workspaceDir);
  markWorkspaceSessionActivity(normalizedSessionId, context.workspaceUuid);

  return { ok: true, context };
}

function clearWorkspaceSessionBindings(workspaceUuid) {
  const normalizedWorkspaceUuid = normalizeWorkspaceUuid(workspaceUuid);
  if (!normalizedWorkspaceUuid) return;

  for (const [sessionId, boundWorkspaceUuid] of sessionWorkspaceUuids.entries()) {
    if (boundWorkspaceUuid === normalizedWorkspaceUuid) {
      sessionWorkspaceUuids.delete(sessionId);
      sessionWorkspaceDirs.delete(sessionId);
    }
  }
  clearWorkspaceSessionActivityByWorkspace(normalizedWorkspaceUuid);
}

async function deleteWorkspaceByUuid(workspaceUuid, actingWorkspaceUuid = null) {
  const registryCheck = requireWorkspaceRegistry();
  if (!registryCheck.ok) {
    return { success: false, status: 503, error: registryCheck.error };
  }

  const validation = validateWorkspaceUuid(workspaceUuid);
  if (!validation.valid) {
    return { success: false, status: 404, error: 'Workspace not found' };
  }

  const targetWorkspaceUuid = validation.workspace.uuid;
  const normalizedActingWorkspaceUuid = normalizeWorkspaceUuid(actingWorkspaceUuid);
  if (normalizedActingWorkspaceUuid && normalizedActingWorkspaceUuid === targetWorkspaceUuid) {
    return {
      success: false,
      status: 500,
      error: 'Cannot delete currently active workspace'
    };
  }

  const globalWorkspaceDir = getGlobalWorkspaceDir();
  if (validation.workspace.folderPath === globalWorkspaceDir) {
    return {
      success: false,
      status: 500,
      error: 'Cannot delete currently active workspace'
    };
  }

  const activeSessions = new Set(getActiveSessionIdsForWorkspace(targetWorkspaceUuid));
  for (const [sessionId, boundWorkspaceUuid] of sessionWorkspaceUuids.entries()) {
    if (boundWorkspaceUuid === targetWorkspaceUuid) {
      activeSessions.add(sessionId);
    }
  }
  if (activeSessions.size > 0) {
    return {
      success: false,
      status: 500,
      error: 'Cannot delete workspace with active sessions'
    };
  }

  const runtime = workspaceRuntimeStores.get(targetWorkspaceUuid);
  if (runtime) {
    try {
      runtime.cronStore?.stop?.();
    } catch {
      // best effort
    }
    try {
      runtime.memoryStore?.db?.close?.();
    } catch {
      // best effort
    }
  }
  workspaceRuntimeStores.delete(targetWorkspaceUuid);

  const workspacePath = validation.workspace.folderPath;
  let storageDeletion;
  try {
    storageDeletion = deleteWorkspaceStorageArtifacts(workspacePath);
  } catch (err) {
    return {
      success: false,
      status: 500,
      error: err instanceof Error ? err.message : String(err)
    };
  }

  const deleteResult = memoryStore.deleteWorkspaceByUuid
    ? memoryStore.deleteWorkspaceByUuid(targetWorkspaceUuid)
    : { deleted: false };

  if (!deleteResult.deleted) {
    return {
      success: false,
      status: 500,
      error: 'Failed to remove workspace registry entry'
    };
  }

  clearWorkspaceSessionBindings(targetWorkspaceUuid);

  return {
    success: true,
    status: 200,
    workspace: validation.workspace,
    deletedFiles: storageDeletion.deleted,
    paths: storageDeletion.paths
  };
}

async function activateWorkspaceForSession(sessionId, requestedPath) {
  const validation = validateWorkspacePath(requestedPath);
  if (!validation.valid) {
    return { success: false, error: validation.error };
  }

  const normalizedSessionId = resolveSessionId(sessionId);
  const registration = registerWorkspaceByPath(validation.path);
  if (!registration.success) {
    return { success: false, error: registration.error };
  }

  const workspaceBootstrap = await ensureWorkspaceStorage(registration.workspace);
  if (!workspaceBootstrap.success) {
    return {
      success: false,
      error: workspaceBootstrap.error || 'Failed to bootstrap workspace storage'
    };
  }

  sessionWorkspaceDirs.set(normalizedSessionId, validation.path);
  sessionWorkspaceUuids.set(normalizedSessionId, registration.workspace.uuid);

  return {
    success: true,
    sessionId: normalizedSessionId,
    workspace: {
      ...registration.workspace,
      path: validation.path,
      stateDir: workspaceBootstrap.paths.stateDir,
      memoryDbPath: workspaceBootstrap.paths.memoryDbPath,
      settingsPath: workspaceBootstrap.paths.settingsPath
    }
  };
}

function setWorkspaceDirectory(sessionId, requestedPath, scope = 'session') {
  const validation = validateWorkspacePath(requestedPath);
  if (!validation.valid) {
    return { success: false, error: validation.error };
  }

  const normalizedSessionId = resolveSessionId(sessionId);
  const normalizedScope = scope === 'global' ? 'global' : 'session';
  const registration = registerWorkspaceByPath(validation.path);
  if (!registration.success) {
    return { success: false, error: registration.error };
  }

  if (normalizedScope === 'global') {
    const currentSystem = config.getConfigState().systemConfig || {};
    config.updateSystemConfig({
      paths: {
        ...(currentSystem.paths || {}),
        workspaceDir: validation.path
      }
    });
  } else {
    sessionWorkspaceDirs.set(normalizedSessionId, validation.path);
    sessionWorkspaceUuids.set(normalizedSessionId, registration.workspace.uuid);
  }

  return {
    success: true,
    sessionId: normalizedSessionId,
    workspace: getWorkspaceSnapshot(normalizedSessionId)
  };
}

function getWorkspaceSnapshot(sessionId) {
  const normalizedSessionId = resolveSessionId(sessionId);
  const globalWorkspace = getGlobalWorkspaceDir();
  const sessionWorkspace = getSessionWorkspaceDir(normalizedSessionId);
  const sessionWorkspaceUuid = getSessionWorkspaceUuid(normalizedSessionId);
  const effectivePath = sessionWorkspace || globalWorkspace;
  const registered = memoryStore?.getWorkspaceByFolderPath
    ? memoryStore.getWorkspaceByFolderPath(effectivePath)
    : null;
  return {
    uuid: sessionWorkspaceUuid || registered?.uuid || null,
    path: effectivePath,
    scope: getWorkspaceScope(normalizedSessionId),
    globalPath: globalWorkspace,
    sessionPath: sessionWorkspace,
    folderPath: effectivePath
  };
}

function getSessionEventStream(sessionId) {
  const normalizedSessionId = resolveSessionId(sessionId);
  let stream = sessionEventStreams.get(normalizedSessionId);
  if (!stream) {
    stream = { nextId: 1, events: [] };
    sessionEventStreams.set(normalizedSessionId, stream);
  }
  return { stream, sessionId: normalizedSessionId };
}

function publishSessionEvent(sessionId, event) {
  if (!event || typeof event !== 'object') return null;
  const { stream, sessionId: normalizedSessionId } = getSessionEventStream(sessionId);
  const envelope = {
    id: stream.nextId++,
    timestamp: new Date().toISOString(),
    ...event
  };
  stream.events.push(envelope);
  if (stream.events.length > MAX_EVENTS_PER_SESSION) {
    const removeCount = stream.events.length - MAX_EVENTS_PER_SESSION;
    stream.events.splice(0, removeCount);
  }
  return { sessionId: normalizedSessionId, event: envelope };
}

function listSessionEvents(sessionId, after = 0, limit = 100) {
  const normalizedAfter = Number.isFinite(Number(after)) ? Number(after) : 0;
  const normalizedLimit = Math.max(1, Math.min(Number(limit) || 100, MAX_EVENTS_PER_SESSION));
  const { stream, sessionId: normalizedSessionId } = getSessionEventStream(sessionId);
  const events = stream.events
    .filter((event) => event.id > normalizedAfter)
    .slice(0, normalizedLimit);
  const lastEventId = stream.events.length ? stream.events[stream.events.length - 1].id : normalizedAfter;
  return {
    sessionId: normalizedSessionId,
    events,
    cursor: lastEventId
  };
}

function broadcastEvent(type, payload = {}) {
  const seen = new Set();
  for (const sessionId of sessionStates.keys()) {
    seen.add(sessionId);
    publishSessionEvent(sessionId, { type, ...payload });
  }
  for (const sessionId of sessionEventStreams.keys()) {
    if (seen.has(sessionId)) continue;
    publishSessionEvent(sessionId, { type, ...payload });
  }
}

function enqueueCronMessage(sessionId, message) {
  const state = sessionStates.get(sessionId) || { busy: false, queue: [] };
  state.queue = Array.isArray(state.queue) ? state.queue : [];
  state.queue.push(message);
  sessionStates.set(sessionId, state);
}

async function triggerCronMessage(sessionId, content, meta = {}, requestContext = null) {
  if (!content) return;
  const events = [];
  const ws = createVirtualSocket(sessionId, events);
  if (requestContext) {
    ws.requestContext = {
      ...requestContext,
      sessionId: resolveSessionId(sessionId)
    };
  }
  const messenger = new ClientMessenger(ws);
  messenger.pushMessage(content, { source: 'cron', ...meta });
  const configState = config.getConfigState();
  await handleChat(
    ws,
    { type: 'chat', messages: [{ role: 'user', content }] },
    configState,
    messenger,
    meta,
    ws.requestContext || requestContext
  );
}

function createVirtualSocket(sessionId, events = []) {
  return {
    sessionId: resolveSessionId(sessionId),
    readyState: 1,
    send(payload) {
      try {
        const parsed = JSON.parse(String(payload));
        events.push(parsed);
        publishSessionEvent(this.sessionId, parsed);
      } catch {
        // Ignore non-JSON payloads on virtual transport.
      }
    }
  };
}

function buildRuntimeState(sessionId) {
  const runtimeState = {
    lastAnthropicUsage: runtimeStats.anthropic.usage,
    lastAnthropicAccumulatedUsage: runtimeStats.anthropic.accumulatedUsage,
    lastAnthropicModel: runtimeStats.anthropic.model,
    lastAnthropicLimits: runtimeStats.anthropic.limits,
    lastAnthropicRateLimits: runtimeStats.anthropic.rateLimits,
    lastClaudeCodeUsage: runtimeStats.claudeCode.usage,
    lastClaudeCodeAccumulatedUsage: runtimeStats.claudeCode.accumulatedUsage,
    lastClaudeCodeModel: runtimeStats.claudeCode.model,
    lastClaudeCodeLimits: runtimeStats.claudeCode.limits,
    lastClaudeCodeRateLimits: runtimeStats.claudeCode.rateLimits,
    lastOpenAICodexUsage: runtimeStats.openaiCodex.usage,
    lastOpenAICodexAccumulatedUsage: runtimeStats.openaiCodex.accumulatedUsage,
    lastOpenAICodexModel: runtimeStats.openaiCodex.model,
    lastOpenAICodexLimits: runtimeStats.openaiCodex.limits,
    lastOllamaUsage: runtimeStats.ollama.usage,
    lastOllamaAccumulatedUsage: runtimeStats.ollama.accumulatedUsage,
    lastOllamaStatus: config.getLastOllamaStatus()
  };

  if (memoryStore?.getLatestProviderStats) {
    const mergeIfMissing = (provider, usageKey, limitsKey, accumulatedKey) => {
      const latest = memoryStore.getLatestProviderStats(sessionId, provider);
      if (latest) {
        if (!runtimeState[usageKey] && latest.usage) runtimeState[usageKey] = latest.usage;
        if (!runtimeState[limitsKey] && latest.limits) runtimeState[limitsKey] = latest.limits;
        if (!runtimeState[accumulatedKey] && latest.accumulatedUsage) runtimeState[accumulatedKey] = latest.accumulatedUsage;
      }
      const needsUsage = !runtimeState[usageKey];
      const limitsValue = runtimeState[limitsKey];
      const needsCodexLimits = provider === 'openai-codex' && (!limitsValue || (!limitsValue.daily && !limitsValue.weekly));
      const needsLimits = !limitsValue || needsCodexLimits;
      if (!needsUsage && !needsLimits) return;
      if (!memoryStore.getLatestProviderStatsAnySession) return;
      const latestAny = memoryStore.getLatestProviderStatsAnySession(provider);
      if (!latestAny) return;
      if (!runtimeState[usageKey] && latestAny.usage) runtimeState[usageKey] = latestAny.usage;
      if (!runtimeState[limitsKey] && latestAny.limits) runtimeState[limitsKey] = latestAny.limits;
    };
    mergeIfMissing('anthropic', 'lastAnthropicUsage', 'lastAnthropicLimits', 'lastAnthropicAccumulatedUsage');
    mergeIfMissing('claude-code', 'lastClaudeCodeUsage', 'lastClaudeCodeLimits', 'lastClaudeCodeAccumulatedUsage');
    mergeIfMissing('openai-codex', 'lastOpenAICodexUsage', 'lastOpenAICodexLimits', 'lastOpenAICodexAccumulatedUsage');
    mergeIfMissing('ollama', 'lastOllamaUsage', 'lastOllamaUsage', 'lastOllamaAccumulatedUsage');
  }

  return runtimeState;
}

/**
 * Summarize text using the active provider
 * @param {string} text - Text to summarize
 * @param {string} provider - Provider name
 * @returns {Promise<string>} Summary
 */
/**
 * Summarize text using OpenAI Codex
 * @param {string} text - Text to summarize
 * @param {Object} configState - Gateway config state with credentials
 * @param {string} model - Model to use (defaults to runtime active model)
 * @returns {Promise<string>} Summary
 */
async function summarizeWithCodex(text, configState, model) {
  const { accessToken, accountId } = configState.openaiCodexCredentials;
  const systemPrompt = 'You are a summarization assistant. Provide a concise summary of the conversation provided by the user. Format with: 1) Narrative summary, 2) Key points (bullets), 3) Things to remember.';
  
  console.log(`[Summarize] Using OpenAI Codex for summarization with model: ${model}`);
  
  const { content } = await providers.openaiCodex.streamChat({
    model: model || DEFAULT_OPENAI_CODEX_MODEL, // Use provided model or default
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: text }
    ],
    tools: [], // No tools for summarization
    credentials: { accessToken, accountId },
    onEvent: () => {} // No-op, we don't stream for summarization
  });
  
  // Extract text from content array
  let summary = '';
  for (const item of content) {
    if (item.type === 'text') {
      summary += item.text;
    }
  }
  
  return summary;
}

async function summarizeWithProvider(text, provider) {
  const configState = config.getConfigState();
  const systemPrompt = 'You are a summarization assistant. Provide a concise summary of the conversation provided by the user. Format with: 1) Narrative summary, 2) Key points (bullets), 3) Things to remember.';
  
  try {
    switch (provider) {
      case 'anthropic': {
        if (!configState.anthropicClient) throw new Error('Anthropic not configured');
        const response = await configState.anthropicClient.messages.create({
          model: DEFAULT_MODEL,
          max_tokens: DEFAULT_MAX_TOKENS,
          system: systemPrompt,
          messages: [{ role: 'user', content: text }]
        });
        return response.content[0]?.text || '';
      }
      case 'ollama': {
        if (!configState.ollamaClient) throw new Error('Ollama not configured');
        const response = await configState.ollamaClient.chat({
          model: configState.ollamaConfig.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: text }
          ]
        });
        return response.message?.content || '';
      }
      case 'openai-codex': {
        if (!configState.openaiCodexCredentials) {
          throw new Error('OpenAI Codex not configured');
        }
        // Use active model from runtimeStats, fallback to default
        const activeModel = runtimeStats.openaiCodex.model || DEFAULT_OPENAI_CODEX_MODEL;
        const summary = await summarizeWithCodex(text, configState, activeModel);
        return summary;
      }
      default:
        throw new Error(`Unknown provider: ${provider}`);
    }
  } catch (err) {
    console.error(`[Summarize] Error with ${provider}:`, err.message);
    throw err;
  }
}

/**
 * Create a tool runner for a specific request context
 * @param {Object} context - Request context
 * @param {Object} context.memoryStore - Memory store for ingestion
 * @param {string} context.sessionId - Current session ID
 * @param {string} context.provider - Current provider name
 * @param {Object} context.ws - Event sink used to emit typed client events
 * @param {Object} context.cronStore - Cron store instance for this request context
 * @param {string} context.workspaceDir - Effective workspace directory for this request
 * @returns {Function} runToolCall function
 */
function createRequestToolRunner({ memoryStore, sessionId, provider, ws, cronStore: requestCronStore, workspaceDir }) {
  const skillsStore = {
    getSkillsList: () => externalSkills.getSkillsList(),
    reingestSkill: (store, id) => externalSkills.reingestSkill(store, id),
    getSkillDoc: (id) => externalSkills.getSkillDoc(id),
    addSkill: (skill, content) => externalSkills.addSkill(skill, content),
    getSkillById: (id) => externalSkills.getSkillById(id),
    removeSkill: (id) => externalSkills.removeSkill(id)
  };

  // Create messenger for client communication
  const messenger = new ClientMessenger(ws);

  return createToolRunner({
    getConfigurationSnapshot: () => config.buildConfigurationSnapshot({
      lastAnthropicUsage: runtimeStats.anthropic.usage,
      lastAnthropicAccumulatedUsage: runtimeStats.anthropic.accumulatedUsage,
      lastAnthropicModel: runtimeStats.anthropic.model,
      lastAnthropicLimits: runtimeStats.anthropic.limits,
      lastAnthropicRateLimits: runtimeStats.anthropic.rateLimits,
      lastClaudeCodeUsage: runtimeStats.claudeCode.usage,
      lastClaudeCodeAccumulatedUsage: runtimeStats.claudeCode.accumulatedUsage,
      lastClaudeCodeModel: runtimeStats.claudeCode.model,
      lastClaudeCodeLimits: runtimeStats.claudeCode.limits,
      lastClaudeCodeRateLimits: runtimeStats.claudeCode.rateLimits,
      lastOpenAICodexUsage: runtimeStats.openaiCodex.usage,
      lastOpenAICodexAccumulatedUsage: runtimeStats.openaiCodex.accumulatedUsage,
      lastOpenAICodexModel: runtimeStats.openaiCodex.model,
      lastOpenAICodexLimits: runtimeStats.openaiCodex.limits,
      lastOllamaUsage: runtimeStats.ollama.usage,
      lastOllamaAccumulatedUsage: runtimeStats.ollama.accumulatedUsage,
      lastOllamaStatus: config.getLastOllamaStatus()
    }, gatewayState),
    getSystemConfig: () => config.getConfigState().systemConfig,
    memoryStore,
    sessionId,
    provider,
    workspaceDir: workspaceDir || getEffectiveWorkspaceDir(sessionId),
    summarizeMessages: (text) => summarizeWithProvider(text, provider),
    cronStore: requestCronStore || cronStore,
    skillsStore,
    messenger
  });
}

/**
 * Ensure valid token for provider
 * Refreshes OAuth tokens if expired
 */
async function ensureValidToken(targetProvider = 'anthropic') {
  const configState = config.getConfigState();
  
  if (targetProvider === 'anthropic') {
    const creds = configState.anthropicCredentials;
    if (!creds) return false;

    if (creds.type === 'apiKey') {
      return true;
    }

    if (creds.type === 'oauth') {
      if (anthropicAuth.isTokenExpired(creds.expiresAt)) {
        console.log('[Gateway] Refreshing Anthropic OAuth token...');
        try {
          const newTokens = await anthropicAuth.refreshToken(creds.refreshToken);
          config.updateConfig({
            anthropicCredentials: {
              ...creds,
              accessToken: newTokens.accessToken,
              refreshToken: newTokens.refreshToken,
              expiresAt: newTokens.expiresAt
            }
          });
          console.log('[Gateway] Anthropic OAuth token refreshed');
        } catch (err) {
          console.error('[Gateway] Refresh failed:', err.message);
          return false;
        }
      }
      return true;
    }
    return false;
  }

  if (targetProvider === 'openai-codex') {
    const creds = configState.openaiCodexCredentials;
    if (!creds) return false;
    
    if (openaiCodexAuth.isTokenExpired(creds.expiresAt)) {
      console.log('[Gateway] Refreshing OpenAI Codex OAuth token...');
      try {
        const newTokens = await openaiCodexAuth.refreshToken(creds.refreshToken);
        const newCreds = {
           ...creds,
           accessToken: newTokens.accessToken, 
           refreshToken: newTokens.refreshToken,
           expiresAt: newTokens.expiresAt
        };
        
        if (newTokens.accountId) {
             newCreds.accountId = newTokens.accountId;
        }
        config.updateConfig({ openaiCodexCredentials: newCreds });
        console.log('[Gateway] OpenAI Codex OAuth token refreshed');
      } catch (err) {
        console.error('[Gateway] OpenAI Codex Refresh failed:', err.message);
        return false;
      }
    }
    return true;
  }

  return false;
}

// Initialize memory store
let memoryStore = null;
let gatewayState = 'preparing';
try {
  const defaultDbPath = path.join(process.env.HOME || process.cwd(), '.maximus', 'memory.db');
  memoryStore = createMemoryStore({
    dbPath: process.env.MEMORY_DB_PATH || defaultDbPath
  });
  if (memoryStore.schemaInfo?.ftsAvailable) {
    console.log('[Gateway] Memory index ready (fts enabled)');
  } else if (memoryStore.schemaInfo?.ftsError) {
    console.warn(`[Gateway] Memory index ready (fts disabled): ${memoryStore.schemaInfo.ftsError}`);
  } else {
    console.log('[Gateway] Memory index ready');
  }

  cronStore = initCron({ 
    memoryStore, 
    getConfigState: config.getConfigState,
    onNotify: async ({ sessionId, text, jobName }) => {
      const normalizedSessionId = resolveSessionId(sessionId);
      const state = sessionStates.get(normalizedSessionId);
      if (!text) {
        return;
      }
      let cronRequestContext = null;
      const sessionWorkspaceUuid = getSessionWorkspaceUuid(normalizedSessionId);
      if (sessionWorkspaceUuid) {
        const workspaceContextResult = await getWorkspaceRuntimeContext(sessionWorkspaceUuid, { touch: true });
        if (workspaceContextResult.ok) {
          cronRequestContext = {
            sessionId: normalizedSessionId,
            ...workspaceContextResult.context
          };
        }
      }
      if (state?.busy) {
        enqueueCronMessage(normalizedSessionId, {
          content: text,
          meta: { job: jobName || null, hidden: true },
          requestContext: cronRequestContext
        });
        return;
      }
      await triggerCronMessage(
        normalizedSessionId,
        text,
        { job: jobName || null, hidden: true },
        cronRequestContext
      );
    }
  });
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.warn(`[Gateway] Memory index unavailable: ${message}`);
}

// Load latest provider stats from previous sessions on startup
if (memoryStore?.getLatestProviderStatsAnySession) {
  console.log('[Gateway] Loading previous session stats...');

  const loadProviderStats = (provider, statsKey) => {
    try {
      const latest = memoryStore.getLatestProviderStatsAnySession(provider);
      if (latest) {
        if (latest.usage) {
          runtimeStats[statsKey].usage = latest.usage;
          console.log(`[Gateway] Loaded ${provider} usage from previous session`);
        }
        if (latest.limits) {
          runtimeStats[statsKey].limits = latest.limits;
          console.log(`[Gateway] Loaded ${provider} limits from previous session`);
        }
        if (latest.accumulatedUsage) {
          runtimeStats[statsKey].accumulatedUsage = latest.accumulatedUsage;
          console.log(`[Gateway] Loaded ${provider} accumulated usage from previous session`);
        }
      }
    } catch (err) {
      console.warn(`[Gateway] Failed to load ${provider} stats:`, err.message);
    }
  };

  loadProviderStats('anthropic', 'anthropic');
  loadProviderStats('openai-codex', 'openaiCodex');
  loadProviderStats('ollama', 'ollama');

  console.log('[Gateway] Provider stats loaded.');
}

// Snapshot helpers
function injectWorkspaceIntoConfigSnapshot(snapshot, sessionId) {
  const workspace = getWorkspaceSnapshot(sessionId);
  return {
    ...snapshot,
    system: {
      ...(snapshot.system || {}),
      paths: {
        ...((snapshot.system && snapshot.system.paths) || {}),
        workspaceDir: workspace.globalPath,
        effectiveWorkspaceDir: workspace.path,
        workspaceScope: workspace.scope
      }
    }
  };
}

function injectWorkspaceIntoSettingsSnapshot(snapshot, sessionId) {
  const workspace = getWorkspaceSnapshot(sessionId);
  return {
    ...snapshot,
    system: {
      ...(snapshot.system || {}),
      paths: {
        ...((snapshot.system && snapshot.system.paths) || {}),
        workspaceDir: workspace.globalPath,
        effectiveWorkspaceDir: workspace.path,
        workspaceScope: workspace.scope
      }
    }
  };
}

function sendConfig(ws) {
  const messenger = new ClientMessenger(ws);
  const runtimeState = buildRuntimeState(ws.sessionId);
  const snapshot = config.buildConfigSnapshot(runtimeState);
  messenger.config(injectWorkspaceIntoConfigSnapshot(snapshot, ws.sessionId));
}

function sendCatalog(ws) {
  const messenger = new ClientMessenger(ws);
  const runtimeState = buildRuntimeState(ws.sessionId);
  messenger.catalog(config.buildCatalogSnapshot(runtimeState));
}

function setGatewayState(state, message = null) {
  gatewayState = state;
  broadcastEvent('gatewayState', {
    state,
    message: message || (state === 'ready' ? 'Gateway ready.' : 'Gateway preparing memory.')
  });
}

function sendReloadRequest(message) {
  console.log(`[Gateway] Reload requested: ${message}`);
  broadcastEvent('reloadRequest', { message });
}

// External Skills helpers (legacy compatibility)
function buildSkillContext(skillIds) {
  if (!skillIds || skillIds.length === 0) return '';
  
  const sections = ['Relevant Skills:'];
  
  for (const skillId of skillIds) {
    const skill = externalSkills.getSkillById(skillId);
    if (!skill) continue;
    
    const docContent = externalSkills.getSkillDoc(skillId);
    if (!docContent) continue;
    
    // Extract overview section (first 500 chars or first paragraph)
    const overviewMatch = docContent.match(/## Overview\s*\n([^#]+)/);
    const overview = overviewMatch ? overviewMatch[1].trim().slice(0, 300) : '';
    
    sections.push(`\n--- ${skill.name} ---`);
    sections.push(`Description: ${skill.description}`);
    if (overview) sections.push(`Overview: ${overview}`);
    if (skill.entrypoints && skill.entrypoints[0]) {
      sections.push(`Example: ${skill.entrypoints[0].command}`);
    }
  }
  
  return sections.join('\n');
}

function getDocsList() {
  // Return external skills as docs list for UI
  try {
    const skills = externalSkills.getSkillsList();
    return skills.map(skill => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      docPath: skill.docPath,
      keywords: skill.keywords || []
    }));
  } catch (err) {
    return [];
  }
}

async function reingestDocByName(name, targetMemoryStore = memoryStore) {
  // Re-ingest by skill ID
  return externalSkills.reingestSkill(targetMemoryStore, name);
}

async function bootstrapDocsIfNeeded() {
  // Use new external skills bootstrap
  const result = await externalSkills.bootstrapSkills(memoryStore);
  if (!result.success) {
    console.warn(`[Gateway] Skills bootstrap: ${result.error}`);
  }
}

/**
 * Purge memory database and restart
 * Destructive operation - requires confirmation token
 */
async function purgeMemory() {
  if (!memoryStore) {
    return { success: false, error: 'Memory store not initialized' };
  }

  try {
    const dbPath = process.env.MEMORY_DB_PATH || 
      path.join(process.env.HOME || process.cwd(), '.maximus', 'memory.db');
    
    console.log('[Memory] Starting purge...');
    
    // Close DB connection if possible
    try {
      memoryStore.db.close();
      console.log('[Memory] Database connection closed');
    } catch (err) {
      console.warn('[Memory] Could not close DB cleanly:', err.message);
    }

    // Delete DB files
    const filesToDelete = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
    for (const file of filesToDelete) {
      try {
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
          console.log(`[Memory] Deleted: ${path.basename(file)}`);
        }
      } catch (err) {
        console.warn(`[Memory] Could not delete ${file}:`, err.message);
      }
    }

    // Recreate memory store
    memoryStore = createMemoryStore({ dbPath });
    console.log('[Memory] New memory store created');

    // Re-apply awareness bootstrap
    await applyAwareness(memoryStore, setGatewayState);
    console.log('[Memory] Awareness bootstrap complete');

    // Re-bootstrap skills
    await externalSkills.bootstrapSkills(memoryStore);
    console.log('[Memory] Skills bootstrap complete');

    return { success: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[Memory] Purge failed:', message);
    return { success: false, error: message };
  }
}

// Apply self-awareness bootstrap
applyAwareness(memoryStore, setGatewayState).catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.warn(`[Gateway] Memory bootstrap failed: ${message}`);
  setGatewayState('ready', 'Gateway ready.');
});

bootstrapDocsIfNeeded().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.warn(`[Gateway] Docs bootstrap failed: ${message}`);
});

async function runCommand(sessionId, message, requestContext = null) {
  const normalizedSessionId = resolveSessionId(sessionId);
  const activeRequestContext = requestContext || {};
  const activeMemoryStore = activeRequestContext.memoryStore || memoryStore;
  const activeCronStore = activeRequestContext.cronStore || cronStore;
  const activeWorkspaceDir = activeRequestContext.workspaceDir || getEffectiveWorkspaceDir(normalizedSessionId);
  let commandResult = null;
  const events = [];
  const ws = createVirtualSocket(normalizedSessionId, events);
  ws.requestContext = {
    ...activeRequestContext,
    sessionId: normalizedSessionId,
    workspaceDir: activeWorkspaceDir,
    memoryStore: activeMemoryStore,
    cronStore: activeCronStore
  };
  const messenger = new ClientMessenger(ws);

  if (!sessionStates.has(normalizedSessionId)) {
    sessionStates.set(normalizedSessionId, { busy: false, queue: [] });
  }

  try {
    const configState = config.getConfigState();
    switch (message.type) {
      case 'ping':
        messenger.pong(config.buildStatusSnapshot({ lastOllamaStatus: config.getLastOllamaStatus() }));
        break;
      case 'getConfig':
        sendConfig(ws);
        break;
      case 'getCatalog':
        await config.refreshOllamaStatus();
        sendCatalog(ws);
        break;
      case 'getSession': {
        const history = activeMemoryStore?.listMessages(normalizedSessionId) || [];
        messenger.session({
          sessionId: normalizedSessionId,
          messages: history.map((row) => ({
            role: row.role,
            content: row.content,
            meta: row.meta
          }))
        });
        break;
      }
      case 'getWorkspace':
        messenger.workspace(getWorkspaceSnapshot(normalizedSessionId));
        break;
      case 'setWorkspace': {
        const result = setWorkspaceDirectory(
          normalizedSessionId,
          message.path || message.workspaceDir,
          message.scope || 'session'
        );
        if (!result.success) {
          messenger.error(result.error || 'Failed to set workspace');
          break;
        }
        messenger.workspace(result.workspace);
        sendConfig(ws);
        break;
      }
      case 'activateWorkspace': {
        const result = await activateWorkspaceForSession(
          normalizedSessionId,
          message.path || message.workspaceDir
        );
        if (!result.success) {
          messenger.error(result.error || 'Failed to activate workspace');
          break;
        }
        messenger.workspace(result.workspace);
        sendConfig(ws);
        break;
      }
      case 'getWorkspaces': {
        const registryCheck = requireWorkspaceRegistry();
        if (!registryCheck.ok) {
          messenger.error(registryCheck.error);
          break;
        }
        messenger.workspaces(memoryStore.listWorkspaces());
        break;
      }
      case 'requestReload':
        sendReloadRequest(message.message || 'Please reload the client.');
        break;
      case 'sendMessage':
      case 'chat': {
        const content = message.content || message.messages?.[0]?.content || '';
        await handleChat(
          ws,
          { type: 'chat', messages: [{ role: 'user', content }], content },
          configState,
          messenger,
          null,
          ws.requestContext
        );
        break;
      }
      case 'setProvider':
        config.updateProvider(message.provider);
        if (message.provider === 'ollama') {
          await config.refreshOllamaStatus();
        }
        messenger.providerSet(message.provider);
        sendConfig(ws);
        break;
      case 'setModel': {
        const model = message.model || message.modelId;
        const providerId = message.provider || message.providerId || configState.provider;
        if (!model || !providerId) {
          messenger.error('Model and provider are required');
          break;
        }
        const validation = config.validateProviderAndModel(providerId, model);
        if (!validation.valid) {
          messenger.error(validation.error || 'Invalid model selection');
          break;
        }
        config.updateProviderModel(providerId, model);
        if (providerId === configState.provider) {
          config.updateConfig({ currentModel: model });
        }
        messenger.modelSet(true, model, providerId);
        sendConfig(ws);
        break;
      }
      case 'setApiKey': {
        const keyType = detectCredentialType(message.apiKey);
        if (keyType !== 'apiKey') {
          messenger.error('Unknown key format. Expected sk-ant-api...');
          break;
        }
        config.updateConfig({
          anthropicCredentials: { type: 'apiKey', apiKey: message.apiKey }
        });
        if (!configState.provider) {
          config.updateProvider('anthropic');
        }
        messenger.apiKeySet(true, 'anthropic');
        sendConfig(ws);
        break;
      }
      case 'setBraveApiKey': {
        const apiKey = typeof message.apiKey === 'string' ? message.apiKey.trim() : '';
        if (!apiKey) {
          messenger.braveApiKeySet(false);
          break;
        }
        config.updateSystemConfig({ web: { search: { brave_api_key: apiKey } } });
        messenger.braveApiKeySet(true);
        sendConfig(ws);
        break;
      }
      case 'startOAuthFlow': {
        const providerToAuth = message.provider || 'claude-code';
        let url;
        let verifier;
        let state;

        if (providerToAuth === 'anthropic') {
          messenger.error('Anthropic provider no longer supports OAuth. Use Claude Code provider.');
          break;
        }
        if (providerToAuth === 'openai-codex') {
          const result = await openaiCodexAuth.getAuthorizationUrl();
          url = result.url;
          verifier = result.verifier;
          state = result.state;
        } else if (providerToAuth === 'claude-code') {
          const result = await anthropicAuth.getAuthorizationUrl();
          url = result.url;
          verifier = result.verifier;
        } else {
          messenger.error(`Unknown OAuth provider: ${providerToAuth}`);
          break;
        }

        pendingOAuth = { verifier, state, provider: providerToAuth };
        messenger.oauthUrl(url);
        break;
      }
      case 'completeOAuthFlow': {
        if (!pendingOAuth) {
          messenger.error('No pending OAuth flow');
          break;
        }

        const { code, state } = message;
        if (!code) {
          messenger.error('OAuth code is required');
          break;
        }
        if (pendingOAuth.state && state && pendingOAuth.state !== state) {
          messenger.error('OAuth state mismatch');
          break;
        }

        const providerToAuth = pendingOAuth.provider || 'claude-code';
        if (providerToAuth === 'openai-codex') {
          const tokens = await openaiCodexAuth.exchangeCodeForTokens(code, state, pendingOAuth.verifier);
          config.updateConfig({
            openaiCodexCredentials: {
              type: 'oauth',
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
              expiresAt: tokens.expiresAt,
              accountId: tokens.accountId
            }
          });
          if (!configState.provider) {
            config.updateProvider('openai-codex');
          }
        } else if (providerToAuth === 'claude-code') {
          const tokens = await anthropicAuth.exchangeCodeForTokens(code, state, pendingOAuth.verifier);
          config.updateConfig({
            claudeCodeCredentials: {
              type: 'oauth',
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
              expiresAt: tokens.expiresAt
            }
          });
          if (!configState.provider) {
            config.updateProvider('claude-code');
          }
        } else {
          messenger.error(`Unknown OAuth provider: ${providerToAuth}`);
          break;
        }

        pendingOAuth = null;
        messenger.apiKeySet(true, providerToAuth);
        sendConfig(ws);
        break;
      }
      case 'clearOAuthCredentials': {
        const providerToClear = message.provider || 'claude-code';
        if (providerToClear === 'openai-codex') {
          config.updateConfig({ openaiCodexCredentials: null });
        } else if (providerToClear === 'claude-code') {
          config.updateConfig({ claudeCodeCredentials: null });
        } else if (providerToClear === 'anthropic') {
          messenger.error('Anthropic provider uses API key authentication. Use clearApiKey.');
          break;
        } else {
          messenger.error(`Unknown OAuth provider: ${providerToClear}`);
          break;
        }
        messenger.credentialsCleared(providerToClear);
        sendConfig(ws);
        break;
      }
      case 'clearApiKey': {
        const providerToClear = message.provider || 'anthropic';
        if (providerToClear !== 'anthropic') {
          messenger.error(`Unknown provider for API key: ${providerToClear}`);
          break;
        }
        config.updateConfig({ anthropicCredentials: null });
        messenger.credentialsCleared(providerToClear);
        sendConfig(ws);
        break;
      }
      case 'checkApiKey': {
        const providerToCheck = message.provider || 'anthropic';
        const current = config.getConfigState();
        const configuredByProvider = {
          anthropic: !!current.anthropicCredentials,
          'claude-code': !!current.claudeCodeCredentials,
          'openai-codex': !!current.openaiCodexCredentials,
          ollama: !!current.ollamaConfig?.model
        };
        messenger.apiKeyStatus(providerToCheck, !!configuredByProvider[providerToCheck]);
        break;
      }
      case 'authResponse': {
        const { requestId, authorized, reason } = message;
        const resolver = global.__pendingAuthResolvers?.get(requestId);
        if (resolver) {
          resolver.resolve({ authorized, reason });
          global.__pendingAuthResolvers.delete(requestId);
        }

        const pendingOp = global.__pendingAuthOperations?.get(requestId);
        if (pendingOp) {
          const {
            sessionId: pendingSessionId,
            toolName,
            targetDir,
            originalReason
          } = pendingOp;

          if (activeMemoryStore && toolName && targetDir) {
            activeMemoryStore.setPermission(toolName, targetDir, {
              authorized: !!authorized,
              reason: reason || originalReason || 'User response'
            });
          }

          if (authorized) {
            const authEventContent = `[AUTHORIZATION EVENT]\nAuthorization granted for ${toolName} on ${targetDir}.\nThe user has approved your request: \"${originalReason || reason || ''}\"\n\nPlease retry your previous file operation now.\n[/AUTHORIZATION EVENT]`;
            const targetSessionId = resolveSessionId(pendingSessionId || normalizedSessionId);
            const targetWs = createVirtualSocket(targetSessionId);
            const targetMessenger = new ClientMessenger(targetWs);
            targetMessenger.pushMessage(authEventContent, { source: 'authorization', hidden: true });
            await handleChat(
              targetWs,
              { type: 'chat', messages: [{ role: 'user', content: authEventContent }], sessionId: targetSessionId },
              config.getConfigState(),
              targetMessenger,
              { hidden: true, source: 'authorization' },
              ws.requestContext
            );
          }

          global.__pendingAuthOperations?.delete(requestId);
        }

        break;
      }
      case 'getDocs':
        messenger.docsList(getDocsList());
        break;
      case 'reingestDoc': {
        const name = typeof message.name === 'string' ? message.name : '';
        const result = await reingestDocByName(name, activeMemoryStore);
        messenger.reingestResult(name, result.success);
        break;
      }
      case 'reingestAllDocs': {
        const result = await externalSkills.bootstrapSkills(activeMemoryStore, { force: true });
        messenger.reingestAllResult(result.success, result.results?.ingested?.length || 0);
        break;
      }
      case 'requestPurgeMemory': {
        const token = crypto.randomUUID();
        pendingPurgeToken = token;
        pendingPurgeExpiry = Date.now() + PURGE_TOKEN_TTL_MS;
        messenger.purgeToken(token);
        break;
      }
      case 'purgeMemory': {
        const { token } = message;
        if (!pendingPurgeToken || pendingPurgeToken !== token || Date.now() > pendingPurgeExpiry) {
          pendingPurgeToken = null;
          pendingPurgeExpiry = null;
          messenger.purgeResult(false, 0);
          break;
        }

        pendingPurgeToken = null;
        pendingPurgeExpiry = null;
        const purgeResult = await purgeMemory();
        messenger.purgeResult(purgeResult.success, purgeResult.deleted || 0);
        if (purgeResult.success) {
          sendReloadRequest('Memory has been purged and gateway restarted. Please reload.');
        }
        break;
      }
      case 'getProviders': {
        await config.refreshOllamaStatus();
        const currentConfig = config.getConfigState();
        const providersConfig = config.getProvidersConfig();
        const allProviders = [
          {
            id: 'anthropic',
            label: 'Anthropic',
            configured: !!currentConfig.anthropicCredentials,
            authType: currentConfig.anthropicCredentials?.type || null,
            enabled: providersConfig.anthropic?.enabled !== false
          },
          {
            id: 'claude-code',
            label: 'Claude Code',
            configured: !!currentConfig.claudeCodeCredentials,
            authType: currentConfig.claudeCodeCredentials?.type || null,
            enabled: providersConfig['claude-code']?.enabled !== false
          },
          {
            id: 'openai-codex',
            label: 'OpenAI Codex',
            configured: !!currentConfig.openaiCodexCredentials,
            enabled: providersConfig['openai-codex']?.enabled !== false
          },
          {
            id: 'ollama',
            label: 'Ollama',
            reachable: config.getLastOllamaStatus()?.reachable ?? null,
            error: config.getLastOllamaStatus()?.error || null,
            model: currentConfig.ollamaConfig.model,
            enabled: providersConfig.ollama?.enabled !== false
          }
        ];
        messenger.providers(allProviders.filter((provider) => provider.enabled));
        break;
      }
      case 'setOllamaModel': {
        const model = message.model;
        if (!model) {
          messenger.error('Model is required');
          break;
        }
        config.updateConfig({
          ollamaConfig: {
            ...config.getConfigState().ollamaConfig,
            model
          }
        });
        messenger.ollamaModelSet(true, model);
        sendConfig(ws);
        break;
      }
      case 'getSettings': {
        await config.refreshOllamaStatus();
        const runtimeState = buildRuntimeState(normalizedSessionId);
        const settingsPayload = injectWorkspaceIntoSettingsSnapshot(
          config.buildSettingsSnapshot(runtimeState),
          normalizedSessionId
        );
        messenger.settings(settingsPayload);
        break;
      }
      case 'getHistory': {
        const history = activeMemoryStore?.listMessages(normalizedSessionId) || [];
        messenger.history(history.map((row) => ({
          role: row.role,
          content: row.content,
          meta: row.meta
        })));
        break;
      }
      case 'createCronJob': {
        if (!activeCronStore) {
          messenger.error('Cron subsystem not available');
          break;
        }
        const schedule = typeof message.schedule === 'string' ? message.schedule.trim() : '';
        if (!schedule) {
          messenger.error('schedule is required');
          break;
        }
        const payload = (message.payload && typeof message.payload === 'object' && !Array.isArray(message.payload))
          ? { ...message.payload }
          : {};
        if (typeof message.message === 'string' && message.message.trim() && !payload.message) {
          payload.message = message.message.trim();
        }
        if (!payload.sessionId) {
          payload.sessionId = normalizedSessionId;
        }
        if (!payload.notify) {
          payload.notify = 'assistant';
        }
        const jobId = activeCronStore.createJob({
          name: message.name,
          schedule,
          timezone: message.timezone,
          payload,
          enabled: message.enabled !== false,
          max_retries: message.max_retries,
          retry_backoff_ms: message.retry_backoff_ms
        });
        const created = (activeCronStore.listJobs() || []).find((job) => job.id === jobId) || null;
        commandResult = { success: true, jobId, job: created };
        break;
      }
      case 'listCronJobs': {
        if (!activeCronStore) {
          messenger.error('Cron subsystem not available');
          break;
        }
        commandResult = { success: true, jobs: activeCronStore.listJobs() || [] };
        break;
      }
      case 'disableCronJob': {
        if (!activeCronStore) {
          messenger.error('Cron subsystem not available');
          break;
        }
        const jobId = typeof message.jobId === 'string' ? message.jobId.trim() : '';
        if (!jobId) {
          messenger.error('jobId is required');
          break;
        }
        const updated = activeCronStore.disableJob(jobId);
        if (!updated) {
          messenger.error('Cron job not found');
          break;
        }
        commandResult = { success: true, jobId };
        break;
      }
      case 'getModels': {
        const providerId = message.provider || configState.provider;
        if (!providerId) {
          messenger.error('No provider specified');
          break;
        }
        const models = config.getProviderModels(providerId);
        messenger.models(models, providerId);
        break;
      }
      default:
        messenger.error(`Unknown: ${message.type}`);
        break;
    }
  } catch (err) {
    messenger.error(err instanceof Error ? err.message : String(err));
  }

  return {
    sessionId: normalizedSessionId,
    events,
    ...(commandResult ? { result: commandResult } : {})
  };
}

function resolveSessionId(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  config.ensureSessionId();
  return config.getConfigState().lastSessionId;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Workspace-UUID'
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 5_000_000) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function getEventByType(events, type) {
  if (!Array.isArray(events) || !type) return null;
  return events.find((event) => event?.type === type) || null;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    sendJson(res, 200, { ok: true });
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, state: gatewayState });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      const sessionId = resolveSessionId(url.searchParams.get('sessionId'));
      await config.refreshOllamaStatus();
      const runtimeState = buildRuntimeState(sessionId);
      const snapshot = config.buildConfigSnapshot(runtimeState);
      sendJson(res, 200, { sessionId, config: injectWorkspaceIntoConfigSnapshot(snapshot, sessionId) });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/catalog') {
      const sessionId = resolveSessionId(url.searchParams.get('sessionId'));
      await config.refreshOllamaStatus();
      const runtimeState = buildRuntimeState(sessionId);
      sendJson(res, 200, { sessionId, catalog: config.buildCatalogSnapshot(runtimeState) });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/session') {
      const sessionId = resolveSessionId(url.searchParams.get('sessionId'));
      const contextResult = await resolveOperationalRequestContext(req, sessionId, { required: false });
      if (!contextResult.ok) {
        sendJson(res, contextResult.status || 403, { error: contextResult.error || 'Forbidden' });
        return;
      }
      req.workspaceContext = contextResult.context;
      const history = req.workspaceContext.memoryStore?.listMessages(sessionId) || [];
      sendJson(res, 200, {
        sessionId,
        session: history.map((row) => ({
          role: row.role,
          content: row.content,
          meta: row.meta
        }))
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/history') {
      const sessionId = resolveSessionId(url.searchParams.get('sessionId'));
      const contextResult = await resolveOperationalRequestContext(req, sessionId, { required: true });
      if (!contextResult.ok) {
        sendJson(res, contextResult.status || 403, { error: contextResult.error || 'Forbidden' });
        return;
      }
      req.workspaceContext = contextResult.context;
      const result = await runCommand(sessionId, { type: 'getHistory' }, req.workspaceContext);
      const historyEvent = getEventByType(result.events, 'history');
      sendJson(res, 200, {
        sessionId,
        history: historyEvent?.messages || []
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/providers') {
      const sessionId = resolveSessionId(url.searchParams.get('sessionId'));
      const result = await runCommand(sessionId, { type: 'getProviders' });
      const providersEvent = getEventByType(result.events, 'providers');
      sendJson(res, 200, { sessionId, providers: providersEvent?.providers || [] });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/models') {
      const sessionId = resolveSessionId(url.searchParams.get('sessionId'));
      const provider = url.searchParams.get('provider');
      const result = await runCommand(sessionId, { type: 'getModels', provider });
      const modelsEvent = getEventByType(result.events, 'models');
      sendJson(res, 200, { sessionId, provider: modelsEvent?.provider || provider || null, models: modelsEvent?.models || [] });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/settings') {
      const sessionId = resolveSessionId(url.searchParams.get('sessionId'));
      const result = await runCommand(sessionId, { type: 'getSettings' });
      const settingsEvent = getEventByType(result.events, 'settings');
      sendJson(res, 200, { sessionId, settings: settingsEvent || null });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/workspace') {
      const sessionId = resolveSessionId(url.searchParams.get('sessionId'));
      sendJson(res, 200, { sessionId, workspace: getWorkspaceSnapshot(sessionId) });
      return;
    }

    if (req.method === 'PUT' && pathname === '/api/workspace') {
      const body = await readJsonBody(req);
      const sessionId = resolveSessionId(body.sessionId);
      const result = setWorkspaceDirectory(sessionId, body.path || body.workspaceDir, body.scope || 'session');
      if (!result.success) {
        sendJson(res, 400, { error: result.error || 'Failed to set workspace' });
        return;
      }
      sendJson(res, 200, { sessionId, workspace: result.workspace });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/workspace/activate') {
      const body = await readJsonBody(req);
      const sessionId = resolveSessionId(body.sessionId);
      const result = await activateWorkspaceForSession(sessionId, body.path || body.workspaceDir);
      if (!result.success) {
        sendJson(res, 400, { error: result.error || 'Failed to activate workspace' });
        return;
      }
      sendJson(res, 200, {
        sessionId,
        workspace: {
          uuid: result.workspace.uuid,
          folderPath: result.workspace.folderPath || result.workspace.path,
          createdAt: result.workspace.createdAt,
          lastAccessedAt: result.workspace.lastAccessedAt
        }
      });
      return;
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/workspace/')) {
      const workspaceUuid = decodeURIComponent(pathname.slice('/api/workspace/'.length));
      if (!workspaceUuid || workspaceUuid === 'activate') {
        sendJson(res, 400, { error: 'workspace UUID is required' });
        return;
      }
      const sessionId = resolveSessionId(url.searchParams.get('sessionId'));
      const contextResult = await resolveOperationalRequestContext(req, sessionId, { required: true });
      if (!contextResult.ok) {
        sendJson(res, contextResult.status || 403, { error: contextResult.error || 'Forbidden' });
        return;
      }
      req.workspaceContext = contextResult.context;

      const deletion = await deleteWorkspaceByUuid(workspaceUuid, req.workspaceContext.workspaceUuid);
      if (!deletion.success) {
        sendJson(res, deletion.status || 500, { error: deletion.error || 'Failed to delete workspace' });
        return;
      }
      sendJson(res, 200, {
        sessionId,
        deleted: true,
        workspace: {
          uuid: deletion.workspace.uuid,
          folderPath: deletion.workspace.folderPath
        },
        deletedFiles: deletion.deletedFiles
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/workspaces') {
      const registryCheck = requireWorkspaceRegistry();
      if (!registryCheck.ok) {
        sendJson(res, 503, { error: registryCheck.error });
        return;
      }
      sendJson(res, 200, { workspaces: memoryStore.listWorkspaces() });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/docs') {
      const sessionId = resolveSessionId(url.searchParams.get('sessionId'));
      const result = await runCommand(sessionId, { type: 'getDocs' });
      const docsEvent = getEventByType(result.events, 'docsList');
      sendJson(res, 200, { sessionId, docs: docsEvent?.docs || [] });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      const sessionId = resolveSessionId(url.searchParams.get('sessionId'));
      const contextResult = await resolveOperationalRequestContext(req, sessionId, { required: true });
      if (!contextResult.ok) {
        sendJson(res, contextResult.status || 403, { error: contextResult.error || 'Forbidden' });
        return;
      }
      req.workspaceContext = contextResult.context;
      const after = Number(url.searchParams.get('after') || '0');
      const limit = Number(url.searchParams.get('limit') || '100');
      const eventData = listSessionEvents(sessionId, after, limit);
      sendJson(res, 200, eventData);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/message') {
      const body = await readJsonBody(req);
      if (typeof body.content !== 'string' || !body.content.trim()) {
        sendJson(res, 400, { error: 'content is required' });
        return;
      }
      const sessionId = resolveSessionId(body.sessionId);
      const contextResult = await resolveOperationalRequestContext(req, sessionId, { required: true });
      if (!contextResult.ok) {
        sendJson(res, contextResult.status || 403, { error: contextResult.error || 'Forbidden' });
        return;
      }
      req.workspaceContext = contextResult.context;
      const result = await runCommand(sessionId, {
        type: 'sendMessage',
        content: body.content
      }, req.workspaceContext);
      const assistantText = result.events
        .filter((evt) => evt.type === 'streamChunk' && typeof evt.content === 'string')
        .map((evt) => evt.content)
        .join('');
      sendJson(res, 200, { sessionId, assistantText, events: result.events });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/provider') {
      const body = await readJsonBody(req);
      const sessionId = resolveSessionId(body.sessionId);
      const result = await runCommand(sessionId, { type: 'setProvider', provider: body.provider });
      sendJson(res, 200, { sessionId, events: result.events });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/model') {
      const body = await readJsonBody(req);
      const sessionId = resolveSessionId(body.sessionId);
      const result = await runCommand(sessionId, {
        type: 'setModel',
        provider: body.provider,
        model: body.model
      });
      sendJson(res, 200, { sessionId, events: result.events });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rpc') {
      const body = await readJsonBody(req);
      const sessionId = resolveSessionId(body.sessionId);
      const contextResult = await resolveOperationalRequestContext(req, sessionId, { required: true });
      if (!contextResult.ok) {
        sendJson(res, contextResult.status || 403, { error: contextResult.error || 'Forbidden' });
        return;
      }
      req.workspaceContext = contextResult.context;
      const result = await runCommand(sessionId, body, req.workspaceContext);
      sendJson(res, 200, result);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, () => {
  console.log(`[Gateway] REST server running on http://localhost:${PORT}`);
});

/**
 * Handle chat message
 * Refactored to use providers and services subsystems
 */
async function handleChat(ws, message, configState, messenger, meta = null, requestContext = null) {
  const activeRequestContext = requestContext || ws.requestContext || null;
  const requestMemoryStore = activeRequestContext?.memoryStore || memoryStore;
  const requestCronStore = activeRequestContext?.cronStore || cronStore;
  const requestWorkspaceDir = activeRequestContext?.workspaceDir || getEffectiveWorkspaceDir(ws.sessionId);

  const provider = configState.provider;
  if (!provider) {
    messenger.error('No provider selected');
    return;
  }

  // Validate provider is enabled
  if (!config.isProviderEnabled(provider)) {
    messenger.notification(
      'Provider Unavailable',
      `The selected provider '${provider}' is currently disabled. Please select a different provider.`,
      'provider-disabled'
    );
    messenger.error(`Provider '${provider}' is disabled`);
    return;
  }

  // Validate model if one is selected
  const currentModel = configState.currentModel;
  if (currentModel) {
    const validation = config.validateProviderAndModel(provider, currentModel);
    if (!validation.valid) {
      messenger.notification(
        'Model Unavailable',
        validation.error || 'The selected model is not supported by this provider. Please select a different model.',
        'model-unavailable'
      );
      messenger.error(validation.error || 'Invalid model selection');
      return;
    }
  }

  const state = sessionStates.get(ws.sessionId) || { busy: false, queue: [] };
  state.busy = true;
  sessionStates.set(ws.sessionId, state);

  const incomingMessages = Array.isArray(message.messages) ? message.messages : [];
  const inboundUserMessage = [...incomingMessages].reverse().find((msg) => msg.role === 'user' && msg.content);
  const inboundUserContent = inboundUserMessage?.content || message.content;
  let baseMessages = incomingMessages.length
    ? incomingMessages
    : [{ role: 'user', content: message.content }];

  if (requestMemoryStore) {
    const history = requestMemoryStore.listMessages(ws.sessionId) || [];
    baseMessages = history
      .filter((row) => !row.meta?.hidden)
      .map((row) => ({ role: row.role, content: row.content }));
    if (inboundUserContent) {
      const last = baseMessages[baseMessages.length - 1];
      if (!last || last.role !== 'user' || last.content !== inboundUserContent) {
        baseMessages = [...baseMessages, { role: 'user', content: inboundUserContent }];
      }
    }
  }

  const lastUserMessage = [...baseMessages].reverse().find((msg) => msg.role === 'user');
  const userText = lastUserMessage?.content;
  let memoryText = '';
  let outboundMessages = baseMessages;

  // Onboarding handling (memory-based)
  const includeOnboarding = needsOnboarding(requestMemoryStore);
  if (includeOnboarding) {
    outboundMessages = [{ role: 'user', content: ONE_TIME_USER_MESSAGE }, ...baseMessages];
  }

  const sendState = (state) => {
    if (!state) return;
    setGatewayState(state, state === 'ready' ? 'Gateway ready.' : 'Gateway preparing memory.');
  };

  // Memory ingestion and search
  if (requestMemoryStore && typeof userText === 'string') {
    setImmediate(() => {
      requestMemoryStore.ingestText({
        sessionId: ws.sessionId,
        provider,
        role: 'user',
        text: userText,
        meta,
        onState: sendState
      }).catch(() => {});
    });

    try {
      const chunks = await requestMemoryStore.searchSimilar({
        query: userText,
        limit: 5,
        sources: ['chat', 'system'],
        maxCandidates: 500,
        onState: sendState
      });
      memoryText = buildMemoryPrompt(chunks);
    } catch (err) {
      memoryText = '';
    }

    // Keyword-based skill matching
    try {
      const matchedSkills = externalSkills.matchSkills(userText);
      if (matchedSkills.length > 0) {
        const skillContext = buildSkillContext(matchedSkills.slice(0, 3)); // Top 3 matches
        if (skillContext) {
          memoryText = memoryText ? `${skillContext}\n\n${memoryText}` : skillContext;
        }
      }
    } catch (err) {
      // Skill matching is optional
      console.warn(`[Skills] Matching failed: ${err.message}`);
    }
  }

  // Pending cron events injection (if any)
  let pendingCronEventIds = [];
  if (requestCronStore && typeof requestCronStore.listPendingEvents === 'function') {
    const pending = requestCronStore.listPendingEvents(5);
    if (pending.length) {
      pendingCronEventIds = pending.map((evt) => evt.id);
      const cronBlock = requestCronStore.formatPendingEvents(pending);
      if (cronBlock) {
        memoryText = memoryText ? `${cronBlock}\n\n${memoryText}` : cronBlock;
      }
    }
  }

  const systemPromptText = getSystemPrompt({ 
    memoryText: null,
    skills: null,
    includeOnboarding
  });

  // Route to appropriate provider
  try {
    let assistantText = '';

    switch (provider) {
      case 'anthropic':
        assistantText = await handleAnthropicChat(ws, outboundMessages, systemPromptText, memoryText, configState, messenger, {
          memoryStore: requestMemoryStore,
          cronStore: requestCronStore,
          workspaceDir: requestWorkspaceDir
        });
        break;
      case 'claude-code':
        assistantText = await handleClaudeCodeChat(ws, outboundMessages, systemPromptText, memoryText, configState, messenger, {
          memoryStore: requestMemoryStore,
          cronStore: requestCronStore,
          workspaceDir: requestWorkspaceDir
        });
        break;
      case 'ollama':
        assistantText = await handleOllamaChat(ws, outboundMessages, systemPromptText, memoryText, configState, messenger, {
          memoryStore: requestMemoryStore,
          cronStore: requestCronStore,
          workspaceDir: requestWorkspaceDir
        });
        break;
      case 'openai-codex':
        assistantText = await handleOpenAICodexChat(ws, outboundMessages, systemPromptText, memoryText, configState, messenger, {
          memoryStore: requestMemoryStore,
          cronStore: requestCronStore,
          workspaceDir: requestWorkspaceDir
        });
        break;
      default:
        throw new Error(`Unknown provider: ${provider}`);
    }

    // Ingest assistant response
    if (requestMemoryStore && assistantText) {
      setImmediate(() => {
        requestMemoryStore.ingestText({
          sessionId: ws.sessionId,
          provider,
          role: 'assistant',
          text: assistantText
        }).catch(() => {});
      });
    }

    if (requestCronStore && pendingCronEventIds.length) {
      requestCronStore.markEventsNotified(pendingCronEventIds);
    }
  } catch (err) {
    messenger.error(err.message);
  } finally {
    const updated = sessionStates.get(ws.sessionId) || { busy: false, queue: [] };
    updated.busy = false;
    sessionStates.set(ws.sessionId, updated);

    const pending = Array.isArray(updated.queue) ? updated.queue : [];
    if (pending.length) {
      const next = pending.shift();
      updated.queue = pending;
      sessionStates.set(ws.sessionId, updated);
      setImmediate(() => {
        triggerCronMessage(ws.sessionId, next.content, next.meta, next.requestContext || null).catch(() => {});
      });
    }
  }
}

/**
 * Handle Anthropic chat
 */
async function handleAnthropicChat(ws, messages, systemPrompt, memoryText, configState, messenger, requestContext = null) {
  const requestMemoryStore = requestContext?.memoryStore || memoryStore;
  const requestCronStore = requestContext?.cronStore || cronStore;
  const requestWorkspaceDir = requestContext?.workspaceDir || getEffectiveWorkspaceDir(ws.sessionId);

  if (!configState.anthropicClient) {
    messenger.error('Anthropic not configured');
    return '';
  }

  // Create tool runner with request context for file operations
  const runToolCall = createRequestToolRunner({
    memoryStore: requestMemoryStore,
    sessionId: ws.sessionId,
    provider: 'anthropic',
    ws,
    cronStore: requestCronStore,
    workspaceDir: requestWorkspaceDir
  });

  return await runAnthropicLoop({
    ws,
    client: configState.anthropicClient,
    baseMessages: messages,
    systemPrompt,
    memoryText,
    model: configState.currentModel || DEFAULT_MODEL,
    maxTokens: DEFAULT_MAX_TOKENS,
    isOAuth: false,
    runToolCall,
    memoryStore: requestMemoryStore,
    onStats: (updates) => {
      if (updates.usage) {
        runtimeStats.anthropic.usage = updates.usage;
        runtimeStats.anthropic.accumulatedUsage = accumulateUsage(runtimeStats.anthropic.accumulatedUsage, updates.usage);
      }
      if (updates.model) runtimeStats.anthropic.model = updates.model;
      if (updates.rateLimits) runtimeStats.anthropic.rateLimits = updates.rateLimits;
      if (updates.limits) runtimeStats.anthropic.limits = updates.limits;
      recordProviderStats(ws.sessionId, 'anthropic', updates, runtimeStats.anthropic.accumulatedUsage);
    }
  });
}

/**
 * Handle Claude Code chat (OAuth)
 */
async function handleClaudeCodeChat(ws, messages, systemPrompt, memoryText, configState, messenger, requestContext = null) {
  const requestMemoryStore = requestContext?.memoryStore || memoryStore;
  const requestCronStore = requestContext?.cronStore || cronStore;
  const requestWorkspaceDir = requestContext?.workspaceDir || getEffectiveWorkspaceDir(ws.sessionId);

  if (!configState.claudeCodeClient) {
    messenger.error('Claude Code not configured');
    return '';
  }

  const isValid = await ensureValidToken();
  if (!isValid) {
    messenger.error('Token expired. Re-authenticate.');
    return '';
  }

  // Create tool runner with request context for file operations
  const runToolCall = createRequestToolRunner({
    memoryStore: requestMemoryStore,
    sessionId: ws.sessionId,
    provider: 'claude-code',
    ws,
    cronStore: requestCronStore,
    workspaceDir: requestWorkspaceDir
  });

  return await runAnthropicLoop({
    ws,
    client: configState.claudeCodeClient,
    baseMessages: messages,
    systemPrompt,
    memoryText,
    model: configState.currentModel || DEFAULT_MODEL,
    maxTokens: DEFAULT_MAX_TOKENS,
    isOAuth: true,
    runToolCall,
    memoryStore: requestMemoryStore,
    onStats: (updates) => {
      if (updates.usage) {
        runtimeStats.claudeCode.usage = updates.usage;
        runtimeStats.claudeCode.accumulatedUsage = accumulateUsage(runtimeStats.claudeCode.accumulatedUsage, updates.usage);
      }
      if (updates.model) runtimeStats.claudeCode.model = updates.model;
      if (updates.rateLimits) runtimeStats.claudeCode.rateLimits = updates.rateLimits;
      if (updates.limits) runtimeStats.claudeCode.limits = updates.limits;
      recordProviderStats(ws.sessionId, 'claude-code', updates, runtimeStats.claudeCode.accumulatedUsage);
    }
  });
}

/**
 * Handle Ollama chat
 */
async function handleOllamaChat(ws, messages, systemPrompt, memoryText, configState, messenger, requestContext = null) {
  const requestMemoryStore = requestContext?.memoryStore || memoryStore;
  const requestCronStore = requestContext?.cronStore || cronStore;
  const requestWorkspaceDir = requestContext?.workspaceDir || getEffectiveWorkspaceDir(ws.sessionId);

  if (!configState.ollamaConfig.model) {
    messenger.error('No Ollama model selected');
    return '';
  }

  await config.refreshOllamaStatus();
  if (!config.getLastOllamaStatus()?.reachable) {
    messenger.error(config.getLastOllamaStatus()?.error || 'Ollama unreachable');
    return '';
  }

  // Create tool runner with request context for file operations
  const runToolCall = createRequestToolRunner({
    memoryStore: requestMemoryStore,
    sessionId: ws.sessionId,
    provider: 'ollama',
    ws,
    cronStore: requestCronStore,
    workspaceDir: requestWorkspaceDir
  });

  return await runOllamaLoop({
    ws,
    client: configState.ollamaClient,
    baseMessages: messages,
    systemPrompt,
    memoryText,
    model: configState.ollamaConfig.model,
    runToolCall,
    memoryStore: requestMemoryStore,
    onStats: (updates) => {
      if (updates.usage) {
        runtimeStats.ollama.usage = updates.usage;
        runtimeStats.ollama.accumulatedUsage = accumulateUsage(runtimeStats.ollama.accumulatedUsage, updates.usage);
      }
      recordProviderStats(ws.sessionId, 'ollama', updates, runtimeStats.ollama.accumulatedUsage);
    }
  });
}

/**
 * Handle OpenAI Codex chat
 */
async function handleOpenAICodexChat(ws, messages, systemPrompt, memoryText, configState, messenger, requestContext = null) {
  const requestMemoryStore = requestContext?.memoryStore || memoryStore;
  const requestCronStore = requestContext?.cronStore || cronStore;
  const requestWorkspaceDir = requestContext?.workspaceDir || getEffectiveWorkspaceDir(ws.sessionId);

  if (!configState.openaiCodexCredentials) {
    messenger.error('Not configured');
    return '';
  }

  const isValid = await ensureValidToken('openai-codex');
  if (!isValid) {
    messenger.error('Token expired. Re-authenticate.');
    return '';
  }
  
  // Create tool runner with request context for file operations
  const runToolCall = createRequestToolRunner({
    memoryStore: requestMemoryStore,
    sessionId: ws.sessionId,
    provider: 'openai-codex',
    ws,
    cronStore: requestCronStore,
    workspaceDir: requestWorkspaceDir
  });

  return await runOpenAICodexLoop({
    ws,
    credentials: configState.openaiCodexCredentials,
    baseMessages: messages,
    systemPrompt,
    memoryText,
    model: configState.currentModel || DEFAULT_OPENAI_CODEX_MODEL,
    runToolCall,
    memoryStore: requestMemoryStore,
    onStats: (updates) => {
      if (updates.usage) {
        runtimeStats.openaiCodex.usage = updates.usage;
        runtimeStats.openaiCodex.accumulatedUsage = accumulateUsage(runtimeStats.openaiCodex.accumulatedUsage, updates.usage);
      }
      if (updates.model) runtimeStats.openaiCodex.model = updates.model;
      if (updates.limits) runtimeStats.openaiCodex.limits = updates.limits;
      console.log('[Gateway] openai-codex stats updated:', JSON.stringify(compactProviderStatsForLog(runtimeStats.openaiCodex)));
      recordProviderStats(ws.sessionId, 'openai-codex', updates, runtimeStats.openaiCodex.accumulatedUsage);
    }
  });
}

function shutdown() {
  console.log('[Gateway] Shutting down...');
  try {
    cronStore?.stop?.();
  } catch {
    // best effort
  }
  for (const runtime of workspaceRuntimeStores.values()) {
    try {
      runtime?.cronStore?.stop?.();
    } catch {
      // best effort
    }
    try {
      runtime?.memoryStore?.db?.close?.();
    } catch {
      // best effort
    }
  }
  server.close(() => process.exit(0));
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
