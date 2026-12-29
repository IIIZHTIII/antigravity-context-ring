import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decodePbtxtMeta,
  getDefaultAgyRoot,
  inferProjectAndWorkspace,
  isCompactedTitle,
  loadPrefs,
} from './analyzer.js';
import { fmtCompactTokens, resolveModelContextLimit } from './models.js';
import { loadConversationCatalog, type CatalogEntry } from './project_catalog.js';
import type { MultiCompactResult } from './types.js';

export interface PrepareMultiCompactOptions {
  dataDir: string;
  sessionIds: string[];
  topicName?: string;
  syncMemoryAtlas?: boolean;
  archiveSources?: boolean;
  agyRoot?: string;
  memoryAtlasDbPath?: string;
}

interface ExtractedTurn {
  turnNum: number;
  startLine: number;
  endLine: number;
  createdAt: string;
  userText: string;
  assistantConclusion: string;
  touchedFiles: string[];
}

interface ExtractedSession {
  sessionId: string;
  title: string;
  archived: boolean;
  projectId: string;
  projectName: string;
  projectHint: string;
  workspaceRoot: string | null;
  transcriptPath: string;
  firstAt: string;
  updatedAt: string;
  currentTokens: number;
  turns: ExtractedTurn[];
  allTouchedFiles: string[];
}

interface AtlasExistingNode {
  id: string;
  name: string;
  entityType: string;
  project: string;
  status: string;
  summary: string;
}

function unquoteArg(val: unknown): string {
  if (val === undefined || val === null) return '';
  const raw = String(val).trim();
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      return raw.slice(1, -1).trim();
    }
  }
  return raw;
}

function cleanUserPrompt(raw: string): string {
  if (!raw) return '';
  const m = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  const body = (m ? m[1] : raw)
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .trim();
  return body.replace(/\s+/g, ' ').trim();
}

function sanitizeTopicName(raw: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/（精简版）|（旧版已归档）|（已合流归档）|_精简交接摘要|\.md$/gi, '')
    .trim();
  return cleaned.slice(0, 36) || '多会话合流';
}

function extractSingleSession(
  sessionId: string,
  transcriptPath: string,
  annDir: string,
  modelOverrides: Record<string, number>,
  catalogEntry?: CatalogEntry
): ExtractedSession | null {
  if (!fs.existsSync(transcriptPath)) return null;
  let raw = '';
  let stat: fs.Stats;
  try {
    stat = fs.statSync(transcriptPath);
    raw = fs.readFileSync(transcriptPath, 'utf-8');
  } catch {
    return null;
  }

  const pbMeta = decodePbtxtMeta(path.join(annDir, `${sessionId}.pbtxt`));
  const lines = raw.split(/\r?\n/);

  let firstAt = stat.mtime.toISOString();
  let updatedAt = firstAt;
  let hasFirstAt = false;
  let fallbackTitle = '';
  let lastModel = 'unknown';
  let currentTokens = 0;
  let sampleSignal = '';

  const turns: ExtractedTurn[] = [];
  const globalFiles = new Set<string>();
  let curTurn: ExtractedTurn | null = null;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i].trim();
    if (!line) continue;

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === 'string' ? obj.type : '';
    const ts = typeof obj.created_at === 'string' ? obj.created_at : updatedAt;
    if (!hasFirstAt && typeof obj.created_at === 'string') {
      firstAt = obj.created_at;
      hasFirstAt = true;
    }
    if (typeof obj.created_at === 'string') updatedAt = obj.created_at;

    if (sampleSignal.length < 3600 && typeof obj.content === 'string') {
      if (type === 'USER_INPUT' || obj.content.includes('CHAT_FILE_OPENER_CONTEXT')) {
        sampleSignal += '\n' + obj.content.slice(0, 1200);
      }
    }

    if (type === 'USER_INPUT') {
      if (curTurn) {
        curTurn.endLine = Math.max(curTurn.startLine, lineNo - 1);
        turns.push(curTurn);
      }
      const uText = cleanUserPrompt(typeof obj.content === 'string' ? obj.content : '');
      if (!fallbackTitle && uText.length >= 2) {
        fallbackTitle = uText.slice(0, 32);
      }
      curTurn = {
        turnNum: turns.length + 1,
        startLine: lineNo,
        endLine: lineNo,
        createdAt: ts,
        userText: uText || '(附件/图片消息)',
        assistantConclusion: '',
        touchedFiles: [],
      };
    } else if (type === 'PLANNER_RESPONSE') {
      if (typeof obj.model === 'string' && obj.model.trim()) {
        lastModel = obj.model.trim();
      }
      const promptCtx =
        Math.max(0, Number(obj.input_tokens || 0)) +
        Math.max(0, Number(obj.cache_read_tokens || 0));
      if (promptCtx > 0) currentTokens = promptCtx;

      if (curTurn) {
        curTurn.endLine = lineNo;
        if (typeof obj.content === 'string' && obj.content.trim()) {
          curTurn.assistantConclusion = obj.content.trim();
        }
        if (Array.isArray(obj.tool_calls)) {
          for (const tcRaw of obj.tool_calls) {
            if (!tcRaw || typeof tcRaw !== 'object') continue;
            const tc = tcRaw as Record<string, unknown>;
            const tName = String(tc.name || '').toLowerCase();
            if (
              tName === 'write_file' ||
              tName === 'edit_file' ||
              tName === 'write_to_file' ||
              tName === 'replace_file_content' ||
              tName === 'multi_replace_file_content'
            ) {
              const args = (tc.args ?? {}) as Record<string, unknown>;
              const p = unquoteArg(args.Path ?? args.TargetFile ?? args.path ?? args.filePath);
              if (p && !p.includes('.system_generated') && !p.includes('\\scratch\\')) {
                globalFiles.add(p);
                if (!curTurn.touchedFiles.includes(p)) {
                  curTurn.touchedFiles.push(p);
                }
              }
            }
          }
        }
      }
    } else if (curTurn) {
      curTurn.endLine = lineNo;
    }
  }

  if (curTurn) {
    curTurn.endLine = Math.max(curTurn.startLine, lines.length);
    turns.push(curTurn);
  }

  resolveModelContextLimit(lastModel, modelOverrides);
  const title = pbMeta.title || catalogEntry?.title || fallbackTitle || `会话 ${sessionId.slice(0, 8)}`;
  const inferred = inferProjectAndWorkspace(
    sampleSignal || raw.slice(0, 4000),
    title
  );
  const projectId = catalogEntry?.projectId || '';
  const projectName = catalogEntry?.projectName || inferred.projectHint || '未归属项目';
  const workspaceRoot = catalogEntry?.workspaceRoot || inferred.workspaceRoot;

  return {
    sessionId,
    title,
    archived: Boolean(pbMeta.archived || catalogEntry?.ftsArchived || isCompactedTitle(title)),
    projectId,
    projectName,
    projectHint: projectName,
    workspaceRoot,
    transcriptPath,
    firstAt,
    updatedAt,
    currentTokens,
    turns,
    allTouchedFiles: Array.from(globalFiles),
  };
}

