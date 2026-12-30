import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export interface CatalogEntry {
  conversationId: string;
  title: string;
  projectId: string;
  projectName: string;
  workspaceRoot: string | null;
  isChildOrKilled: boolean;
  ftsArchived: boolean;
}

/**
 * Decode the first workspace URI from a JSON array string (e.g. ["file:///d%3A/2026/%E4%B8%AD%E9%93%81%E8%AE%BA%E6%96%87"])
 * into a clean local filesystem path (e.g. D:\workspace\my-project).
 */
export function decodeWorkspaceUri(uriJson: string): string | null {
  if (!uriJson || typeof uriJson !== 'string') return null;
  let uris: unknown;
  try {
    uris = JSON.parse(uriJson);
  } catch {
    return null;
  }
  if (!Array.isArray(uris) || uris.length === 0) return null;

  for (const item of uris) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const raw = item.trim();
    if (raw.startsWith('file://')) {
      try {
        const fsPath = fileURLToPath(raw);
        const norm = path.normalize(fsPath);
        return norm.replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`);
      } catch {
        try {
          const decoded = decodeURIComponent(raw.replace(/^file:\/\//i, ''));
          const cleaned = decoded.replace(/^\/([a-zA-Z]:)/, '$1');
          const norm = path.normalize(cleaned);
          return norm.replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`);
        } catch {
          continue;
        }
      }
    } else if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/')) {
      const norm = path.normalize(raw);
      return norm.replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`);
    }
  }
  return null;
}

let catalogCache: {
  key: string;
  entries: Map<string, CatalogEntry>;
} | null = null;

function getDbStamp(dbPath: string): string {
  try {
    const st = fs.statSync(dbPath);
    const walPath = `${dbPath}-wal`;
    let walSig = '0:0';
    try {
      const wst = fs.statSync(walPath);
      walSig = `${Math.round(wst.mtimeMs)}:${wst.size}`;
    } catch {
      // no wal
    }
    return `${dbPath}|${Math.round(st.mtimeMs)}:${st.size}|${walSig}`;
  } catch {
    return '';
  }
}

/**
 * Load authoritative conversation -> project mapping from Antigravity's local
 * conversation_summaries.db in read-only mode (cached by DB+WAL mtime/size, single query,
 * busy_timeout protected). Gracefully falls back to last cached snapshot or empty map.
 */
export function loadConversationCatalog(agyRoot: string): Map<string, CatalogEntry> {
  const dbPath = path.join(agyRoot, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return new Map();

  const stamp = getDbStamp(dbPath);
  if (stamp && catalogCache && catalogCache.key === stamp) {
    return catalogCache.entries;
  }

  const result = new Map<string, CatalogEntry>();
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 350;');
    } catch {
      // ignore
    }

    // Single joined scan (eliminates redundant second FTS5 full table scan)
    const convRows = db
      .prepare(
        `SELECT s.conversation_id, s.title, s.workspace_uris, s.project_id,
                s.parent_conversation_id, s.nesting_depth, s.killed, s.agent_name,
                f.archived AS fts_archived, f.project AS fts_project
         FROM conversation_summaries s
         LEFT JOIN (
           SELECT conversation_id, MAX(archived) AS archived, MAX(project) AS project
           FROM conversations_fts
           GROUP BY conversation_id
         ) f ON s.conversation_id = f.conversation_id`
      )
      .all() as Record<string, unknown>[];

    // Build projectId -> authoritative projectName in JS from the single result set
    const projectNameById = new Map<string, string>();
    const sampleUriByPid = new Map<string, string>();
    for (const r of convRows) {
      const pid = String(r.project_id || '').trim();
      if (!pid) continue;
      const ftsProj = String(r.fts_project || '').trim();
      if (ftsProj && !projectNameById.has(pid)) {
        projectNameById.set(pid, ftsProj);
      }
      const uris = String(r.workspace_uris || '').trim();
      if (uris && !sampleUriByPid.has(pid)) {
        sampleUriByPid.set(pid, uris);
      }
    }
    for (const [pid, uris] of sampleUriByPid.entries()) {
      if (!projectNameById.has(pid)) {
        const wsPath = decodeWorkspaceUri(uris);
        const base = wsPath ? path.basename(wsPath) : '';
        if (base) projectNameById.set(pid, base);
      }
    }

    for (const r of convRows) {
      const conversationId = String(r.conversation_id || '').trim();
      if (!conversationId) continue;

      const projectId = String(r.project_id || '').trim();
      const workspaceRoot = decodeWorkspaceUri(String(r.workspace_uris || ''));
      const directFtsProject = String(r.fts_project || '').trim();
      let projectName = directFtsProject || projectNameById.get(projectId) || '';
      if (!projectName) {
        if (!projectId) {
          projectName = '未归属项目';
        } else {
          projectName = workspaceRoot ? path.basename(workspaceRoot) : '未归属项目';
        }
      }

      const parentId = String(r.parent_conversation_id || '').trim();
      const nestingDepth = Number(r.nesting_depth || 0);
      const killed = Boolean(r.killed && Number(r.killed) !== 0);
      const agentName = String(r.agent_name || '').trim();
      const isChildOrKilled = Boolean(parentId) || nestingDepth > 0 || killed || Boolean(agentName);
      const ftsArchived = Boolean(r.fts_archived && Number(r.fts_archived) !== 0);

      result.set(conversationId, {
        conversationId,
        title: String(r.title || '').trim(),
        projectId,
        projectName,
        workspaceRoot,
        isChildOrKilled,
        ftsArchived,
      });
    }

    if (stamp && result.size > 0) {
      catalogCache = { key: stamp, entries: result };
    }
  } catch {
    // On transient SQLITE_BUSY, serve last known good cache instead of returning empty map
    if (catalogCache) return catalogCache.entries;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }

  return result;
}
