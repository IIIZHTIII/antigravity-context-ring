// hooks/context_hook.ts
import fs2 from "node:fs";
import path2 from "node:path";

// shared/analyzer.ts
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
  }
  if (/^gemini[-_ ]?4\b/i.test(key)) {
    return {
      limit: 512e3,
      source: "empirical_checkpoint",
      note: "Antigravity \u5B9E\u6D4B\u786C\u622A\u65AD\u4E0A\u9650 512K"
    };
  }
  if (/^gemini[-_ ]?(1\.5|2|3)/i.test(key) || key.includes("gemini")) {
    return {
      limit: 1e6,
      source: "model_hard_limit",
      note: "Gemini \u539F\u751F 1M \u786C\u4E0A\u9650"
    };
  }
  if (key.includes("claude")) {
    if (key.includes("1m") || key.includes("[1m]")) {
      return {
        limit: 1e6,
        source: "model_hard_limit",
        note: "Claude 1M \u6269\u5C55\u786C\u4E0A\u9650"
      };
    }
    return {
      limit: 2e5,
      source: "model_hard_limit",
      note: "Claude \u539F\u751F 200K \u786C\u4E0A\u9650"
    };
  }
  if (key.includes("gpt-4.1")) {
    return {
      limit: 1e6,
      source: "model_hard_limit",
      note: "GPT-4.1 \u539F\u751F 1M \u786C\u4E0A\u9650"
    };
  }
  if (key.includes("gpt-5")) {
    return {
      limit: 4e5,
      source: "model_hard_limit",
      note: "GPT-5 \u539F\u751F 400K \u786C\u4E0A\u9650"
    };
  }
  if (/\b(o1|o3|o4)\b/i.test(key)) {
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
function fmtCompactTokens(n) {
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${sign}${Math.round(abs / 1e3)}K`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  return `${sign}${Math.round(abs)}`;
}

// shared/project_catalog.ts
import { DatabaseSync } from "node:sqlite";

// shared/types.ts
var DEFAULT_PREFS = {
  warnPct: 70,
  criticalPct: 85,
  hookMode: "threshold",
  theme: "auto",
  modelLimitOverrides: {}
};

// shared/analyzer.ts
function getDefaultAgyRoot() {
  return process.env.ANTIGRAVITY_ROOT || path.join(os.homedir(), ".gemini", "antigravity");
}
function getDefaultDataDir() {
  return process.env.PLUGIN_DATA || path.join(getDefaultAgyRoot(), "plugin_data", "context-ring");
}
function loadPrefs(dataDir) {
  const file = path.join(dataDir, "prefs.json");
  try {
    if (!fs.existsSync(file)) return { ...DEFAULT_PREFS, modelLimitOverrides: {} };
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    const warnPct = clampPct(raw.warnPct ?? DEFAULT_PREFS.warnPct, 30, 95);
    const criticalPct = clampPct(
      Math.max(warnPct + 5, raw.criticalPct ?? DEFAULT_PREFS.criticalPct),
      40,
      99
    );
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
    return { warnPct, criticalPct, hookMode, theme, modelLimitOverrides: overrides };
  } catch {
    return { ...DEFAULT_PREFS, modelLimitOverrides: {} };
  }
}
function clampPct(n, min, max) {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}
function decodePbtxtMeta(pbtxtPath) {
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
    const decoded = Buffer.from(bytes).toString("utf-8").trim();
    return { title: decoded || null, archived };
  } catch {
    return { title: null, archived: false };
  }
}
function isCompactedTitle(title) {
  if (!title) return false;
  return /[（(][^）)]*已(?:合流)?归档[）)]\s*$/.test(title.trim());
}
function cleanFallbackTitle(content) {
  const stripped = content.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ").replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, " ").replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (!stripped) return null;
  if (/@\[Quote\]/i.test(stripped)) {
    const rest = stripped.replace(/@\[Quote\]/gi, "").replace(/\s+/g, " ").trim();
    const label = rest ? `\u5F15\u7528 \xB7 ${rest}` : "\u5F15\u7528\u8FFD\u95EE";
    return label.slice(0, 36);
  }
  return stripped.length >= 2 ? stripped.slice(0, 36) : null;
}
function inferProjectAndWorkspace(sampleText, title = "") {
  let workspaceRoot = null;
  const rootJsonMatch = sampleText.match(/"path"\s*:\s*"([A-Za-z]:\\\\[^"]+)"/);
  if (rootJsonMatch) {
    workspaceRoot = rootJsonMatch[1].replace(/\\\\/g, "\\");
  } else {
    const openedMatch = sampleText.match(/openedProjectRoots=\["([A-Za-z]:\\\\[^"]+)"/);
    if (openedMatch) {
      workspaceRoot = openedMatch[1].replace(/\\\\/g, "\\");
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
    return { projectHint: "Antigravity", workspaceRoot };
  }
  return { projectHint: "\u901A\u7528\u4F1A\u8BDD", workspaceRoot };
}
function classifyLevel(pct, prefs) {
  if (pct >= prefs.criticalPct) return "critical";
  if (pct >= prefs.warnPct) return "warn";
  return "safe";
}
function summarizeGenericLabel(obj) {
  if (typeof obj.tool_name === "string" && obj.tool_name) return obj.tool_name;
  if (typeof obj.step_type === "string" && obj.step_type) {
    return obj.step_type.replace(/^CORTEX_STEP_TYPE_/i, "").toLowerCase();
  }
  const content = typeof obj.content === "string" ? obj.content : "";
  const m = content.match(/"?(read_file|run_command|write_file|edit_file|search_web|call_mcp_tool|invoke_subagent)"?/i);
  if (m) return m[1];
  const toolOut = content.match(/Tool\s+([a-zA-Z0-9_-]+)/i);
  if (toolOut) return toolOut[1];
  return "tool_output";
}
function estimateRawChars(obj) {
  let chars = 0;
  if (typeof obj.content === "string") chars += obj.content.length;
  if (typeof obj.thinking === "string") chars += obj.thinking.length;
  if (typeof obj.output === "string") chars += obj.output.length;
  if (Array.isArray(obj.tool_calls)) {
    chars += JSON.stringify(obj.tool_calls).length;
  }
  if (chars === 0) {
    chars = Math.min(4e3, JSON.stringify(obj).length);
  }
  return Math.max(20, chars);
}
function analyzeTranscriptFile(transcriptPath, sessionId, prefs, annDir, catalogEntry, hasCatalogDb = false) {
  if (!fs.existsSync(transcriptPath)) return null;
  let stat;
  let raw = "";
  try {
    stat = fs.statSync(transcriptPath);
    raw = fs.readFileSync(transcriptPath, "utf-8");
  } catch {
    return null;
  }
  let fallbackTitle = null;
  let lastModel = "unknown";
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
  let lastCheckpointAt = null;
  let lastCheckpointTokens = null;
  let baselineAfterCheckpoint = null;
  const trendAll = [];
  let weightsSinceCheckpoint = [];
  let lastToolNameQueue = [];
  let hasInteractiveUser = false;
  let hasAgentDelegatedInput = false;
  let firstStepIndex = null;
  let hasQuoteInput = false;
  let sampleSignalText = "";
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const type = typeof obj.type === "string" ? obj.type : "";
    const source = typeof obj.source === "string" ? obj.source : "";
    const stepIndex = typeof obj.step_index === "number" ? obj.step_index : i;
    if (firstStepIndex === null && typeof obj.step_index === "number") {
      firstStepIndex = obj.step_index;
    }
    const createdAt = typeof obj.created_at === "string" ? obj.created_at : lastUpdatedAt;
    if (typeof obj.created_at === "string") lastUpdatedAt = obj.created_at;
    if (sampleSignalText.length < 3600 && typeof obj.content === "string") {
      if (type === "USER_INPUT" || obj.content.includes("CHAT_FILE_OPENER_CONTEXT")) {
        sampleSignalText += "\n" + obj.content.slice(0, 1200);
      }
    }
    if (type === "USER_INPUT") {
      if (source === "USER_EXPLICIT" || source === "") {
        hasInteractiveUser = true;
      } else if (source.includes("AGENT") || source.includes("SUBAGENT")) {
        hasAgentDelegatedInput = true;
      }
      turns += 1;
      turnsSinceCheckpoint += 1;
      const content = typeof obj.content === "string" ? obj.content : "";
      if (content.includes("@[Quote]")) hasQuoteInput = true;
      if (!fallbackTitle && content) {
        const cleaned = cleanFallbackTitle(content);
        if (cleaned) fallbackTitle = cleaned;
      }
      weightsSinceCheckpoint.push({
        stepIndex,
        kind: "user",
        label: "\u7528\u6237\u6D88\u606F",
        weightChars: Math.max(40, content.length),
        createdAt
      });
    } else if (type === "PLANNER_RESPONSE") {
      plannerCalls += 1;
      const inTok = Math.max(0, Number(obj.input_tokens || 0));
      const cacheTok = Math.max(0, Number(obj.cache_read_tokens || 0));
      const outTok = Math.max(0, Number(obj.output_tokens || 0));
      const promptCtx = inTok + cacheTok;
      if (typeof obj.model === "string" && obj.model.trim()) {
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
          createdAt
        });
      }
      if (Array.isArray(obj.tool_calls)) {
        toolCallsCount += obj.tool_calls.length;
        for (const tc of obj.tool_calls) {
          if (tc && typeof tc === "object" && typeof tc.name === "string") {
            lastToolNameQueue.push(String(tc.name));
          }
        }
      }
      weightsSinceCheckpoint.push({
        stepIndex,
        kind: "assistant",
        label: "\u52A9\u624B\u56DE\u590D / \u63A8\u7406",
        weightChars: Math.max(60, outTok * 4 || estimateRawChars(obj)),
        createdAt
      });
    } else if (type === "CHECKPOINT") {
      checkpointsCount += 1;
      turnsSinceCheckpoint = 0;
      lastCheckpointAt = createdAt;
      const cpTok = Math.max(0, Number(obj.input_tokens || 0)) + Math.max(0, Number(obj.cache_read_tokens || 0));
      lastCheckpointTokens = cpTok > 0 ? cpTok : currentTokens;
      baselineAfterCheckpoint = null;
      weightsSinceCheckpoint = [];
      lastToolNameQueue = [];
      trendAll.push({
        stepIndex,
        tokens: lastCheckpointTokens || currentTokens,
        isCheckpoint: true,
        createdAt
      });
    } else if (type === "GENERIC") {
      const toolLabel = lastToolNameQueue.shift() || summarizeGenericLabel(obj);
      weightsSinceCheckpoint.push({
        stepIndex,
        kind: "tool",
        label: toolLabel,
        weightChars: estimateRawChars(obj),
        createdAt
      });
    } else if (type === "SYSTEM_MESSAGE") {
      weightsSinceCheckpoint.push({
        stepIndex,
        kind: "system",
        label: "\u7CFB\u7EDF / \u94A9\u5B50\u6CE8\u5165",
        weightChars: estimateRawChars(obj),
        createdAt
      });
    }
  }
  if (plannerCalls === 0 && turns === 0) return null;
  const limitInfo = resolveModelContextLimit(lastModel, prefs.modelLimitOverrides);
  const contextLimit = limitInfo.limit;
  const ratio = contextLimit > 0 ? currentTokens / contextLimit : 0;
  const pct = Math.round(ratio * 1e3) / 10;
  const level = classifyLevel(pct, prefs);
  const remainingTokens = Math.max(0, contextLimit - currentTokens);
  const projectedNextTokens = currentTokens + lastOutputTokens;
  const cacheHitRate = currentTokens > 0 ? Math.round(lastCacheReadTokens / currentTokens * 1e3) / 10 : 0;
  const lastDeltaTokens = prevContextTokens > 0 ? currentTokens - prevContextTokens : 0;
  let avgTokensPerTurn = 0;
  if (turnsSinceCheckpoint >= 2 && baselineAfterCheckpoint !== null && currentTokens > baselineAfterCheckpoint) {
    avgTokensPerTurn = Math.round((currentTokens - baselineAfterCheckpoint) / Math.max(1, turnsSinceCheckpoint - 1));
  } else if (lastDeltaTokens > 0) {
    avgTokensPerTurn = lastDeltaTokens;
  } else if (turns > 0 && currentTokens > 0) {
    avgTokensPerTurn = Math.round(currentTokens / Math.max(1, turns));
  }
  const estTurnsRemaining = avgTokensPerTurn > 200 ? Math.max(0, Math.floor(remainingTokens / avgTokensPerTurn)) : null;
  const rawByKind = { tool: 0, assistant: 0, user: 0, system: 0 };
  for (const w of weightsSinceCheckpoint) {
    rawByKind[w.kind] += w.weightChars;
  }
  const rawSum = rawByKind.tool + rawByKind.assistant + rawByKind.user + rawByKind.system;
  const baseFloor = Math.min(currentTokens, Math.max(12e3, Math.round(currentTokens * 0.14)));
  const variablePool = Math.max(0, currentTokens - baseFloor);
  const scale = rawSum > 0 ? variablePool / rawSum : 0;
  const toolOutputs = Math.round(rawByKind.tool * scale);
  const assistantReplies = Math.round(rawByKind.assistant * scale);
  const userMessages = Math.round(rawByKind.user * scale);
  const systemAndBase = Math.max(0, currentTokens - toolOutputs - assistantReplies - userMessages);
  const composition = {
    toolOutputs,
    assistantReplies,
    userMessages,
    systemAndBase
  };
  const heavySteps = weightsSinceCheckpoint.filter((w) => w.kind === "tool" || w.kind === "user" || w.kind === "assistant").sort((a, b) => b.weightChars - a.weightChars).slice(0, 5).map((w) => {
    const estTokens = Math.max(50, Math.round(w.weightChars * scale));
    const sharePct = currentTokens > 0 ? Math.round(estTokens / currentTokens * 1e3) / 10 : 0;
    return {
      stepIndex: w.stepIndex,
      kind: w.kind,
      label: w.label,
      estTokens,
      sharePct,
      createdAt: w.createdAt
    };
  });
  const trend = downsampleTrend(trendAll, 30);
  const pbMeta = annDir ? decodePbtxtMeta(path.join(annDir, `${sessionId}.pbtxt`)) : { title: null, archived: false };
  const title = pbMeta.title || catalogEntry?.title || fallbackTitle || `\u4F1A\u8BDD ${sessionId.slice(0, 8)}`;
  const isSubagent = !hasInteractiveUser && hasAgentDelegatedInput;
  const isSideChat = Boolean(
    hasCatalogDb && !catalogEntry || firstStepIndex !== null && firstStepIndex > 0 && hasQuoteInput
  );
  const inferred = inferProjectAndWorkspace(sampleSignalText || raw.slice(0, 4e3), title);
  const projectId = catalogEntry?.projectId || "";
  const projectName = catalogEntry?.projectName || inferred.projectHint || "\u672A\u5F52\u5C5E\u9879\u76EE";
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
    workspaceRoot
  };
}
function downsampleTrend(points, maxPoints) {
  if (points.length <= maxPoints) return points;
  const recent = points.slice(-maxPoints);
  return recent;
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
    fs2.writeFileSync(stateFile, JSON.stringify(Object.fromEntries(entries), null, 2), "utf-8");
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
  const prefs = loadPrefs(dataDir);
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
  const snap = analyzeTranscriptFile(tPath, convId, prefs, annDir);
  if (!snap || snap.currentTokens <= 0 || snap.archived) {
    process.stdout.write("{}\n");
    return;
  }
  const stateFile = path2.join(dataDir, "hook_state.json");
  const stateMap = loadHookState(stateFile);
  const prev = stateMap[convId];
  const compacted = prev !== void 0 && (snap.checkpointsCount > prev.lastCheckpointsCount || snap.pct + 15 < prev.lastNotifiedPct);
  let shouldEmit = false;
  if (prefs.hookMode === "always_compact") {
    if (!prev || compacted || snap.turns > prev.lastNotifiedTurn || snap.level !== prev.lastNotifiedLevel) {
      shouldEmit = true;
    }
  } else {
    if (snap.level === "critical") {
      if (!prev || compacted || prev.lastNotifiedLevel !== "critical" || snap.pct >= prev.lastNotifiedPct + 4 || snap.turns >= prev.lastNotifiedTurn + 3) {
        shouldEmit = true;
      }
    } else if (snap.level === "warn") {
      if (!prev || compacted || prev.lastNotifiedLevel === "none" || prev.lastNotifiedLevel === "safe" || snap.pct >= prev.lastNotifiedPct + 8 || snap.turns >= prev.lastNotifiedTurn + 6) {
        shouldEmit = true;
      }
    }
  }
  if (!shouldEmit) {
    process.stdout.write("{}\n");
    return;
  }
  stateMap[convId] = {
    lastNotifiedPct: snap.pct,
    lastNotifiedLevel: snap.level,
    lastNotifiedTurn: snap.turns,
    lastCheckpointsCount: snap.checkpointsCount,
    lastUpdatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  saveHookState(stateFile, stateMap);
  const glyph = ringGlyph(snap.pct);
  const usedStr = fmtCompactTokens(snap.currentTokens);
  const limitStr = fmtCompactTokens(snap.contextLimit);
  const remStr = fmtCompactTokens(snap.remainingTokens);
  const etaPart = snap.estTurnsRemaining !== null ? ` \xB7 \u9884\u8BA1\u8FD8\u5269 ~${snap.estTurnsRemaining} \u8F6E` : "";
  let userMarkdown = "";
  if (snap.level === "critical") {
    userMarkdown = `> ${glyph} **\u4E0A\u4E0B\u6587\u4E34\u754C\u9884\u8B66 ${snap.pct.toFixed(0)}%**\uFF08\`${usedStr} / ${limitStr}\`\uFF0C\u5269\u4F59 \`${remStr}\`${etaPart}\uFF09
> \u5373\u5C06\u89E6\u53CA ${snap.modelLabel} \u786C\u4E0A\u9650\uFF0C\u5EFA\u8BAE\u7ACB\u523B\u6267\u884C \`/compact\` \u539F\u4F4D\u538B\u7F29\uFF0C\u6216\u6267\u884C \`/compact-new\` \u65E0\u635F\u4EA4\u63A5\u65B0\u5BF9\u8BDD\u3002`;
  } else if (snap.level === "warn") {
    userMarkdown = `> ${glyph} **\u4E0A\u4E0B\u6587\u6C34\u4F4D ${snap.pct.toFixed(0)}%**\uFF08\`${usedStr} / ${limitStr}\`\uFF0C\u5269\u4F59 \`${remStr}\`${etaPart}\uFF09\xB7 \u5EFA\u8BAE\u9002\u65F6\u4F7F\u7528 \`/compact\` \u6216 \`/compact-new\` \u4FDD\u6301\u63A8\u7406\u6E05\u6670\u3002`;
  } else {
    userMarkdown = `${glyph} \u4E0A\u4E0B\u6587 **${snap.pct.toFixed(0)}%**\uFF08\`${usedStr} / ${limitStr}\` \xB7 ${snap.modelLabel} \xB7 \u7F13\u5B58\u547D\u4E2D ${snap.cacheHitRate.toFixed(0)}%\uFF09`;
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
