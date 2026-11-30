import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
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

  const bridgeRef = useRef<ContextRingBridge | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef<string | null>(null);
  pinnedRef.current = pinnedSessionId;

  const prefs: ContextPrefs = payload?.prefs ?? DEFAULT_PREFS;
  const effectiveTheme: 'light' | 'dark' =
    prefs.theme === 'auto' ? hostTheme : prefs.theme;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', effectiveTheme);
  }, [effectiveTheme]);

  const fetchLatest = useCallback(async (sessionOverride?: string | null, silent = false) => {
    if (!bridgeRef.current) return;
    if (!silent) setLoading(true);
    const sid = sessionOverride !== undefined ? sessionOverride : pinnedRef.current;
    const args = sid ? { sessionId: sid } : {};
    const res = await bridgeRef.current.callTool<ContextPayload>('app_get_context', args);
    if (res) setPayload(res);
    if (!silent) setLoading(false);
  }, []);

  useEffect(() => {
    const bridge = new ContextRingBridge({
      onPayload: (p) => setPayload(p),
      onThemeChange: (t) => setHostTheme(t),
      onCapabilities: (c) => setCanMessage(c.canMessage),
    });
    bridgeRef.current = bridge;

    let timer: number | undefined;
    void bridge.init().then(async () => {
      await fetchLatest(null, false);
      timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          void fetchLatest(undefined, true);
        }
      }, 3000);
    });

    return () => {
      if (timer) window.clearInterval(timer);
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

  const updatePrefs = useCallback(async (patch: Partial<ContextPrefs>) => {
    if (!bridgeRef.current) return;
    const sid = pinnedRef.current;
    const args: Record<string, unknown> = { ...patch };
    if (sid) args.sessionId = sid;
    const res = await bridgeRef.current.callTool<ContextPayload>('app_save_prefs', args);
    if (res) setPayload(res);
  }, []);

  const handleCopyCompact = useCallback(async () => {
    try {
      await navigator.clipboard.writeText('/compact');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = '/compact';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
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
    if (!bridgeRef.current) return;
    const ok = await bridgeRef.current.sendMessage(
      '/compact-new 请把当前对话的核心结论与进度无损落盘为精简交接摘要，并在同项目开启轻量新对话接棒。'
    );
    if (ok) {
      setSentCompactNew(true);
      window.setTimeout(() => setSentCompactNew(false), 3500);
    }
  }, [confirmCompactNew]);

  const cycleTheme = useCallback(() => {
    const order: ThemePref[] = ['auto', 'light', 'dark'];
    const next = order[(order.indexOf(prefs.theme) + 1) % order.length];
    void updatePrefs({ theme: next });
  }, [prefs.theme, updatePrefs]);

  const active = payload?.active ?? null;
  const sessions = payload?.sessions ?? [];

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
              {sessions.map((s) => (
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
                      {fmtCompactTokens(s.currentTokens)} / {fmtCompactTokens(s.contextLimit)} ·{' '}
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
                void updatePrefs({
                  warnPct: w,
                  criticalPct: Math.max(w + 5, prefs.criticalPct),
                });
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
              onChange={(e) => void updatePrefs({ criticalPct: Number(e.target.value) })}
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
            </div>

            {/* Action Buttons */}
            <div className="cr-actions">
              {canMessage && (
                <button
                  className={`cr-btn primary ${confirmCompactNew ? 'confirm' : ''} ${active.level !== 'safe' ? 'highlight' : ''}`}
                  onClick={() => void handleTriggerCompactNew()}
                >
                  <Sparkles size={13} />
                  {sentCompactNew
                    ? '已发送交棒指令'
                    : confirmCompactNew
                      ? '再次点击确认无损交棒'
                      : '一键 /compact-new'}
                </button>
              )}
              <button className="cr-btn secondary" onClick={() => void handleCopyCompact()}>
                {copiedCompact ? <Check size={13} /> : <Copy size={13} />}
                {copiedCompact ? '已复制 · 粘贴发送' : '复制 /compact'}
              </button>
            </div>
          </section>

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
