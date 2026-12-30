import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { calibrateObservedLimit, formatModelName, resolveModelContextLimit } from './models.js';
import { DEFAULT_PREFS, type ContextLevel, type ContextPrefs } from './types.js';

/**
 * Ultra-lightweight, zero-SQLite transcript analyzer dedicated to hooks/context_hook.ts.
 * Avoids importing `node:sqlite`, `project_catalog`, composition breakdown, heavySteps,
 * trend sparkline, and heuristic filesystem probes so PostInvocation stays ~15-25ms.
 */

export interface FastHookSnapshot {
  sessionId: string;
  title: string;
  model: string;
  modelLabel: string;
  currentTokens: number;
  projectedNextTokens: number;
  contextLimit: number;
  pct: number;
  remainingTokens: number;
  level: ContextLevel;
  turns: number;
  checkpointsCount: number;
  cacheHitRate: number;
  estTurnsRemaining: number | null;
  archived: boolean;
  isSubagent: boolean;
}

export function getDefaultAgyRoot(): string {
  return process.env.ANTIGRAVITY_ROOT || path.join(os.homedir(), '.gemini', 'antigravity');
}

export function getDefaultDataDir(): string {
  return process.env.PLUGIN_DATA || path.join(getDefaultAgyRoot(), 'plugin_data', 'context-ring');
}

