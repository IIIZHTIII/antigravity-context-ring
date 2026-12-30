import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { calibrateObservedLimit, formatModelName, resolveModelContextLimit } from './models.js';
import { loadConversationCatalog, type CatalogEntry } from './project_catalog.js';

interface CachedSnapshotEntry {
  stamp: string;
  snap: ContextSnapshot | null;
}
const snapshotCache = new Map<string, CachedSnapshotEntry>();
const pbMetaCache = new Map<string, { mtimeMs: number; size: number; meta: { title: string | null; archived: boolean; exists: boolean } }>();

function decodePbtxtMetaCached(pbtxtPath: string): { title: string | null; archived: boolean; exists: boolean } {
  try {
    const st = fs.statSync(pbtxtPath);
    const cached = pbMetaCache.get(pbtxtPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.meta;
    }
    const base = decodePbtxtMeta(pbtxtPath);
    const meta = { ...base, exists: true };
    if (pbMetaCache.size > 500) pbMetaCache.clear();
    pbMetaCache.set(pbtxtPath, { mtimeMs: st.mtimeMs, size: st.size, meta });
    return meta;
  } catch {
    return { title: null, archived: false, exists: false };
  }
}
import {
  DEFAULT_PREFS,
  type CompositionBreakdown,
  type ContextLevel,
  type ContextPayload,
  type ContextPrefs,
  type ContextSnapshot,
  type HeavyStep,
  type SessionMeta,
  type TrendPoint,
} from './types.js';

export function getDefaultAgyRoot(): string {
  return process.env.ANTIGRAVITY_ROOT || path.join(os.homedir(), '.gemini', 'antigravity');
}

export function getDefaultDataDir(): string {
  return (
    process.env.PLUGIN_DATA ||
    path.join(getDefaultAgyRoot(), 'plugin_data', 'context-ring')
  );
}

export function loadPrefs(dataDir: string): ContextPrefs {
  const file = path.join(dataDir, 'prefs.json');
  try {
    if (!fs.existsSync(file)) return { ...DEFAULT_PREFS, modelLimitOverrides: {} };
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<ContextPrefs>;
    const warnPct = clampPct(raw.warnPct ?? DEFAULT_PREFS.warnPct, 30, 95);
    const criticalPct = clampPct(
      Math.max(warnPct + 5, raw.criticalPct ?? DEFAULT_PREFS.criticalPct),
      40,
      99
    );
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

export function savePrefs(dataDir: string, patch: Partial<ContextPrefs>): ContextPrefs {
  fs.mkdirSync(dataDir, { recursive: true });
  const prev = loadPrefs(dataDir);
  const mergedOverrides =
    patch.modelLimitOverrides !== undefined
      ? { ...patch.modelLimitOverrides }
      : { ...prev.modelLimitOverrides };

  const warnPct = clampPct(patch.warnPct ?? prev.warnPct, 30, 95);
  const criticalPct = clampPct(
    Math.max(warnPct + 5, patch.criticalPct ?? prev.criticalPct),
    40,
    99
  );
  const rawWarnTokens = patch.warnTokens === undefined ? prev.warnTokens : Number(patch.warnTokens);
  const warnTokens =
    !Number.isFinite(rawWarnTokens) || rawWarnTokens <= 0
      ? 0
      : Math.min(1_000_000, Math.max(40_000, Math.round(rawWarnTokens)));
  const next: ContextPrefs = {
    warnPct,
    criticalPct,
    warnTokens,
    hookMode: patch.hookMode ?? prev.hookMode,
    theme: patch.theme ?? prev.theme,
    modelLimitOverrides: mergedOverrides,
  };
  fs.writeFileSync(path.join(dataDir, 'prefs.json'), JSON.stringify(next, null, 2), 'utf-8');
  return next;
}

function clampPct(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export interface PbtxtMeta {
  title: string | null;
  archived: boolean;
}

/**
 * Decode UTF-8 title (including octal escapes like \346\241\206) and archived status from .pbtxt annotation file.
 */
export function decodePbtxtMeta(pbtxtPath: string): PbtxtMeta {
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
    const decoded = Buffer.from(bytes).toString('utf-8').trim();
    return { title: decoded || null, archived };
  } catch {
    return { title: null, archived: false };
  }
}

export function decodePbtxtTitle(pbtxtPath: string): string | null {
  return decodePbtxtMeta(pbtxtPath).title;
}

export function isCompactedTitle(title: string | null | undefined): boolean {
  if (!title) return false;
  return /[（(][^）)]*已(?:合流)?归档[）)]\s*$/.test(title.trim());
}

function cleanFallbackTitle(content: string): string | null {
  const stripped = content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return null;
  if (/@\[Quote\]/i.test(stripped)) {
    const rest = stripped.replace(/@\[Quote\]/gi, '').replace(/\s+/g, ' ').trim();
    const label = rest ? `引用 · ${rest}` : '引用追问';
    return label.slice(0, 36);
  }
  return stripped.length >= 2 ? stripped.slice(0, 36) : null;
}

export function inferProjectAndWorkspace(sampleText: string, title = ''): {
  projectHint: string;
  workspaceRoot: string | null;
} {
  let workspaceRoot: string | null = null;
  const rootJsonMatch = sampleText.match(/"path"\s*:\s*"([A-Za-z]:\\\\[^"]+)"/);
  if (rootJsonMatch) {
    workspaceRoot = rootJsonMatch[1].replace(/\\\\/g, '\\');
  } else {
    const openedMatch = sampleText.match(/openedProjectRoots=\["([A-Za-z]:\\\\[^"]+)"/);
    if (openedMatch) {
      workspaceRoot = openedMatch[1].replace(/\\\\/g, '\\');
    }
  }

  if (workspaceRoot) {
    const base = path.basename(path.normalize(workspaceRoot)).trim();
    if (base && !/^[A-Za-z]:?$/.test(base)) {
      return { projectHint: base, workspaceRoot };
    }
  }
  if (/antigravity|context-ring|memory-atlas|compact-new/i.test(title)) {
    return { projectHint: 'Antigravity', workspaceRoot };
  }
  return { projectHint: '通用会话', workspaceRoot };
}

