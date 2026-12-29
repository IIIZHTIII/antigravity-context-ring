import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeTranscriptFile,
  getDefaultAgyRoot,
  getDefaultDataDir,
  loadPrefs,
} from '../shared/analyzer.js';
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
  lastNotifiedLevel: ContextLevel | 'none';
  lastNotifiedTurn: number;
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
    fs.writeFileSync(stateFile, JSON.stringify(Object.fromEntries(entries), null, 2), 'utf-8');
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
  const prefs = loadPrefs(dataDir);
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
  const snap = analyzeTranscriptFile(tPath, convId, prefs, annDir);
  if (!snap || snap.currentTokens <= 0 || snap.archived) {
    process.stdout.write('{}\n');
    return;
  }

  const stateFile = path.join(dataDir, 'hook_state.json');
  const stateMap = loadHookState(stateFile);
  const prev = stateMap[convId];

  // Reset anti-spam cooldown if a compaction checkpoint happened or context dropped sharply
  const compacted =
    prev !== undefined &&
    (snap.checkpointsCount > prev.lastCheckpointsCount || snap.pct + 15 < prev.lastNotifiedPct);

  let shouldEmit = false;
  if (prefs.hookMode === 'always_compact') {
    // Emit at most once per user turn (avoid repeating on every tool call inside one turn)
    if (!prev || compacted || snap.turns > prev.lastNotifiedTurn || snap.level !== prev.lastNotifiedLevel) {
      shouldEmit = true;
    }
  } else {
    // 'threshold' mode: completely quiet below warnPct; emit smart reminders at warn/critical with cooldown
    if (snap.level === 'critical') {
      if (
        !prev ||
        compacted ||
        prev.lastNotifiedLevel !== 'critical' ||
        snap.pct >= prev.lastNotifiedPct + 4 ||
        snap.turns >= prev.lastNotifiedTurn + 3
      ) {
        shouldEmit = true;
      }
    } else if (snap.level === 'warn') {
      if (
        !prev ||
        compacted ||
        prev.lastNotifiedLevel === 'none' ||
        prev.lastNotifiedLevel === 'safe' ||
        snap.pct >= prev.lastNotifiedPct + 8 ||
        snap.turns >= prev.lastNotifiedTurn + 6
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
    lastNotifiedPct: snap.pct,
    lastNotifiedLevel: snap.level,
    lastNotifiedTurn: snap.turns,
    lastCheckpointsCount: snap.checkpointsCount,
    lastUpdatedAt: new Date().toISOString(),
  };
  saveHookState(stateFile, stateMap);

  const glyph = ringGlyph(snap.pct);
  const usedStr = fmtCompactTokens(snap.currentTokens);
  const limitStr = fmtCompactTokens(snap.contextLimit);
  const remStr = fmtCompactTokens(snap.remainingTokens);
  const etaPart =
    snap.estTurnsRemaining !== null ? ` · 预计还剩 ~${snap.estTurnsRemaining} 轮` : '';

  let userMarkdown = '';
  if (snap.level === 'critical') {
    userMarkdown =
      `> ${glyph} **上下文临界预警 ${snap.pct.toFixed(0)}%**（\`${usedStr} / ${limitStr}\`，剩余 \`${remStr}\`${etaPart}）\n` +
      `> 即将触及 ${snap.modelLabel} 硬上限，建议立刻执行 \`/compact\` 原位压缩，或执行 \`/compact-new\` 无损交接新对话。`;
  } else if (snap.level === 'warn') {
    userMarkdown =
      `> ${glyph} **上下文水位 ${snap.pct.toFixed(0)}%**（\`${usedStr} / ${limitStr}\`，剩余 \`${remStr}\`${etaPart}）· ` +
      `建议适时使用 \`/compact\` 或 \`/compact-new\` 保持推理清晰。`;
  } else {
    // always_compact safe subtle single line
    userMarkdown = `${glyph} 上下文 **${snap.pct.toFixed(0)}%**（\`${usedStr} / ${limitStr}\` · ${snap.modelLabel} · 缓存命中 ${snap.cacheHitRate.toFixed(0)}%）`;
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
