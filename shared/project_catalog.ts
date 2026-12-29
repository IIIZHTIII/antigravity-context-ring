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
 * into a clean local filesystem path (e.g. /path/to/workspace).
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

/**
 * Load authoritative conversation -> project mapping from Antigravity's local
 * conversation_summaries.db in read-only mode. Gracefully returns an empty map
 * if the database is absent, locked, or unreadable.
 */
export function loadConversationCatalog(agyRoot: string): Map<string, CatalogEntry> {
  const result = new Map<string, CatalogEntry>();
  const dbPath = path.join(agyRoot, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return result;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });

    // 1. Build authoritative projectId -> projectName dictionary
    const projectNameById = new Map<string, string>();
    const projRows = db
      .prepare(
        `SELECT s.project_id, MAX(f.project) AS project_name, MAX(s.workspace_uris) AS sample_uris
         FROM conversation_summaries s
         LEFT JOIN (
           SELECT conversation_id, MAX(project) AS project
           FROM conversations_fts
           WHERE project IS NOT NULL AND project != ''
           GROUP BY conversation_id
         ) f ON s.conversation_id = f.conversation_id
         GROUP BY s.project_id`
      )
      .all() as Record<string, unknown>[];

    for (const row of projRows) {
      const pid = String(row.project_id || '').trim();
      if (!pid) {
        projectNameById.set('', '未归属项目');
        continue;
      }
      const ftsName = String(row.project_name || '').trim();
      if (ftsName) {
        projectNameById.set(pid, ftsName);
      } else {
        const wsPath = decodeWorkspaceUri(String(row.sample_uris || ''));
        const base = wsPath ? path.basename(wsPath) : '';
        projectNameById.set(pid, base || '未归属项目');
      }
    }

    // 2. Load per-conversation summary metadata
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
  } catch {
    // Gracefully fall back to heuristic path inference if DB is missing or locked
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }

  return result;
}
