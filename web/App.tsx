import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Folder,
  GitMerge,
  RefreshCw,
  Settings2,
  Sparkles,
  Sun,
  Moon,
  Monitor,
  Layers,
} from 'lucide-react';
import { ContextRingBridge } from './bridge';
import { fmtCompactTokens } from '../shared/models';
import {
  DEFAULT_PREFS,
  type ContextLevel,
  type ContextPayload,
  type ContextPrefs,
  type HookMode,
  type MultiCompactResult,
  type SessionMeta,
  type ThemePref,
} from '../shared/types';

const RING_SIZE = 168;
const RING_STROKE = 11;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_CIRC = 2 * Math.PI * RING_RADIUS;

const PRESET_LIMITS = [
  { label: '自动', value: 0 },
  { label: '128K', value: 128_000 },
  { label: '200K', value: 200_000 },
  { label: '512K', value: 512_000 },
  { label: '1M', value: 1_000_000 },
];

function levelLabel(level: ContextLevel): string {
  if (level === 'critical') return '临界预警';
  if (level === 'warn') return '建议压缩';
  return '状态充裕';
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diff) || diff < 0) return '刚刚';
  const sec = Math.floor(diff / 1000);
  if (sec < 15) return '刚刚';
  if (sec < 60) return `${sec}s 前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m 前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h 前`;
  return `${Math.floor(hr / 24)}d 前`;
}

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function resolveProjectLabel(s: { projectName?: string; projectHint?: string }): string {
  const name = (s.projectName || '').trim();
  if (name) return name;
  const hint = (s.projectHint || '').trim();
  if (hint && hint !== '通用会话') return hint.replace(' 工具链', '');
  return '未归属项目';
}

