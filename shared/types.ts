export type ContextLevel = 'safe' | 'warn' | 'critical';
export type HookMode = 'threshold' | 'always_compact' | 'off';
export type ThemePref = 'auto' | 'light' | 'dark';

export interface ContextPrefs {
  warnPct: number;
  criticalPct: number;
  /** Optional absolute token soft-warning floor for large-window (>=320K) models (0 to disable). */
  warnTokens: number;
  hookMode: HookMode;
  theme: ThemePref;
  /** Optional per-model hard limit overrides in tokens, e.g. { "gemini-4-neon-xhigh": 512000 } */
  modelLimitOverrides: Record<string, number>;
}

export const DEFAULT_PREFS: ContextPrefs = {
  warnPct: 70,
  criticalPct: 85,
  warnTokens: 200_000,
  hookMode: 'threshold',
  theme: 'auto',
  modelLimitOverrides: {},
};

export interface CompositionBreakdown {
  toolOutputs: number;
  assistantReplies: number;
  userMessages: number;
  systemAndBase: number;
}

export interface HeavyStep {
  stepIndex: number;
  kind: 'tool' | 'user' | 'assistant' | 'system';
  label: string;
  estTokens: number;
  sharePct: number;
  createdAt: string;
}

export interface TrendPoint {
  stepIndex: number;
  tokens: number;
  isCheckpoint: boolean;
  createdAt: string;
}

export interface SessionMeta {
  sessionId: string;
  title: string;
  updatedAt: string;
  model: string;
  modelLabel: string;
  currentTokens: number;
  contextLimit: number;
  ratio: number;
  level: ContextLevel;
  checkpointsCount: number;
  archived?: boolean;
  isSideChat?: boolean;
  projectId?: string;
  projectName?: string;
  projectHint?: string;
  workspaceRoot?: string | null;
  turns?: number;
}

export interface ContextSnapshot {
  sessionId: string;
  title: string;
  updatedAt: string;
  model: string;
  modelLabel: string;
  /** Latest prompt context size: input_tokens + cache_read_tokens */
  currentTokens: number;
  /** Projected next turn input: currentTokens + lastOutputTokens */
  projectedNextTokens: number;
  lastInputTokens: number;
  lastCacheReadTokens: number;
  lastOutputTokens: number;
  cacheHitRate: number;
  contextLimit: number;
  limitSource: 'model_hard_limit' | 'empirical_checkpoint' | 'custom';
  limitNote: string;
  /** Raw ratio currentTokens / contextLimit (may exceed 1.0 briefly) */
  ratio: number;
  pct: number;
  remainingTokens: number;
  level: ContextLevel;
  turns: number;
  turnsSinceCheckpoint: number;
  plannerCalls: number;
  toolCallsCount: number;
  checkpointsCount: number;
  lastCheckpointAt: string | null;
  lastCheckpointTokens: number | null;
  avgTokensPerTurn: number;
  lastDeltaTokens: number;
  estTurnsRemaining: number | null;
  composition: CompositionBreakdown;
  heavySteps: HeavyStep[];
  trend: TrendPoint[];
  archived?: boolean;
  isSubagent?: boolean;
  isSideChat?: boolean;
  projectId?: string;
  projectName?: string;
  projectHint?: string;
  workspaceRoot?: string | null;
  /** Count of embedded images/media in active context segment since last checkpoint */
  mediaCount?: number;
  /** Estimated base64 upload bytes from active media attachments */
  mediaBytesEst?: number;
  /** Estimated total HTTP upload bytes per agent tool step (context JSON + base64 media) */
  estUploadBytesPerStep?: number;
}

export interface MultiCompactResult {
  ok: boolean;
  bundlePath: string;
  sessionCount: number;
  totalSourceTokens: number;
  inferredProject: string;
  inferredProjectId?: string | null;
  targetWorkspace: string | null;
  suggestedTopic: string;
  atlasMatchedCount: number;
  promptText: string;
  autoLaunched?: boolean;
  launchedConversationId?: string | null;
  launchedTitle?: string | null;
  autoLaunchError?: string | null;
}

export interface ContextPayload {
  generatedAt: string;
  active: ContextSnapshot | null;
  sessions: SessionMeta[];
  prefs: ContextPrefs;
  /** True when the MCP server natively receives ANTIGRAVITY_LS_ADDRESS & ANTIGRAVITY_CSRF_TOKEN */
  canServerLaunch?: boolean;
}