async function queryMemoryAtlasSnapshot(
  projectName: string,
  workspaceRoot: string | null,
  customDbPath?: string
): Promise<AtlasExistingNode[]> {
  const dbPath =
    customDbPath ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'memory-atlas', 'memory_atlas.db');
  if (!fs.existsSync(dbPath)) return [];

  const candidates = new Set<string>(['__global__']);
  if (projectName && projectName !== '通用会话' && projectName !== '未归属项目') {
    candidates.add(projectName);
  }
  const lowerProj = projectName.toLowerCase();
  const lowerWs = (workspaceRoot || '').toLowerCase();
  if (lowerProj === 'antigravity' || lowerWs.includes('antigravity')) {
    candidates.add('Antigravity');
    candidates.add('Antigravity 工具链');
  }
  if (workspaceRoot) {
    const wsBase = path.basename(path.normalize(workspaceRoot)).trim();
    if (wsBase && !/^[A-Za-z]:?$/.test(wsBase)) candidates.add(wsBase);
  }

  const projectList = Array.from(candidates);
  const placeholders = projectList.map(() => '?').join(', ');

  try {
    const sqlite = await import('node:sqlite');
    const db = new sqlite.DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT id, name, entity_type, project, status, summary
           FROM entities
           WHERE status != 'archived'
             AND entity_type != 'rule'
             AND project IN (${placeholders})
           ORDER BY CASE WHEN project = '__global__' THEN 1 ELSE 0 END,
                    CASE WHEN status = 'pinned' THEN 0 ELSE 1 END,
                    importance DESC, updated_at DESC
           LIMIT 18`
        )
        .all(...projectList) as Record<string, unknown>[];

      return rows.map((r) => ({
        id: String(r.id || ''),
        name: String(r.name || ''),
        entityType: String(r.entity_type || 'concept'),
        project: String(r.project || '__global__'),
        status: String(r.status || 'active'),
        summary: String(r.summary || ''),
      }));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

export async function prepareMultiCompactBundle(
  opts: PrepareMultiCompactOptions
): Promise<MultiCompactResult> {
  const uniqueIds = Array.from(
    new Set((opts.sessionIds || []).map((s) => String(s || '').trim()).filter(Boolean))
  );
  if (uniqueIds.length === 0) {
    throw new Error('请至少勾选 1 个要压缩的会话');
  }

  const root = opts.agyRoot || getDefaultAgyRoot();
  const brainDir = path.join(root, 'brain');
  const annDir = path.join(root, 'annotations');
  const prefs = loadPrefs(opts.dataDir);
  const catalog = loadConversationCatalog(root);

  const extracted: ExtractedSession[] = [];
  for (const sid of uniqueIds) {
    const tPath = path.join(brainDir, sid, '.system_generated', 'logs', 'transcript.jsonl');
    const item = extractSingleSession(sid, tPath, annDir, prefs.modelLimitOverrides, catalog.get(sid));
    if (item) extracted.push(item);
  }

  if (extracted.length === 0) {
    throw new Error('未找到所选会话的有效日志记录');
  }

  // Sort strictly chronologically from oldest -> newest so newer conclusions win
  extracted.sort((a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime());

  // Infer primary project & workspace root (prefer latest session's authoritative project/workspace)
  let inferredProject = '未归属项目';
  let inferredProjectId: string | null = null;
  let targetWorkspace: string | null = null;
  for (let i = extracted.length - 1; i >= 0; i--) {
    if (
      inferredProject === '未归属项目' &&
      extracted[i].projectName &&
      extracted[i].projectName !== '未归属项目' &&
      extracted[i].projectName !== '通用会话'
    ) {
      inferredProject = extracted[i].projectName;
    }
    if (!inferredProjectId && extracted[i].projectId) {
      inferredProjectId = extracted[i].projectId;
    }
    if (!targetWorkspace && extracted[i].workspaceRoot && fs.existsSync(extracted[i].workspaceRoot!)) {
      targetWorkspace = extracted[i].workspaceRoot;
    }
  }

  const latestSession = extracted[extracted.length - 1];
  const suggestedTopic = sanitizeTopicName(
    opts.topicName && opts.topicName.trim()
      ? opts.topicName.trim()
      : inferredProject !== '未归属项目' && inferredProject !== '通用会话'
        ? `${inferredProject}_${latestSession.title.slice(0, 14)}`
        : latestSession.title
  );

  const syncAtlas = opts.syncMemoryAtlas !== false;
  const archiveSources = opts.archiveSources !== false;
  const atlasNodes = syncAtlas
    ? await queryMemoryAtlasSnapshot(inferredProject, targetWorkspace, opts.memoryAtlasDbPath)
    : [];

  const totalSourceTokens = extracted.reduce((acc, s) => acc + s.currentTokens, 0);
  const totalTurns = extracted.reduce((acc, s) => acc + Math.max(1, s.turns.length), 0);
  const perTurnReplyBudget = Math.max(180, Math.min(700, Math.floor(14000 / totalTurns)));

  const allModifiedFiles = Array.from(
    new Set(extracted.flatMap((s) => s.allTouchedFiles))
  );

  // Build clean, structured Markdown bundle
  const md: string[] = [];
  md.push(`# 多会话合流预筛与星图对账包：${suggestedTopic}`);
  md.push('');
  md.push('## 1. 合流执行元信息（机器精确锁定）');
  md.push(`- **建议交接文档名**：\`${suggestedTopic}_精简交接摘要.md\``);
  md.push(`- **所属项目**：\`${inferredProject}\``);
  md.push(`- **精确项目 ID (\`projectId\`)**：\`${inferredProjectId || '(回退当前环境变量)'}\``);
  md.push(`- **优先落盘工作区**：\`${targetWorkspace || '(当前活跃工作区根目录)'}\``);
  md.push(`- **源会话数量**：${extracted.length} 个（源窗口累计 ~${fmtCompactTokens(totalSourceTokens)} Tokens）`);
  md.push(`- **合流后自动归档源会话**：\`${archiveSources ? 'true' : 'false'}\``);
  md.push(`- **联动 Memory Atlas 去重演进**：\`${syncAtlas ? 'true' : 'false'}\``);
  md.push(
    `- **待归档源会话 ID 列表 (\`archiveSessionIds\`)**：\`${JSON.stringify(
      extracted.map((s) => ({ id: s.sessionId, title: s.title }))
    )}\``
  );
  md.push('');

  md.push('## 2. 记忆星图（Memory Atlas）现有同项目节点对账单');
  if (!syncAtlas) {
    md.push('- 用户已关闭本次星图显式对账（交接 `.md` 落盘仍由 `PostToolUse` 钩子自动同源去重）。');
  } else if (atlasNodes.length === 0) {
    md.push(`- 当前项目「${inferredProject}」暂无已存活跃节点，可将本次合流的核心定论通过 \`memory_remember(mergeSimilar: true)\` 直接入库。`);
  } else {
    md.push(
      '> 合流铁律：请对照下方星图已有节点与第 3 节按时间排序的对话演进。若较晚的会话**推翻、修改或升级**了下方某条旧结论，调用 `memory_remember` 时**必须将旧节点的精确名称填入 `supersedes: ["旧节点名称"]` 并开启 `mergeSimilar: true`**，确保旧结论自动归档不留冲突！'
    );
    for (const n of atlasNodes) {
      md.push(`- **[${n.entityType} | ${n.status}] \`${n.name}\`**：${n.summary.slice(0, 140)}`);
    }
  }
  md.push('');

  if (allModifiedFiles.length > 0) {
    md.push('## 3. 跨会话涉及修改/创建的关键文件汇总');
    for (const f of allModifiedFiles.slice(0, 30)) {
      md.push(`- \`${f}\``);
    }
    md.push('');
  }

  md.push('## 4. 源会话按时间轴演进提纯（严格按旧 → 新排序，冲突时以最新序号为准！）');
  md.push('');

  extracted.forEach((sess, idx) => {
    md.push(
      `### [源会话 #${idx + 1}/${extracted.length}] ${sess.title}（ID: \`${sess.sessionId}\` | 最后活跃: \`${sess.updatedAt}\` | 峰值: ~${fmtCompactTokens(sess.currentTokens)}）`
    );
    md.push(`- **原始日志路径**：\`${sess.transcriptPath.replace(/\\/g, '/')}\``);

    // If a session has > 14 turns, keep first 3 + any turn that edited files + last 7 turns so key milestones are never dropped
    const selectedTurns =
      sess.turns.length <= 14
        ? sess.turns
        : sess.turns.filter(
            (t, i) => i < 3 || t.touchedFiles.length > 0 || i >= sess.turns.length - 7
          );

    for (const t of selectedTurns) {
      const uShort = t.userText.slice(0, 220);
      const aClean = t.assistantConclusion.replace(/\r?\n+/g, ' ⏎ ').slice(0, perTurnReplyBudget);
      const fNote = t.touchedFiles.length > 0 ? ` | 改动: ${t.touchedFiles.map((f) => path.basename(f)).join(', ')}` : '';
      md.push(
        `- **Turn ${t.turnNum} (\`L${t.startLine}-L${t.endLine}\`, ${t.createdAt})**${fNote}`
      );
      md.push(`  - 提问：${uShort}`);
      if (aClean) {
        md.push(`  - 结论：${aClean}`);
      }
    }
    md.push('');
  });

  md.push('## 5. 多源原始日志回查索引表（请原样或精炼附入最终交接 `.md` 第 6 节末尾）');
  md.push('| 顺位 | 源会话标题 | 会话 ID | 最后更新时间 | 轮数 | 原始日志路径 (`transcript.jsonl`) |');
  md.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
  extracted.forEach((sess, idx) => {
    md.push(
      `| #${idx + 1} | ${sess.title.replace(/\|/g, '/')} | \`${sess.sessionId}\` | ${sess.updatedAt.slice(0, 16).replace('T', ' ')} | ${sess.turns.length} 轮 | \`${sess.transcriptPath.replace(/\\/g, '/')}\` |`
    );
  });
  md.push('');

  const bundleDir = path.join(opts.dataDir, 'bundles');
  fs.mkdirSync(bundleDir, { recursive: true });

  // Clean up bundles older than 3 days so disk stays spotless
  try {
    const now = Date.now();
    for (const f of fs.readdirSync(bundleDir)) {
      const fp = path.join(bundleDir, f);
      if (now - fs.statSync(fp).mtimeMs > 3 * 24 * 3600 * 1000) {
        fs.unlinkSync(fp);
      }
    }
  } catch {
    // ignore
  }

  const bundlePath = path.join(bundleDir, `multi_compact_${Date.now()}.md`);
  fs.writeFileSync(bundlePath, md.join('\n'), 'utf-8');

  const normBundlePath = bundlePath.replace(/\\/g, '/');
  const promptText = `/compact-new [MULTI_COMPACT_BUNDLE: ${normBundlePath}] 请读取该多会话合流预筛与星图对账包（共 ${extracted.length} 个会话），按时间轴“新结论覆盖旧结论”合流落盘为《${suggestedTopic}_精简交接摘要.md》，对照包内记忆星图清单完成去重写入与旧结论 supersedes 归档，创建 1 个同项目轻量接棒新对话${archiveSources ? '，并将包内所选源会话批量安全归档' : '（保留源会话不归档）'}。`;

  return {
    ok: true,
    bundlePath: normBundlePath,
    sessionCount: extracted.length,
    totalSourceTokens,
    inferredProject,
    inferredProjectId,
    targetWorkspace,
    suggestedTopic,
    atlasMatchedCount: atlasNodes.length,
    promptText,
  };
}