function compactWorkspaceTail(ws?: string | null): string {
  if (!ws) return '';
  const norm = ws.replace(/\//g, '\\').replace(/\\+$/, '');
  if (norm.length <= 24) return norm;
  const parts = norm.split('\\').filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]}\\…\\${parts[parts.length - 1]}`;
  }
  return `…${norm.slice(-22)}`;
}

function isCompactedSessionTitle(title?: string | null): boolean {
  if (!title) return false;
  return /[（(][^）)]*已(?:合流)?归档[）)]\s*$/.test(title.trim());
}

function isHiddenInLiveSwitcher(s: { archived?: boolean; title?: string }): boolean {
  return Boolean(s.archived) || isCompactedSessionTitle(s.title);
}

async function copyTextToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
}

export const App: React.FC = () => {
  const [payload, setPayload] = useState<ContextPayload | null>(null);
  const [hostTheme, setHostTheme] = useState<'light' | 'dark'>('light');
  const [canMessage, setCanMessage] = useState(false);
  const [pinnedSessionId, setPinnedSessionId] = useState<string | null>(null);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [copiedCompact, setCopiedCompact] = useState(false);
  const [confirmCompactNew, setConfirmCompactNew] = useState(false);
  const [sentCompactNew, setSentCompactNew] = useState(false);
  const [hoverTrendIdx, setHoverTrendIdx] = useState<number | null>(null);

  // Multi-session compaction & Memory Atlas linkage state
  const [multiOpen, setMultiOpen] = useState(false);
  const [selectedSessionIds, setSelectedSessionIds] = useState<string[]>([]);
  const [projectFilter, setProjectFilter] = useState<string>('ALL');
  const [showArchived, setShowArchived] = useState(false);
  const [showSideChats, setShowSideChats] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [multiTopic, setMultiTopic] = useState('');
  const [syncMemoryAtlas, setSyncMemoryAtlas] = useState(true);
  const [archiveSources, setArchiveSources] = useState(true);
  const [multiBusy, setMultiBusy] = useState(false);
  const [multiFeedback, setMultiFeedback] = useState<string | null>(null);
  const [lastCopiedPrompt, setLastCopiedPrompt] = useState<string | null>(null);
  const [reCopied, setReCopied] = useState(false);
  const [multiSearch, setMultiSearch] = useState('');

  const bridgeRef = useRef<ContextRingBridge | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef<string | null>(null);
  const activeRef = useRef<ContextPayload['active']>(null);
  const lastAutoFallbackRef = useRef<string | null>(null);
  const pollInFlightRef = useRef(false);
  const pollTickRef = useRef(0);
  const prefSaveTimerRef = useRef<number | null>(null);
  const pendingPrefsPatchRef = useRef<Partial<ContextPrefs>>({});
  pinnedRef.current = pinnedSessionId;

  const prefs: ContextPrefs = payload?.prefs ?? DEFAULT_PREFS;
  const canServerLaunch = Boolean(payload?.canServerLaunch);
  const canAutoExecute = canMessage || canServerLaunch;
  const effectiveTheme: 'light' | 'dark' =
    prefs.theme === 'auto' ? hostTheme : prefs.theme;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', effectiveTheme);
  }, [effectiveTheme]);

  const fetchLatest = useCallback(
    async (sessionOverride?: string | null, silent = false, activeOnly = false) => {
      if (!bridgeRef.current) return;
      if (silent && pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        if (!silent) setLoading(true);
        const sid = sessionOverride !== undefined ? sessionOverride : pinnedRef.current;
        const args: Record<string, unknown> = {};
        if (sid) args.sessionId = sid;
        if (activeOnly) args.activeOnly = true;
        const res = await bridgeRef.current.callTool<ContextPayload & { activeOnly?: boolean }>(
          'app_get_context',
          args
        );
        if (res) {
          if (res.activeOnly) {
            setPayload((prev) =>
              prev
                ? {
                    ...prev,
                    generatedAt: res.generatedAt,
                    active: res.active,
                    prefs: res.prefs,
                    canServerLaunch: res.canServerLaunch ?? prev.canServerLaunch,
                  }
                : { ...res, sessions: res.sessions ?? [] }
            );
          } else {
            setPayload(res);
          }
        }
      } finally {
        pollInFlightRef.current = false;
        if (!silent) setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    const bridge = new ContextRingBridge({
      onPayload: (p) => setPayload(p),
      onThemeChange: (t) => setHostTheme(t),
      onCapabilities: (c) => setCanMessage(c.canMessage),
    });
    bridgeRef.current = bridge;

    let timer: number | undefined;
    void bridge.init().then(async () => {
      await fetchLatest(null, false, false);
      timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          pollTickRef.current += 1;
          // Fast activeOnly poll every 3s (<5ms); full catalog refresh every 18s (6th tick)
          const fullRefresh = pollTickRef.current % 6 === 0;
          void fetchLatest(undefined, true, !fullRefresh);
        }
      }, 3000);
    });

    return () => {
      if (timer) window.clearInterval(timer);
      if (prefSaveTimerRef.current) window.clearTimeout(prefSaveTimerRef.current);
    };
  }, [fetchLatest]);

  // Close session dropdown on outside click
  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setSessionMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const updatePrefs = useCallback(async (patch: Partial<ContextPrefs>, debounceMs = 0) => {
    // Optimistically update local prefs immediately so sliders feel instant
    setPayload((prev) =>
      prev ? { ...prev, prefs: { ...prev.prefs, ...patch } } : prev
    );
    if (!bridgeRef.current) return;
    pendingPrefsPatchRef.current = { ...pendingPrefsPatchRef.current, ...patch };
    const flush = async () => {
      const merged = pendingPrefsPatchRef.current;
      pendingPrefsPatchRef.current = {};
      if (!bridgeRef.current || Object.keys(merged).length === 0) return;
      const sid = pinnedRef.current;
      const args: Record<string, unknown> = { ...merged };
      if (sid) args.sessionId = sid;
      const res = await bridgeRef.current.callTool<ContextPayload>('app_save_prefs', args);
      if (res) setPayload(res);
    };
    if (prefSaveTimerRef.current) {
      window.clearTimeout(prefSaveTimerRef.current);
      prefSaveTimerRef.current = null;
    }
    if (debounceMs > 0) {
      prefSaveTimerRef.current = window.setTimeout(() => {
        prefSaveTimerRef.current = null;
        void flush();
      }, debounceMs);
    } else {
      await flush();
    }
  }, []);

  const handleCopyCompact = useCallback(async () => {
    await copyTextToClipboard('/compact');
    setCopiedCompact(true);
    window.setTimeout(() => setCopiedCompact(false), 2400);
  }, []);

  const handleTriggerCompactNew = useCallback(async () => {
    if (!confirmCompactNew) {
      setConfirmCompactNew(true);
      window.setTimeout(() => setConfirmCompactNew(false), 4000);
      return;
    }
    setConfirmCompactNew(false);
    if (!bridgeRef.current || !activeRef.current) return;

    const targetId = activeRef.current.sessionId;
    const isPinnedDifferent = pinnedRef.current !== null;

    // Only use generic "当前对话" shortcut when NOT pinned to another session!
    if (canMessage && !isPinnedDifferent) {
      const ok = await bridgeRef.current.sendMessage(
        '/compact-new 请把当前对话的核心结论与进度无损落盘为精简交接摘要，并在同项目开启轻量新对话接棒。'
      );
      if (ok) {
        setSentCompactNew(true);
        window.setTimeout(() => setSentCompactNew(false), 3500);
      }
      return;
    }

    // For pinned sessions, Global View, or server-launch mode: generate explicit target bundle
    const res = await bridgeRef.current.callTool<MultiCompactResult>(
      'app_prepare_multi_compact',
      {
        sessionIds: [targetId],
        syncMemoryAtlas: true,
        archiveSources: true,
        autoLaunch: canServerLaunch && !canMessage,
      }
    );
    if (!res) return;
    if (res.autoLaunched) {
      setSentCompactNew(true);
      window.setTimeout(() => setSentCompactNew(false), 3500);
    } else if (canMessage && res.promptText) {
      const ok = await bridgeRef.current.sendMessage(res.promptText);
      if (ok) {
        setSentCompactNew(true);
        window.setTimeout(() => setSentCompactNew(false), 3500);
      }
    } else if (res.promptText) {
      await copyTextToClipboard(res.promptText);
      setLastCopiedPrompt(res.promptText);
      setMultiOpen(true);
      setMultiFeedback('已生成并复制单窗交棒指令 · 请切回对话 Ctrl+V 发送');
    }
  }, [confirmCompactNew, canMessage, canServerLaunch]);

  const cycleTheme = useCallback(() => {
    const order: ThemePref[] = ['auto', 'light', 'dark'];
    const next = order[(order.indexOf(prefs.theme) + 1) % order.length];
    void updatePrefs({ theme: next });
  }, [prefs.theme, updatePrefs]);

  const rawActive = payload?.active ?? null;
  const sessions = payload?.sessions ?? [];

  const dropdownSessions = useMemo(
    () => sessions.filter((s) => !isHiddenInLiveSwitcher(s) && !s.isSideChat),
    [sessions]
  );

  const active =
    rawActive && isHiddenInLiveSwitcher(rawActive) ? null : rawActive;
  activeRef.current = active;
  const activeProjectName = active ? resolveProjectLabel(active) : '';

  const sideChatCount = useMemo(
    () =>
      sessions.filter(
        (s) => !isCompactedSessionTitle(s.title) && !s.archived && Boolean(s.isSideChat)
      ).length,
    [sessions]
  );

  const visibleSessionsPool = useMemo(() => {
    const q = multiSearch.trim().toLowerCase();
    return sessions.filter(
      (s) =>
        !isCompactedSessionTitle(s.title) &&
        (showArchived ? true : !s.archived) &&
        (showSideChats ? true : !s.isSideChat) &&
        (!q ||
          s.title.toLowerCase().includes(q) ||
          resolveProjectLabel(s).toLowerCase().includes(q) ||
          s.sessionId.toLowerCase().includes(q))
    );
  }, [sessions, showArchived, showSideChats, multiSearch]);

  // Auto-unpin when a pinned session is archived or compacted via /compact-new
  useEffect(() => {
    if (
      pinnedSessionId !== null &&
      sessions.length > 0 &&
      !dropdownSessions.some((s) => s.sessionId === pinnedSessionId)
    ) {
      setPinnedSessionId(null);
      void fetchLatest(null, true);
    }
  }, [pinnedSessionId, sessions.length, dropdownSessions, fetchLatest]);

  // Replace stale cached archived/compacted active snapshot with the latest active session
  useEffect(() => {
    if (
      pinnedSessionId === null &&
      rawActive &&
      isHiddenInLiveSwitcher(rawActive) &&
      dropdownSessions.length > 0
    ) {
      const targetId = dropdownSessions[0].sessionId;
      const key = `${rawActive.sessionId}->${targetId}`;
      if (lastAutoFallbackRef.current !== key) {
        lastAutoFallbackRef.current = key;
        void fetchLatest(targetId, true);
      }
    } else if (rawActive && !isHiddenInLiveSwitcher(rawActive)) {
      lastAutoFallbackRef.current = null;
    }
  }, [pinnedSessionId, rawActive, dropdownSessions, fetchLatest]);

  // Prune selected multi-compact sessions that are no longer in the visible pool
  useEffect(() => {
    if (sessions.length === 0 || selectedSessionIds.length === 0) return;
    const validIds = new Set(visibleSessionsPool.map((s) => s.sessionId));
    setSelectedSessionIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [sessions.length, visibleSessionsPool, selectedSessionIds.length]);

  const allProjectGroups = useMemo(() => {
    const map = new Map<
      string,
      { name: string; workspaceRoot: string | null; latestMs: number; items: SessionMeta[] }
    >();
    for (const s of visibleSessionsPool) {
      const pName = resolveProjectLabel(s);
      const tMs = new Date(s.updatedAt).getTime() || 0;
      const existing = map.get(pName);
      if (existing) {
        existing.items.push(s);
        if (tMs > existing.latestMs) existing.latestMs = tMs;
        if (!existing.workspaceRoot && s.workspaceRoot) existing.workspaceRoot = s.workspaceRoot;
      } else {
        map.set(pName, {
          name: pName,
          workspaceRoot: s.workspaceRoot ?? null,
          latestMs: tMs,
          items: [s],
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.name === activeProjectName && b.name !== activeProjectName) return -1;
      if (b.name === activeProjectName && a.name !== activeProjectName) return 1;
      if (a.name === '未归属项目' && b.name !== '未归属项目') return 1;
      if (b.name === '未归属项目' && a.name !== '未归属项目') return -1;
      return b.latestMs - a.latestMs;
    });
  }, [visibleSessionsPool, activeProjectName]);

  const effectiveProjectFilter = useMemo(() => {
    if (projectFilter === 'ALL') return 'ALL';
    return allProjectGroups.some((g) => g.name === projectFilter) ? projectFilter : 'ALL';
  }, [projectFilter, allProjectGroups]);

  const displayedProjectGroups = useMemo(() => {
    if (effectiveProjectFilter === 'ALL') return allProjectGroups;
    return allProjectGroups.filter((g) => g.name === effectiveProjectFilter);
  }, [allProjectGroups, effectiveProjectFilter]);

  const filteredMultiSessions = useMemo(
    () => displayedProjectGroups.flatMap((g) => g.items),
    [displayedProjectGroups]
  );

  const selectedSessionsMeta = useMemo(() => {
    const idSet = new Set(selectedSessionIds);
    return sessions.filter((s) => idSet.has(s.sessionId));
  }, [sessions, selectedSessionIds]);

  const selectedDistinctProjects = useMemo(() => {
    const names = new Set<string>();
    for (const s of selectedSessionsMeta) {
      names.add(resolveProjectLabel(s));
    }
    return Array.from(names);
  }, [selectedSessionsMeta]);

  const selectedTotalTokens = useMemo(
    () => selectedSessionsMeta.reduce((sum, s) => sum + s.currentTokens, 0),
    [selectedSessionsMeta]
  );

  const handleSelectProjectHighWater = useCallback(() => {
    const targetProj =
      effectiveProjectFilter !== 'ALL'
        ? effectiveProjectFilter
        : activeProjectName || (allProjectGroups[0]?.name ?? '');
    if (!targetProj) return;
    const projMain = visibleSessionsPool.filter(
      (s) => !s.archived && !s.isSideChat && resolveProjectLabel(s) === targetProj
    );
    const highWater = projMain.filter((s) => s.ratio >= 0.4);
    const picked = highWater.length > 0 ? highWater : projMain;
    setSelectedSessionIds(picked.map((s) => s.sessionId));
    setProjectFilter(targetProj);
    setCollapsedProjects((prev) => ({ ...prev, [targetProj]: false }));
    setMultiFeedback(
      highWater.length > 0
        ? `已选「${targetProj}」高水位会话 ${highWater.length} 个（≥40%）`
        : `「${targetProj}」暂无 ≥40% 会话，已勾选全部 ${picked.length} 个活跃主窗`
    );
  }, [effectiveProjectFilter, activeProjectName, allProjectGroups, visibleSessionsPool]);

  const handleToggleMultiPanel = useCallback(() => {
    setMultiOpen((prev) => {
      const next = !prev;
      if (next) {
        if (selectedSessionIds.length === 0 && active && !active.archived) {
          setSelectedSessionIds([active.sessionId]);
        }
        // Collapse non-active project groups by default for a calm, uncluttered initial view
        const initialCollapsed: Record<string, boolean> = {};
        for (const g of allProjectGroups) {
          if (g.name !== activeProjectName) {
            initialCollapsed[g.name] = true;
          }
        }
        setCollapsedProjects(initialCollapsed);
      }
      return next;
    });
  }, [selectedSessionIds.length, active, allProjectGroups, activeProjectName]);

  const toggleSelectSession = useCallback((sid: string) => {
    setSelectedSessionIds((prev) =>
      prev.includes(sid) ? prev.filter((id) => id !== sid) : [...prev, sid]
    );
  }, []);

  const toggleProjectCollapse = useCallback((projName: string) => {
    setCollapsedProjects((prev) => ({ ...prev, [projName]: !prev[projName] }));
  }, []);

  const toggleSelectProjectGroup = useCallback((items: SessionMeta[]) => {
    const groupIds = items.map((s) => s.sessionId);
    setSelectedSessionIds((prev) => {
      const prevSet = new Set(prev);
      const allSelected = groupIds.length > 0 && groupIds.every((id) => prevSet.has(id));
      if (allSelected) {
        const dropSet = new Set(groupIds);
        return prev.filter((id) => !dropSet.has(id));
      }
      return Array.from(new Set([...prev, ...groupIds]));
    });
  }, []);

  const handleSelectVisibleAll = useCallback(() => {
    const visibleIds = filteredMultiSessions.map((s) => s.sessionId);
    setSelectedSessionIds((prev) => Array.from(new Set([...prev, ...visibleIds])));
  }, [filteredMultiSessions]);

  const handleRunMultiCompact = useCallback(async () => {
    if (!bridgeRef.current || selectedSessionIds.length === 0 || multiBusy) return;
    setMultiBusy(true);
    setMultiFeedback(null);
    setLastCopiedPrompt(null);
    setReCopied(false);
    try {
      const shouldServerLaunch = !canMessage && canServerLaunch;
      const res = await bridgeRef.current.callTool<MultiCompactResult>(
        'app_prepare_multi_compact',
        {
          sessionIds: selectedSessionIds,
          topicName: multiTopic.trim() || undefined,
          syncMemoryAtlas,
          archiveSources,
          autoLaunch: shouldServerLaunch,
        }
      );
      if (!res || !res.ok) {
        setMultiFeedback('预筛失败，请刷新会话列表后重试');
        return;
      }

      if (canMessage) {
        const sent = await bridgeRef.current.sendMessage(res.promptText);
        if (sent) {
          setSelectedSessionIds([]);
          setMultiFeedback(
            `已提纯 ${res.sessionCount} 个会话（对齐星图 ${res.atlasMatchedCount} 节点），已发往当前对话执行`
          );
          window.setTimeout(() => {
            setMultiFeedback(null);
            setMultiOpen(false);
          }, 3600);
          return;
        }
      }

      if (res.autoLaunched) {
        void copyTextToClipboard(res.promptText);
        setSelectedSessionIds([]);
        setMultiFeedback(
          `已在「${res.inferredProject}」后台自动启动合流（${res.sessionCount} 窗），完成后左侧栏将出现新精简主窗`
        );
        window.setTimeout(() => {
          setMultiFeedback(null);
          setMultiOpen(false);
        }, 4800);
        return;
      }

      // Clipboard fallback for Global View when host isolates ConversationService credentials
      await copyTextToClipboard(res.promptText);
      setLastCopiedPrompt(res.promptText);
      setSelectedSessionIds([]);
      setMultiFeedback(
        `已复制 ${res.sessionCount} 窗合流指令（对齐星图 ${res.atlasMatchedCount} 节点）· 请切回任意对话 Ctrl+V 发送`
      );
    } finally {
      setMultiBusy(false);
    }
  }, [
    selectedSessionIds,
    multiBusy,
    multiTopic,
    syncMemoryAtlas,
    archiveSources,
    canMessage,
    canServerLaunch,
  ]);

  const ringProgress = useMemo(() => {
    if (!active) return 0;
    return Math.max(0, Math.min(1, active.ratio));
  }, [active]);

  const dashOffset = RING_CIRC * (1 - ringProgress);
  const warnAngle = (prefs.warnPct / 100) * 360;
  const critAngle = (prefs.criticalPct / 100) * 360;
  const warnTickIn = polarToCartesian(RING_SIZE / 2, RING_SIZE / 2, RING_RADIUS - 7, warnAngle);
  const warnTickOut = polarToCartesian(RING_SIZE / 2, RING_SIZE / 2, RING_RADIUS + 7, warnAngle);
  const critTickIn = polarToCartesian(RING_SIZE / 2, RING_SIZE / 2, RING_RADIUS - 7, critAngle);
  const critTickOut = polarToCartesian(RING_SIZE / 2, RING_SIZE / 2, RING_RADIUS + 7, critAngle);

  const compSegments = useMemo(() => {
    if (!active || active.currentTokens <= 0) return [];
    const total = active.currentTokens;
    const { toolOutputs, assistantReplies, userMessages, systemAndBase } = active.composition;
    return [
      { key: 'tool', label: '工具输出', value: toolOutputs, pct: (toolOutputs / total) * 100, color: 'var(--seg-tool)' },
      { key: 'assistant', label: '助手回复', value: assistantReplies, pct: (assistantReplies / total) * 100, color: 'var(--seg-assistant)' },
      { key: 'user', label: '用户消息', value: userMessages, pct: (userMessages / total) * 100, color: 'var(--seg-user)' },
      { key: 'system', label: '系统基座', value: systemAndBase, pct: (systemAndBase / total) * 100, color: 'var(--seg-system)' },
    ];
  }, [active]);

  const currentOverrideVal = useMemo(() => {
    if (!active) return 0;
    return prefs.modelLimitOverrides[active.model] ?? 0;
  }, [active, prefs.modelLimitOverrides]);

  const handleModelLimitPreset = useCallback(
    (val: number) => {
      if (!active) return;
      const nextMap = { ...prefs.modelLimitOverrides };
      if (val <= 0) {
        delete nextMap[active.model];
      } else {
        nextMap[active.model] = val;
      }
      void updatePrefs({ modelLimitOverrides: nextMap });
    },
    [active, prefs.modelLimitOverrides, updatePrefs]
  );

  // Trend sparkline geometry
  const sparkline = useMemo(() => {
    if (!active || active.trend.length < 2) return null;
    const W = 280;
    const H = 64;
    const padY = 6;
    const maxY = Math.max(active.contextLimit, ...active.trend.map((p) => p.tokens));
    const pts = active.trend.map((p, idx) => {
      const x = (idx / Math.max(1, active.trend.length - 1)) * W;
      const y = H - padY - (p.tokens / Math.max(1, maxY)) * (H - padY * 2);
      return { x, y, ...p };
    });
    const pathD = pts
      .map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
      .join(' ');
    const areaD = `${pathD} L${W},${H} L0,${H} Z`;
    const warnY = H - padY - ((active.contextLimit * (prefs.warnPct / 100)) / maxY) * (H - padY * 2);
    const critY = H - padY - ((active.contextLimit * (prefs.criticalPct / 100)) / maxY) * (H - padY * 2);
    return { W, H, pts, pathD, areaD, warnY, critY };
  }, [active, prefs.warnPct, prefs.criticalPct]);

  const hoveredPoint =
    sparkline && hoverTrendIdx !== null ? sparkline.pts[hoverTrendIdx] ?? null : null;

  return (
    <div className="cr-root">
      {/* Slim Top Header */}
      <header className="cr-header">
        <div className="cr-session-wrap" ref={menuRef}>
          <button
            className="cr-session-btn"
            onClick={() => setSessionMenuOpen((v) => !v)}
            title={active ? active.title : '选择监控对话'}
          >
            <span className={`cr-live-dot level-${active?.level ?? 'safe'}`} />
            <span className="cr-session-title">
              {active ? active.title : '等待活跃会话…'}
            </span>
            <ChevronDown size={13} className={`cr-chev ${sessionMenuOpen ? 'open' : ''}`} />
          </button>

          {sessionMenuOpen && (
            <div className="cr-dropdown">
              <button
                className={`cr-drop-item ${pinnedSessionId === null ? 'active' : ''}`}
                onClick={() => {
                  setPinnedSessionId(null);
                  setSessionMenuOpen(false);
                  void fetchLatest(null, false);
                }}
              >
                <div className="cr-drop-main">
                  <span className="cr-drop-name">自动跟随最新活跃对话</span>
                  <span className="cr-drop-sub">切换窗口自动同步</span>
                </div>
                {pinnedSessionId === null && <Check size={13} />}
              </button>
              <div className="cr-drop-divider" />
              {dropdownSessions.map((s) => (
                <button
                  key={s.sessionId}
                  className={`cr-drop-item ${pinnedSessionId === s.sessionId ? 'active' : ''}`}
                  onClick={() => {
                    setPinnedSessionId(s.sessionId);
                    setSessionMenuOpen(false);
                    void fetchLatest(s.sessionId, false);
                  }}
                >
                  <div className="cr-drop-main">
                    <span className="cr-drop-name">{s.title}</span>
                    <span className="cr-drop-sub">
                      {resolveProjectLabel(s)} · {fmtCompactTokens(s.currentTokens)} / {fmtCompactTokens(s.contextLimit)} ·{' '}
                      {relativeTime(s.updatedAt)}
                    </span>
                  </div>
                  <span className={`cr-drop-pct level-${s.level}`}>
                    {Math.round(s.ratio * 100)}%
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="cr-header-actions">
          <button
            className="cr-icon-btn"
            onClick={() => void fetchLatest(undefined, false)}
            title="立即刷新"
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
          </button>
          <button
            className="cr-icon-btn"
            onClick={cycleTheme}
            title={`主题：${prefs.theme === 'auto' ? '跟随宿主' : prefs.theme === 'dark' ? '深色' : '浅色'}`}
          >
            {prefs.theme === 'auto' ? (
              <Monitor size={14} />
            ) : prefs.theme === 'dark' ? (
              <Moon size={14} />
            ) : (
              <Sun size={14} />
            )}
          </button>
          <button
            className={`cr-icon-btn ${settingsOpen ? 'active' : ''}`}
            onClick={() => setSettingsOpen((v) => !v)}
            title="阈值与提醒设置"
          >
            <Settings2 size={14} />
          </button>
        </div>
      </header>

      {/* Collapsible Minimalist Settings Panel */}
      {settingsOpen && (
        <section className="cr-card cr-settings">
          <div className="cr-setting-row">
            <span className="cr-setting-label">0-Token 聊天提醒</span>
            <div className="cr-seg-control">
              {(
                [
                  { id: 'threshold', label: '过线提醒' },
                  { id: 'always_compact', label: '每轮微标' },
                  { id: 'off', label: '关闭' },
                ] as { id: HookMode; label: string }[]
              ).map((m) => (
                <button
                  key={m.id}
                  className={prefs.hookMode === m.id ? 'active' : ''}
                  onClick={() => void updatePrefs({ hookMode: m.id })}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div className="cr-setting-row">
            <span className="cr-setting-label">
              预警线 <strong className="num">{prefs.warnPct}%</strong>
            </span>
            <input
              type="range"
              min={45}
              max={90}
              step={5}
              value={prefs.warnPct}
              onChange={(e) => {
                const w = Number(e.target.value);
                void updatePrefs(
                  {
                    warnPct: w,
                    criticalPct: Math.max(w + 5, prefs.criticalPct),
                  },
                  250
                );
              }}
            />
          </div>

          <div className="cr-setting-row">
            <span className="cr-setting-label">
              临界线 <strong className="num">{prefs.criticalPct}%</strong>
            </span>
            <input
              type="range"
              min={Math.min(95, prefs.warnPct + 5)}
              max={98}
              step={1}
              value={prefs.criticalPct}
              onChange={(e) => void updatePrefs({ criticalPct: Number(e.target.value) }, 250)}
            />
          </div>

          {active && (
            <div className="cr-setting-col">
              <span className="cr-setting-label">
                当前模型上限（{active.modelLabel}）
              </span>
              <div className="cr-preset-row">
                {PRESET_LIMITS.map((p) => {
                  const isActive =
                    p.value === 0
                      ? currentOverrideVal === 0
                      : currentOverrideVal === p.value;
                  return (
                    <button
                      key={p.label}
                      className={`cr-preset-btn ${isActive ? 'active' : ''}`}
                      onClick={() => handleModelLimitPreset(p.value)}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      )}

      {!active ? (
        <div className="cr-empty">
          <div className="cr-empty-ring" />
          <p>暂未检测到活跃对话的 Token 记录</p>
          <span>发起一轮对话后将自动显示实时上下文圆环</span>
        </div>
      ) : (
        <>
          {/* Hero DeepSeek-Harness-Style Context Ring */}
          <section className={`cr-hero level-${active.level}`}>
            <div className="cr-ring-wrap">
              <svg
                width={RING_SIZE}
                height={RING_SIZE}
                viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
                className="cr-ring-svg"
                aria-label={`上下文已用 ${active.pct.toFixed(1)}%`}
              >
                {/* Background track */}
                <circle
                  cx={RING_SIZE / 2}
                  cy={RING_SIZE / 2}
                  r={RING_RADIUS}
                  fill="none"
                  stroke="var(--ring-track)"
                  strokeWidth={RING_STROKE}
                />
                {/* Threshold perimeter ticks */}
                <line
                  x1={warnTickIn.x}
                  y1={warnTickIn.y}
                  x2={warnTickOut.x}
                  y2={warnTickOut.y}
                  stroke="var(--color-warn)"
                  strokeWidth={1.6}
                  strokeLinecap="round"
                  opacity={0.6}
                />
                <line
                  x1={critTickIn.x}
                  y1={critTickIn.y}
                  x2={critTickOut.x}
                  y2={critTickOut.y}
                  stroke="var(--color-crit)"
                  strokeWidth={1.6}
                  strokeLinecap="round"
                  opacity={0.7}
                />
                {/* Active clockwise progress arc */}
                <circle
                  cx={RING_SIZE / 2}
                  cy={RING_SIZE / 2}
                  r={RING_RADIUS}
                  fill="none"
                  stroke="var(--ring-accent)"
                  strokeWidth={RING_STROKE}
                  strokeLinecap="round"
                  strokeDasharray={RING_CIRC}
                  strokeDashoffset={dashOffset}
                  transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`}
                  className="cr-ring-arc"
                />
              </svg>

              <div className="cr-ring-center">
                <div className="cr-ring-pct num">
                  {active.pct >= 10 ? Math.round(active.pct) : active.pct.toFixed(1)}
                  <span>%</span>
                </div>
                <div className="cr-ring-frac num">
                  {fmtCompactTokens(active.currentTokens)} / {fmtCompactTokens(active.contextLimit)}
                </div>
                <div className={`cr-status-pill level-${active.level}`}>
                  {levelLabel(active.level)}
                </div>
              </div>
            </div>

            <div className="cr-model-meta">
              <span className="cr-model-name">{active.modelLabel}</span>
              <span className="cr-dot-sep">·</span>
              <span className="cr-limit-note">{active.limitNote}</span>
              {active.lastOutputTokens >= 4000 && active.projectedNextTokens > active.currentTokens && (
                <>
                  <span className="cr-dot-sep">·</span>
                  <span className="cr-limit-note num" title="含上一轮输出后，下一轮预计起始上下文占用">
                    下轮 ~{fmtCompactTokens(active.projectedNextTokens)}
                  </span>
                </>
              )}
            </div>

            {((active.estUploadBytesPerStep ?? 0) >= 400_000 || (active.mediaCount ?? 0) > 0) && (() => {
              const upBytes = active.estUploadBytesPerStep ?? 0;
              const mediaCnt = active.mediaCount ?? 0;
              const heavyUpload = upBytes >= 1_500_000 || mediaCnt >= 5;
              const upStr =
                upBytes >= 1024 * 1024
                  ? `${(upBytes / (1024 * 1024)).toFixed(1)} MB`
                  : `${Math.round(upBytes / 1024)} KB`;
              return (
                <div
                  className="cr-model-meta num"
                  style={{
                    marginTop: -2,
                    color: heavyUpload ? 'var(--color-warn)' : 'var(--text-muted)',
                  }}
                  title={
                    heavyUpload
                      ? '当前对话每走一步工具都会全量重传上下文与历史图片，连续 10 步预计消耗 15–30 MB 代理上传流量，建议适时 /compact-new 卸包袱'
                      : '每次工具调用预估上传请求体积（含上下文 JSON 与历史截图 base64）'
                  }
                >
                  <span>单步上传 ~{upStr}</span>
                  {mediaCnt > 0 && (
                    <>
                      <span className="cr-dot-sep">·</span>
                      <span>含 {mediaCnt} 张历史图</span>
                    </>
                  )}
                  {heavyUpload && (
                    <>
                      <span className="cr-dot-sep">·</span>
                      <span>建议减负省流量</span>
                    </>
                  )}
                </div>
              );
            })()}

            {/* Action Buttons */}
            <div className="cr-actions">
              <button
                className={`cr-btn primary ${confirmCompactNew ? 'confirm' : ''} ${active.level !== 'safe' ? 'highlight' : ''}`}
                onClick={() => void handleTriggerCompactNew()}
                title={
                  pinnedSessionId
                    ? '为当前选中的指定对话生成精确预筛交棒指令（不会误压其他窗口）'
                    : canMessage
                      ? '将当前单个对话提纯落盘并开启同项目新对话'
                      : canServerLaunch
                        ? '后台自动提纯当前会话并开启同项目新对话'
                        : '生成并复制单窗交棒指令，切回对话粘贴发送'
                }
              >
                <Sparkles size={13} />
                {sentCompactNew
                  ? canMessage
                    ? '已发交棒'
                    : '已后台拉起'
                  : confirmCompactNew
                    ? '再点确认'
                    : '单窗交棒'}
              </button>
              <button
                className={`cr-btn secondary ${multiOpen ? 'active-outline' : ''}`}
                onClick={handleToggleMultiPanel}
                title="勾选多个对话按时间轴合流压缩，并与记忆星图对账去重"
              >
                <GitMerge size={13} />
                多窗合流
                {selectedSessionIds.length > 0 && multiOpen && (
                  <span className="cr-btn-badge num">{selectedSessionIds.length}</span>
                )}
              </button>
              <button
                className="cr-btn secondary"
                onClick={() => void handleCopyCompact()}
                title="复制原生 /compact 原位折叠命令"
              >
                {copiedCompact ? <Check size={13} /> : <Copy size={13} />}
                {copiedCompact ? '已复制' : '原位压缩'}
              </button>
            </div>
          </section>

          {/* Collapsible Multi-Session Compact & Memory Atlas Linkage Drawer */}
          {multiOpen && (
            <section className="cr-card cr-multi-card">
              <div className="cr-card-head">
                <span className="cr-card-title">
                  <GitMerge size={13} /> 多会话合流
                </span>
                <span className="cr-card-sub num">
                  已选 {selectedSessionIds.length} 窗 · ~{fmtCompactTokens(selectedTotalTokens)}
                </span>
              </div>

              <input
                type="search"
                className="cr-topic-input"
                placeholder="筛选会话标题、项目或 ID…"
                value={multiSearch}
                onChange={(e) => setMultiSearch(e.target.value)}
                style={{ marginBottom: 6 }}
              />

              <div className="cr-proj-tabs" role="tablist" aria-label="按项目筛选">
                <button
                  type="button"
                  className={`cr-proj-tab ${effectiveProjectFilter === 'ALL' ? 'active' : ''}`}
                  onClick={() => setProjectFilter('ALL')}
                >
                  全部<span className="cr-tab-cnt num">{visibleSessionsPool.length}</span>
                </button>
                {allProjectGroups.map((g) => (
                  <button
                    key={g.name}
                    type="button"
                    className={`cr-proj-tab ${effectiveProjectFilter === g.name ? 'active' : ''}`}
                    onClick={() => setProjectFilter(g.name)}
                    title={g.workspaceRoot ? `${g.name} · ${g.workspaceRoot}` : g.name}
                  >
                    {g.name}
                    <span className="cr-tab-cnt num">{g.items.length}</span>
                  </button>
                ))}
              </div>

              <div className="cr-multi-toolbar">
                <div className="cr-multi-checks">
                  <label className="cr-inline-check">
                    <input
                      type="checkbox"
                      checked={showArchived}
                      onChange={(e) => setShowArchived(e.target.checked)}
                    />
                    <span>显示已归档</span>
                  </label>
                  {sideChatCount > 0 && (
                    <label
                      className="cr-inline-check"
                      title="包含从主对话划词引用分叉出的侧边追问，方便一并合流重要信息"
                    >
                      <input
                        type="checkbox"
                        checked={showSideChats}
                        onChange={(e) => setShowSideChats(e.target.checked)}
                      />
                      <span>
                        含侧边追问 <span className="num">({sideChatCount})</span>
                      </span>
                    </label>
                  )}
                </div>

                <div className="cr-multi-quick">
                  <button
                    type="button"
                    className="cr-link-btn"
                    onClick={handleSelectProjectHighWater}
                    title="一键勾选当前项目下水位 ≥40% 的活跃主对话，快速 N 合 1 收口"
                  >
                    选本项目≥40%
                  </button>
                  <span className="cr-dot-sep">·</span>
                  <button type="button" className="cr-link-btn" onClick={handleSelectVisibleAll}>
                    全选当前
                  </button>
                  <span className="cr-dot-sep">·</span>
                  <button
                    type="button"
                    className="cr-link-btn muted"
                    onClick={() => setSelectedSessionIds([])}
                  >
                    清空
                  </button>
                </div>
              </div>

              <div className="cr-multi-list">
                {displayedProjectGroups.length === 0 ? (
                  <div className="cr-multi-empty">当前筛选条件下暂无可选会话</div>
                ) : (
                  displayedProjectGroups.map((group) => {
                    const forceOpen = effectiveProjectFilter !== 'ALL';
                    const isCollapsed = !forceOpen && Boolean(collapsedProjects[group.name]);
                    const selectedInGroup = group.items.filter((s) =>
                      selectedSessionIds.includes(s.sessionId)
                    ).length;
                    const allGroupSelected =
                      group.items.length > 0 && selectedInGroup === group.items.length;

                    return (
                      <div key={group.name} className="cr-proj-group">
                        <div
                          className="cr-proj-header"
                          onClick={() => !forceOpen && toggleProjectCollapse(group.name)}
                          role="button"
                          tabIndex={0}
                          title={group.workspaceRoot ? `${group.name} (${group.workspaceRoot})` : group.name}
                          onKeyDown={(e) => {
                            if (!forceOpen && (e.key === 'Enter' || e.key === ' ')) {
                              e.preventDefault();
                              toggleProjectCollapse(group.name);
                            }
                          }}
                        >
                          <div className="cr-proj-head-left">
                            {!forceOpen &&
                              (isCollapsed ? (
                                <ChevronRight size={13} className="cr-proj-chev" />
                              ) : (
                                <ChevronDown size={13} className="cr-proj-chev" />
                              ))}
                            <Folder size={12} className="cr-proj-icon" />
                            <span className="cr-proj-name">{group.name}</span>
                            <span
                              className={`cr-proj-count num ${selectedInGroup > 0 ? 'has-sel' : ''}`}
                            >
                              {selectedInGroup > 0
                                ? `${selectedInGroup}/${group.items.length}`
                                : group.items.length}
                            </span>
                          </div>
                          <button
                            type="button"
                            className={`cr-proj-pick-btn ${allGroupSelected ? 'picked' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleSelectProjectGroup(group.items);
                            }}
                          >
                            {allGroupSelected ? '取消全选' : '选本组'}
                          </button>
                        </div>

                        {!isCollapsed && (
                          <div className="cr-proj-items">
                            {group.items.map((s) => {
                              const checked = selectedSessionIds.includes(s.sessionId);
                              const isCurrent = s.sessionId === active.sessionId;
                              return (
                                <div
                                  key={s.sessionId}
                                  className={`cr-multi-item ${checked ? 'checked' : ''}`}
                                  onClick={() => toggleSelectSession(s.sessionId)}
                                  role="checkbox"
                                  aria-checked={checked}
                                  tabIndex={0}
                                  onKeyDown={(e) => {
                                    if (e.key === ' ' || e.key === 'Enter') {
                                      e.preventDefault();
                                      toggleSelectSession(s.sessionId);
                                    }
                                  }}
                                >
                                  <span className={`cr-check-box ${checked ? 'checked' : ''}`}>
                                    {checked && <Check size={10} strokeWidth={3} />}
                                  </span>
                                  <div className="cr-multi-body">
                                    <div className="cr-multi-title-row">
                                      <span className="cr-multi-title" title={s.title}>
                                        {s.title}
                                      </span>
                                      {isCurrent && <span className="cr-mini-tag current">当前</span>}
                                      {s.isSideChat && <span className="cr-mini-tag side">侧边</span>}
                                      {s.archived && <span className="cr-mini-tag archived">归档</span>}
                                    </div>
                                    <div className="cr-multi-meta num">
                                      <span>{s.turns ?? 1} 轮</span>
                                      <span>·</span>
                                      <span>{relativeTime(s.updatedAt)}</span>
                                    </div>
                                  </div>
                                  <div className="cr-multi-right num">
                                    <span className="cr-multi-tok">
                                      {fmtCompactTokens(s.currentTokens)}
                                    </span>
                                    <span className={`cr-multi-pct level-${s.level}`}>
                                      {Math.round(s.ratio * 100)}%
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {selectedDistinctProjects.length >= 2 && (
                <div className="cr-cross-warn">
                  <AlertTriangle size={12} className="cr-cross-warn-icon" />
                  <span>
                    已跨选 {selectedDistinctProjects.length} 个项目（
                    {selectedDistinctProjects.join('、')}），建议按单项目合流防串味
                  </span>
                </div>
              )}

              <input
                type="text"
                className="cr-topic-input"
                value={multiTopic}
                onChange={(e) => setMultiTopic(e.target.value)}
                placeholder="合流主题简称（留空自动提取，如：超图消融实验）"
              />

              <div className="cr-multi-opts">
                <label
                  className="cr-opt-check"
                  title="自动读取记忆星图同项目节点对账，合并近义结论并归档过时旧方案"
                >
                  <input
                    type="checkbox"
                    checked={syncMemoryAtlas}
                    onChange={(e) => setSyncMemoryAtlas(e.target.checked)}
                  />
                  <Database size={11} />
                  <span>联动记忆星图去重</span>
                </label>
                <label
                  className="cr-opt-check"
                  title="新主窗创建完成后，将所选源会话批量标为 archived 隐藏（保留底稿不删除）"
                >
                  <input
                    type="checkbox"
                    checked={archiveSources}
                    onChange={(e) => setArchiveSources(e.target.checked)}
                  />
                  <Archive size={11} />
                  <span>合流后归档源会话</span>
                </label>
              </div>

              {!canAutoExecute && (
                <div className="cr-surface-note">
                  全局独立页无绑定对话，点击将生成预筛包并复制指令；从对话右上角「+ → 上下文圆环」打开可一键自动合流
                </div>
              )}

              <button
                type="button"
                className="cr-btn primary cr-multi-submit"
                disabled={selectedSessionIds.length === 0 || multiBusy}
                onClick={() => void handleRunMultiCompact()}
              >
                {canAutoExecute ? <Sparkles size={13} /> : <Copy size={13} />}
                {multiBusy
                  ? '正在预筛日志并对齐星图…'
                  : selectedSessionIds.length === 0
                    ? '请先勾选会话'
                    : canAutoExecute
                      ? selectedSessionIds.length === 1
                        ? canMessage
                          ? '提纯 1 个会话并开新窗'
                          : '后台自动提纯 1 个会话'
                        : canMessage
                          ? `自动合流 ${selectedSessionIds.length} 个会话`
                          : `后台自动合流 ${selectedSessionIds.length} 个会话`
                      : selectedSessionIds.length === 1
                        ? '生成 1 窗提纯包并复制指令'
                        : `生成 ${selectedSessionIds.length} 窗合流包并复制指令`}
              </button>

              {multiFeedback && (
                <div className="cr-multi-feedback">
                  <span>{multiFeedback}</span>
                  {lastCopiedPrompt && (
                    <button
                      type="button"
                      className="cr-re-copy-btn"
                      onClick={() => {
                        void copyTextToClipboard(lastCopiedPrompt).then(() => {
                          setReCopied(true);
                          window.setTimeout(() => setReCopied(false), 2000);
                        });
                      }}
                    >
                      {reCopied ? '已复制' : '再次复制'}
                    </button>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 4-Tile Key Metrics */}
          <section className="cr-metrics">
            <div className="cr-metric">
              <span className="cr-m-label">剩余空间</span>
              <strong className="cr-m-val num">{fmtCompactTokens(active.remainingTokens)}</strong>
            </div>
            <div className="cr-metric">
              <span className="cr-m-label">预计还可继续</span>
              <strong className="cr-m-val num">
                {active.estTurnsRemaining !== null ? `~${active.estTurnsRemaining} 轮` : '—'}
              </strong>
            </div>
            <div className="cr-metric">
              <span className="cr-m-label">缓存命中</span>
              <strong className="cr-m-val num">{active.cacheHitRate.toFixed(0)}%</strong>
            </div>
            <div className="cr-metric">
              <span className="cr-m-label">历史压缩</span>
              <strong className="cr-m-val num">{active.checkpointsCount} 次</strong>
            </div>
          </section>

          {/* Composition Stacked Bar */}
          <section className="cr-card">
            <div className="cr-card-head">
              <span className="cr-card-title">
                <Layers size={12} /> 窗口构成估算
              </span>
              <span className="cr-card-sub num">
                本轮 {active.lastDeltaTokens >= 0 ? '+' : ''}
                {fmtCompactTokens(active.lastDeltaTokens)}
              </span>
            </div>
            <div className="cr-stack-bar" role="img" aria-label="上下文构成比例">
              {compSegments.map((seg) => (
                <div
                  key={seg.key}
                  className="cr-stack-seg"
                  style={{
                    width: `${Math.max(seg.pct > 0 ? 2 : 0, seg.pct)}%`,
                    backgroundColor: seg.color,
                  }}
                  title={`${seg.label}: ${fmtCompactTokens(seg.value)} (${seg.pct.toFixed(0)}%)`}
                />
              ))}
            </div>
            <div className="cr-legend-grid">
              {compSegments.map((seg) => (
                <div key={seg.key} className="cr-legend-item">
                  <span className="cr-swatch" style={{ backgroundColor: seg.color }} />
                  <span className="cr-leg-name">{seg.label}</span>
                  <span className="cr-leg-val num">{fmtCompactTokens(seg.value)}</span>
                </div>
              ))}
            </div>
          </section>

          {/* Sawtooth Trend Sparkline */}
          {sparkline && (
            <section className="cr-card">
              <div className="cr-card-head">
                <span className="cr-card-title">上下文增速曲线</span>
                <span className="cr-card-sub num">
                  {hoveredPoint
                    ? `#${hoveredPoint.stepIndex} · ${fmtCompactTokens(hoveredPoint.tokens)}${hoveredPoint.isCheckpoint ? ' (压缩)' : ''}`
                    : `近 ${active.trend.length} 次调用`}
                </span>
              </div>
              <div className="cr-spark-wrap">
                <svg
                  viewBox={`0 0 ${sparkline.W} ${sparkline.H}`}
                  className="cr-spark-svg"
                  onMouseLeave={() => setHoverTrendIdx(null)}
                >
                  <line
                    x1={0}
                    y1={sparkline.warnY}
                    x2={sparkline.W}
                    y2={sparkline.warnY}
                    stroke="var(--color-warn)"
                    strokeDasharray="3 3"
                    strokeWidth={0.9}
                    opacity={0.45}
                  />
                  <line
                    x1={0}
                    y1={sparkline.critY}
                    x2={sparkline.W}
                    y2={sparkline.critY}
                    stroke="var(--color-crit)"
                    strokeDasharray="3 3"
                    strokeWidth={0.9}
                    opacity={0.45}
                  />
                  <path d={sparkline.areaD} fill="var(--spark-fill)" />
                  <path
                    d={sparkline.pathD}
                    fill="none"
                    stroke="var(--ring-accent)"
                    strokeWidth={1.7}
                    strokeLinejoin="round"
                  />
                  {sparkline.pts.map((pt, i) => (
                    <g key={i}>
                      {pt.isCheckpoint && (
                        <line
                          x1={pt.x}
                          y1={0}
                          x2={pt.x}
                          y2={sparkline.H}
                          stroke="var(--color-warn)"
                          strokeWidth={1.2}
                          strokeDasharray="2 2"
                          opacity={0.75}
                        />
                      )}
                      <circle
                        cx={pt.x}
                        cy={pt.y}
                        r={hoverTrendIdx === i ? 3.5 : pt.isCheckpoint ? 2.8 : 0}
                        fill={pt.isCheckpoint ? 'var(--color-warn)' : 'var(--ring-accent)'}
                      />
                      <rect
                        x={pt.x - sparkline.W / (sparkline.pts.length * 2)}
                        y={0}
                        width={sparkline.W / sparkline.pts.length}
                        height={sparkline.H}
                        fill="transparent"
                        onMouseEnter={() => setHoverTrendIdx(i)}
                      />
                    </g>
                  ))}
                </svg>
              </div>
            </section>
          )}

          {/* Top Heavy Steps */}
          {active.heavySteps.length > 0 && (
            <section className="cr-card">
              <div className="cr-card-head">
                <span className="cr-card-title">当前段占用 Top {active.heavySteps.length}</span>
                <span className="cr-card-sub">自上次压缩以来</span>
              </div>
              <div className="cr-heavy-list">
                {active.heavySteps.map((st, idx) => (
                  <div key={`${st.stepIndex}-${idx}`} className="cr-heavy-row">
                    <span className={`cr-kind-tag kind-${st.kind}`}>
                      {st.kind === 'tool' ? '工具' : st.kind === 'user' ? '用户' : '回复'}
                    </span>
                    <span className="cr-heavy-label" title={st.label}>
                      {st.label}
                      <em className="cr-step-idx"> #{st.stepIndex}</em>
                    </span>
                    <span className="cr-heavy-val num">
                      ~{fmtCompactTokens(st.estTokens)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          <footer className="cr-footer">
            <span>每 3 秒自动同步 · 钩子：{prefs.hookMode === 'threshold' ? `≥${prefs.warnPct}% 零词元提醒` : prefs.hookMode === 'always_compact' ? '每轮零词元微标' : '已关闭'}</span>
            <span>{relativeTime(active.updatedAt)}</span>
          </footer>
        </>
      )}
    </div>
  );
};
