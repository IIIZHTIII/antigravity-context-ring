import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeTranscriptFast,
  getDefaultAgyRoot,
  getDefaultDataDir,
  loadPrefsFast,
} from '../shared/analyzer_fast.js';
import { fmtCompactTokens } from '../shared/models.js';
import type { ContextLevel } from '../shared/types.js';

interface HookInput {
  conversationId?: string;
  transcriptPath?: string;
  modelName?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  lastUserInput?: string;
  hookEventName?: string;
}

interface ConvHookState {
  lastNotifiedPct: number;
  lastNotifiedLevel: ContextLevel | 'soft_tokens' | 'none';
  lastNotifiedTurn: number;
  lastNotifiedTokens?: number;
  lastCheckpointsCount: number;
  lastUpdatedAt: string;
}

type HookStateMap = Record<string, ConvHookState>;

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function loadHookState(stateFile: string): HookStateMap {
  try {
    if (!fs.existsSync(stateFile)) return {};
    return JSON.parse(fs.readFileSync(stateFile, 'utf-8')) as HookStateMap;
  } catch {
    return {};
  }
}

function saveHookState(stateFile: string, map: HookStateMap): void {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    // Keep at most 80 recent conversations to stay tiny
    const entries = Object.entries(map)
      .sort((a, b) => (b[1].lastUpdatedAt || '').localeCompare(a[1].lastUpdatedAt || ''))
      .slice(0, 80);
    const tmp = `${stateFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries), null, 2), 'utf-8');
    fs.renameSync(tmp, stateFile);
  } catch {
    // Non-fatal
  }
}

/**
 * Pick a clean minimalist radial-quarter circle glyph approximating fill ratio.
 */
function ringGlyph(pct: number): string {
  if (pct >= 88) return '●';
  if (pct >= 62) return '◕';
  if (pct >= 37) return '◐';
  if (pct >= 12) return '◔';
  return '○';
}

function resolveTranscriptPath(input: HookInput): string | null {
  if (input.transcriptPath && fs.existsSync(input.transcriptPath)) {
    return input.transcriptPath;
  }
  if (input.conversationId) {
    const candidate = path.join(
      getDefaultAgyRoot(),
      'brain',
      input.conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function main(): Promise<void> {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.stdout.write('{}\n');
    return;
  }

  let input: HookInput;
  try {
    input = JSON.parse(raw) as HookInput;
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  const dataDir = getDefaultDataDir();
  const prefs = loadPrefsFast(dataDir);
  if (prefs.hookMode === 'off') {
    process.stdout.write('{}\n');
    return;
  }

  const tPath = resolveTranscriptPath(input);
  if (!tPath) {
    process.stdout.write('{}\n');
    return;
  }

  const convId = input.conversationId || path.basename(path.resolve(tPath, '..', '..', '..'));
  const annDir = path.join(getDefaultAgyRoot(), 'annotations');
  const snap = analyzeTranscriptFast(tPath, convId, prefs, annDir, input.modelName);
  if (!snap || snap.currentTokens <= 0 || snap.archived || snap.isSubagent) {
    process.stdout.write('{}\n');
    return;
  }

  const stateFile = path.join(dataDir, 'hook_state.json');
  const stateMap = loadHookState(stateFile);
  const prev = stateMap[convId];

  // Use projectedNextTokens (input + latest reply output) for PostInvocation threshold check
  // so heavy generation turns don't lag by 12-22%
  const effectiveTokens = Math.max(snap.currentTokens, snap.projectedNextTokens);
  const effectivePct =
    snap.contextLimit > 0 ? Math.round((effectiveTokens / snap.contextLimit) * 1000) / 10 : snap.pct;
  const baseLevel: ContextLevel =
    effectivePct >= prefs.criticalPct ? 'critical' : effectivePct >= prefs.warnPct ? 'warn' : 'safe';
  // For large-window models (>=320K, e.g. 512K/1M), emit a gentle cognitive-focus reminder at warnTokens (default 200K)
  const hitSoftTokens =
    baseLevel === 'safe' &&
    prefs.warnTokens > 0 &&
    snap.contextLimit >= 320_000 &&
    effectiveTokens >= prefs.warnTokens;
  const effectiveLevel: ContextLevel | 'soft_tokens' = hitSoftTokens ? 'soft_tokens' : baseLevel;
  const effectiveRem = Math.max(0, snap.contextLimit - effectiveTokens);

  // Reset anti-spam cooldown if a compaction checkpoint happened or context dropped sharply
  const compacted =
    prev !== undefined &&
    (snap.checkpointsCount > prev.lastCheckpointsCount || effectivePct + 15 < prev.lastNotifiedPct);

  // If we dropped cleanly back into 'safe' (compaction or model upgrade), persist reset so
  // climbing back into 'warn' later is never suppressed by stale state
  if (effectiveLevel === 'safe' && prefs.hookMode !== 'always_compact') {
    if (prev && (prev.lastNotifiedLevel !== 'safe' || compacted)) {
      stateMap[convId] = {
        lastNotifiedPct: effectivePct,
        lastNotifiedLevel: 'safe',
        lastNotifiedTurn: snap.turns,
        lastNotifiedTokens: effectiveTokens,
        lastCheckpointsCount: snap.checkpointsCount,
        lastUpdatedAt: new Date().toISOString(),
      };
      saveHookState(stateFile, stateMap);
    }
    process.stdout.write('{}\n');
    return;
  }

  let shouldEmit = false;
  if (prefs.hookMode === 'always_compact') {
    // Emit at most once per user turn (avoid repeating on every tool call inside one turn)
    if (!prev || compacted || snap.turns > prev.lastNotifiedTurn || effectiveLevel !== prev.lastNotifiedLevel) {
      shouldEmit = true;
    }
  } else {
    // 'threshold' mode: quiet below thresholds; emit smart reminders at soft_tokens / warn / critical with cooldown
    if (effectiveLevel === 'critical') {
      if (
        !prev ||
        compacted ||
        prev.lastNotifiedLevel !== 'critical' ||
        effectivePct >= prev.lastNotifiedPct + 4 ||
        snap.turns >= prev.lastNotifiedTurn + 3
      ) {
        shouldEmit = true;
      }
    } else if (effectiveLevel === 'warn') {
      if (
        !prev ||
        compacted ||
        prev.lastNotifiedLevel === 'none' ||
        prev.lastNotifiedLevel === 'safe' ||
        prev.lastNotifiedLevel === 'soft_tokens' ||
        effectivePct >= prev.lastNotifiedPct + 8 ||
        snap.turns >= prev.lastNotifiedTurn + 6
      ) {
        shouldEmit = true;
      }
    } else if (effectiveLevel === 'soft_tokens') {
      const prevTok = prev?.lastNotifiedTokens ?? 0;
      if (
        !prev ||
        compacted ||
        prev.lastNotifiedLevel === 'none' ||
        prev.lastNotifiedLevel === 'safe' ||
        effectiveTokens >= prevTok + 60_000
      ) {
        shouldEmit = true;
      }
    }
  }

  if (!shouldEmit) {
    process.stdout.write('{}\n');
    return;
  }

  stateMap[convId] = {
    lastNotifiedPct: effectivePct,
    lastNotifiedLevel: effectiveLevel,
    lastNotifiedTurn: snap.turns,
    lastNotifiedTokens: effectiveTokens,
    lastCheckpointsCount: snap.checkpointsCount,
    lastUpdatedAt: new Date().toISOString(),
  };
  saveHookState(stateFile, stateMap);

  const glyph = ringGlyph(effectivePct);
  const usedStr = fmtCompactTokens(effectiveTokens);
  const limitStr = fmtCompactTokens(snap.contextLimit);
  const remStr = fmtCompactTokens(effectiveRem);
  const etaPart =
    snap.estTurnsRemaining !== null ? ` · 预计还剩 ~${snap.estTurnsRemaining} 轮` : '';

  let userMarkdown = '';
  if (effectiveLevel === 'critical') {
    userMarkdown =
      `> ${glyph} **上下文临界预警 ${effectivePct.toFixed(0)}%**（\`${usedStr} / ${limitStr}\`，剩余 \`${remStr}\`${etaPart}）\n` +
      `> 即将触及 ${snap.modelLabel} 硬上限，建议立刻执行 \`/compact\` 原位压缩，或执行 \`/compact-new\` 无损交接新对话。`;
  } else if (effectiveLevel === 'warn') {
    userMarkdown =
      `> ${glyph} **上下文水位 ${effectivePct.toFixed(0)}%**（\`${usedStr} / ${limitStr}\`，剩余 \`${remStr}\`${etaPart}）· ` +
      `建议适时使用 \`/compact\` 或 \`/compact-new\` 保持推理清晰。`;
  } else if (effectiveLevel === 'soft_tokens') {
    const softStr = fmtCompactTokens(prefs.warnTokens);
    userMarkdown =
      `> ${glyph} **长上下文聚焦提醒**（已达 \`${usedStr}\`，跨过 \`${softStr}\` 软提醒线 · ${effectivePct.toFixed(0)}% of \`${limitStr}\`）· ` +
      `虽距模型硬上限仍有余量，建议适时 \`/compact-new\` 防止长对话主线漂移与缓存膨胀。`;
  } else {
    // always_compact safe subtle single line
    userMarkdown = `${glyph} 上下文 **${effectivePct.toFixed(0)}%**（\`${usedStr} / ${limitStr}\` · ${snap.modelLabel} · 缓存命中 ${snap.cacheHitRate.toFixed(0)}%）`;
  }

  // Zero-token injection: systemMessage is empty "" so the model never reads this reminder!
  const out = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: userMarkdown,
          },
        },
      },
    ],
  };

  process.stdout.write(`${JSON.stringify(out)}\n`);
}

main().catch(() => {
  process.stdout.write('{}\n');
});
