import fs from 'node:fs';
import { DEFAULT_MAX_MESSAGE_CONTENT_LENGTH } from '../constants.js';
import { DatabaseManager } from './db.js';
import { parseSessionFile, getSessionFiles, isSessionFile, type ParsedSession } from './session-parser.js';

export const LAST_SESSION_BACKFILL_KEY = 'last_session_backfill';
export const SESSION_BACKFILL_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MS_PER_DAY = 86_400_000;

const EPHEMERAL_REVIEW_PROMPT_LIKE = '<file name="%pi-hermes-prompt-%prompt.md">%';

export function retentionCutoffMs(days: number | undefined, nowMs = Date.now()): number {
  if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0 || !Number.isFinite(nowMs) || nowMs <= 0) {
    return 0;
  }
  const cutoffMs = nowMs - days * MS_PER_DAY;
  return Number.isFinite(cutoffMs) && cutoffMs > 0 ? cutoffMs : 0;
}

/**
 * Index result for a single session.
 */
export interface IndexResult {
  sessionId: string;
  messagesIndexed: number;
  skipped: boolean; // true if the session already existed and no new messages were indexed
}

/**
 * Bulk index result.
 */
export interface BulkIndexResult {
  sessionsProcessed: number;
  sessionsIndexed: number;
  sessionsSkipped: number;
  messagesIndexed: number;
  errors: string[];
  reachedLimit?: boolean;
  nonSessionSkipped?: number;
  expiredSkipped?: number;
}

interface SessionFileMetadata {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface IncrementalIndexOptions {
  projectDir?: string;
  maxFilesToIndex?: number;
  excludeDirs?: readonly string[];
  retentionCutoffMs?: number;
}

export function truncateMessageContent(
  content: string,
  maxLength = DEFAULT_MAX_MESSAGE_CONTENT_LENGTH,
): string {
  if (content.length <= maxLength) return content;

  const notice = `\n... (truncated, ${content.length} chars total)\n`;
  const retainedLength = Math.max(0, maxLength - notice.length);
  const prefixLength = Math.ceil(retainedLength / 2);
  const suffixLength = Math.floor(retainedLength / 2);
  const suffix = suffixLength > 0 ? content.slice(-suffixLength) : '';
  return `${content.slice(0, prefixLength)}${notice}${suffix}`;
}

/**
 * Index a single session into the database.
 *
 * @returns IndexResult with count of messages indexed
 */
export function indexSession(dbManager: DatabaseManager, session: ParsedSession): IndexResult {
  return dbManager.withCorruptionRecovery(() => indexSessionOnce(dbManager, session));
}

function indexSessionOnce(dbManager: DatabaseManager, session: ParsedSession): IndexResult {
  const db = dbManager.getDb();

  const existingSession = db.prepare('SELECT id FROM sessions WHERE id = ?').get(session.id) as { id: string } | undefined;
  const before = db.prepare('SELECT COUNT(*) as count FROM messages WHERE session_id = ?').get(session.id) as { count: number };

  const insertSession = db.prepare(`
    INSERT OR IGNORE INTO sessions (id, project, cwd, started_at, ended_at, message_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const insertMsg = db.prepare(`
    INSERT OR IGNORE INTO messages (id, session_id, role, content, timestamp, tool_calls)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const updateSession = db.prepare(`
    UPDATE sessions
    SET project = ?,
        cwd = ?,
        ended_at = COALESCE(?, ended_at),
        message_count = (SELECT COUNT(*) FROM messages WHERE session_id = ?)
    WHERE id = ?
  `);

  const writeSession = () => {
    insertSession.run(
      session.id,
      session.project,
      session.cwd,
      session.startedAt,
      session.endedAt,
      session.messages.length
    );

    for (const msg of session.messages) {
      insertMsg.run(
        msg.id,
        session.id,
        msg.role,
        truncateMessageContent(msg.content),
        msg.timestamp,
        msg.toolCalls ? JSON.stringify(msg.toolCalls) : null
      );
    }

    updateSession.run(session.project, session.cwd, session.endedAt, session.id, session.id);
  };

  if (db.transaction) {
    const tx = db.transaction(writeSession);
    tx();
  } else {
    writeSession();
  }

  const after = db.prepare('SELECT COUNT(*) as count FROM messages WHERE session_id = ?').get(session.id) as { count: number };
  const messagesIndexed = after.count - before.count;

  return { sessionId: session.id, messagesIndexed, skipped: Boolean(existingSession) && messagesIndexed === 0 };
}

type SessionManagerSnapshot = {
  getHeader: () => { id: string; timestamp: string; cwd: string } | null;
  getEntries: () => unknown[];
  getSessionFile?: () => string | undefined;
};

type SessionMessageEntryLike = {
  type?: unknown;
  id?: unknown;
  timestamp?: unknown;
  message?: {
    role?: unknown;
    content?: unknown;
  };
};

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;

    switch (b.type) {
      case 'text':
        if (typeof b.text === 'string') parts.push(b.text);
        break;
      case 'tool_result':
        // Tool results can contain unbounded file or command output. Tool
        // calls are indexed separately, so retaining their output adds bloat
        // without improving session search.
        break;
    }
  }

