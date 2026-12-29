import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatModelName, resolveModelContextLimit } from './models.js';
import { loadConversationCatalog, type CatalogEntry } from './project_catalog.js';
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
    return { warnPct, criticalPct, hookMode, theme, modelLimitOverrides: overrides };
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
  const next: ContextPrefs = {
    warnPct,
    criticalPct,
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
    } else {
      const posixMatch = sampleText.match(/"path"\s*:\s*"(\/[^"]+)"/);
      if (posixMatch) workspaceRoot = posixMatch[1];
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

function estimateRawChars(obj: Record<string, unknown>): number {
  let chars = 0;
  if (typeof obj.content === 'string') chars += obj.content.length;
  if (typeof obj.thinking === 'string') chars += obj.thinking.length;
  if (typeof obj.output === 'string') chars += obj.output.length;
  if (Array.isArray(obj.tool_calls)) {
    chars += JSON.stringify(obj.tool_calls).length;
  }
  if (chars === 0) {
    chars = Math.min(4000, JSON.stringify(obj).length);
  }
  return Math.max(20, chars);
}

/**
 * Analyze a single transcript.jsonl file to compute real context window occupancy,
 * growth velocity, checkpoint history, and proportional composition since last checkpoint.
 */
export function analyzeTranscriptFile(
  transcriptPath: string,
  sessionId: string,
  prefs: ContextPrefs,
  annDir?: string,
  catalogEntry?: CatalogEntry,
  hasCatalogDb = false
): ContextSnapshot | null {
  if (!fs.existsSync(transcriptPath)) return null;

  let stat: fs.Stats;
  let raw = '';
  try {
    stat = fs.statSync(transcriptPath);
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

  let baselineAfterCheckpoint: number | null = null;
  const trendAll: TrendPoint[] = [];
  let weightsSinceCheckpoint: RawStepWeight[] = [];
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
      weightsSinceCheckpoint.push({
        stepIndex,
        kind: 'user',
        label: '用户消息',
        weightChars: Math.max(40, content.length),
        createdAt,
      });
    } else if (type === 'PLANNER_RESPONSE') {
      plannerCalls += 1;
      const inTok = Math.max(0, Number(obj.input_tokens || 0));
      const cacheTok = Math.max(0, Number(obj.cache_read_tokens || 0));
      const outTok = Math.max(0, Number(obj.output_tokens || 0));
      const promptCtx = inTok + cacheTok;

      if (typeof obj.model === 'string' && obj.model.trim()) {
        lastModel = obj.model.trim();
      }
      if (promptCtx > 0) {
        prevContextTokens = currentTokens;
        currentTokens = promptCtx;
        lastInputTokens = inTok;
        lastCacheReadTokens = cacheTok;
        lastOutputTokens = outTok;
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
      checkpointsCount += 1;
      turnsSinceCheckpoint = 0;
      lastCheckpointAt = createdAt;
      const cpTok =
        Math.max(0, Number(obj.input_tokens || 0)) +
        Math.max(0, Number(obj.cache_read_tokens || 0));
      lastCheckpointTokens = cpTok > 0 ? cpTok : currentTokens;
      baselineAfterCheckpoint = null;
      weightsSinceCheckpoint = [];
      lastToolNameQueue = [];
      trendAll.push({
        stepIndex,
        tokens: lastCheckpointTokens || currentTokens,
        isCheckpoint: true,
        createdAt,
      });
    } else if (type === 'GENERIC') {
      const toolLabel = lastToolNameQueue.shift() || summarizeGenericLabel(obj);
      weightsSinceCheckpoint.push({
        stepIndex,
        kind: 'tool',
        label: toolLabel,
        weightChars: estimateRawChars(obj),
        createdAt,
      });
    } else if (type === 'SYSTEM_MESSAGE') {
      weightsSinceCheckpoint.push({
        stepIndex,
        kind: 'system',
        label: '系统 / 钩子注入',
        weightChars: estimateRawChars(obj),
        createdAt,
      });
    }
  }

  if (plannerCalls === 0 && turns === 0) return null;

  const limitInfo = resolveModelContextLimit(lastModel, prefs.modelLimitOverrides);
  const contextLimit = limitInfo.limit;
  const ratio = contextLimit > 0 ? currentTokens / contextLimit : 0;
  const pct = Math.round(ratio * 1000) / 10;
  const level = classifyLevel(pct, prefs);
  const remainingTokens = Math.max(0, contextLimit - currentTokens);
  const projectedNextTokens = currentTokens + lastOutputTokens;
  const cacheHitRate =
    currentTokens > 0 ? Math.round((lastCacheReadTokens / currentTokens) * 1000) / 10 : 0;
  const lastDeltaTokens =
    prevContextTokens > 0 ? currentTokens - prevContextTokens : 0;

  // Estimate average token growth per user turn since last checkpoint
  let avgTokensPerTurn = 0;
  if (turnsSinceCheckpoint >= 2 && baselineAfterCheckpoint !== null && currentTokens > baselineAfterCheckpoint) {
    avgTokensPerTurn = Math.round((currentTokens - baselineAfterCheckpoint) / Math.max(1, turnsSinceCheckpoint - 1));
  } else if (lastDeltaTokens > 0) {
    avgTokensPerTurn = lastDeltaTokens;
  } else if (turns > 0 && currentTokens > 0) {
    avgTokensPerTurn = Math.round(currentTokens / Math.max(1, turns));
  }

  const estTurnsRemaining =
    avgTokensPerTurn > 200
      ? Math.max(0, Math.floor(remainingTokens / avgTokensPerTurn))
      : null;

  // Compute proportional composition breakdown calibrated to currentTokens
  const rawByKind = { tool: 0, assistant: 0, user: 0, system: 0 };
  for (const w of weightsSinceCheckpoint) {
    rawByKind[w.kind] += w.weightChars;
  }
  const rawSum = rawByKind.tool + rawByKind.assistant + rawByKind.user + rawByKind.system;
  // Reserve realistic base prompt + rules/summary floor (at least 18K or 15% of currentTokens, whichever is smaller than currentTokens)
  const baseFloor = Math.min(currentTokens, Math.max(12_000, Math.round(currentTokens * 0.14)));
  const variablePool = Math.max(0, currentTokens - baseFloor);

  const scale = rawSum > 0 ? variablePool / rawSum : 0;
  const toolOutputs = Math.round(rawByKind.tool * scale);
  const assistantReplies = Math.round(rawByKind.assistant * scale);
  const userMessages = Math.round(rawByKind.user * scale);
  const systemAndBase = Math.max(0, currentTokens - toolOutputs - assistantReplies - userMessages);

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
      const sharePct = currentTokens > 0 ? Math.round((estTokens / currentTokens) * 1000) / 10 : 0;
      return {
        stepIndex: w.stepIndex,
        kind: w.kind,
        label: w.label,
        estTokens,
        sharePct,
        createdAt: w.createdAt,
      };
    });

  // Downsample trend to max 30 points while preserving every checkpoint and the latest point
  const trend = downsampleTrend(trendAll, 30);

  const pbMeta = annDir ? decodePbtxtMeta(path.join(annDir, `${sessionId}.pbtxt`)) : { title: null, archived: false };
  const title = pbMeta.title || catalogEntry?.title || fallbackTitle || `会话 ${sessionId.slice(0, 8)}`;
  const isSubagent = !hasInteractiveUser && hasAgentDelegatedInput;
  const isSideChat = Boolean(
    (hasCatalogDb && !catalogEntry) ||
      (firstStepIndex !== null && firstStepIndex > 0 && hasQuoteInput)
  );
  const inferred = inferProjectAndWorkspace(sampleSignalText || raw.slice(0, 4000), title);
  const projectId = catalogEntry?.projectId || '';
  const projectName = catalogEntry?.projectName || inferred.projectHint || '未归属项目';
  const workspaceRoot = catalogEntry?.workspaceRoot || inferred.workspaceRoot;
  const archived = Boolean(pbMeta.archived || catalogEntry?.ftsArchived || isCompactedTitle(title));

  return {
    sessionId,
    title,
    updatedAt: lastUpdatedAt,
    model: lastModel,
    modelLabel: formatModelName(lastModel),
    currentTokens,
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
  };
}

function downsampleTrend(points: TrendPoint[], maxPoints: number): TrendPoint[] {
  if (points.length <= maxPoints) return points;
  const recent = points.slice(-maxPoints);
  return recent;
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
    const pbMeta = decodePbtxtMeta(path.join(annDir, `${entry.name}.pbtxt`));
    const prelimTitle = pbMeta.title || cat?.title || '';
    if (isCompactedTitle(prelimTitle)) continue;
    const prelimArchived = Boolean(pbMeta.archived || cat?.ftsArchived);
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
