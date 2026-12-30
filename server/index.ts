import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  buildContextPayload,
  buildSingleSessionSnapshot,
  getDefaultDataDir,
  savePrefs,
} from '../shared/analyzer.js';
import { prepareMultiCompactBundle } from '../shared/multi_compact.js';
import { fmtCompactTokens } from '../shared/models.js';
import type { ContextPrefs, HookMode, MultiCompactResult, ThemePref } from '../shared/types.js';

const APP_URI = 'ui://context-ring/app.html';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getLsCredentials(): { ok: boolean; lsAddress: string; csrfToken: string } {
  const lsAddress = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  return { ok: Boolean(lsAddress && csrfToken), lsAddress, csrfToken };
}

async function launchMergeWorkerViaLs(
  result: MultiCompactResult
): Promise<{ ok: boolean; conversationId?: string; title?: string; error?: string }> {
  const creds = getLsCredentials();
  if (!creds.ok) {
    return {
      ok: false,
      error: 'MCP 服务端进程未注入 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN',
    };
  }

  const workerPrompt = `${result.promptText}\n\n[AUTO_MERGE_WORKER] 本会话由「上下文圆环」全局页通过 ConversationService 自动拉起：请在完成交接摘要落盘、记忆星图对账、创建 1 个干净的同项目接棒新主窗并批量归档源会话后，在 Step 3 末尾将本执行器会话自身（$env:ANTIGRAVITY_CONVERSATION_ID）也调用 UpdateConversation 设为 archived=true，使左侧栏仅保留新建的精简接棒主窗。`;
  const title = `${result.suggestedTopic}（自动合流执行中）`;
  const body: Record<string, unknown> = {
    title,
    model: 'pro',
    tags: ['compact-new-worker'],
    prompt: [{ text: workerPrompt }],
  };
  if (result.inferredProjectId) {
    body.projectId = result.inferredProjectId;
  }

  try {
    const res = await fetch(
      `http://${creds.lsAddress}/product.v1.ConversationService/CreateConversation`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': creds.csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as { conversation?: { id?: string } };
    const conversationId = data?.conversation?.id ? String(data.conversation.id) : '';
    if (!conversationId) {
      return { ok: false, error: 'CreateConversation 响应缺少 conversation.id' };
    }
    return { ok: true, conversationId, title };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseArgs(argv: string[]): { dataDir: string; htmlPath: string } {
  let dataDir = getDefaultDataDir();
  let htmlPath =
    process.env.CONTEXT_RING_HTML ||
    path.resolve(__dirname, '..', 'ui', 'app.html');

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--data-dir=')) dataDir = a.slice('--data-dir='.length);
    else if (a === '--data-dir' && argv[i + 1]) dataDir = argv[++i];
    else if (a.startsWith('--html=')) htmlPath = a.slice('--html='.length);
    else if (a === '--html' && argv[i + 1]) htmlPath = argv[++i];
  }
  return { dataDir, htmlPath };
}

const { dataDir, htmlPath } = parseArgs(process.argv.slice(2));

function loadAppHtml(): string {
  const candidates = [
    htmlPath,
    path.resolve(__dirname, '..', 'ui', 'index.html'),
    path.resolve(__dirname, '..', 'dist', 'ui', 'index.html'),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return fs.readFileSync(p, 'utf-8');
  }
  return '<!doctype html><html><body><h2>Context Ring UI missing</h2></body></html>';
}

const server = new Server(
  { name: 'context-ring', version: '1.0.0' },
  { capabilities: { tools: {}, resources: {} } }
);

const TOOLS = [
  {
    name: 'open_context_ring',
    title: '上下文圆环',
    description:
      '打开极简 DeepSeek Harness 风格上下文水位圆环侧边栏，实时查看当前窗口真实 Token 占用、模型硬上限比例、构成拆解、增长趋势与一键压缩入口。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '可选：指定查看的会话 ID；省略时自动锁定当前最新活跃会话',
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '上下文圆环' },
          { type: 'global', title: '上下文圆环' },
        ],
      },
    },
  },
  {
    name: 'context_status',
    title: '查询当前上下文水位',
    description:
      '读取当前（或指定）Antigravity 对话的真实上下文 Token 占用、模型硬上限百分比、剩余空间、历史压缩次数及压缩建议。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '可选：指定会话 ID；默认自动检测当前最新活跃会话',
        },
      },
    },
  },
  {
    name: 'app_get_context',
    description: 'App-only: poll live context window snapshot and recent sessions list (supports activeOnly fast poll).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        activeOnly: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_save_prefs',
    description: 'App-only: save thresholds, hook reminder mode, theme, and model hard-limit overrides.',
    inputSchema: {
      type: 'object',
      properties: {
        warnPct: { type: 'number' },
        criticalPct: { type: 'number' },
        warnTokens: { type: 'number' },
        hookMode: { type: 'string', enum: ['threshold', 'always_compact', 'off'] },
        theme: { type: 'string', enum: ['auto', 'light', 'dark'] },
        modelLimitOverrides: {
          type: 'object',
          additionalProperties: { type: 'number' },
        },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_prepare_multi_compact',
    description:
      'App-only: pre-extract selected sessions chronologically, cross-check Memory Atlas entities, and generate a lossless multi-session compact bundle.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionIds: {
          type: 'array',
          items: { type: 'string' },
        },
        topicName: { type: 'string' },
        syncMemoryAtlas: { type: 'boolean' },
        archiveSources: { type: 'boolean' },
        autoLaunch: { type: 'boolean' },
      },
      required: ['sessionIds'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Context Ring UI',
      description: 'Minimalist real-time context window radial ring & compaction panel',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: false } },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource: ${request.params.uri}`);
  }
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: loadAppHtml(),
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  };
});

function formatTextSummary(payload: ReturnType<typeof buildContextPayload>): string {
  const s = payload.active;
  if (!s) return '当前未检测到活跃对话的上下文记录。';
  const statusLabel =
    s.level === 'critical' ? '临界预警' : s.level === 'warn' ? '建议压缩' : '状态充裕';
  const eta =
    s.estTurnsRemaining !== null ? `，按近期增速预计还可继续约 ${s.estTurnsRemaining} 轮` : '';
  const serverLaunchLine = `全局直连拉起：${
    getLsCredentials().ok
      ? '已就绪 (ConversationService)'
      : '受宿主隔离（全局独立页自动切换为复制指令模式；对话侧边栏 + 打开可一键直跑）'
  }`;
  return [
    `当前会话「${s.title}」上下文水位：${s.pct.toFixed(1)}%（${fmtCompactTokens(s.currentTokens)} / ${fmtCompactTokens(s.contextLimit)}，${statusLabel}）`,
    `模型：${s.modelLabel}（${s.limitNote}）| 缓存命中：${s.cacheHitRate.toFixed(0)}% | 历史压缩：${s.checkpointsCount} 次${eta}`,
    serverLaunchLine,
    s.level !== 'safe'
      ? '建议：可使用 `/compact` 原位压缩，或 `/compact-new` 无损交接新对话。'
      : '提示：当前上下文空间充足，可点击侧边栏「上下文圆环」实时盯盘。',
  ].join('\n');
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = (request.params.arguments ?? {}) as Record<string, unknown>;
  const reqSessionId =
    typeof args.sessionId === 'string' && args.sessionId.trim()
      ? args.sessionId.trim()
      : undefined;

  if (name === 'open_context_ring' || name === 'app_get_context') {
    const activeOnly = name === 'app_get_context' && args.activeOnly === true;
    if (activeOnly) {
      const single = buildSingleSessionSnapshot(dataDir, reqSessionId);
      const fastPayload = {
        generatedAt: new Date().toISOString(),
        active: single.active,
        prefs: single.prefs,
        activeOnly: true,
        canServerLaunch: getLsCredentials().ok,
      };
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: fastPayload as unknown as Record<string, unknown>,
      };
    }
    const payload = {
      ...buildContextPayload(dataDir, reqSessionId),
      canServerLaunch: getLsCredentials().ok,
    };
    return {
      content: [{ type: 'text', text: formatTextSummary(payload) }],
      structuredContent: payload as unknown as Record<string, unknown>,
    };
  }

  if (name === 'context_status') {
    const single = buildSingleSessionSnapshot(dataDir, reqSessionId);
    const payload = {
      generatedAt: new Date().toISOString(),
      active: single.active,
      sessions: [],
      prefs: single.prefs,
      canServerLaunch: getLsCredentials().ok,
    };
    return {
      content: [{ type: 'text', text: formatTextSummary(payload) }],
    };
  }

  if (name === 'app_save_prefs') {
    const patch: Partial<ContextPrefs> = {};
    if (typeof args.warnPct === 'number') patch.warnPct = args.warnPct;
    if (typeof args.criticalPct === 'number') patch.criticalPct = args.criticalPct;
    if (typeof args.warnTokens === 'number') patch.warnTokens = args.warnTokens;
    if (args.hookMode === 'threshold' || args.hookMode === 'always_compact' || args.hookMode === 'off') {
      patch.hookMode = args.hookMode as HookMode;
    }
    if (args.theme === 'auto' || args.theme === 'light' || args.theme === 'dark') {
      patch.theme = args.theme as ThemePref;
    }
    if (args.modelLimitOverrides && typeof args.modelLimitOverrides === 'object') {
      patch.modelLimitOverrides = args.modelLimitOverrides as Record<string, number>;
    }
    const saved = savePrefs(dataDir, patch);
    const payload = {
      ...buildContextPayload(dataDir, reqSessionId),
      canServerLaunch: getLsCredentials().ok,
    };
    return {
      content: [{ type: 'text', text: 'Preferences saved.' }],
      structuredContent: { ...payload, prefs: saved } as unknown as Record<string, unknown>,
    };
  }

  if (name === 'app_prepare_multi_compact') {
    const rawIds = Array.isArray(args.sessionIds) ? args.sessionIds.map(String) : [];
    const topicName = typeof args.topicName === 'string' ? args.topicName : undefined;
    const syncMemoryAtlas = args.syncMemoryAtlas !== false;
    const archiveSources = args.archiveSources !== false;
    const autoLaunch = args.autoLaunch === true;

    const result = await prepareMultiCompactBundle({
      dataDir,
      sessionIds: rawIds,
      topicName,
      syncMemoryAtlas,
      archiveSources,
    });
    if (autoLaunch) {
      const launch = await launchMergeWorkerViaLs(result);
      result.autoLaunched = launch.ok;
      result.launchedConversationId = launch.conversationId ?? null;
      result.launchedTitle = launch.title ?? null;
      result.autoLaunchError = launch.error ?? null;
    }
    return {
      content: [{ type: 'text', text: result.promptText }],
      structuredContent: result as unknown as Record<string, unknown>,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[context-ring] fatal: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