function clampPct(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function loadPrefsFast(dataDir: string): ContextPrefs {
  const file = path.join(dataDir, 'prefs.json');
  try {
    if (!fs.existsSync(file)) return { ...DEFAULT_PREFS, modelLimitOverrides: {} };
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<ContextPrefs>;
    const warnPct = clampPct(raw.warnPct ?? DEFAULT_PREFS.warnPct, 30, 95);
    const criticalPct = clampPct(Math.max(warnPct + 5, raw.criticalPct ?? DEFAULT_PREFS.criticalPct), 40, 99);
    const rawWarnTokens = raw.warnTokens === undefined ? DEFAULT_PREFS.warnTokens : Number(raw.warnTokens);
    const warnTokens =
      !Number.isFinite(rawWarnTokens) || rawWarnTokens <= 0
        ? 0
        : Math.min(1_000_000, Math.max(40_000, Math.round(rawWarnTokens)));
    const hookMode =
      raw.hookMode === 'always_compact' || raw.hookMode === 'off' || raw.hookMode === 'threshold'
        ? raw.hookMode
        : DEFAULT_PREFS.hookMode;
    const theme =
      raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'auto'
        ? raw.theme
        : DEFAULT_PREFS.theme;
    const overrides: Record<string, number> = {};
    if (raw.modelLimitOverrides && typeof raw.modelLimitOverrides === 'object') {
      for (const [k, v] of Object.entries(raw.modelLimitOverrides)) {
        const num = Number(v);
        if (k && Number.isFinite(num) && num >= 16_000 && num <= 10_000_000) {
          overrides[k] = Math.round(num);
        }
      }
    }
    return { warnPct, criticalPct, warnTokens, hookMode, theme, modelLimitOverrides: overrides };
  } catch {
    return { ...DEFAULT_PREFS, modelLimitOverrides: {} };
  }
}

function decodePbtxtFast(pbtxtPath: string): { title: string | null; archived: boolean } {
  try {
    if (!fs.existsSync(pbtxtPath)) return { title: null, archived: false };
    const raw = fs.readFileSync(pbtxtPath, 'utf-8');
    const archived = /\barchived\s*:\s*true\b/.test(raw);
    const m = raw.match(/\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (!m) return { title: null, archived };
    const escaped = m[1];
    const bytes: number[] = [];
    for (let i = 0; i < escaped.length; ) {
      if (escaped[i] === '\\' && i + 1 < escaped.length) {
        const oct = escaped.slice(i + 1, i + 4).match(/^[0-7]{3}/);
        if (oct) {
          bytes.push(parseInt(oct[0], 8));
          i += 4;
          continue;
        }
        const ch = escaped[i + 1];
        if (ch === 'n') bytes.push(10);
        else if (ch === 'r') bytes.push(13);
        else if (ch === 't') bytes.push(9);
        else bytes.push(...Buffer.from(ch, 'utf-8'));
        i += 2;
      } else {
        bytes.push(...Buffer.from(escaped[i], 'utf-8'));
        i += 1;
      }
    }
    return { title: Buffer.from(bytes).toString('utf-8').trim() || null, archived };
  } catch {
    return { title: null, archived: false };
  }
}

function isCompactedTitle(title?: string | null): boolean {
  if (!title) return false;
  return /[（(][^）)]*已(?:合流)?归档[）)]\s*$/.test(title.trim());
}

export function analyzeTranscriptFast(
  transcriptPath: string,
  sessionId: string,
  prefs: ContextPrefs,
  annDir?: string,
  fallbackModel?: string
): FastHookSnapshot | null {
  let raw = '';
  try {
    raw = fs.readFileSync(transcriptPath, 'utf-8');
  } catch {
    return null;
  }

  let lastModel = fallbackModel || 'unknown';
  let currentTokens = 0;
  let prevContextTokens = 0;
  let lastCacheReadTokens = 0;
  let lastOutputTokens = 0;
  let turns = 0;
  let turnsSinceCheckpoint = 0;
  let plannerCalls = 0;
  let checkpointsCount = 0;
  let baselineAfterCheckpoint: number | null = null;
  let trailingCheckpoint = false;
  let segCacheReadSum = 0;
  let segPromptSum = 0;
  let hasInteractiveUser = false;
  let hasAgentDelegatedInput = false;

  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.length < 10) continue;
    // Ultra-fast line pre-filter: skip GENERIC/SYSTEM_MESSAGE lines without JSON.parse!
    const isPlanner = line.includes('"PLANNER_RESPONSE"');
    const isUser = !isPlanner && line.includes('"USER_INPUT"');
    const isCp = !isPlanner && !isUser && line.includes('"CHECKPOINT"');
    if (!isPlanner && !isUser && !isCp) continue;

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === 'string' ? obj.type : '';
    if (type === 'USER_INPUT') {
      trailingCheckpoint = false;
      const source = typeof obj.source === 'string' ? obj.source : '';
      if (source === 'USER_EXPLICIT' || source === '') hasInteractiveUser = true;
      else if (source.includes('AGENT') || source.includes('SUBAGENT')) hasAgentDelegatedInput = true;
      turns += 1;
      turnsSinceCheckpoint += 1;
    } else if (type === 'PLANNER_RESPONSE') {
      trailingCheckpoint = false;
      plannerCalls += 1;
      if (typeof obj.model === 'string' && obj.model.trim()) lastModel = obj.model.trim();
      const inTok = Math.max(0, Number(obj.input_tokens || 0));
      const cacheTok = Math.max(0, Number(obj.cache_read_tokens || 0));
      const outTok = Math.max(0, Number(obj.output_tokens || 0));
      const promptCtx = inTok + cacheTok;
      if (promptCtx > 0) {
        prevContextTokens = currentTokens;
        currentTokens = promptCtx;
        lastCacheReadTokens = cacheTok;
        lastOutputTokens = outTok;
        segCacheReadSum += cacheTok;
        segPromptSum += promptCtx;
        if (baselineAfterCheckpoint === null) baselineAfterCheckpoint = promptCtx;
      }
    } else if (type === 'CHECKPOINT') {
      trailingCheckpoint = true;
      checkpointsCount += 1;
      turnsSinceCheckpoint = 0;
      baselineAfterCheckpoint = null;
      segCacheReadSum = 0;
      segPromptSum = 0;
    }
  }

  if (plannerCalls === 0 && turns === 0) return null;

  const effectiveCurrentTokens = trailingCheckpoint ? Math.min(currentTokens, 36_000) : currentTokens;
  const baseLimitInfo = resolveModelContextLimit(lastModel, prefs.modelLimitOverrides);
  const limitInfo = calibrateObservedLimit(baseLimitInfo, effectiveCurrentTokens, checkpointsCount);
  const contextLimit = limitInfo.limit;
  const pct = contextLimit > 0 ? Math.round((effectiveCurrentTokens / contextLimit) * 1000) / 10 : 0;
  const level: ContextLevel =
    pct >= prefs.criticalPct ? 'critical' : pct >= prefs.warnPct ? 'warn' : 'safe';
  const remainingTokens = Math.max(0, contextLimit - effectiveCurrentTokens);
  const projectedNextTokens = trailingCheckpoint
    ? effectiveCurrentTokens
    : effectiveCurrentTokens + lastOutputTokens;

  const lastCallCache = effectiveCurrentTokens > 0 ? (lastCacheReadTokens / effectiveCurrentTokens) * 100 : 0;
  const segCache = segPromptSum > 0 ? (segCacheReadSum / segPromptSum) * 100 : 0;
  const cacheHitRate = Math.round((lastCallCache > 0 ? lastCallCache : segCache) * 10) / 10;

  const lastDelta = !trailingCheckpoint && prevContextTokens > 0 ? effectiveCurrentTokens - prevContextTokens : 0;
  let avgPerTurn = 0;
  if (!trailingCheckpoint && turnsSinceCheckpoint >= 2 && baselineAfterCheckpoint !== null && effectiveCurrentTokens > baselineAfterCheckpoint) {
    avgPerTurn = Math.round((effectiveCurrentTokens - baselineAfterCheckpoint) / Math.max(1, turnsSinceCheckpoint - 1));
  } else if (lastDelta > 0 && lastDelta < contextLimit * 0.25) {
    avgPerTurn = lastDelta;
  } else if (turnsSinceCheckpoint > 0 && effectiveCurrentTokens > 0) {
    avgPerTurn = Math.round(effectiveCurrentTokens / Math.max(1, turnsSinceCheckpoint));
  }
  const estTurnsRemaining = avgPerTurn > 200 ? Math.max(0, Math.floor(remainingTokens / avgPerTurn)) : null;

  const pbMeta = annDir ? decodePbtxtFast(path.join(annDir, `${sessionId}.pbtxt`)) : { title: null, archived: false };
  const title = pbMeta.title || `会话 ${sessionId.slice(0, 8)}`;
  const archived = Boolean(pbMeta.archived || isCompactedTitle(title));
  const isSubagent = (turns === 0 && plannerCalls > 0) || (!hasInteractiveUser && hasAgentDelegatedInput);

  return {
    sessionId,
    title,
    model: lastModel,
    modelLabel: formatModelName(lastModel),
    currentTokens: effectiveCurrentTokens,
    projectedNextTokens,
    contextLimit,
    pct,
    remainingTokens,
    level,
    turns,
    checkpointsCount,
    cacheHitRate,
    estTurnsRemaining,
    archived,
    isSubagent,
  };
}
