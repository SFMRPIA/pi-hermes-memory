import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

type ExtensionHook = (event: unknown, ctx: ExtensionContext) => unknown;

async function registerExtensionForTest(): Promise<Map<string, ExtensionHook[]>> {
  const { default: registerExtension } = await import('../../src/index.js');
  const handlers = new Map<string, ExtensionHook[]>();
  const pi = new Proxy({}, {
    get(_target, property) {
      if (property === 'on') {
        return (event: string, handler: ExtensionHook) => {
          const callbacks = handlers.get(event) ?? [];
          callbacks.push(handler);
          handlers.set(event, callbacks);
        };
      }
      return (..._args: unknown[]) => undefined;
    },
  }) as ExtensionAPI;
  registerExtension(pi);
  return handlers;
}

function writeSessionFile(sessionFile: string, sessionId: string): void {
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, [
    JSON.stringify({ type: 'session', id: sessionId, timestamp: '2026-05-03T00:00:00Z', cwd: '/work/included-project' }),
    JSON.stringify({
      type: 'message',
      id: `${sessionId}-message`,
      timestamp: '2026-05-03T00:01:00Z',
      message: { role: 'user', content: [{ type: 'text', text: 'session content' }] },
    }),
  ].join('\n'));
}

test('excluded session paths are not live-indexed or indexed on shutdown', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-session-lifecycle-'));
  const agentRoot = path.join(tempRoot, 'agent');
  fs.mkdirSync(agentRoot, { recursive: true });
  const sessionsDir = path.join(tempRoot, 'custom-sessions');
  const sessionFile = path.join(sessionsDir, 'excluded-project', 'session.jsonl');
  fs.writeFileSync(path.join(agentRoot, 'hermes-memory-config.json'), JSON.stringify({
    sessionIndexExclude: ['excluded-project'],
    sessionRetentionDays: 1,
  }));
  writeSessionFile(sessionFile, 'excluded-session');
  const initialIncludedSessionFile = path.join(sessionsDir, 'included-project', 'initial.jsonl');
  writeSessionFile(initialIncludedSessionFile, 'initial-session');
  const memoryDir = path.join(agentRoot, 'pi-hermes-memory');
  fs.mkdirSync(memoryDir, { recursive: true });

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  let closeExtensionForCleanup: (() => unknown) | null = null;
  let closeLockCoordinatorForCleanup: (() => void) | null = null;
  let primaryTestFailed = false;
  process.env.PI_CODING_AGENT_DIR = agentRoot;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionsDir;

  try {
    const handlers = await registerExtensionForTest();
    const ctx = { sessionManager: { getSessionFile: () => sessionFile } } as unknown as ExtensionContext;
    const sessionStartHandler = handlers.get('session_start')?.[0];
    const liveIndexHandler = handlers.get('message_end')?.at(-1);
    const shutdownHandler = handlers.get('session_shutdown')?.at(-1);
    assert.ok(sessionStartHandler);
    assert.ok(liveIndexHandler);
    assert.ok(shutdownHandler);
    closeExtensionForCleanup = () => shutdownHandler({}, ctx);

    const { DatabaseManager } = await import('../../src/store/db.js');
    const { AtomicLockCoordinator } = await import('../../src/store/atomic-lock-coordinator.js');
    const { canonicalMarkdownIdentity } = await import('../../src/store/markdown-mutation-lock.js');
    const memoryIdentity = await canonicalMarkdownIdentity(path.join(memoryDir, 'MEMORY.md'));
    const lockCoordinator = AtomicLockCoordinator.shared(path.join(agentRoot, '.pi-hermes-locks.sqlite'));
    closeLockCoordinatorForCleanup = () => {
      (lockCoordinator as unknown as { discardCachedDb: () => void }).discardCachedDb();
    };
    const initializationLease = lockCoordinator.tryAcquire(`mutation:${memoryIdentity}`, { staleMs: 300_000 });
    assert.ok(initializationLease, 'test must hold the startup memory mutation lock');
    const originalGetDb = DatabaseManager.prototype.getDb;
    const initializationWarnings: string[] = [];
    const originalWarn = console.warn;
    let databaseOpens = 0;
    DatabaseManager.prototype.getDb = function (this: InstanceType<typeof DatabaseManager>) {
      databaseOpens++;
      return originalGetDb.call(this);
    };
    console.warn = (...args: unknown[]) => initializationWarnings.push(args.map(String).join(' '));
    try {
      await sessionStartHandler({}, ctx);
    } finally {
      initializationLease.release();
      DatabaseManager.prototype.getDb = originalGetDb;
      console.warn = originalWarn;
    }
    assert.strictEqual(databaseOpens, 0, 'startup maintenance must not access SQLite before persistence initializes');
    assert.ok(!initializationWarnings.some((message) => message.includes('ephemeral review-session cleanup')));

    const staleSessionFile = path.join(sessionsDir, 'included-project', 'stale-retention.jsonl');
    writeSessionFile(staleSessionFile, 'stale-retention-session');
    const staleTime = new Date(Date.now() - 2 * 86_400_000);
    fs.utimesSync(staleSessionFile, staleTime, staleTime);
    const { indexSession, upsertSessionFileMetadata } = await import('../../src/store/session-indexer.js');
    const { parseSessionFile } = await import('../../src/store/session-parser.js');
    const retentionDbManager = new DatabaseManager(memoryDir);
    const originalSetTimeout = globalThis.setTimeout;
    const staleRowsAtSchedule: { exists: boolean; stack: string }[] = [];
    try {
      const staleSession = parseSessionFile(staleSessionFile);
      assert.ok(staleSession);
      indexSession(retentionDbManager, staleSession);
      upsertSessionFileMetadata(retentionDbManager, staleSessionFile, staleSession.id);

      globalThis.setTimeout = ((...args: Parameters<typeof originalSetTimeout>) => {
        const stack = new Error().stack ?? '';
        if (args[1] === 0 && stack.includes('scheduleSessionBackfill')) {
          staleRowsAtSchedule.push({
            exists: Boolean(retentionDbManager.getDb()
              .prepare('SELECT 1 FROM sessions WHERE id = ?').get('stale-retention-session')),
            stack,
          });
        }
        return Reflect.apply(originalSetTimeout, globalThis, args);
      }) as typeof globalThis.setTimeout;
      await sessionStartHandler({}, ctx);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      retentionDbManager.close();
    }
    assert.ok(staleRowsAtSchedule.length > 0, 'startup should schedule backfill');
    assert.ok(staleRowsAtSchedule.every(({ exists }) => !exists), `retention pruning must finish before backfill scheduling: ${JSON.stringify(staleRowsAtSchedule)}`);
    assert.ok(fs.existsSync(staleSessionFile), 'retention pruning must leave source JSONL files untouched');
    await new Promise((resolve) => originalSetTimeout(resolve, 100));

    const inspectionDbManager = new DatabaseManager(memoryDir);
    try {
      const db = inspectionDbManager.getDb();
      const hasSessionFile = (filePath: string): boolean => Boolean(db.prepare(
        'SELECT 1 FROM session_files WHERE path = ?',
      ).get(filePath));
      assert.ok(hasSessionFile(initialIncludedSessionFile), 'backfill should run after persistence initializes');

      const retentionFailureFile = path.join(sessionsDir, 'included-project', 'retention-failure.jsonl');
      const retentionBackfillFile = path.join(sessionsDir, 'included-project', 'retention-backfill.jsonl');
      writeSessionFile(retentionFailureFile, 'retention-failure-session');
      writeSessionFile(retentionBackfillFile, 'retention-backfill-session');
      const retentionFailureTime = new Date(Date.now() - 2 * 86_400_000);
      fs.utimesSync(retentionFailureFile, retentionFailureTime, retentionFailureTime);
      const retentionFailureSession = parseSessionFile(retentionFailureFile);
      assert.ok(retentionFailureSession);
      indexSession(inspectionDbManager, retentionFailureSession);
      upsertSessionFileMetadata(inspectionDbManager, retentionFailureFile, retentionFailureSession.id);
      db.exec(`
        CREATE TRIGGER fail_session_retention_delete
        BEFORE DELETE ON sessions
        WHEN OLD.id = 'retention-failure-session'
        BEGIN
          SELECT RAISE(ABORT, 'intentional retention failure');
        END;
      `);
      const retentionWarnings: string[] = [];
      console.warn = (...args: unknown[]) => retentionWarnings.push(args.map(String).join(' '));
      try {
        await sessionStartHandler({}, ctx);
      } finally {
        console.warn = originalWarn;
      }
      await new Promise((resolve) => originalSetTimeout(resolve, 100));
      assert.ok(retentionWarnings.some((message) => message.includes('session retention cleanup')));
      assert.ok(db.prepare('SELECT 1 FROM sessions WHERE id = ?').get('retention-failure-session'));
      assert.ok(hasSessionFile(retentionBackfillFile), 'backfill must continue after retention cleanup failure');
      db.exec('DROP TRIGGER fail_session_retention_delete');

      const insertEphemeralSession = (sessionId: string): void => {
        db.prepare('INSERT INTO sessions (id, project, cwd, started_at) VALUES (?, ?, ?, ?)')
          .run(sessionId, 'test-project', '/work/test-project', '2026-05-03T00:00:00Z');
        const promptPath = path.join(os.tmpdir(), `pi-hermes-prompt-${sessionId}`, 'prompt.md');
        db.prepare('INSERT INTO messages (id, session_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)')
          .run(`${sessionId}-message`, sessionId, 'user', `<file name="${promptPath}">review prompt</file>`, '2026-05-03T00:01:00Z');
      };

      const cleanupSessionFile = path.join(sessionsDir, 'included-project', 'cleanup.jsonl');
      writeSessionFile(cleanupSessionFile, 'cleanup-session');
      insertEphemeralSession('ephemeral-cleanup-session');
      await sessionStartHandler({}, ctx);
      await new Promise((resolve) => originalSetTimeout(resolve, 100));
      assert.strictEqual(db.prepare('SELECT 1 FROM sessions WHERE id = ?').get('ephemeral-cleanup-session'), undefined);
      assert.ok(hasSessionFile(cleanupSessionFile), 'startup cleanup must not prevent backfill scheduling');

      const failureSessionFile = path.join(sessionsDir, 'included-project', 'cleanup-failure.jsonl');
      writeSessionFile(failureSessionFile, 'cleanup-failure-session');
      insertEphemeralSession('ephemeral-cleanup-failure-session');
      db.exec(`
        CREATE TRIGGER fail_ephemeral_review_message_delete
        BEFORE DELETE ON messages
        WHEN OLD.session_id = 'ephemeral-cleanup-failure-session'
        BEGIN
          SELECT RAISE(ABORT, 'intentional cleanup failure');
        END;
      `);
      const cleanupWarnings: string[] = [];
      console.warn = (...args: unknown[]) => cleanupWarnings.push(args.map(String).join(' '));
      try {
        await sessionStartHandler({}, ctx);
      } finally {
        console.warn = originalWarn;
      }
      await new Promise((resolve) => originalSetTimeout(resolve, 100));
      assert.ok(cleanupWarnings.some((message) => message.includes('ephemeral review-session cleanup')));
      assert.ok(db.prepare('SELECT 1 FROM sessions WHERE id = ?').get('ephemeral-cleanup-failure-session'));
      assert.ok(hasSessionFile(failureSessionFile), 'backfill must still run after cleanup failure');
    } finally {
      inspectionDbManager.close();
    }

    const originalSetTimeoutForLiveIndex = globalThis.setTimeout;
    let liveIndexTimers = 0;
    globalThis.setTimeout = ((...args: Parameters<typeof originalSetTimeoutForLiveIndex>) => {
      if (args[1] === 50) liveIndexTimers++;
      return originalSetTimeoutForLiveIndex(...args);
    }) as typeof globalThis.setTimeout;
    try {
      for (const sessionFile of [undefined, '']) {
        const noFileCtx = { sessionManager: { getSessionFile: () => sessionFile } } as unknown as ExtensionContext;
        await liveIndexHandler({}, noFileCtx);
      }
      await liveIndexHandler({}, ctx);
    } finally {
      globalThis.setTimeout = originalSetTimeoutForLiveIndex;
    }
    await new Promise((resolve) => originalSetTimeout(resolve, 100));
    await shutdownHandler({}, ctx);
    closeExtensionForCleanup = null;

    const dbManager = new DatabaseManager(path.join(agentRoot, 'pi-hermes-memory'));
    try {
      const row = dbManager.getDb()
        .prepare('SELECT path FROM session_files WHERE path = ?')
        .get(sessionFile);
      assert.strictEqual(liveIndexTimers, 0, 'excluded message_end must not schedule live indexing');
      assert.strictEqual(row, undefined, 'excluded shutdown file must not be indexed');
    } finally {
      dbManager.close();
    }
  } catch (error) {
    primaryTestFailed = true;
    throw error;
  } finally {
    if (closeExtensionForCleanup) {
      try {
        await closeExtensionForCleanup();
      } catch {
        // Preserve the original assertion failure during fixture cleanup.
      }
    }
    closeLockCoordinatorForCleanup?.();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir;
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch (cleanupError) {
      if (!primaryTestFailed) throw cleanupError;
    }
  }
});