  return parts.join('\n').trim();
}

function extractToolCalls(content: unknown): string[] | undefined {
  if (!Array.isArray(content)) return undefined;

  const toolNames: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if ((b.type === 'toolCall' || b.type === 'tool_use') && typeof b.name === 'string') {
      toolNames.push(b.name);
    }
  }
  return toolNames.length > 0 ? toolNames : undefined;
}

function parseMessageEntry(entry: unknown): ParsedSession['messages'][number] | null {
  if (!entry || typeof entry !== 'object') return null;
  const e = entry as SessionMessageEntryLike;
  if (e.type !== 'message' || typeof e.id !== 'string' || typeof e.timestamp !== 'string' || !e.message) return null;

  const role = e.message.role;
  if (role !== 'user' && role !== 'assistant' && role !== 'system') return null;

  const content = extractTextContent(e.message.content);
  if (!content) return null;

  return {
    id: e.id,
    role,
    content,
    timestamp: e.timestamp,
    toolCalls: role === 'assistant' ? extractToolCalls(e.message.content) : undefined,
  };
}

export function parseSessionManagerSnapshot(sessionManager: SessionManagerSnapshot): ParsedSession | null {
  const header = sessionManager.getHeader();
  if (!header?.id || !header.cwd || !header.timestamp) return null;

  const messages = sessionManager.getEntries()
    .map(parseMessageEntry)
    .filter((msg): msg is ParsedSession['messages'][number] => msg !== null);

  return {
    id: header.id,
    project: header.cwd.split('/').pop() ?? header.cwd,
    cwd: header.cwd,
    startedAt: header.timestamp,
    endedAt: null,
    messages,
  };
}

export function indexCurrentSession(dbManager: DatabaseManager, sessionManager: SessionManagerSnapshot): IndexResult | null {
  const session = parseSessionManagerSnapshot(sessionManager);
  if (!session) return null;
  return indexSession(dbManager, session);
}

export function indexLiveSession(dbManager: DatabaseManager, sessionManager: SessionManagerSnapshot): IndexResult | null {
  const hasSessionFileGetter = typeof sessionManager.getSessionFile === 'function';
  const sessionFile = sessionManager.getSessionFile?.();
  if (hasSessionFileGetter && !sessionFile) return null;

  return dbManager.withCorruptionRecovery(() => indexLiveSessionOnce(dbManager, sessionManager, sessionFile));
}

function indexLiveSessionOnce(
  dbManager: DatabaseManager,
  sessionManager: SessionManagerSnapshot,
  sessionFile?: string,
): IndexResult | null {
  if (sessionFile && fs.existsSync(sessionFile)) {
    const session = parseSessionFile(sessionFile);
    if (session) {
      const result = indexSession(dbManager, session);
      upsertSessionFileMetadata(dbManager, sessionFile, session.id);
      return result;
    }
  }

  return indexCurrentSession(dbManager, sessionManager);
}

export function pruneEphemeralReviewSessions(dbManager: DatabaseManager): number {
  return dbManager.withCorruptionRecovery(() => {
    const db = dbManager.getDb();
    const candidateExists = db.prepare(`
      SELECT 1
      FROM sessions AS s
      JOIN messages AS m ON m.session_id = s.id
      WHERE m.role = 'user'
        AND m.content LIKE ?
        AND NOT EXISTS (
          SELECT 1 FROM session_files AS sf WHERE sf.session_id = s.id
        )
      LIMIT 1
    `).get(EPHEMERAL_REVIEW_PROMPT_LIKE);
    if (!candidateExists) return 0;

    const prune = (): number => {
      db.exec('CREATE TEMP TABLE IF NOT EXISTS ephemeral_review_session_candidates (id TEXT PRIMARY KEY) WITHOUT ROWID');
      db.prepare('DELETE FROM temp.ephemeral_review_session_candidates').run();
      db.prepare(`
        INSERT INTO temp.ephemeral_review_session_candidates (id)
        SELECT DISTINCT s.id
        FROM sessions AS s
        JOIN messages AS m ON m.session_id = s.id
        WHERE m.role = 'user'
          AND m.content LIKE ?
          AND NOT EXISTS (
            SELECT 1 FROM session_files AS sf WHERE sf.session_id = s.id
          )
      `).run(EPHEMERAL_REVIEW_PROMPT_LIKE);
      db.prepare(`
        DELETE FROM messages
        WHERE session_id IN (SELECT id FROM temp.ephemeral_review_session_candidates)
      `).run();
      const result = db.prepare(`
        DELETE FROM sessions
        WHERE id IN (SELECT id FROM temp.ephemeral_review_session_candidates)
      `).run() as { changes: number };
      db.prepare('DELETE FROM temp.ephemeral_review_session_candidates').run();
      return result.changes;
    };

    if (typeof db.transaction === 'function') return db.transaction(prune)();

    db.exec('BEGIN IMMEDIATE');
    try {
      const sessionsDeleted = prune();
      db.exec('COMMIT');
      return sessionsDeleted;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Ephemeral review-session cleanup and rollback both failed');
      }
      throw error;
    }
  });
}

