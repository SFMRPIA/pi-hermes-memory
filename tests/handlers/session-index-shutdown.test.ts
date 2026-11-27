import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

type ExtensionHook = (event: unknown, ctx: ExtensionContext) => unknown;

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

test('shutdown closes a queued live callback and still indexes the final file', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-session-shutdown-'));
  const agentRoot = path.join(tempRoot, 'agent');
  const sessionsDir = path.join(tempRoot, 'custom-sessions');
  const sessionFile = path.join(sessionsDir, 'included-project', 'session.jsonl');
  fs.mkdirSync(agentRoot, { recursive: true });
  writeSessionFile(sessionFile, 'final-session');

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_DIR = agentRoot;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionsDir;

  try {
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

    const ctx = {
      sessionManager: {
        getSessionFile: () => sessionFile,
        getHeader: () => ({ id: 'live-fallback', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/included-project' }),
        getEntries: () => [],
      },
    } as unknown as ExtensionContext;
    const liveIndexHandler = handlers.get('message_end')?.at(-1);
    const shutdownHandler = handlers.get('session_shutdown')?.at(-1);
    assert.ok(liveIndexHandler);
    assert.ok(shutdownHandler);

    const originalSetTimeout = globalThis.setTimeout;
    let liveIndexCallback: (() => void) | undefined;
    globalThis.setTimeout = ((...args: Parameters<typeof originalSetTimeout>) => {
      if (args[1] === 50) {
        liveIndexCallback = args[0] as unknown as () => void;
        return 0 as unknown as ReturnType<typeof originalSetTimeout>;
      }
      return originalSetTimeout(...args);
    }) as typeof globalThis.setTimeout;
    try {
      await liveIndexHandler({}, ctx);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
    assert.ok(liveIndexCallback);

    const shutdownPromise = Promise.resolve(shutdownHandler({}, ctx));
    fs.unlinkSync(sessionFile);
    liveIndexCallback();
    await shutdownPromise;

    const missingSessionsDir = path.join(tempRoot, 'missing-sessions');
    const missingSessionFile = path.join(missingSessionsDir, 'included-project', 'missing.jsonl');
    process.env.PI_CODING_AGENT_SESSION_DIR = missingSessionsDir;
    registerExtension(pi);
    const missingShutdownHandler = handlers.get('session_shutdown')?.at(-1);
    assert.ok(missingShutdownHandler);
    await missingShutdownHandler({}, {
      sessionManager: { getSessionFile: () => missingSessionFile },
    } as unknown as ExtensionContext);

    const { DatabaseManager } = await import('../../src/store/db.js');
    const dbManager = new DatabaseManager(path.join(agentRoot, 'pi-hermes-memory'));
    try {
      const rows = dbManager.getDb().prepare('SELECT id FROM sessions ORDER BY id').all();
      assert.deepStrictEqual(rows, [{ id: 'final-session' }]);
      assert.deepStrictEqual(
        dbManager.getDb().prepare('SELECT path FROM session_files WHERE path = ?').all(sessionFile),
        [{ path: sessionFile }],
      );
      assert.strictEqual(
        dbManager.getDb().prepare('SELECT path FROM session_files WHERE path = ?').get(missingSessionFile),
        undefined,
      );
    } finally {
      dbManager.close();
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