export function classifyLevel(pct: number, prefs: ContextPrefs): ContextLevel {
  if (pct >= prefs.criticalPct) return 'critical';
  if (pct >= prefs.warnPct) return 'warn';
  return 'safe';
}

interface RawStepWeight {
  stepIndex: number;
  kind: 'tool' | 'user' | 'assistant' | 'system';
  label: string;
  weightChars: number;
  createdAt: string;
}

function summarizeGenericLabel(obj: Record<string, unknown>): string {
  if (typeof obj.tool_name === 'string' && obj.tool_name) return obj.tool_name;
  if (typeof obj.step_type === 'string' && obj.step_type) {
    return obj.step_type.replace(/^CORTEX_STEP_TYPE_/i, '').toLowerCase();
  }
  const content = typeof obj.content === 'string' ? obj.content : '';
  const m = content.match(/"?(read_file|run_command|write_file|edit_file|search_web|call_mcp_tool|invoke_subagent)"?/i);
  if (m) return m[1];
  const toolOut = content.match(/Tool\s+([a-zA-Z0-9_-]+)/i);
  if (toolOut) return toolOut[1];
  return 'tool_output';
}

function measureMediaItemBytes(item: unknown): number {
  const FALLBACK_BASE64_BYTES = 180 * 1024;
  if (!item || typeof item !== 'object') return FALLBACK_BASE64_BYTES;
  const rec = item as Record<string, unknown>;
  const uri = typeof rec.uri === 'string' ? rec.uri : typeof rec.path === 'string' ? rec.path : '';
  if (uri) {
    try {
      let localPath = uri;
      if (localPath.startsWith('file://')) {
        localPath = decodeURIComponent(localPath.replace(/^file:\/\//i, '')).replace(/^\/([a-zA-Z]:)/, '$1');
      }
      const st = fs.statSync(localPath);
      if (st.isFile() && st.size > 0) {
        return Math.round(st.size * 1.34);
      }
    } catch {
      // ignore missing file
    }
  }
  return FALLBACK_BASE64_BYTES;
}

function estimateRawChars(obj: Record<string, unknown>): number {
  let chars = 0;
  if (typeof obj.content === 'string') chars += obj.content.length;
  if (typeof obj.thinking === 'string') chars += obj.thinking.length;
  if (typeof obj.output === 'string') chars += obj.output.length;
  if (Array.isArray(obj.tool_calls)) {
    chars += JSON.stringify(obj.tool_calls).length;
  }
  // Account for embedded images/media (~1,125 tokens/image empirically ≈ 4,500 chars)
  if (Array.isArray(obj.media) && obj.media.length > 0) {
    chars += obj.media.length * 4500;
  }
  // Account for Antigravity log truncation on large tool outputs (~4,121 chars cap in transcript.jsonl)
  if (
    Array.isArray(obj.truncated_fields) &&
    obj.truncated_fields.includes('content') &&
    chars >= 3500
  ) {
    chars *= 4;
  }
  if (chars === 0) {
    chars = Math.min(4000, JSON.stringify(obj).length);
  }
  return Math.max(20, chars);
}

/**
 * Analyze a single transcript.jsonl file to compute real context window occupancy,
 * growth velocity, checkpoint history, and measured-delta composition since last checkpoint.
 * Cached in memory by transcript + pbtxt mtime/size & prefs signature for <5ms steady-state polling.
 */
export function analyzeTranscriptFile(
  transcriptPath: string,
  sessionId: string,
  prefs: ContextPrefs,
  annDir?: string,
  catalogEntry?: CatalogEntry,
  hasCatalogDb = false
): ContextSnapshot | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return null;
  }

  const pbPath = annDir ? path.join(annDir, `${sessionId}.pbtxt`) : '';
  const pbMeta = pbPath ? decodePbtxtMetaCached(pbPath) : { title: null, archived: false, exists: false };
  const pbSig = pbMeta.exists ? `${pbMeta.archived ? 1 : 0}:${pbMeta.title || ''}` : 'none';
  const catSig = catalogEntry
    ? `${catalogEntry.projectId}|${catalogEntry.projectName}|${catalogEntry.ftsArchived ? 1 : 0}|${catalogEntry.title}`
    : hasCatalogDb
      ? 'nocat'
      : 'nodb';
  const prefsSig = `${prefs.warnPct}:${prefs.criticalPct}:${JSON.stringify(prefs.modelLimitOverrides)}`;
  const cacheStamp = `${Math.round(stat.mtimeMs)}:${stat.size}|${pbSig}|${catSig}|${prefsSig}`;
  const hit = snapshotCache.get(transcriptPath);
  if (hit && hit.stamp === cacheStamp) {
    return hit.snap;
  }

  let raw = '';
  try {
    raw = fs.readFileSync(transcriptPath, 'utf-8');
  } catch {
    return null;
  }

  let fallbackTitle: string | null = null;
  let lastModel = 'unknown';
  let lastInputTokens = 0;
  let lastCacheReadTokens = 0;
  let lastOutputTokens = 0;
  let currentTokens = 0;
  let prevContextTokens = 0;
  let lastUpdatedAt = stat.mtime.toISOString();

  let turns = 0;
  let turnsSinceCheckpoint = 0;
  let plannerCalls = 0;
  let toolCallsCount = 0;
  let checkpointsCount = 0;
  let lastCheckpointAt: string | null = null;
  let lastCheckpointTokens: number | null = null;
  let trailingCheckpoint = false;

  let baselineAfterCheckpoint: number | null = null;
  let segCacheReadSum = 0;
  let segPromptSum = 0;
  let segMediaCount = 0;
  let segMediaBytesEst = 0;
  const trendAll: TrendPoint[] = [];
  let weightsSinceCheckpoint: RawStepWeight[] = [];
  let pendingIntervening: RawStepWeight[] = [];
  let lastToolNameQueue: string[] = [];

  let hasInteractiveUser = false;
  let hasAgentDelegatedInput = false;
  let firstStepIndex: number | null = null;
  let hasQuoteInput = false;
  let sampleSignalText = '';

  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === 'string' ? obj.type : '';
    const source = typeof obj.source === 'string' ? obj.source : '';
    const stepIndex = typeof obj.step_index === 'number' ? obj.step_index : i;
    if (firstStepIndex === null && typeof obj.step_index === 'number') {
      firstStepIndex = obj.step_index;
    }
    const createdAt = typeof obj.created_at === 'string' ? obj.created_at : lastUpdatedAt;
    if (typeof obj.created_at === 'string') lastUpdatedAt = obj.created_at;

    if (sampleSignalText.length < 3600 && typeof obj.content === 'string') {
      if (type === 'USER_INPUT' || obj.content.includes('CHAT_FILE_OPENER_CONTEXT')) {
        sampleSignalText += '\n' + obj.content.slice(0, 1200);
      }
    }

    if (type === 'USER_INPUT') {
      trailingCheckpoint = false;
      if (source === 'USER_EXPLICIT' || source === '') {
        hasInteractiveUser = true;
      } else if (source.includes('AGENT') || source.includes('SUBAGENT')) {
        hasAgentDelegatedInput = true;
      }
      turns += 1;
      turnsSinceCheckpoint += 1;
      const content = typeof obj.content === 'string' ? obj.content : '';
      if (content.includes('@[Quote]')) hasQuoteInput = true;
      if (!fallbackTitle && content) {
        const cleaned = cleanFallbackTitle(content);
        if (cleaned) fallbackTitle = cleaned;
      }
      const mediaArr = Array.isArray(obj.media) ? obj.media : [];
      const mediaCount = mediaArr.length;
      if (mediaCount > 0) {
        segMediaCount += mediaCount;
        for (const item of mediaArr) segMediaBytesEst += measureMediaItemBytes(item);
      }
      const w: RawStepWeight = {
        stepIndex,
        kind: 'user',
        label: mediaCount > 0 ? `用户消息 (+${mediaCount}图)` : '用户消息',
        weightChars: Math.max(40, content.length + mediaCount * 4500),
        createdAt,
      };
      weightsSinceCheckpoint.push(w);
      pendingIntervening.push(w);
    } else if (type === 'PLANNER_RESPONSE') {
      trailingCheckpoint = false;
      plannerCalls += 1;
      const inTok = Math.max(0, Number(obj.input_tokens || 0));
      const cacheTok = Math.max(0, Number(obj.cache_read_tokens || 0));
      const outTok = Math.max(0, Number(obj.output_tokens || 0));
      const promptCtx = inTok + cacheTok;

      if (typeof obj.model === 'string' && obj.model.trim()) {
        lastModel = obj.model.trim();
      }
      if (promptCtx > 0) {
        // Use ground-truth step-to-step token delta to calibrate truncated tool outputs & media
        if (currentTokens > 0 && pendingIntervening.length > 0) {
          const measuredNonAsstTok = Math.max(0, promptCtx - currentTokens - lastOutputTokens);
          const rawInterSum = pendingIntervening.reduce((acc, item) => acc + item.weightChars, 0);
          if (measuredNonAsstTok > 0 && rawInterSum > 0) {
            const targetChars = measuredNonAsstTok * 4;
            for (const item of pendingIntervening) {
              item.weightChars = Math.max(40, Math.round((item.weightChars / rawInterSum) * targetChars));
            }
          }
        }
        pendingIntervening = [];

        prevContextTokens = currentTokens;
        currentTokens = promptCtx;
        lastInputTokens = inTok;
        lastCacheReadTokens = cacheTok;
        lastOutputTokens = outTok;
        segCacheReadSum += cacheTok;
        segPromptSum += promptCtx;
        if (baselineAfterCheckpoint === null) {
          baselineAfterCheckpoint = promptCtx;
        }
        trendAll.push({
          stepIndex,
          tokens: promptCtx,
          isCheckpoint: false,
          createdAt,
        });
      }

      if (Array.isArray(obj.tool_calls)) {
        toolCallsCount += obj.tool_calls.length;
        for (const tc of obj.tool_calls) {
          if (tc && typeof tc === 'object' && typeof (tc as Record<string, unknown>).name === 'string') {
            lastToolNameQueue.push(String((tc as Record<string, unknown>).name));
          }
        }
      }

      weightsSinceCheckpoint.push({
        stepIndex,
        kind: 'assistant',
        label: '助手回复 / 推理',
        weightChars: Math.max(60, outTok * 4 || estimateRawChars(obj)),
        createdAt,
      });
    } else if (type === 'CHECKPOINT') {
      trailingCheckpoint = true;
      checkpointsCount += 1;
      turnsSinceCheckpoint = 0;
      lastCheckpointAt = createdAt;
      const cpTok =
        Math.max(0, Number(obj.input_tokens || 0)) +
        Math.max(0, Number(obj.cache_read_tokens || 0));
      // Cap checkpoint marker at prior context peak so summary overhead doesn't distort sparkline maxY
      const markerTokens = currentTokens > 0 ? Math.min(currentTokens, cpTok || currentTokens) : cpTok;
      lastCheckpointTokens = markerTokens;
      baselineAfterCheckpoint = null;
      segCacheReadSum = 0;
      segPromptSum = 0;
      segMediaCount = 0;
      segMediaBytesEst = 0;
      weightsSinceCheckpoint = [];
      pendingIntervening = [];
      lastToolNameQueue = [];
      trendAll.push({
        stepIndex,
        tokens: markerTokens,
        isCheckpoint: true,
        createdAt,
      });
    } else if (type === 'GENERIC') {
      const toolLabel = lastToolNameQueue.shift() || summarizeGenericLabel(obj);
      const mediaArr = Array.isArray(obj.media) ? obj.media : [];
      const mediaCount = mediaArr.length;
      if (mediaCount > 0) {
        segMediaCount += mediaCount;
        for (const item of mediaArr) segMediaBytesEst += measureMediaItemBytes(item);
      }
      const w: RawStepWeight = {
        stepIndex,
        kind: 'tool',
        label: mediaCount > 0 ? `${toolLabel} (+${mediaCount}图)` : toolLabel,
        weightChars: estimateRawChars(obj),
        createdAt,
      };
      weightsSinceCheckpoint.push(w);
      pendingIntervening.push(w);
    } else if (type === 'SYSTEM_MESSAGE') {
      const w: RawStepWeight = {
        stepIndex,
        kind: 'system',
        label: '系统 / 钩子注入',
        weightChars: estimateRawChars(obj),
        createdAt,
      };
      weightsSinceCheckpoint.push(w);
      pendingIntervening.push(w);
    }
  }

  if (plannerCalls === 0 && turns === 0) {
    snapshotCache.set(transcriptPath, { stamp: cacheStamp, snap: null });
    return null;
  }

  // If the session JUST completed a compaction CHECKPOINT with no subsequent turn yet,
  // reset displayed currentTokens to conservative post-compaction estimate instead of stale 510K peak
  const effectiveCurrentTokens = trailingCheckpoint
    ? Math.min(currentTokens, 36_000)
    : currentTokens;

  const baseLimitInfo = resolveModelContextLimit(lastModel, prefs.modelLimitOverrides);
  const limitInfo = calibrateObservedLimit(baseLimitInfo, effectiveCurrentTokens, checkpointsCount);
  const contextLimit = limitInfo.limit;
  const ratio = contextLimit > 0 ? effectiveCurrentTokens / contextLimit : 0;
  const pct = Math.round(ratio * 1000) / 10;
  const level = classifyLevel(pct, prefs);
  const remainingTokens = Math.max(0, contextLimit - effectiveCurrentTokens);
  const projectedNextTokens = trailingCheckpoint
    ? effectiveCurrentTokens
    : effectiveCurrentTokens + lastOutputTokens;
  // Prefer segment-average cache hit rate when last call was cold (0%) to avoid transient 0% flashes
  const lastCallCacheRate =
    effectiveCurrentTokens > 0 ? (lastCacheReadTokens / effectiveCurrentTokens) * 100 : 0;
  const segCacheRate = segPromptSum > 0 ? (segCacheReadSum / segPromptSum) * 100 : 0;
  const cacheHitRate =
    Math.round((lastCallCacheRate > 0 ? lastCallCacheRate : segCacheRate) * 10) / 10;
  const lastDeltaTokens =
    !trailingCheckpoint && prevContextTokens > 0 ? effectiveCurrentTokens - prevContextTokens : 0;

  // Estimate average token growth per user turn since last checkpoint
  let avgTokensPerTurn = 0;
  if (
    !trailingCheckpoint &&
    turnsSinceCheckpoint >= 2 &&
    baselineAfterCheckpoint !== null &&
    effectiveCurrentTokens > baselineAfterCheckpoint
  ) {
    avgTokensPerTurn = Math.round(
      (effectiveCurrentTokens - baselineAfterCheckpoint) / Math.max(1, turnsSinceCheckpoint - 1)
    );
  } else if (lastDeltaTokens > 0 && lastDeltaTokens < contextLimit * 0.25) {
    avgTokensPerTurn = lastDeltaTokens;
  } else if (turnsSinceCheckpoint > 0 && effectiveCurrentTokens > 0) {
    avgTokensPerTurn = Math.round(effectiveCurrentTokens / Math.max(1, turnsSinceCheckpoint));
  }

  const estTurnsRemaining =
    avgTokensPerTurn > 200
      ? Math.max(0, Math.floor(remainingTokens / avgTokensPerTurn))
      : null;

  // Compute proportional composition breakdown calibrated to effectiveCurrentTokens
  // using measured baselineAfterCheckpoint for realistic systemAndBase floor
  const rawByKind = { tool: 0, assistant: 0, user: 0, system: 0 };
  for (const w of weightsSinceCheckpoint) {
    rawByKind[w.kind] += w.weightChars;
  }
  const rawSum = rawByKind.tool + rawByKind.assistant + rawByKind.user + rawByKind.system;
  const measuredBase =
    baselineAfterCheckpoint !== null
      ? Math.min(effectiveCurrentTokens, Math.max(10_000, Math.min(48_000, Math.round(baselineAfterCheckpoint * 0.85))))
      : Math.min(effectiveCurrentTokens, Math.max(12_000, Math.round(effectiveCurrentTokens * 0.14)));
  const variablePool = Math.max(0, effectiveCurrentTokens - measuredBase);

  const scale = rawSum > 0 ? variablePool / rawSum : 0;
  const toolOutputs = Math.round(rawByKind.tool * scale);
  const assistantReplies = Math.round(rawByKind.assistant * scale);
  const userMessages = Math.round(rawByKind.user * scale);
  const systemAndBase = Math.max(0, effectiveCurrentTokens - toolOutputs - assistantReplies - userMessages);

  const composition: CompositionBreakdown = {
    toolOutputs,
    assistantReplies,
    userMessages,
    systemAndBase,
  };

  // Top 5 heaviest non-trivial steps since last checkpoint
  const heavySteps: HeavyStep[] = weightsSinceCheckpoint
    .filter((w) => w.kind === 'tool' || w.kind === 'user' || w.kind === 'assistant')
    .sort((a, b) => b.weightChars - a.weightChars)
    .slice(0, 5)
    .map((w) => {
      const estTokens = Math.max(50, Math.round(w.weightChars * scale));
      const sharePct = effectiveCurrentTokens > 0 ? Math.round((estTokens / effectiveCurrentTokens) * 1000) / 10 : 0;
      return {
        stepIndex: w.stepIndex,
        kind: w.kind,
        label: w.label,
        estTokens,
        sharePct,
        createdAt: w.createdAt,
      };
    });

  // Downsample trend to max 30 points while genuinely preserving every checkpoint and the latest point
  const trend = downsampleTrend(trendAll, 30);

  const title = pbMeta.title || catalogEntry?.title || fallbackTitle || `会话 ${sessionId.slice(0, 8)}`;
  // Reliable subagent detection: headless subagents execute planner calls with 0 interactive USER_INPUT turns
  const isSubagent = (turns === 0 && plannerCalls > 0) || (!hasInteractiveUser && hasAgentDelegatedInput);
  const isSideChat = Boolean(
    !isSubagent &&
      ((hasCatalogDb && !catalogEntry) ||
        (firstStepIndex !== null && firstStepIndex > 0 && hasQuoteInput))
  );
  const inferred = inferProjectAndWorkspace(sampleSignalText || raw.slice(0, 4000), title);
  const projectId = catalogEntry?.projectId || '';
  const projectName = catalogEntry?.projectName || inferred.projectHint || '未归属项目';
  const workspaceRoot = catalogEntry?.workspaceRoot || inferred.workspaceRoot;
  // .pbtxt is authoritative when present (prevents sticky stale FTS archived=1 after unarchiving)
  const archived = Boolean(
    (pbMeta.exists ? pbMeta.archived : Boolean(catalogEntry?.ftsArchived)) || isCompactedTitle(title)
  );

  const estUploadBytesPerStep = Math.round(effectiveCurrentTokens * 4.2 + segMediaBytesEst);

  const snap: ContextSnapshot = {
    sessionId,
    title,
    updatedAt: lastUpdatedAt,
    model: lastModel,
    modelLabel: formatModelName(lastModel),
    currentTokens: effectiveCurrentTokens,
    projectedNextTokens,
    lastInputTokens,
    lastCacheReadTokens,
    lastOutputTokens,
    cacheHitRate,
    contextLimit,
    limitSource: limitInfo.source,
    limitNote: limitInfo.note,
    ratio,
    pct,
    remainingTokens,
    level,
    turns,
    turnsSinceCheckpoint,
    plannerCalls,
    toolCallsCount,
    checkpointsCount,
    lastCheckpointAt,
    lastCheckpointTokens,
    avgTokensPerTurn,
    lastDeltaTokens,
    estTurnsRemaining,
    composition,
    heavySteps,
    trend,
    archived,
    isSubagent,
    isSideChat,
    projectId,
    projectName,
    projectHint: projectName,
    workspaceRoot,
    mediaCount: segMediaCount,
    mediaBytesEst: segMediaBytesEst,
    estUploadBytesPerStep,
  };

  if (snapshotCache.size > 240) {
    const firstKey = snapshotCache.keys().next().value;
    if (firstKey) snapshotCache.delete(firstKey);
  }
  snapshotCache.set(transcriptPath, { stamp: cacheStamp, snap });
  return snap;
}

