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
 * Empirical note: on Antigravity, Gemini 4 models trigger hard CHECKPOINT compaction
 * consistently right at 512,000 tokens (verified across local transcripts).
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
  }

  // Gemini 4 series on Antigravity: empirically observed hard CHECKPOINT wall at 512K
  if (/^gemini[-_ ]?4\b/i.test(key)) {
    return {
      limit: 512_000,
      source: 'empirical_checkpoint',
      note: 'Antigravity 实测硬截断上限 512K',
    };
  }

  // Gemini 1.5 / 2.0 / 2.5 / 3.x standard 1M window
  if (/^gemini[-_ ]?(1\.5|2|3)/i.test(key) || key.includes('gemini')) {
    return {
      limit: 1_000_000,
      source: 'model_hard_limit',
      note: 'Gemini 原生 1M 硬上限',
    };
  }

  // Claude family
  if (key.includes('claude')) {
    if (key.includes('1m') || key.includes('[1m]')) {
      return {
        limit: 1_000_000,
        source: 'model_hard_limit',
        note: 'Claude 1M 扩展硬上限',
      };
    }
    return {
      limit: 200_000,
      source: 'model_hard_limit',
      note: 'Claude 原生 200K 硬上限',
    };
  }

  // OpenAI GPT / o-series
  if (key.includes('gpt-4.1')) {
    return {
      limit: 1_000_000,
      source: 'model_hard_limit',
      note: 'GPT-4.1 原生 1M 硬上限',
    };
  }
  if (key.includes('gpt-5')) {
    return {
      limit: 400_000,
      source: 'model_hard_limit',
      note: 'GPT-5 原生 400K 硬上限',
    };
  }
  if (/\b(o1|o3|o4)\b/i.test(key)) {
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

export function fmtCompactTokens(n: number): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${sign}${Math.round(abs / 1_000)}K`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}K`;
  return `${sign}${Math.round(abs)}`;
}
