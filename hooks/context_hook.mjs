// hooks/context_hook.ts
import fs2 from "node:fs";
import path2 from "node:path";

// shared/analyzer_fast.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// shared/models.ts
function formatModelName(raw) {
  if (!raw || !raw.trim()) return "Unknown Model";
  const cleaned = raw.trim();
  const tierMatch = cleaned.match(/^(.*?)[-_](xhigh|high|medium|low|fast|flash|pro)$/i);
  const base = tierMatch ? tierMatch[1] : cleaned;
  const tier = tierMatch ? tierMatch[2] : "";
  const prettyBase = base.replace(/[-_]+/g, " ").replace(/\btiered\b/gi, "").replace(/\s+/g, " ").trim().split(" ").map((w) => w ? w[0].toUpperCase() + w.slice(1) : "").join(" ");
  if (!tier) return prettyBase || cleaned;
  const prettyTier = tier.toLowerCase() === "xhigh" ? "XHigh" : tier[0].toUpperCase() + tier.slice(1).toLowerCase();
  return `${prettyBase} (${prettyTier})`;
}
function resolveModelContextLimit(rawModel, overrides) {
  const key = (rawModel || "").trim().toLowerCase();
  if (overrides) {
    if (rawModel && typeof overrides[rawModel] === "number" && overrides[rawModel] >= 16e3) {
      return {
        limit: Math.round(overrides[rawModel]),
        source: "custom",
        note: "\u7528\u6237\u81EA\u5B9A\u4E49\u786C\u4E0A\u9650"
      };
    }
    if (key && typeof overrides[key] === "number" && overrides[key] >= 16e3) {
      return {
        limit: Math.round(overrides[key]),
        source: "custom",
        note: "\u7528\u6237\u81EA\u5B9A\u4E49\u786C\u4E0A\u9650"
      };
    }
    if (key) {
      for (const [pattern, val] of Object.entries(overrides)) {
        if (typeof val !== "number" || val < 16e3) continue;
        const pNorm = pattern.trim().toLowerCase().replace(/\*+$/, "");
        if (pNorm.length >= 4 && key.startsWith(pNorm)) {
          return {
            limit: Math.round(val),
            source: "custom",
            note: "\u7528\u6237\u81EA\u5B9A\u4E49\u6A21\u578B\u65CF\u4E0A\u9650"
          };
        }
      }
    }
  }
  if (/^gemini[-_ ]?4\b/i.test(key) || /(?:^|[-_ ])(?:gemini[-_ ]?)?(?:neon|carbon|hydrogen|helium|argon)(?:$|[-_ ])/i.test(key)) {
    return {
      limit: 512e3,
      source: "empirical_checkpoint",
      note: "Antigravity \u5B9E\u6D4B\u786C\u622A\u65AD\u4E0A\u9650 512K"
    };
  }
  if (/^gemini[-_ ]?(1\.5|2|3|5)/i.test(key) || key.includes("gemini")) {
    return {
      limit: 1e6,
      source: "model_hard_limit",
      note: "Gemini \u539F\u751F 1M \u786C\u4E0A\u9650"
    };
  }
  if (key.includes("claude")) {
    if (key.includes("1m") || key.includes("[1m]") || /claude[-_ ]?(?:opus|sonnet|fable|mythos|haiku)?[-_ ]?5(?:$|[-_.]\d*)/i.test(key)) {
      return {
        limit: 1e6,
        source: "model_hard_limit",
        note: "Claude 1M \u786C\u4E0A\u9650"
      };
    }
    return {
      limit: 2e5,
      source: "model_hard_limit",
      note: "Claude \u539F\u751F 200K \u786C\u4E0A\u9650"
    };
  }
  if (key.includes("gpt-4.1") || /gpt[-_ ]?5[-_.]4/i.test(key)) {
    return {
      limit: 1e6,
      source: "model_hard_limit",
      note: "GPT 1M \u786C\u4E0A\u9650"
    };
  }
  if (key.includes("gpt-5")) {
    return {
      limit: 4e5,
      source: "model_hard_limit",
      note: "GPT-5 \u539F\u751F 400K \u786C\u4E0A\u9650"
    };
  }
  if (/(?:^|[-_ ])(o1|o3|o4)(?:$|[-_ ])/i.test(key)) {
    return {
      limit: 2e5,
      source: "model_hard_limit",
      note: "OpenAI Reasoning 200K \u786C\u4E0A\u9650"
    };
  }
  if (key.includes("gpt-4") || key.includes("deepseek")) {
    return {
      limit: 128e3,
      source: "model_hard_limit",
      note: "\u6A21\u578B\u539F\u751F 128K \u786C\u4E0A\u9650"
    };
  }
  return {
    limit: 2e5,
    source: "model_hard_limit",
    note: "\u9ED8\u8BA4\u6A21\u578B\u786C\u4E0A\u9650 200K"
  };
}
function calibrateObservedLimit(info, currentTokens, checkpointsCount) {
  if (info.source === "custom" || checkpointsCount > 0 || currentTokens <= info.limit * 1.05) {
    return info;
  }
  const tiers = [256e3, 4e5, 512e3, 1e6, 2e6];
  const nextTier = tiers.find((t) => t >= currentTokens * 1.05) ?? Math.ceil(currentTokens / 1e5) * 1e5;
  return {
    limit: nextTier,
    source: "empirical_checkpoint",
    note: `\u6309\u5B9E\u6D4B\u5360\u7528\u81EA\u52A8\u6821\u51C6 ${fmtCompactTokens(nextTier)}`
  };
}
function fmtCompactTokens(n) {
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${sign}${Math.round(abs / 1e3)}K`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  return `${sign}${Math.round(abs)}`;
}

// shared/types.ts
var DEFAULT_PREFS = {
  warnPct: 70,
  criticalPct: 85,
  warnTokens: 2e5,
  hookMode: "threshold",
  theme: "auto",
  modelLimitOverrides: {}
};

// shared/analyzer_fast.ts
function getDefaultAgyRoot() {
  return process.env.ANTIGRAVITY_ROOT || path.join(os.homedir(), ".gemini", "antigravity");
}
function getDefaultDataDir() {
  return process.env.PLUGIN_DATA || path.join(getDefaultAgyRoot(), "plugin_data", "context-ring");
}
function clampPct(n, min, max) {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}
function loadPrefsFast(dataDir) {
  const file = path.join(dataDir, "prefs.json");
  try {
    if (!fs.existsSync(file)) return { ...DEFAULT_PREFS, modelLimitOverrides: {} };
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    const warnPct = clampPct(raw.warnPct ?? DEFAULT_PREFS.warnPct, 30, 95);
    const criticalPct = clampPct(Math.max(warnPct + 5, raw.criticalPct ?? DEFAULT_PREFS.criticalPct), 40, 99);
    const rawWarnTokens = raw.warnTokens === void 0 ? DEFAULT_PREFS.warnTokens : Number(raw.warnTokens);
    const warnTokens = !Number.isFinite(rawWarnTokens) || rawWarnTokens <= 0 ? 0 : Math.min(1e6, Math.max(4e4, Math.round(rawWarnTokens)));
    const hookMode = raw.hookMode === "always_compact" || raw.hookMode === "off" || raw.hookMode === "threshold" ? raw.hookMode : DEFAULT_PREFS.hookMode;
    const theme = raw.theme === "light" || raw.theme === "dark" || raw.theme === "auto" ? raw.theme : DEFAULT_PREFS.theme;
    const overrides = {};
    if (raw.modelLimitOverrides && typeof raw.modelLimitOverrides === "object") {
      for (const [k, v] of Object.entries(raw.modelLimitOverrides)) {
        const num = Number(v);
        if (k && Number.isFinite(num) && num >= 16e3 && num <= 1e7) {
          overrides[k] = Math.round(num);
        }
      }
    }
    return { warnPct, criticalPct, warnTokens, hookMode, theme, modelLimitOverrides: overrides };
  } catch {
    return { ...DEFAULT_PREFS, modelLimitOverrides: {} };
  }
}
function decodePbtxtFast(pbtxtPath) {
  try {
    if (!fs.existsSync(pbtxtPath)) return { title: null, archived: false };
    const raw = fs.readFileSync(pbtxtPath, "utf-8");
    const archived = /\barchived\s*:\s*true\b/.test(raw);
    const m = raw.match(/\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (!m) return { title: null, archived };
    const escaped = m[1];
    const bytes = [];
    for (let i = 0; i < escaped.length; ) {
      if (escaped[i] === "\\" && i + 1 < escaped.length) {
        const oct = escaped.slice(i + 1, i + 4).match(/^[0-7]{3}/);
        if (oct) {
          bytes.push(parseInt(oct[0], 8));
          i += 4;
          continue;
        }
        const ch = escaped[i + 1];
        if (ch === "n") bytes.push(10);
        else if (ch === "r") bytes.push(13);
        else if (ch === "t") bytes.push(9);
        else bytes.push(...Buffer.from(ch, "utf-8"));
        i += 2;
      } else {
        bytes.push(...Buffer.from(escaped[i], "utf-8"));
        i += 1;
      }
    }
    return { title: Buffer.from(bytes).toString("utf-8").trim() || null, archived };
  } catch {
    return { title: null, archived: false };
  }
}
function isCompactedTitle(title) {
  if (!title) return false;
  return /[（(][^）)]*已(?:合流)?归档[）)]\s*$/.test(title.trim());
}
function analyzeTranscriptFast(transcriptPath, sessionId, prefs, annDir, fallbackModel) {
  let raw = "";
  try {
    raw = fs.readFileSync(transcriptPath, "utf-8");
  } catch {
    return null;
  }
  let lastModel = fallbackModel || "unknown";
  let currentTokens = 0;
  let prevContextTokens = 0;
  let lastCacheReadTokens = 0;
  let lastOutputTokens = 0;
  let turns = 0;
  let turnsSinceCheckpoint = 0;
  let plannerCalls = 0;
  let checkpointsCount = 0;
  let baselineAfterCheckpoint = null;
  let trailingCheckpoint = false;
  let segCacheReadSum = 0;
  let segPromptSum = 0;
  let hasInteractiveUser = false;
  let hasAgentDelegatedInput = false;
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.length < 10) continue;
    const isPlanner = line.includes('"PLANNER_RESPONSE"');
    const isUser = !isPlanner && line.includes('"USER_INPUT"');
    const isCp = !isPlanner && !isUser && line.includes('"CHECKPOINT"');
    if (!isPlanner && !isUser && !isCp) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const type = typeof obj.type === "string" ? obj.type : "";
    if (type === "USER_INPUT") {
      trailingCheckpoint = false;
      const source = typeof obj.source === "string" ? obj.source : "";
      if (source === "USER_EXPLICIT" || source === "") hasInteractiveUser = true;
      else if (source.includes("AGENT") || source.includes("SUBAGENT")) hasAgentDelegatedInput = true;
      turns += 1;
      turnsSinceCheckpoint += 1;
    } else if (type === "PLANNER_RESPONSE") {
      trailingCheckpoint = false;
      plannerCalls += 1;
      if (typeof obj.model === "string" && obj.model.trim()) lastModel = obj.model.trim();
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
    } else if (type === "CHECKPOINT") {
      trailingCheckpoint = true;
      checkpointsCount += 1;
      turnsSinceCheckpoint = 0;
      baselineAfterCheckpoint = null;
      segCacheReadSum = 0;
      segPromptSum = 0;
    }
  }
  if (plannerCalls === 0 && turns === 0) return null;
  const effectiveCurrentTokens = trailingCheckpoint ? Math.min(currentTokens, 36e3) : currentTokens;
  const baseLimitInfo = resolveModelContextLimit(lastModel, prefs.modelLimitOverrides);
  const limitInfo = calibrateObservedLimit(baseLimitInfo, effectiveCurrentTokens, checkpointsCount);
  const contextLimit = limitInfo.limit;
  const pct = contextLimit > 0 ? Math.round(effectiveCurrentTokens / contextLimit * 1e3) / 10 : 0;
  const level = pct >= prefs.criticalPct ? "critical" : pct >= prefs.warnPct ? "warn" : "safe";
  const remainingTokens = Math.max(0, contextLimit - effectiveCurrentTokens);
  const projectedNextTokens = trailingCheckpoint ? effectiveCurrentTokens : effectiveCurrentTokens + lastOutputTokens;
  const lastCallCache = effectiveCurrentTokens > 0 ? lastCacheReadTokens / effectiveCurrentTokens * 100 : 0;
  const segCache = segPromptSum > 0 ? segCacheReadSum / segPromptSum * 100 : 0;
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
  const title = pbMeta.title || `\u4F1A\u8BDD ${sessionId.slice(0, 8)}`;
  const archived = Boolean(pbMeta.archived || isCompactedTitle(title));
  const isSubagent = turns === 0 && plannerCalls > 0 || !hasInteractiveUser && hasAgentDelegatedInput;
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
    isSubagent
  };
}

// hooks/context_hook.ts
function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}
function loadHookState(stateFile) {
  try {
    if (!fs2.existsSync(stateFile)) return {};
    return JSON.parse(fs2.readFileSync(stateFile, "utf-8"));
  } catch {
    return {};
  }
}
function saveHookState(stateFile, map) {
  try {
    fs2.mkdirSync(path2.dirname(stateFile), { recursive: true });
    const entries = Object.entries(map).sort((a, b) => (b[1].lastUpdatedAt || "").localeCompare(a[1].lastUpdatedAt || "")).slice(0, 80);
    const tmp = `${stateFile}.tmp.${process.pid}`;
    fs2.writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries), null, 2), "utf-8");
    fs2.renameSync(tmp, stateFile);
  } catch {
  }
}
function ringGlyph(pct) {
  if (pct >= 88) return "\u25CF";
  if (pct >= 62) return "\u25D5";
  if (pct >= 37) return "\u25D0";
  if (pct >= 12) return "\u25D4";
  return "\u25CB";
}
function resolveTranscriptPath(input) {
  if (input.transcriptPath && fs2.existsSync(input.transcriptPath)) {
    return input.transcriptPath;
  }
  if (input.conversationId) {
    const candidate = path2.join(
      getDefaultAgyRoot(),
      "brain",
      input.conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );
    if (fs2.existsSync(candidate)) return candidate;
  }
  return null;
}
async function main() {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.stdout.write("{}\n");
    return;
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stdout.write("{}\n");
    return;
  }
  const dataDir = getDefaultDataDir();
  const prefs = loadPrefsFast(dataDir);
  if (prefs.hookMode === "off") {
    process.stdout.write("{}\n");
    return;
  }
  const tPath = resolveTranscriptPath(input);
  if (!tPath) {
    process.stdout.write("{}\n");
    return;
  }
  const convId = input.conversationId || path2.basename(path2.resolve(tPath, "..", "..", ".."));
  const annDir = path2.join(getDefaultAgyRoot(), "annotations");
  const snap = analyzeTranscriptFast(tPath, convId, prefs, annDir, input.modelName);
  if (!snap || snap.currentTokens <= 0 || snap.archived || snap.isSubagent) {
    process.stdout.write("{}\n");
    return;
  }
  const stateFile = path2.join(dataDir, "hook_state.json");
  const stateMap = loadHookState(stateFile);
  const prev = stateMap[convId];
  const effectiveTokens = Math.max(snap.currentTokens, snap.projectedNextTokens);
  const effectivePct = snap.contextLimit > 0 ? Math.round(effectiveTokens / snap.contextLimit * 1e3) / 10 : snap.pct;
  const baseLevel = effectivePct >= prefs.criticalPct ? "critical" : effectivePct >= prefs.warnPct ? "warn" : "safe";
  const hitSoftTokens = baseLevel === "safe" && prefs.warnTokens > 0 && snap.contextLimit >= 32e4 && effectiveTokens >= prefs.warnTokens;
  const effectiveLevel = hitSoftTokens ? "soft_tokens" : baseLevel;
  const effectiveRem = Math.max(0, snap.contextLimit - effectiveTokens);
  const compacted = prev !== void 0 && (snap.checkpointsCount > prev.lastCheckpointsCount || effectivePct + 15 < prev.lastNotifiedPct);
  if (effectiveLevel === "safe" && prefs.hookMode !== "always_compact") {
    if (prev && (prev.lastNotifiedLevel !== "safe" || compacted)) {
      stateMap[convId] = {
        lastNotifiedPct: effectivePct,
        lastNotifiedLevel: "safe",
        lastNotifiedTurn: snap.turns,
        lastNotifiedTokens: effectiveTokens,
        lastCheckpointsCount: snap.checkpointsCount,
        lastUpdatedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      saveHookState(stateFile, stateMap);
    }
    process.stdout.write("{}\n");
    return;
  }
  let shouldEmit = false;
  if (prefs.hookMode === "always_compact") {
    if (!prev || compacted || snap.turns > prev.lastNotifiedTurn || effectiveLevel !== prev.lastNotifiedLevel) {
      shouldEmit = true;
    }
  } else {
    if (effectiveLevel === "critical") {
      if (!prev || compacted || prev.lastNotifiedLevel !== "critical" || effectivePct >= prev.lastNotifiedPct + 4 || snap.turns >= prev.lastNotifiedTurn + 3) {
        shouldEmit = true;
      }
    } else if (effectiveLevel === "warn") {
      if (!prev || compacted || prev.lastNotifiedLevel === "none" || prev.lastNotifiedLevel === "safe" || prev.lastNotifiedLevel === "soft_tokens" || effectivePct >= prev.lastNotifiedPct + 8 || snap.turns >= prev.lastNotifiedTurn + 6) {
        shouldEmit = true;
      }
    } else if (effectiveLevel === "soft_tokens") {
      const prevTok = prev?.lastNotifiedTokens ?? 0;
      if (!prev || compacted || prev.lastNotifiedLevel === "none" || prev.lastNotifiedLevel === "safe" || effectiveTokens >= prevTok + 6e4) {
        shouldEmit = true;
      }
    }
  }
  if (!shouldEmit) {
    process.stdout.write("{}\n");
    return;
  }
  stateMap[convId] = {
    lastNotifiedPct: effectivePct,
    lastNotifiedLevel: effectiveLevel,
    lastNotifiedTurn: snap.turns,
    lastNotifiedTokens: effectiveTokens,
    lastCheckpointsCount: snap.checkpointsCount,
    lastUpdatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  saveHookState(stateFile, stateMap);
  const glyph = ringGlyph(effectivePct);
  const usedStr = fmtCompactTokens(effectiveTokens);
  const limitStr = fmtCompactTokens(snap.contextLimit);
  const remStr = fmtCompactTokens(effectiveRem);
  const etaPart = snap.estTurnsRemaining !== null ? ` \xB7 \u9884\u8BA1\u8FD8\u5269 ~${snap.estTurnsRemaining} \u8F6E` : "";
  let userMarkdown = "";
  if (effectiveLevel === "critical") {
    userMarkdown = `> ${glyph} **\u4E0A\u4E0B\u6587\u4E34\u754C\u9884\u8B66 ${effectivePct.toFixed(0)}%**\uFF08\`${usedStr} / ${limitStr}\`\uFF0C\u5269\u4F59 \`${remStr}\`${etaPart}\uFF09
> \u5373\u5C06\u89E6\u53CA ${snap.modelLabel} \u786C\u4E0A\u9650\uFF0C\u5EFA\u8BAE\u7ACB\u523B\u6267\u884C \`/compact\` \u539F\u4F4D\u538B\u7F29\uFF0C\u6216\u6267\u884C \`/compact-new\` \u65E0\u635F\u4EA4\u63A5\u65B0\u5BF9\u8BDD\u3002`;
  } else if (effectiveLevel === "warn") {
    userMarkdown = `> ${glyph} **\u4E0A\u4E0B\u6587\u6C34\u4F4D ${effectivePct.toFixed(0)}%**\uFF08\`${usedStr} / ${limitStr}\`\uFF0C\u5269\u4F59 \`${remStr}\`${etaPart}\uFF09\xB7 \u5EFA\u8BAE\u9002\u65F6\u4F7F\u7528 \`/compact\` \u6216 \`/compact-new\` \u4FDD\u6301\u63A8\u7406\u6E05\u6670\u3002`;
  } else if (effectiveLevel === "soft_tokens") {
    const softStr = fmtCompactTokens(prefs.warnTokens);
    userMarkdown = `> ${glyph} **\u957F\u4E0A\u4E0B\u6587\u805A\u7126\u63D0\u9192**\uFF08\u5DF2\u8FBE \`${usedStr}\`\uFF0C\u8DE8\u8FC7 \`${softStr}\` \u8F6F\u63D0\u9192\u7EBF \xB7 ${effectivePct.toFixed(0)}% of \`${limitStr}\`\uFF09\xB7 \u867D\u8DDD\u6A21\u578B\u786C\u4E0A\u9650\u4ECD\u6709\u4F59\u91CF\uFF0C\u5EFA\u8BAE\u9002\u65F6 \`/compact-new\` \u9632\u6B62\u957F\u5BF9\u8BDD\u4E3B\u7EBF\u6F02\u79FB\u4E0E\u7F13\u5B58\u81A8\u80C0\u3002`;
  } else {
    userMarkdown = `${glyph} \u4E0A\u4E0B\u6587 **${effectivePct.toFixed(0)}%**\uFF08\`${usedStr} / ${limitStr}\` \xB7 ${snap.modelLabel} \xB7 \u7F13\u5B58\u547D\u4E2D ${snap.cacheHitRate.toFixed(0)}%\uFF09`;
  }
  const out = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: userMarkdown
          }
        }
      }
    ]
  };
  process.stdout.write(`${JSON.stringify(out)}
`);
}
main().catch(() => {
  process.stdout.write("{}\n");
});