function downsampleTrend(points: TrendPoint[], maxPoints: number): TrendPoint[] {
  if (points.length <= maxPoints) return points;
  const keepIdx = new Set<number>([0, points.length - 1]);
  for (let i = 0; i < points.length; i++) {
    if (points[i].isCheckpoint) {
      keepIdx.add(i);
      if (i + 1 < points.length) keepIdx.add(i + 1); // preserve post-compaction drop point!
    }
  }
  const remaining = Math.max(0, maxPoints - keepIdx.size);
  if (remaining > 0) {
    const step = (points.length - 1) / (remaining + 1);
    for (let k = 1; k <= remaining; k++) {
      keepIdx.add(Math.min(points.length - 1, Math.round(k * step)));
    }
  }
  return Array.from(keepIdx)
    .sort((a, b) => a - b)
    .slice(-maxPoints)
    .map((idx) => points[idx]);
}

/**
 * Ultra-fast single-session payload (reads only the target/latest transcript without scanning 80 sessions).
 * Used by context_status and lightweight 3-second polling.
 */
export function buildSingleSessionSnapshot(
  dataDir: string,
  requestedSessionId?: string,
  agyRoot?: string
): { active: ContextSnapshot | null; prefs: ContextPrefs } {
  const root = agyRoot || getDefaultAgyRoot();
  const brainDir = path.join(root, 'brain');
  const annDir = path.join(root, 'annotations');
  const prefs = loadPrefs(dataDir);
  if (!fs.existsSync(brainDir)) return { active: null, prefs };

  const catalog = loadConversationCatalog(root);
  const hasCatalogDb = catalog.size > 0;

  if (requestedSessionId) {
    const tPath = path.join(brainDir, requestedSessionId, '.system_generated', 'logs', 'transcript.jsonl');
    const snap = analyzeTranscriptFile(
      tPath,
      requestedSessionId,
      prefs,
      annDir,
      catalog.get(requestedSessionId),
      hasCatalogDb
    );
    return { active: snap, prefs };
  }

  // Find latest active non-child transcript by mtime only (no JSON parse until picked!)
  let best: { sid: string; tPath: string; mtimeMs: number } | null = null;
  for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const cat = catalog.get(entry.name);
    if (cat?.isChildOrKilled) continue;
    if (hasCatalogDb && !cat) continue;
    const pbMeta = decodePbtxtMetaCached(path.join(annDir, `${entry.name}.pbtxt`));
    const prelimTitle = pbMeta.title || cat?.title || '';
    if (isCompactedTitle(prelimTitle)) continue;
    const prelimArchived = pbMeta.exists ? pbMeta.archived : Boolean(cat?.ftsArchived);
    if (prelimArchived) continue;
    const tPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = fs.statSync(tPath);
      if (st.size > 0 && (!best || st.mtimeMs > best.mtimeMs)) {
        best = { sid: entry.name, tPath, mtimeMs: st.mtimeMs };
      }
    } catch {
      continue;
    }
  }
  if (!best) return { active: null, prefs };
  const snap = analyzeTranscriptFile(best.tPath, best.sid, prefs, annDir, catalog.get(best.sid), hasCatalogDb);
  return { active: snap && !snap.isSubagent ? snap : null, prefs };
}

