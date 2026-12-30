export interface ModelLimitInfo {
  limit: number;
  source: 'model_hard_limit' | 'empirical_checkpoint' | 'custom';
  note: string;
}

/**
 * Format raw Antigravity internal model slugs into clean readable labels.
 */
export function formatModelName(raw?: string): string {
  if (!raw || !raw.trim()) return 'Unknown Model';
  const cleaned = raw.trim();
  const tierMatch = cleaned.match(/^(.*?)[-_](xhigh|high|medium|low|fast|flash|pro)$/i);
  const base = tierMatch ? tierMatch[1] : cleaned;
  const tier = tierMatch ? tierMatch[2] : '';

  const prettyBase = base
    .replace(/[-_]+/g, ' ')
    .replace(/\btiered\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');

  if (!tier) return prettyBase || cleaned;
  const prettyTier =
    tier.toLowerCase() === 'xhigh'
      ? 'XHigh'
      : tier[0].toUpperCase() + tier.slice(1).toLowerCase();
  return `${prettyBase} (${prettyTier})`;
}

/**
 * Resolve the hard context window ceiling for a given model slug.
 * Empirical note: on Antigravity, Gemini 4 & element-codename Gemini models
 * (Neon, Carbon, Hydrogen, Helium) trigger hard CHECKPOINT compaction right at 512K.
 */
export function resolveModelContextLimit(
  rawModel?: string,
  overrides?: Record<string, number>
): ModelLimitInfo {
  const key = (rawModel || '').trim().toLowerCase();
  if (overrides) {
    if (rawModel && typeof overrides[rawModel] === 'number' && overrides[rawModel] >= 16_000) {
      return {
        limit: Math.round(overrides[rawModel]),
        source: 'custom',
        note: '用户自定义硬上限',
      };
    }
    if (key && typeof overrides[key] === 'number' && overrides[key] >= 16_000) {
      return {
        limit: Math.round(overrides[key]),
        source: 'custom',
        note: '用户自定义硬上限',
      };
    }
    // Prefix / wildcard family override support (e.g. "gemini-helium" or "gemini-helium-*")
    if (key) {
      for (const [pattern, val] of Object.entries(overrides)) {
        if (typeof val !== 'number' || val < 16_000) continue;
        const pNorm = pattern.trim().toLowerCase().replace(/\*+$/, '');
        if (pNorm.length >= 4 && key.startsWith(pNorm)) {
          return {
            limit: Math.round(val),
            source: 'custom',
            note: '用户自定义模型族上限',
          };
        }
      }
    }
  }

  // Gemini 4 & Antigravity element-codename series (Neon / Carbon / Hydrogen / Helium / Argon):
  // Empirically verified hard CHECKPOINT wall at 512,000 tokens
  if (
    /^gemini[-_ ]?4\b/i.test(key) ||
    /(?:^|[-_ ])(?:gemini[-_ ]?)?(?:neon|carbon|hydrogen|helium|argon)(?:$|[-_ ])/i.test(key)
  ) {
    return {
      limit: 512_000,
      source: 'empirical_checkpoint',
      note: 'Antigravity 实测硬截断上限 512K',
    };
  }

  // Gemini 1.5 / 2.0 / 2.5 / 3.x / 5.x standard 1M window
  if (/^gemini[-_ ]?(1\.5|2|3|5)/i.test(key) || key.includes('gemini')) {
    return {
      limit: 1_000_000,
      source: 'model_hard_limit',
      note: 'Gemini 原生 1M 硬上限',
    };
  }

  // Claude family: Claude 5.x (Opus/Sonnet/Fable/Mythos/Haiku 5.x) support 1M natively
  if (key.includes('claude')) {
    if (
      key.includes('1m') ||
      key.includes('[1m]') ||
      /claude[-_ ]?(?:opus|sonnet|fable|mythos|haiku)?[-_ ]?5(?:$|[-_.]\d*)/i.test(key)
    ) {
      return {
        limit: 1_000_000,
        source: 'model_hard_limit',
        note: 'Claude 1M 硬上限',
      };
    }
    return {
      limit: 200_000,
      source: 'model_hard_limit',
      note: 'Claude 原生 200K 硬上限',
    };
  }

  // OpenAI GPT / o-series
  if (key.includes('gpt-4.1') || /gpt[-_ ]?5[-_.]4/i.test(key)) {
    return {
      limit: 1_000_000,
      source: 'model_hard_limit',
      note: 'GPT 1M 硬上限',
    };
  }
  if (key.includes('gpt-5')) {
    return {
      limit: 400_000,
      source: 'model_hard_limit',
      note: 'GPT-5 原生 400K 硬上限',
    };
  }
  if (/(?:^|[-_ ])(o1|o3|o4)(?:$|[-_ ])/i.test(key)) {
    return {
      limit: 200_000,
      source: 'model_hard_limit',
      note: 'OpenAI Reasoning 200K 硬上限',
    };
  }
  if (key.includes('gpt-4') || key.includes('deepseek')) {
    return {
      limit: 128_000,
      source: 'model_hard_limit',
      note: '模型原生 128K 硬上限',
    };
  }

  return {
    limit: 200_000,
    source: 'model_hard_limit',
    note: '默认模型硬上限 200K',
  };
}

/**
 * Self-calibrate ceiling if real clean usage exceeds the nominal default limit by >5%
 * with zero compaction checkpoints (prevents false >100% alarms on future unseen models).
 */
export function calibrateObservedLimit(
  info: ModelLimitInfo,
  currentTokens: number,
  checkpointsCount: number
): ModelLimitInfo {
  if (info.source === 'custom' || checkpointsCount > 0 || currentTokens <= info.limit * 1.05) {
    return info;
  }
  const tiers = [256_000, 400_000, 512_000, 1_000_000, 2_000_000];
  const nextTier = tiers.find((t) => t >= currentTokens * 1.05) ?? Math.ceil(currentTokens / 100_000) * 100_000;
  return {
    limit: nextTier,
    source: 'empirical_checkpoint',
    note: `按实测占用自动校准 ${fmtCompactTokens(nextTier)}`,
  };
}

export function fmtCompactTokens(n: number): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${sign}${Math.round(abs / 1_000)}K`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}K`;
  return `${sign}${Math.round(abs)}`;
}