export function pruneOldSessions(
  dbManager: DatabaseManager,
  cutoffMs: number,
): { sessionsRemoved: number; messagesRemoved: number } {
  if (!Number.isFinite(cutoffMs) || cutoffMs <= 0) return { sessionsRemoved: 0, messagesRemoved: 0 };

  return dbManager.withCorruptionRecovery(() => {
    const db = dbManager.getDb();
    const cutoffJulianDay = cutoffMs / MS_PER_DAY + 2_440_587.5;
    const candidateExists = db.prepare(`
      SELECT 1 FROM sessions AS s
      WHERE (
        (
          EXISTS (SELECT 1 FROM session_files AS sf WHERE sf.session_id = s.id)
          AND NOT EXISTS (
            SELECT 1 FROM session_files AS sf
            WHERE sf.session_id = s.id AND sf.mtime_ms >= ?
          )
        )
        OR
        (
          NOT EXISTS (SELECT 1 FROM session_files AS sf WHERE sf.session_id = s.id)
          AND julianday(s.started_at) IS NOT NULL
          AND julianday(s.started_at) < ?
        )
      )
      LIMIT 1
    `).get(cutoffMs, cutoffJulianDay);
    if (!candidateExists) return { sessionsRemoved: 0, messagesRemoved: 0 };

    const prune = (): { sessionsRemoved: number; messagesRemoved: number } => {
      db.exec('CREATE TEMP TABLE IF NOT EXISTS session_retention_candidates (id TEXT PRIMARY KEY) WITHOUT ROWID');
      db.prepare('DELETE FROM temp.session_retention_candidates').run();
      db.prepare(`
        INSERT INTO temp.session_retention_candidates (id)
        SELECT s.id FROM sessions AS s
        WHERE (
          (
            EXISTS (SELECT 1 FROM session_files AS sf WHERE sf.session_id = s.id)
            AND NOT EXISTS (
              SELECT 1 FROM session_files AS sf
              WHERE sf.session_id = s.id AND sf.mtime_ms >= ?
            )
          )
          OR
          (
            NOT EXISTS (SELECT 1 FROM session_files AS sf WHERE sf.session_id = s.id)
            AND julianday(s.started_at) IS NOT NULL
            AND julianday(s.started_at) < ?
          )
        )
      `).run(cutoffMs, cutoffJulianDay);
      const messages = db.prepare(`
        DELETE FROM messages
        WHERE session_id IN (SELECT id FROM temp.session_retention_candidates)
      `).run() as { changes: number };
      const sessions = db.prepare(`
        DELETE FROM sessions
        WHERE id IN (SELECT id FROM temp.session_retention_candidates)
      `).run() as { changes: number };
      db.prepare('DELETE FROM temp.session_retention_candidates').run();
      return { sessionsRemoved: sessions.changes, messagesRemoved: messages.changes };
    };

    if (typeof db.transaction === 'function') return db.transaction(prune)();

    db.exec('BEGIN IMMEDIATE');
    try {
      const result = prune();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Session retention pruning and rollback both failed');
      }
      throw error;
    }
  });
}