/**
 * Build full payload for the sidebar MCP App: recent sessions list + selected/latest active session snapshot.
 */
export function buildContextPayload(
  dataDir: string,
  requestedSessionId?: string,
  agyRoot?: string
): ContextPayload {
  const root = agyRoot || getDefaultAgyRoot();
  const brainDir = path.join(root, 'brain');
  const annDir = path.join(root, 'annotations');
  const prefs = loadPrefs(dataDir);

  if (!fs.existsSync(brainDir)) {
    return {
      generatedAt: new Date().toISOString(),
      active: null,
      sessions: [],
      prefs,
    };
  }

  const catalog = loadConversationCatalog(root);
  const hasCatalogDb = catalog.size > 0;

  const candidates: {
    sessionId: string;
    tPath: string;
    mtimeMs: number;
    prelimArchived: boolean;
    prelimSideChat: boolean;
  }[] = [];
  for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const cat = catalog.get(entry.name);
    if (cat?.isChildOrKilled && entry.name !== requestedSessionId) continue;
    const tPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(tPath)) continue;
    const pbMeta = decodePbtxtMetaCached(path.join(annDir, `${entry.name}.pbtxt`));
    const prelimTitle = pbMeta.title || cat?.title || '';
    if (isCompactedTitle(prelimTitle)) continue;
    const prelimArchived = pbMeta.exists ? pbMeta.archived : Boolean(cat?.ftsArchived);
    const prelimSideChat = hasCatalogDb && !cat;
    try {
      const st = fs.statSync(tPath);
      if (st.size > 0) {
        candidates.push({
          sessionId: entry.name,
          tPath,
          mtimeMs: st.mtimeMs,
          prelimArchived,
          prelimSideChat,
        });
      }
    } catch {
      continue;
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const unarchivedCandidates = candidates
    .filter((c) => !c.prelimArchived && !c.prelimSideChat)
    .slice(0, 45);
  const sideChatCandidates = candidates
    .filter((c) => !c.prelimArchived && c.prelimSideChat)
    .slice(0, 20);
  const archivedCandidates = candidates.filter((c) => c.prelimArchived).slice(0, 15);
  const topCandidates = [
    ...unarchivedCandidates,
    ...sideChatCandidates,
    ...archivedCandidates,
  ].sort((a, b) => b.mtimeMs - a.mtimeMs);

  // If user requested a specific non-archived session outside top 45, ensure it's included
  if (
    requestedSessionId &&
    !topCandidates.some((c) => c.sessionId === requestedSessionId)
  ) {
    const found = candidates.find((c) => c.sessionId === requestedSessionId);
    if (found && !found.prelimArchived) topCandidates.unshift(found);
  }

  const snapshots: ContextSnapshot[] = [];
  for (const c of topCandidates) {
    const snap = analyzeTranscriptFile(
      c.tPath,
      c.sessionId,
      prefs,
      annDir,
      catalog.get(c.sessionId),
      hasCatalogDb
    );
    if (
      snap &&
      snap.currentTokens > 0 &&
      !isCompactedTitle(snap.title) &&
      (!snap.isSubagent || snap.sessionId === requestedSessionId)
    ) {
      snapshots.push(snap);
    }
  }

  const sessions: SessionMeta[] = snapshots.map((s) => ({
    sessionId: s.sessionId,
    title: s.title,
    updatedAt: s.updatedAt,
    model: s.model,
    modelLabel: s.modelLabel,
    currentTokens: s.currentTokens,
    contextLimit: s.contextLimit,
    ratio: s.ratio,
    level: s.level,
    checkpointsCount: s.checkpointsCount,
    archived: s.archived,
    isSideChat: s.isSideChat,
    projectId: s.projectId,
    projectName: s.projectName,
    projectHint: s.projectHint,
    workspaceRoot: s.workspaceRoot,
    turns: s.turns,
  }));

  let active: ContextSnapshot | null = null;
  if (requestedSessionId) {
    const req = snapshots.find((s) => s.sessionId === requestedSessionId) ?? null;
    if (req && !req.archived) active = req;
  }
  if (!active && snapshots.length > 0) {
    active =
      snapshots.find((s) => !s.archived && !s.isSideChat) ??
      snapshots.find((s) => !s.archived) ??
      null;
  }

  return {
    generatedAt: new Date().toISOString(),
    active,
    sessions,
    prefs,
  };
}
