import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseManager } from '../../src/store/db.js';
import {
  indexSession,
  indexAllSessions,
  indexChangedSessions,
  getSessionStats,
  countSessionFiles,
  needsBackfill,
  touchBackfillTimestamp,
  LAST_SESSION_BACKFILL_KEY,
  indexCurrentSession,
  indexLiveSession,
  parseSessionManagerSnapshot,
  truncateMessageContent,
  upsertSessionFileMetadata,
} from '../../src/store/session-indexer.js';
import { DEFAULT_MAX_MESSAGE_CONTENT_LENGTH } from '../../src/constants.js';
import { parseSessionFile, type ParsedSession } from '../../src/store/session-parser.js';

describe('session-indexer', () => {
  let tmpDir: string;
  let dbManager: DatabaseManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-test-'));
    dbManager = new DatabaseManager(tmpDir);
  });

  afterEach(() => {
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function createTestSession(overrides: Partial<ParsedSession> = {}): ParsedSession {
    const id = overrides.id ?? 'session-1';
    return {
      id,
      project: 'test-project',
      cwd: '/test',
      startedAt: '2026-05-03T00:00:00Z',
      endedAt: null,
      messages: [
        { id: `${id}-msg-1`, role: 'user', content: 'Hello', timestamp: '2026-05-03T00:01:00Z' },
        { id: `${id}-msg-2`, role: 'assistant', content: 'Hi there!', timestamp: '2026-05-03T00:01:30Z', toolCalls: ['read'] },
      ],
      ...overrides,
    };
  }

  async function loadEphemeralReviewPruner(): Promise<(manager: DatabaseManager) => number> {
    const indexer = await import('../../src/store/session-indexer.js');
    const prune = (indexer as unknown as {
      pruneEphemeralReviewSessions?: (manager: DatabaseManager) => number;
    }).pruneEphemeralReviewSessions;
    assert.ok(prune, 'session indexer should export pruneEphemeralReviewSessions');
    return prune;
  }

  type SessionRetentionApi = {
    retentionCutoffMs: (days: number | undefined, nowMs?: number) => number;
    pruneOldSessions: (manager: DatabaseManager, cutoffMs: number) => {
      sessionsRemoved: number;
      messagesRemoved: number;
    };
  };

  async function loadSessionRetentionApi(): Promise<SessionRetentionApi> {
    const indexer = await import('../../src/store/session-indexer.js');
    assert.equal(typeof indexer.retentionCutoffMs, 'function', 'session indexer should export retentionCutoffMs');
    assert.equal(typeof indexer.pruneOldSessions, 'function', 'session indexer should export pruneOldSessions');
    return indexer as unknown as SessionRetentionApi;
  }

  describe('pruneEphemeralReviewSessions', () => {
    const countFtsMatches = (token: string) => (
      dbManager.getDb()
        .prepare('SELECT COUNT(*) AS count FROM message_fts WHERE message_fts MATCH ?')
        .get(token) as { count: number }
    ).count;

    const promptWrapper = (filePath: string) => `<file name="${filePath}">`;
    const reviewSession = (id: string, userContent: string, assistantContent = `reply ${id}`) =>
      createTestSession({
        id,
        messages: [
          { id: `${id}-user`, role: 'user', content: userContent, timestamp: '2026-05-03T00:01:00Z' },
          { id: `${id}-assistant`, role: 'assistant', content: assistantContent, timestamp: '2026-05-03T00:02:00Z' },
        ],
      });

    it('prunes path wrappers across OS formats, but keeps normal, assistant-only, bare-marker, and file-backed sessions', async () => {
      const ephemeralToken = 'ephemeralreviewmarker';
      const ephemeralPaths = [
        '/tmp/pi-hermes-prompt-linux-123/prompt.md',
        '/var/folders/xy/T/pi-hermes-prompt-mac-456/prompt.md',
        'C:\\Users\\test\\AppData\\Local\\Temp\\pi-hermes-prompt-win-789\\prompt.md',
      ];
      ephemeralPaths.forEach((filePath, index) => {
        indexSession(dbManager, reviewSession(
          `ephemeral-${index}`,
          `${promptWrapper(filePath)}\\n${ephemeralToken}`,
          `assistant response ${ephemeralToken}`,
        ));
      });

      const fileBackedPath = path.join(tmpDir, 'sessions', 'file-backed.jsonl');
      fs.mkdirSync(path.dirname(fileBackedPath), { recursive: true });
      fs.writeFileSync(fileBackedPath, 'persisted session');
      indexSession(dbManager, reviewSession(
        'file-backed',
        `${promptWrapper(ephemeralPaths[0])}\\nfilebackedreviewmarker`,
        'reply filebackedreviewmarker',
      ));
      upsertSessionFileMetadata(dbManager, fileBackedPath, 'file-backed');

      indexSession(dbManager, reviewSession(
        'assistant-only',
        'assistantonlyreviewmarker',
        `${promptWrapper(ephemeralPaths[1])}\\nassistantonlyreviewmarker`,
      ));
      indexSession(dbManager, reviewSession(
        'bare-marker',
        'code mentions pi-hermes-prompt-bare-123/prompt.md without a file wrapper; baremarkerreviewtoken',
        'reply baremarkerreviewtoken',
      ));
      indexSession(dbManager, reviewSession('normal-snapshot', 'ordinary snapshot text'));

      const prune = await loadEphemeralReviewPruner();
      assert.strictEqual(countFtsMatches(ephemeralToken), 6);
      assert.strictEqual(prune(dbManager), 3);
      assert.strictEqual(prune(dbManager), 0);
      assert.strictEqual(countFtsMatches(ephemeralToken), 0);
      assert.strictEqual(countFtsMatches('filebackedreviewmarker'), 2);
      assert.strictEqual(countFtsMatches('assistantonlyreviewmarker'), 2);
      assert.strictEqual(countFtsMatches('baremarkerreviewtoken'), 2);
      assert.deepStrictEqual(dbManager.getDb().prepare('SELECT id FROM sessions ORDER BY id').all(), [
        { id: 'assistant-only' },
        { id: 'bare-marker' },
        { id: 'file-backed' },
        { id: 'normal-snapshot' },
      ]);
      assert.strictEqual(
        dbManager.getDb().prepare('SELECT path FROM session_files WHERE session_id = ?').get('file-backed') !== undefined,
        true,
      );
      assert.strictEqual(fs.existsSync(fileBackedPath), true, 'cleanup must not modify persisted JSONL files');
    });

    it('deletes a large candidate set without bind limits', async () => {
      const prune = await loadEphemeralReviewPruner();
      const wrapper = promptWrapper('/tmp/pi-hermes-prompt-batch-123/prompt.md');
      for (let index = 0; index < 501; index++) {
        indexSession(dbManager, reviewSession(
          `batch-${index}`,
          `${wrapper}\\nbatchreviewmarker`,
          'reply batchreviewmarker',
        ));
      }

      assert.strictEqual(prune(dbManager), 501);
      assert.strictEqual(dbManager.getStats().sessions, 0);
      assert.strictEqual(dbManager.getStats().messages, 0);
      assert.strictEqual(countFtsMatches('batchreviewmarker'), 0);
    });

    it('rolls back dependent-message deletion when session deletion fails, with or without transaction helper', async () => {
      const prune = await loadEphemeralReviewPruner();
      indexSession(dbManager, reviewSession(
        'rollback-first',
        `${promptWrapper('/tmp/pi-hermes-prompt-rollback-a/prompt.md')}\\nrollbackreviewmarker`,
        'reply rollbackreviewmarker',
      ));
      indexSession(dbManager, reviewSession(
        'rollback-second',
        `${promptWrapper('/tmp/pi-hermes-prompt-rollback-b/prompt.md')}\\nrollbackreviewmarker`,
        'reply rollbackreviewmarker',
      ));
      const db = dbManager.getDb();
      db.exec(`
        CREATE TRIGGER fail_review_session_delete
        BEFORE DELETE ON sessions
        WHEN OLD.id LIKE 'rollback-%'
        BEGIN SELECT RAISE(ABORT, 'injected review prune failure'); END;
      `);

      assert.throws(() => prune(dbManager), /injected review prune failure/);
      // SAFETY: this adapter hides only the optional transaction helper while forwarding SQL to the real temporary test DB.
      const dbWithoutTransactionHelper = {
        getDb: () => ({ prepare: db.prepare.bind(db), exec: db.exec.bind(db) }),
        withCorruptionRecovery: <T>(operation: () => T): T => operation(),
      } as unknown as DatabaseManager;
      assert.throws(() => prune(dbWithoutTransactionHelper), /injected review prune failure/);
      assert.strictEqual(dbManager.getStats().sessions, 2);
      assert.strictEqual(dbManager.getStats().messages, 4);
      assert.strictEqual(countFtsMatches('rollbackreviewmarker'), 4);
    });
  });

  describe('session retention', () => {
    it('turns invalid cutoffs off without opening the database', async () => {
      const { retentionCutoffMs, pruneOldSessions } = await loadSessionRetentionApi();
      const nowMs = 10 * 86_400_000;
      assert.strictEqual(retentionCutoffMs(2, nowMs), 8 * 86_400_000);
      for (const days of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.strictEqual(retentionCutoffMs(days, nowMs), 0);
      }
      assert.strictEqual(retentionCutoffMs(1, 1), 0, 'nonpositive epochs are disabled');
      assert.strictEqual(retentionCutoffMs(1, Number.NaN), 0);
      assert.strictEqual(retentionCutoffMs(Number.MAX_VALUE, nowMs), 0);

      let databaseCalls = 0;
      const unavailableDb = {
        getDb: () => { databaseCalls++; throw new Error('should not open database'); },
        withCorruptionRecovery: <T>(operation: () => T): T => operation(),
      } as unknown as DatabaseManager;
      for (const cutoffMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.deepStrictEqual(pruneOldSessions(unavailableDb, cutoffMs), { sessionsRemoved: 0, messagesRemoved: 0 });
      }
      assert.strictEqual(databaseCalls, 0);
    });

    it('prunes only wholly stale sessions and keeps source files, memory, and FTS consistent', async () => {
      const { pruneOldSessions } = await loadSessionRetentionApi();
      const cutoffMs = Date.parse('2026-05-03T00:00:00.000Z');
      const db = dbManager.getDb();
      const addSession = (id: string, startedAt: string, token: string): void => {
        indexSession(dbManager, createTestSession({
          id,
          startedAt,
          messages: [
            { id: `${id}-user`, role: 'user', content: token, timestamp: '2026-05-03T00:01:00Z' },
            { id: `${id}-assistant`, role: 'assistant', content: `reply ${token}`, timestamp: '2026-05-03T00:02:00Z' },
          ],
        }));
      };
      const addFile = (id: string, name: string, mtimeMs: number): string => {
        const filePath = path.join(tmpDir, 'source-sessions', `${name}.jsonl`);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, `source ${name}`);
        db.prepare(`
          INSERT INTO session_files (path, session_id, size, mtime_ms, indexed_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(filePath, id, 1, mtimeMs, '2026-05-03T00:00:00.000Z');
        return filePath;
      };
      const filelessTimestamp = new Date(cutoffMs - 1).toISOString();
      addSession('stale-file', filelessTimestamp, 'staleretentionmarker');
      addSession('recent-file', filelessTimestamp, 'recentretentionmarker');
      addSession('equal-file', filelessTimestamp, 'equalretentionmarker');
      addSession('mixed-file', filelessTimestamp, 'mixedretentionmarker');
      addSession('stale-fileless', filelessTimestamp, 'filelessretentionmarker');
      addSession('recent-fileless', new Date(cutoffMs + 1).toISOString(), 'recentfilelessmarker');
      addSession('invalid-fileless', 'not-a-date', 'invalidfilelessmarker');
      addSession('empty-fileless', '', 'emptyfilelessmarker');

      const staleSourcePath = addFile('stale-file', 'stale', cutoffMs - 1);
      addFile('recent-file', 'recent', cutoffMs + 1);
      addFile('equal-file', 'equal', cutoffMs);
      addFile('mixed-file', 'mixed-old', cutoffMs - 1);
      addFile('mixed-file', 'mixed-new', cutoffMs + 1);
      db.prepare(`
        INSERT INTO memories (target, content, created, last_referenced)
        VALUES ('memory', 'retentionmemorykeep', '2026-05-03', '2026-05-03')
      `).run();

      const countFtsMatches = (token: string): number => (
        db.prepare('SELECT COUNT(*) AS count FROM message_fts WHERE message_fts MATCH ?').get(token) as { count: number }
      ).count;
      assert.strictEqual(countFtsMatches('staleretentionmarker'), 2);
      assert.deepStrictEqual(pruneOldSessions(dbManager, cutoffMs), { sessionsRemoved: 2, messagesRemoved: 4 });
      assert.deepStrictEqual(db.prepare('SELECT id FROM sessions ORDER BY id').all(), [
        { id: 'empty-fileless' },
        { id: 'equal-file' },
        { id: 'invalid-fileless' },
        { id: 'mixed-file' },
        { id: 'recent-file' },
        { id: 'recent-fileless' },
      ]);
      assert.strictEqual((db.prepare('SELECT COUNT(*) AS count FROM session_files').get() as { count: number }).count, 4);
      assert.strictEqual((db.prepare('SELECT COUNT(*) AS count FROM memories').get() as { count: number }).count, 1);
      assert.strictEqual(countFtsMatches('staleretentionmarker'), 0);
      assert.strictEqual(countFtsMatches('recentretentionmarker'), 2);
      assert.strictEqual(countFtsMatches('mixedretentionmarker'), 2);
      assert.strictEqual(fs.existsSync(staleSourcePath), true, 'retention must never unlink source JSONL');
      assert.deepStrictEqual(pruneOldSessions(dbManager, cutoffMs), { sessionsRemoved: 0, messagesRemoved: 0 });
    });

    it('rolls back message and FTS deletion when pruning fails', async () => {
      const { pruneOldSessions } = await loadSessionRetentionApi();
      const cutoffMs = Date.parse('2026-05-03T00:00:00.000Z');
      indexSession(dbManager, createTestSession({
        id: 'retention-rollback',
        startedAt: new Date(cutoffMs - 1).toISOString(),
        messages: [
          { id: 'retention-rollback-user', role: 'user', content: 'retentionrollbackmarker', timestamp: '2026-05-03T00:01:00Z' },
          { id: 'retention-rollback-assistant', role: 'assistant', content: 'reply retentionrollbackmarker', timestamp: '2026-05-03T00:02:00Z' },
        ],
      }));
      const db = dbManager.getDb();
      db.exec(`
        CREATE TRIGGER fail_retention_message_delete
        BEFORE DELETE ON messages
        WHEN OLD.session_id = 'retention-rollback'
        BEGIN SELECT RAISE(ABORT, 'injected retention prune failure'); END;
      `);

      const assertRolledBack = (manager: DatabaseManager): void => {
        assert.throws(() => pruneOldSessions(manager, cutoffMs), /injected retention prune failure/);
        assert.strictEqual(db.prepare('SELECT 1 FROM sessions WHERE id = ?').get('retention-rollback') !== undefined, true);
        assert.strictEqual(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id = ?').get('retention-rollback')?.count, 2);
        assert.strictEqual(
          (db.prepare('SELECT COUNT(*) AS count FROM message_fts WHERE message_fts MATCH ?').get('retentionrollbackmarker') as { count: number }).count,
          2,
        );
      };
      assertRolledBack(dbManager);
      // SAFETY: only the optional transaction helper is hidden; SQL still targets the isolated temporary test DB.
      const dbWithoutTransaction = {
        getDb: () => ({ prepare: db.prepare.bind(db), exec: db.exec.bind(db) }),
        withCorruptionRecovery: <T>(operation: () => T): T => operation(),
      } as unknown as DatabaseManager;
      assertRolledBack(dbWithoutTransaction);
    });
  });

  describe('indexSession', () => {
    it('should index a session and its messages', () => {
      const session = createTestSession();
      const result = indexSession(dbManager, session);

      assert.strictEqual(result.sessionId, 'session-1');
      assert.strictEqual(result.messagesIndexed, 2);
      assert.strictEqual(result.skipped, false);

      // Verify in database
      const db = dbManager.getDb();
      const dbSession = db.prepare('SELECT * FROM sessions WHERE id = ?').get('session-1') as Record<string, unknown>;
      assert.strictEqual(dbSession.project, 'test-project');
      assert.strictEqual(dbSession.message_count, 2);

      const messages = db.prepare('SELECT * FROM messages WHERE session_id = ?').all('session-1') as Record<string, unknown>[];
      assert.strictEqual(messages.length, 2);
      assert.strictEqual(messages[0].role, 'user');
      assert.strictEqual(messages[1].role, 'assistant');
    });

    it('should store tool_calls as JSON', () => {
      const session = createTestSession();
      indexSession(dbManager, session);

      const db = dbManager.getDb();
      const msg = db.prepare('SELECT tool_calls FROM messages WHERE id = ?').get('session-1-msg-2') as { tool_calls: string | null };
      assert.ok(msg.tool_calls);
      assert.deepStrictEqual(JSON.parse(msg.tool_calls), ['read']);
    });

    it('should cap oversized message content while retaining both ends', () => {
      const content = `begin-${'x'.repeat(DEFAULT_MAX_MESSAGE_CONTENT_LENGTH)}-end`;
      const session = createTestSession({
        messages: [{ id: 'oversized-message', role: 'assistant', content, timestamp: '2026-05-03T00:01:00Z' }],
      });

      indexSession(dbManager, session);

      const stored = dbManager.getDb().prepare('SELECT content FROM messages WHERE id = ?').get('oversized-message') as { content: string };
      assert.ok(stored.content.length <= DEFAULT_MAX_MESSAGE_CONTENT_LENGTH);
      assert.match(stored.content, /^begin-/);
      assert.match(stored.content, /-end$/);
      assert.match(stored.content, /truncated, \d+ chars total/);
      assert.strictEqual(truncateMessageContent('short content'), 'short content');
    });

    it('should skip already-indexed sessions with no new messages', () => {
      const session = createTestSession();

      const result1 = indexSession(dbManager, session);
      assert.strictEqual(result1.skipped, false);

      const result2 = indexSession(dbManager, session);
      assert.strictEqual(result2.skipped, true);
      assert.strictEqual(result2.messagesIndexed, 0);
    });

    it('should append missing messages for an already-indexed resumed session', () => {
      const session = createTestSession();
      indexSession(dbManager, session);

      const resumed = createTestSession({
        messages: [
          ...session.messages,
          { id: 'session-1-msg-3', role: 'user', content: 'Resumed later', timestamp: '2026-05-03T00:02:00Z' },
        ],
      });
      const result = indexSession(dbManager, resumed);

      assert.strictEqual(result.skipped, false);
      assert.strictEqual(result.messagesIndexed, 1);
      assert.strictEqual(dbManager.getStats().sessions, 1);
      assert.strictEqual(dbManager.getStats().messages, 3);

      const dbSession = dbManager.getDb().prepare('SELECT message_count FROM sessions WHERE id = ?').get('session-1') as { message_count: number };
      assert.strictEqual(dbSession.message_count, 3);
    });

    it('should handle sessions with no messages', () => {
      const session = createTestSession({ messages: [] });
      const result = indexSession(dbManager, session);

      assert.strictEqual(result.messagesIndexed, 0);
      assert.strictEqual(result.skipped, false);
    });
  });

  describe('indexAllSessions', () => {
    it('should index all JSONL files from disk', () => {
      // Create mock session directory structure
      const sessionsDir = path.join(tmpDir, 'sessions');
      const projDir = path.join(sessionsDir, 'test-project');
      fs.mkdirSync(projDir, { recursive: true });

      // Write a valid JSONL file
      const lines = [
        JSON.stringify({ type: 'session', id: 's1', timestamp: '2026-05-03T00:00:00Z', cwd: '/test' }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-05-03T00:01:00Z',
          message: { role: 'user', content: [{ type: 'text', text: 'Hello' }], timestamp: Date.now() },
        }),
      ];
      fs.writeFileSync(path.join(projDir, 'session1.jsonl'), lines.join('\n'));

      const result = indexAllSessions(dbManager, sessionsDir);
      assert.strictEqual(result.sessionsProcessed, 1);
      assert.strictEqual(result.sessionsIndexed, 1);
      assert.strictEqual(result.messagesIndexed, 1);
      assert.strictEqual(result.errors.length, 0);
    });

    it('should skip already-indexed sessions on re-run', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const projDir = path.join(sessionsDir, 'test-project');
      fs.mkdirSync(projDir, { recursive: true });

      const lines = [
        JSON.stringify({ type: 'session', id: 's1', timestamp: '2026-05-03T00:00:00Z', cwd: '/test' }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-05-03T00:01:00Z',
          message: { role: 'user', content: [{ type: 'text', text: 'Hello' }], timestamp: Date.now() },
        }),
      ];
      fs.writeFileSync(path.join(projDir, 'session1.jsonl'), lines.join('\n'));

      // First run
      const result1 = indexAllSessions(dbManager, sessionsDir);
      assert.strictEqual(result1.sessionsIndexed, 1);

      // Second run — should skip
      const result2 = indexAllSessions(dbManager, sessionsDir);
      assert.strictEqual(result2.sessionsSkipped, 1);
      assert.strictEqual(result2.sessionsIndexed, 0);
    });

    it('should handle invalid JSONL files gracefully', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const projDir = path.join(sessionsDir, 'test-project');
      fs.mkdirSync(projDir, { recursive: true });

      // Invalid file (no session entry)
      fs.writeFileSync(path.join(projDir, 'invalid.jsonl'), '{"type":"session"}');

      const result = indexAllSessions(dbManager, sessionsDir);
      assert.strictEqual(result.sessionsProcessed, 1);
      assert.strictEqual(result.errors.length, 1);
    });

    it('should handle empty sessions directory', () => {
      const sessionsDir = path.join(tmpDir, 'empty-sessions');
      fs.mkdirSync(sessionsDir);

      const result = indexAllSessions(dbManager, sessionsDir);
      assert.strictEqual(result.sessionsProcessed, 0);
      assert.strictEqual(result.sessionsIndexed, 0);
    });

    it('should handle non-existent sessions directory', () => {
      const result = indexAllSessions(dbManager, '/nonexistent/path');
      assert.strictEqual(result.sessionsProcessed, 0);
    });

    it('excludes configured project directories during manual indexing', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const includedDir = path.join(sessionsDir, 'project-a');
      const excludedDir = path.join(sessionsDir, 'temp-project');
      fs.mkdirSync(includedDir, { recursive: true });
      fs.mkdirSync(excludedDir, { recursive: true });
      fs.writeFileSync(path.join(includedDir, 'included.jsonl'), JSON.stringify({
        type: 'session', id: 'included', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/included',
      }));
      fs.writeFileSync(path.join(excludedDir, 'excluded.jsonl'), JSON.stringify({
        type: 'session', id: 'excluded', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/excluded',
      }));

      const result = indexAllSessions(dbManager, sessionsDir, undefined, ['temp-*']);

      assert.strictEqual(result.sessionsIndexed, 1);
      assert.strictEqual(dbManager.getStats().sessions, 1);
      assert.strictEqual(countSessionFiles(sessionsDir, ['temp-*']), 1);
    });

    it('skips files older than the retention cutoff before probing and keeps equality eligible', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const cutoffMs = Date.now() - 60_000;
      const expiredArtifact = path.join(sessionsDir, 'project-a', 'expired-artifact.jsonl');
      const cutoffSession = path.join(sessionsDir, 'project-a', 'at-cutoff.jsonl');
      fs.mkdirSync(path.dirname(expiredArtifact), { recursive: true });
      fs.writeFileSync(expiredArtifact, `${JSON.stringify({ type: 'message', id: 'expired-artifact' })}\n`);
      fs.writeFileSync(cutoffSession, JSON.stringify({
        type: 'session', id: 'at-cutoff', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/at-cutoff',
      }));
      fs.utimesSync(expiredArtifact, new Date(cutoffMs - 1), new Date(cutoffMs - 1));
      fs.utimesSync(cutoffSession, new Date(cutoffMs), new Date(cutoffMs));

      const result = indexAllSessions(dbManager, sessionsDir, undefined, [], cutoffMs);

      assert.strictEqual(result.sessionsIndexed, 1);
      assert.strictEqual((result as { expiredSkipped?: number }).expiredSkipped, 1);
      assert.strictEqual(result.nonSessionSkipped, undefined, 'expired files are classified before the session-header probe');
      assert.deepStrictEqual(dbManager.getDb().prepare('SELECT id FROM sessions').all(), [{ id: 'at-cutoff' }]);
      assert.strictEqual(fs.existsSync(expiredArtifact), true);
    });

    it('continues after a per-file stat failure without partially indexing that file', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const cutoffMs = Date.now() - 60_000;
      const failedPath = path.join(sessionsDir, 'project-a', 'stat-failure.jsonl');
      const goodPath = path.join(sessionsDir, 'project-a', 'good.jsonl');
      fs.mkdirSync(path.dirname(failedPath), { recursive: true });
      fs.writeFileSync(failedPath, JSON.stringify({
        type: 'session', id: 'stat-failure', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/stat-failure',
      }));
      fs.writeFileSync(goodPath, JSON.stringify({
        type: 'session', id: 'good-after-stat-failure', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/good',
      }));

      const originalStatSync = fs.statSync;
      let injected = false;
      let result!: ReturnType<typeof indexAllSessions>;
      const statWithFailure = ((...args: Parameters<typeof fs.statSync>) => {
        if (String(args[0]) === failedPath) {
          injected = true;
          throw new Error('injected stat failure');
        }
        return Reflect.apply(originalStatSync, fs, args);
      }) as typeof fs.statSync;
      try {
        Object.defineProperty(fs, 'statSync', { configurable: true, writable: true, value: statWithFailure });
        result = indexAllSessions(dbManager, sessionsDir, undefined, [], cutoffMs);
      } finally {
        Object.defineProperty(fs, 'statSync', { configurable: true, writable: true, value: originalStatSync });
      }

      assert.strictEqual(injected, true);
      assert.strictEqual(result.errors.length, 1);
      assert.match(result.errors[0], /injected stat failure/);
      assert.deepStrictEqual(dbManager.getDb().prepare('SELECT id FROM sessions').all(), [{ id: 'good-after-stat-failure' }]);
    });
  });

  describe('indexChangedSessions', () => {
    function writeJsonlSession(filePath: string, sessionId: string, messageIds = [`${sessionId}-m1`]): void {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const lines = [
        JSON.stringify({ type: 'session', id: sessionId, timestamp: '2026-05-03T00:00:00Z', cwd: `/test/${sessionId}` }),
        ...messageIds.map((id, index) => JSON.stringify({
          type: 'message',
          id,
          parentId: null,
          timestamp: `2026-05-03T00:0${index + 1}:00Z`,
          message: { role: 'user', content: [{ type: 'text', text: `Hello ${id}` }], timestamp: Date.now() },
        })),
      ];
      fs.writeFileSync(filePath, lines.join('\n'));
    }

    it('skips unchanged files using stored size and mtime metadata without parsing them', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const filePath = path.join(sessionsDir, 'project-a', 's1.jsonl');
      writeJsonlSession(filePath, 's1');
      indexAllSessions(dbManager, sessionsDir);

      const result = indexChangedSessions(dbManager, sessionsDir);

      assert.strictEqual(result.sessionsProcessed, 0);
      assert.strictEqual(result.sessionsSkipped, 1);
      assert.strictEqual(result.errors.length, 0);
    });

    it('indexes changed files and appends newly persisted messages', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const filePath = path.join(sessionsDir, 'project-a', 's1.jsonl');
      writeJsonlSession(filePath, 's1', ['s1-m1']);
      indexAllSessions(dbManager, sessionsDir);

      writeJsonlSession(filePath, 's1', ['s1-m1', 's1-m2']);
      const result = indexChangedSessions(dbManager, sessionsDir);

      assert.strictEqual(result.sessionsProcessed, 1);
      assert.strictEqual(result.sessionsIndexed, 1);
      assert.strictEqual(result.messagesIndexed, 1);
      assert.strictEqual(dbManager.getStats().messages, 2);
    });

    it('parses existing sessions without file metadata and appends missed messages', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const filePath = path.join(sessionsDir, 'project-a', 's1.jsonl');
      indexSession(dbManager, createTestSession({
        id: 's1',
        messages: [
          { id: 's1-m1', role: 'user', content: 'Hello s1-m1', timestamp: '2026-05-03T00:01:00Z' },
        ],
      }));
      writeJsonlSession(filePath, 's1', ['s1-m1', 's1-m2']);

      const result = indexChangedSessions(dbManager, sessionsDir);

      assert.strictEqual(result.sessionsProcessed, 1);
      assert.strictEqual(result.sessionsIndexed, 1);
      assert.strictEqual(result.messagesIndexed, 1);
      assert.strictEqual(dbManager.getStats().messages, 2);
    });

    it('caps parsed files during startup incremental backfill', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      writeJsonlSession(path.join(sessionsDir, 'project-a', 's1.jsonl'), 's1');
      writeJsonlSession(path.join(sessionsDir, 'project-a', 's2.jsonl'), 's2');

      const result = indexChangedSessions(dbManager, sessionsDir, { maxFilesToIndex: 1 });

      assert.strictEqual(result.sessionsProcessed, 1);
      assert.strictEqual(result.reachedLimit, true);
      assert.strictEqual(dbManager.getStats().sessions, 1);
    });

    it('processes the most recently modified changed files first when the cap is reached', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      // Write an older file first, then a newer one. With newest-first ordering
      // the newer file must be indexed even when the cap only allows one file.
      const olderPath = path.join(sessionsDir, 'project-a', 'older.jsonl');
      const newerPath = path.join(sessionsDir, 'project-a', 'newer.jsonl');
      writeJsonlSession(olderPath, 'older');
      // Ensure a measurable mtime gap (some filesystems have coarse mtime resolution).
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(olderPath, past, past);
      writeJsonlSession(newerPath, 'newer');

      const result = indexChangedSessions(dbManager, sessionsDir, { maxFilesToIndex: 1 });

      assert.strictEqual(result.sessionsProcessed, 1);
      assert.strictEqual(result.reachedLimit, true);
      assert.strictEqual(dbManager.getStats().sessions, 1);
      // The newer file should be the one indexed.
      const indexed = dbManager.getDb().prepare('SELECT id FROM sessions').all() as { id: string }[];
      assert.deepStrictEqual(indexed.map((r) => r.id), ['newer']);
    });

    it('skips expired candidates before probing or applying the startup cap', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const cutoffMs = Date.now() - 60_000;
      const expiredSession = path.join(sessionsDir, 'project-a', 'expired.jsonl');
      const expiredArtifact = path.join(sessionsDir, 'project-a', 'expired-helper.jsonl');
      const cutoffSession = path.join(sessionsDir, 'project-a', 'at-cutoff.jsonl');
      const recentArtifact = path.join(sessionsDir, 'project-a', 'recent-helper.jsonl');
      writeJsonlSession(expiredSession, 'expired');
      writeJsonlSession(cutoffSession, 'at-cutoff');
      fs.writeFileSync(expiredArtifact, `${JSON.stringify({ type: 'message', id: 'expired-helper' })}\n`);
      fs.writeFileSync(recentArtifact, `${JSON.stringify({ type: 'message', id: 'recent-helper' })}\n`);
      fs.utimesSync(expiredSession, new Date(cutoffMs - 1), new Date(cutoffMs - 1));
      fs.utimesSync(expiredArtifact, new Date(cutoffMs - 1), new Date(cutoffMs - 1));
      fs.utimesSync(cutoffSession, new Date(cutoffMs), new Date(cutoffMs));
      fs.utimesSync(recentArtifact, new Date(cutoffMs + 1), new Date(cutoffMs + 1));

      const result = indexChangedSessions(dbManager, sessionsDir, {
        maxFilesToIndex: 1,
        retentionCutoffMs: cutoffMs,
      });

      assert.strictEqual(result.sessionsProcessed, 1);
      assert.strictEqual(result.sessionsIndexed, 1);
      assert.strictEqual((result as { expiredSkipped?: number }).expiredSkipped, 2);
      assert.strictEqual(result.nonSessionSkipped, 1, 'only the recent artifact reaches the header probe');
      assert.notStrictEqual(result.reachedLimit, true, 'expired sessions do not consume the incremental cap');
      assert.strictEqual(result.errors.length, 0);
      assert.deepStrictEqual(dbManager.getDb().prepare('SELECT id FROM sessions').all(), [{ id: 'at-cutoff' }]);
    });

    it('continues after a per-file read failure during retained backfill', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const cutoffMs = Date.now() - 60_000;
      const failedPath = path.join(sessionsDir, 'project-a', 'read-failure.jsonl');
      const goodPath = path.join(sessionsDir, 'project-a', 'good-after-read-failure.jsonl');
      writeJsonlSession(failedPath, 'read-failure');
      writeJsonlSession(goodPath, 'good-after-read-failure');

      const originalReadFileSync = fs.readFileSync;
      let injected = false;
      let result!: ReturnType<typeof indexChangedSessions>;
      try {
        fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
          if (String(args[0]) === failedPath) {
            injected = true;
            throw new Error('injected read failure');
          }
          return Reflect.apply(originalReadFileSync, fs, args);
        }) as typeof fs.readFileSync;
        result = indexChangedSessions(dbManager, sessionsDir, { retentionCutoffMs: cutoffMs });
      } finally {
        fs.readFileSync = originalReadFileSync;
      }

      assert.strictEqual(injected, true);
      assert.strictEqual(result.errors.length, 1);
      assert.match(result.errors[0], /injected read failure/);
      assert.deepStrictEqual(
        dbManager.getDb().prepare('SELECT id FROM sessions').all(),
        [{ id: 'good-after-read-failure' }],
      );
    });
  });

  describe('current session indexing helpers', () => {
    function writeSessionFile(filePath: string): void {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const lines = [
        JSON.stringify({ type: 'session', id: 'file-session-1', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/file-project' }),
        JSON.stringify({
          type: 'message',
          id: 'file-entry-1',
          parentId: null,
          timestamp: '2026-05-03T00:01:00Z',
          message: { role: 'user', content: [{ type: 'text', text: 'from persisted file' }], timestamp: Date.now() },
        }),
      ];
      fs.writeFileSync(filePath, lines.join('\n'));
    }

    function createSessionManagerSnapshot(entries: unknown[] = []) {
      return {
        getHeader: () => ({ id: 'live-session-1', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/live-project' }),
        getEntries: () => entries,
      };
    }

    it('parseSessionManagerSnapshot converts current session entries into ParsedSession', () => {
      const snapshot = createSessionManagerSnapshot([
        {
          type: 'message',
          id: 'entry-1',
          timestamp: '2026-05-03T00:01:00Z',
          message: { role: 'user', content: 'Hello live session' },
        },
        {
          type: 'message',
          id: 'entry-2',
          timestamp: '2026-05-03T00:02:00Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }, { type: 'toolCall', name: 'read' }] },
        },
        {
          type: 'message',
          id: 'entry-3',
          timestamp: '2026-05-03T00:03:00Z',
          message: { role: 'toolResult', content: [{ type: 'text', text: 'tool output is not indexed by current schema' }] },
        },
      ]);

      const parsed = parseSessionManagerSnapshot(snapshot);

      assert.ok(parsed);
      assert.strictEqual(parsed.id, 'live-session-1');
      assert.strictEqual(parsed.project, 'live-project');
      assert.strictEqual(parsed.messages.length, 2);
      assert.deepStrictEqual(parsed.messages[1].toolCalls, ['read']);
    });

    it('parseSessionManagerSnapshot skips embedded tool result content', () => {
      const parsed = parseSessionManagerSnapshot(createSessionManagerSnapshot([
        {
          type: 'message',
          id: 'entry-1',
          timestamp: '2026-05-03T00:01:00Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Summary of the result.' },
              { type: 'tool_result', content: [{ type: 'text', text: 'unbounded output' }] },
            ],
          },
        },
      ]));

      assert.ok(parsed);
      assert.strictEqual(parsed.messages[0].content, 'Summary of the result.');
    });

    it('indexLiveSession prefers the persisted JSONL file when available', () => {
      const filePath = path.join(tmpDir, 'sessions', 'project', 'file-session.jsonl');
      writeSessionFile(filePath);
      const snapshot = {
        getHeader: () => ({ id: 'stale-memory-session', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/stale' }),
        getEntries: () => [],
        getSessionFile: () => filePath,
      };

      const result = indexLiveSession(dbManager, snapshot);

      assert.ok(result);
      assert.strictEqual(result.sessionId, 'file-session-1');
      assert.strictEqual(result.messagesIndexed, 1);
      const indexed = dbManager.getDb().prepare('SELECT id, cwd FROM sessions WHERE id = ?').get('file-session-1') as { id: string; cwd: string };
      assert.strictEqual(indexed.cwd, '/work/file-project');
    });

    it('does not open the database when a supported session-file getter has no file', () => {
      let databaseCalls = 0;
      const unavailableDbManager = {
        withCorruptionRecovery: <T>(operation: () => T): T => operation(),
        getDb: () => {
          databaseCalls++;
          throw new Error('Database must not open without a persisted session file');
        },
      } as unknown as DatabaseManager;

      for (const sessionFile of [undefined, '']) {
        const snapshot = {
          ...createSessionManagerSnapshot(),
          getSessionFile: () => sessionFile,
        };
        assert.strictEqual(indexLiveSession(unavailableDbManager, snapshot), null);
      }

      assert.strictEqual(databaseCalls, 0);
    });

    it('keeps snapshot fallback for legacy managers and unreadable nonempty paths', () => {
      const entries = (id: string) => [{
        type: 'message',
        id: `${id}-entry`,
        timestamp: '2026-05-03T00:01:00Z',
        message: { role: 'user', content: `snapshot ${id}` },
      }];
      const snapshot = (id: string, messages: unknown[]) => ({
        getHeader: () => ({ id, timestamp: '2026-05-03T00:00:00Z', cwd: `/work/${id}` }),
        getEntries: () => messages,
      });

      const legacyResult = indexLiveSession(dbManager, snapshot('legacy-snapshot', entries('legacy-snapshot')));
      const unreadablePathResult = indexLiveSession(dbManager, {
        ...snapshot('unreadable-session-file', entries('unreadable-session-file')),
        getSessionFile: () => path.join(tmpDir, 'not-yet-written.jsonl'),
      });

      assert.strictEqual(legacyResult?.sessionId, 'legacy-snapshot');
      assert.strictEqual(unreadablePathResult?.sessionId, 'unreadable-session-file');
      assert.strictEqual(dbManager.getStats().sessions, 2);
      assert.strictEqual(dbManager.getStats().messages, 2);
    });

    it('indexCurrentSession indexes missing live messages idempotently', () => {
      const entries = [
        {
          type: 'message',
          id: 'entry-1',
          timestamp: '2026-05-03T00:01:00Z',
          message: { role: 'user', content: 'Hello live session' },
        },
      ];
      const snapshot = createSessionManagerSnapshot(entries);

      const result1 = indexCurrentSession(dbManager, snapshot);
      assert.ok(result1);
      assert.strictEqual(result1.messagesIndexed, 1);
      assert.strictEqual(dbManager.getStats().sessions, 1);
      assert.strictEqual(dbManager.getStats().messages, 1);

      entries.push({
        type: 'message',
        id: 'entry-2',
        timestamp: '2026-05-03T00:02:00Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Hi again' }] },
      });
      const result2 = indexCurrentSession(dbManager, snapshot);
      assert.ok(result2);
      assert.strictEqual(result2.messagesIndexed, 1);
      assert.strictEqual(dbManager.getStats().sessions, 1);
      assert.strictEqual(dbManager.getStats().messages, 2);

      const result3 = indexCurrentSession(dbManager, snapshot);
      assert.ok(result3);
      assert.strictEqual(result3.skipped, true);
      assert.strictEqual(result3.messagesIndexed, 0);
    });
  });

  describe('backfill metadata helpers', () => {
    function writeJsonlSession(sessionsDir: string, projectDir: string, sessionId: string): void {
      const projDir = path.join(sessionsDir, projectDir);
      fs.mkdirSync(projDir, { recursive: true });
      const lines = [
        JSON.stringify({ type: 'session', id: sessionId, timestamp: '2026-05-03T00:00:00Z', cwd: `/test/${projectDir}` }),
        JSON.stringify({
          type: 'message',
          id: `${sessionId}-m1`,
          parentId: null,
          timestamp: '2026-05-03T00:01:00Z',
          message: { role: 'user', content: [{ type: 'text', text: 'Hello' }], timestamp: Date.now() },
        }),
      ];
      fs.writeFileSync(path.join(projDir, `${sessionId}.jsonl`), lines.join('\n'));
    }

    it('countSessionFiles counts JSONL files in session project directories', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      writeJsonlSession(sessionsDir, 'project-a', 's1');
      writeJsonlSession(sessionsDir, 'project-b', 's2');
      fs.writeFileSync(path.join(sessionsDir, 'project-b', 'notes.txt'), 'not a session');

      assert.strictEqual(countSessionFiles(sessionsDir), 2);
    });

    it('counts only real session files and applies project exclusions', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      writeJsonlSession(sessionsDir, 'included', 's1');
      writeJsonlSession(sessionsDir, 'excluded', 's2');
      fs.writeFileSync(path.join(sessionsDir, 'included', 'helper.jsonl'), JSON.stringify({ type: 'tool_state' }));
      fs.writeFileSync(path.join(sessionsDir, 'root.jsonl'), JSON.stringify({
        type: 'session', id: 'root-session', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/root',
      }));

      assert.strictEqual(countSessionFiles(sessionsDir), 3);
      assert.strictEqual(countSessionFiles(sessionsDir, ['excluded']), 2);
    });

    it('does not schedule backfill for only foreign artifacts and excluded sessions', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const excludedDir = path.join(sessionsDir, 'excluded');
      fs.mkdirSync(excludedDir, { recursive: true });
      fs.writeFileSync(path.join(excludedDir, 's1.jsonl'), JSON.stringify({
        type: 'session', id: 's1', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/excluded',
      }));
      fs.writeFileSync(path.join(sessionsDir, 'artifact.jsonl'), JSON.stringify({ type: 'message', id: 'artifact' }));
      const now = new Date('2026-05-03T01:00:00Z');
      touchBackfillTimestamp(dbManager, new Date('2026-05-03T00:30:00Z'));

      assert.strictEqual(needsBackfill(dbManager, sessionsDir, now, ['excluded']), false);
    });

    it('does not preflight an expired-only or empty directory when the interval is stale', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      const nowMs = Date.now();
      const cutoffMs = nowMs - 86_400_000;
      const now = new Date(nowMs);
      const expiredArtifact = path.join(sessionsDir, 'project-a', 'expired.jsonl');
      fs.mkdirSync(path.dirname(expiredArtifact), { recursive: true });
      fs.writeFileSync(expiredArtifact, `${JSON.stringify({ type: 'message', id: 'expired-artifact' })}\n`);
      fs.utimesSync(expiredArtifact, new Date(cutoffMs - 1), new Date(cutoffMs - 1));
      touchBackfillTimestamp(dbManager, new Date(nowMs - 2 * 86_400_000));

      assert.strictEqual(needsBackfill(dbManager, sessionsDir, now, [], cutoffMs), false);
      fs.rmSync(expiredArtifact);
      assert.strictEqual(needsBackfill(dbManager, sessionsDir, now, [], cutoffMs), false);

      const cutoffSession = path.join(sessionsDir, 'project-a', 'at-cutoff.jsonl');
      fs.writeFileSync(cutoffSession, JSON.stringify({
        type: 'session', id: 'at-cutoff', timestamp: now.toISOString(), cwd: '/work/at-cutoff',
      }));
      fs.utimesSync(cutoffSession, new Date(cutoffMs), new Date(cutoffMs));
      assert.strictEqual(needsBackfill(dbManager, sessionsDir, now, [], cutoffMs), true);
    });

    it('needsBackfill is true when session file count exceeds indexed sessions', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      writeJsonlSession(sessionsDir, 'project-a', 's1');

      assert.strictEqual(needsBackfill(dbManager, sessionsDir, new Date('2026-05-03T01:00:00Z')), true);
    });

    it('needsBackfill is false when counts match and timestamp is recent', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      writeJsonlSession(sessionsDir, 'project-a', 's1');
      indexAllSessions(dbManager, sessionsDir);
      touchBackfillTimestamp(dbManager, new Date('2026-05-03T00:30:00Z'));

      assert.strictEqual(needsBackfill(dbManager, sessionsDir, new Date('2026-05-03T01:00:00Z')), false);
    });

    it('needsBackfill is true when file metadata changes even with a recent timestamp', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      writeJsonlSession(sessionsDir, 'project-a', 's1');
      indexAllSessions(dbManager, sessionsDir);
      touchBackfillTimestamp(dbManager, new Date('2026-05-03T00:30:00Z'));

      fs.appendFileSync(path.join(sessionsDir, 'project-a', 's1.jsonl'), '\n' + JSON.stringify({
        type: 'message',
        id: 's1-m2',
        parentId: null,
        timestamp: '2026-05-03T00:02:00Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Hello again' }], timestamp: Date.now() },
      }));

      assert.strictEqual(needsBackfill(dbManager, sessionsDir, new Date('2026-05-03T01:00:00Z')), true);
    });

    it('needsBackfill is true for existing sessions without file metadata even with a recent timestamp', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      writeJsonlSession(sessionsDir, 'project-a', 's1');
      indexSession(dbManager, createTestSession({ id: 's1', messages: [] }));
      touchBackfillTimestamp(dbManager, new Date('2026-05-03T00:30:00Z'));

      assert.strictEqual(needsBackfill(dbManager, sessionsDir, new Date('2026-05-03T01:00:00Z')), true);
    });

    it('needsBackfill is true when timestamp is missing or older than 24 hours', () => {
      const sessionsDir = path.join(tmpDir, 'sessions');
      writeJsonlSession(sessionsDir, 'project-a', 's1');
      indexAllSessions(dbManager, sessionsDir);

      assert.strictEqual(needsBackfill(dbManager, sessionsDir, new Date('2026-05-03T01:00:00Z')), true);

      touchBackfillTimestamp(dbManager, new Date('2026-05-01T00:00:00Z'));
      assert.strictEqual(needsBackfill(dbManager, sessionsDir, new Date('2026-05-03T01:00:00Z')), true);
    });

    it('touchBackfillTimestamp upserts the metadata row', () => {
      touchBackfillTimestamp(dbManager, new Date('2026-05-03T00:00:00Z'));
      touchBackfillTimestamp(dbManager, new Date('2026-05-03T01:00:00Z'));

      const row = dbManager.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get(LAST_SESSION_BACKFILL_KEY) as { value: string };
      assert.strictEqual(row.value, '2026-05-03T01:00:00.000Z');
    });

    it('upsertSessionFileMetadata keeps stored metadata in sync after a session file is appended', () => {
      // Mirrors the session_shutdown path: index the session, then upsert the
      // file metadata for the final on-disk state. A subsequent
      // indexChangedSessions pass must skip the file instead of re-parsing it.
      const sessionsDir = path.join(tmpDir, 'sessions');
      writeJsonlSession(sessionsDir, 'project-a', 's1');
      const filePath = path.join(sessionsDir, 'project-a', 's1.jsonl');

      indexAllSessions(dbManager, sessionsDir);
      // Simulate Pi appending the closing entry on shutdown.
      fs.appendFileSync(filePath, '\n' + JSON.stringify({
        type: 'message',
        id: 's1-m2',
        parentId: null,
        timestamp: '2026-05-03T00:02:00Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Hello again' }], timestamp: Date.now() },
      }));
      const session = parseSessionFile(filePath);
      indexSession(dbManager, session);
      upsertSessionFileMetadata(dbManager, filePath, session.id);

      const result = indexChangedSessions(dbManager, sessionsDir);

      assert.strictEqual(result.sessionsProcessed, 0);
      assert.strictEqual(result.sessionsSkipped, 1);
      assert.strictEqual(result.reachedLimit, undefined);
    });
  });

  describe('getSessionStats', () => {
    it('should return zero counts for empty database', () => {
      const stats = getSessionStats(dbManager);
      assert.strictEqual(stats.totalSessions, 0);
      assert.strictEqual(stats.totalMessages, 0);
      assert.deepStrictEqual(stats.projects, []);
    });

    it('should return correct stats after indexing', () => {
      const session = createTestSession();
      indexSession(dbManager, session);

      const stats = getSessionStats(dbManager);
      assert.strictEqual(stats.totalSessions, 1);
      assert.strictEqual(stats.totalMessages, 2);
      assert.strictEqual(stats.projects.length, 1);
      assert.strictEqual(stats.projects[0].project, 'test-project');
      assert.strictEqual(stats.projects[0].sessions, 1);
      assert.strictEqual(stats.projects[0].messages, 2);
    });

    it('should group by project', () => {
      indexSession(dbManager, createTestSession({ id: 's1', project: 'project-a' }));
      indexSession(dbManager, createTestSession({ id: 's2', project: 'project-a' }));
      indexSession(dbManager, createTestSession({ id: 's3', project: 'project-b' }));

      const stats = getSessionStats(dbManager);
      assert.strictEqual(stats.totalSessions, 3);
      assert.strictEqual(stats.projects.length, 2);

      const projA = stats.projects.find(p => p.project === 'project-a');
      const projB = stats.projects.find(p => p.project === 'project-b');
      assert.ok(projA);
      assert.ok(projB);
      assert.strictEqual(projA.sessions, 2);
      assert.strictEqual(projB.sessions, 1);
    });
  });
});