function getSessionFileMetadata(filePath: string): SessionFileMetadata {
  const stat = fs.statSync(filePath);
  return { path: filePath, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
}

function getStoredSessionFileMetadata(dbManager: DatabaseManager, filePath: string): { size: number; mtime_ms: number } | undefined {
  return dbManager.getDb().prepare('SELECT size, mtime_ms FROM session_files WHERE path = ?').get(filePath) as { size: number; mtime_ms: number } | undefined;
}

function storedSessionFileMatches(dbManager: DatabaseManager, metadata: SessionFileMetadata): boolean {
  const row = getStoredSessionFileMetadata(dbManager, metadata.path);
  return Boolean(row && row.size === metadata.size && row.mtime_ms === metadata.mtimeMs);
}

export function upsertSessionFileMetadata(
  dbManager: DatabaseManager,
  filePath: string,
  sessionId: string,
  metadata = getSessionFileMetadata(filePath),
  indexedAt = new Date(),
): void {
  const db = dbManager.getDb();
  db.prepare(`
    INSERT INTO session_files (path, session_id, size, mtime_ms, indexed_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      session_id = excluded.session_id,
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      indexed_at = excluded.indexed_at
  `).run(metadata.path, sessionId, metadata.size, metadata.mtimeMs, indexedAt.toISOString());
}

function emptyBulkIndexResult(): BulkIndexResult {
  return {
    sessionsProcessed: 0,
    sessionsIndexed: 0,
    sessionsSkipped: 0,
    messagesIndexed: 0,
    errors: [],
  };
}

function isUsableRetentionCutoff(cutoffMs: number | undefined): cutoffMs is number {
  return typeof cutoffMs === 'number' && Number.isFinite(cutoffMs) && cutoffMs > 0;
}

function indexSessionFile(
  dbManager: DatabaseManager,
  file: string,
  result: BulkIndexResult,
  alreadySniffed = false,
  retentionCutoff?: number,
): void {
  if (isUsableRetentionCutoff(retentionCutoff) && getSessionFileMetadata(file).mtimeMs < retentionCutoff) {
    result.expiredSkipped = (result.expiredSkipped ?? 0) + 1;
    return;
  }
  if (!alreadySniffed && !isSessionFile(file)) {
    result.nonSessionSkipped = (result.nonSessionSkipped ?? 0) + 1;
    return;
  }
  result.sessionsProcessed++;

  const session = parseSessionFile(file);
  if (!session) {
    result.errors.push(`Failed to parse: ${file}`);
    return;
  }

  const indexResult = indexSession(dbManager, session);
  upsertSessionFileMetadata(dbManager, file, session.id);
  if (indexResult.skipped) {
    result.sessionsSkipped++;
  } else {
    result.sessionsIndexed++;
    result.messagesIndexed += indexResult.messagesIndexed;
  }
}

/**
 * Index all sessions from disk.
 *
 * @param dbManager — Database manager instance
 * @param sessionsDir — Path to ~/.pi/agent/sessions/
 * @param projectDir — Optional: specific project directory to index
 * @returns Bulk index result
 */
export function indexAllSessions(
  dbManager: DatabaseManager,
  sessionsDir: string,
  projectDir?: string,
  excludeDirs: readonly string[] = [],
  retentionCutoff?: number,
): BulkIndexResult {
  const files = getSessionFiles(sessionsDir, projectDir, excludeDirs);
  const result = emptyBulkIndexResult();

  for (const file of files) {
    try {
      indexSessionFile(dbManager, file, result, false, retentionCutoff);
    } catch (err) {
      result.errors.push(`Error indexing ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return result;
}

/**
 * Incrementally index session JSONL files without matching stored metadata.
 *
 * This is intentionally cheaper than indexAllSessions() for startup backfill:
 * files with matching stored size/mtime metadata are skipped, and all other
 * files are parsed under the startup cap.
 */
export function indexChangedSessions(
  dbManager: DatabaseManager,
  sessionsDir: string,
  options: IncrementalIndexOptions = {},
): BulkIndexResult {
  const files = getSessionFiles(sessionsDir, options.projectDir, options.excludeDirs);
  const maxFilesToIndex = options.maxFilesToIndex ?? 50;
  const result = emptyBulkIndexResult();

  // Gather the changed set first, then sort newest-first before applying the
  // cap. Crash recovery is the primary value of startup backfill (the live
  // message_end path missed the session's final state), and crashed sessions
  // are the most recently modified files. Sorting newest-first ensures they
  // are indexed on the very next startup instead of waiting behind old
  // historical files that fill the per-startup cap in filesystem order.
  const changed: SessionFileMetadata[] = [];
  const retentionCutoff = isUsableRetentionCutoff(options.retentionCutoffMs) ? options.retentionCutoffMs : undefined;
  for (const file of files) {
    try {
      const metadata = retentionCutoff === undefined ? undefined : getSessionFileMetadata(file);
      if (metadata && retentionCutoff !== undefined && metadata.mtimeMs < retentionCutoff) {
        result.expiredSkipped = (result.expiredSkipped ?? 0) + 1;
        continue;
      }
      if (!isSessionFile(file)) {
        result.nonSessionSkipped = (result.nonSessionSkipped ?? 0) + 1;
        continue;
      }
      const eligibleMetadata = metadata ?? getSessionFileMetadata(file);
      if (storedSessionFileMatches(dbManager, eligibleMetadata)) {
        result.sessionsSkipped++;
        continue;
      }
      changed.push(eligibleMetadata);
    } catch (err) {
      result.errors.push(`Error indexing ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  changed.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const metadata of changed) {
    if (result.sessionsProcessed >= maxFilesToIndex) {
      result.reachedLimit = true;
      break;
    }
    try {
      indexSessionFile(dbManager, metadata.path, result, true);
    } catch (err) {
      result.errors.push(`Error indexing ${metadata.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return result;
}

/**
 * Cheaply count session JSONL files in the same scope indexAllSessions scans.
 */
export function countSessionFiles(sessionsDir: string, excludeDirs: readonly string[] = []): number {
  return getSessionFiles(sessionsDir, undefined, excludeDirs).filter(isSessionFile).length;
}

function getLastBackfillTimestamp(dbManager: DatabaseManager): string | null {
  const db = dbManager.getDb();
  const row = db.prepare('SELECT value FROM extension_metadata WHERE key = ?').get(LAST_SESSION_BACKFILL_KEY) as { value: string } | undefined;
  return row?.value ?? null;
}

function isRecentBackfillTimestamp(value: string | null, nowMs: number): boolean {
  if (!value) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed < SESSION_BACKFILL_INTERVAL_MS;
}

/**
 * Determine whether a background session backfill should run.
 *
 * The check stays cheap: it compares file counts and stored file size/mtime
 * metadata. Full JSONL parsing is left to the scheduled incremental backfill.
 */
export function needsBackfill(
  dbManager: DatabaseManager,
  sessionsDir: string,
  now = new Date(),
  excludeDirs: readonly string[] = [],
  retentionCutoffMs?: number,
): boolean {
  const db = dbManager.getDb();
  const files = getSessionFiles(sessionsDir, undefined, excludeDirs);
  const retentionCutoff = isUsableRetentionCutoff(retentionCutoffMs) ? retentionCutoffMs : undefined;

  if (retentionCutoff !== undefined) {
    let eligibleFiles = 0;
    for (const file of files) {
      try {
        const metadata = getSessionFileMetadata(file);
        if (metadata.mtimeMs < retentionCutoff || !isSessionFile(file)) continue;
        eligibleFiles++;
        if (!storedSessionFileMatches(dbManager, metadata)) return true;
      } catch {
        return true;
      }
    }
    if (eligibleFiles === 0) return false;
    return !isRecentBackfillTimestamp(getLastBackfillTimestamp(dbManager), now.getTime());
  }

  const sessionFiles = files.filter(isSessionFile);
  const indexed = db.prepare('SELECT COUNT(*) as count FROM sessions').get() as { count: number };

  if (sessionFiles.length > indexed.count) {
    return true;
  }

  for (const file of sessionFiles) {
    try {
      const metadata = getSessionFileMetadata(file);
      if (storedSessionFileMatches(dbManager, metadata)) continue;
      return true;
    } catch {
      return true;
    }
  }

  return !isRecentBackfillTimestamp(getLastBackfillTimestamp(dbManager), now.getTime());
}

/**
 * Record a successful session backfill completion timestamp.
 */
export function touchBackfillTimestamp(dbManager: DatabaseManager, timestamp = new Date()): void {
  const db = dbManager.getDb();
  db.prepare(`
    INSERT INTO extension_metadata (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(LAST_SESSION_BACKFILL_KEY, timestamp.toISOString());
}

/**
 * Get statistics about indexed sessions.
 */
export function getSessionStats(dbManager: DatabaseManager): {
  totalSessions: number;
  totalMessages: number;
  projects: { project: string; sessions: number; messages: number }[];
} {
  const db = dbManager.getDb();

  const totals = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM sessions) as sessions,
      (SELECT COUNT(*) FROM messages) as messages
  `).get() as { sessions: number; messages: number };

  const projects = db.prepare(`
    SELECT
      project,
      COUNT(*) as sessions,
      (SELECT COUNT(*) FROM messages m WHERE m.session_id IN (SELECT id FROM sessions s2 WHERE s2.project = s.project)) as messages
    FROM sessions s
    GROUP BY project
    ORDER BY sessions DESC
  `).all() as { project: string; sessions: number; messages: number }[];

  return {
    totalSessions: totals.sessions,
    totalMessages: totals.messages,
    projects,
  };
}
