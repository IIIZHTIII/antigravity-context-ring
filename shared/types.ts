export type ContextLevel = 'safe' | 'warn' | 'critical';
export type HookMode = 'threshold' | 'always_compact' | 'off';
export type ThemePref = 'auto' | 'light' | 'dark';

export interface ContextPrefs {
  warnPct: number;
  criticalPct: number;
  hookMode: HookMode;
  theme: ThemePref;
  /** Optional per-model hard limit overrides in tokens, e.g. { "gemini-4-neon-xhigh": 512000 } */
  modelLimitOverrides: Record<string, number>;
}

export const DEFAULT_PREFS: ContextPrefs = {
  warnPct: 70,
  criticalPct: 85,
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
}

export interface ContextPayload {
  generatedAt: string;
  active: ContextSnapshot | null;
  sessions: SessionMeta[];
  prefs: ContextPrefs;
}
