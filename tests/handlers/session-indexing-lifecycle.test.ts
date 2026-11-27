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
  }));
  writeSessionFile(sessionFile, 'excluded-session');

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_DIR = agentRoot;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionsDir;

  try {
    const handlers = await registerExtensionForTest();
    const ctx = { sessionManager: { getSessionFile: () => sessionFile } } as unknown as ExtensionContext;
    const liveIndexHandler = handlers.get('message_end')?.at(-1);
    const shutdownHandler = handlers.get('session_shutdown')?.at(-1);
    assert.ok(liveIndexHandler);
    assert.ok(shutdownHandler);

    const originalSetTimeout = globalThis.setTimeout;
    let liveIndexTimers = 0;
    globalThis.setTimeout = ((...args: Parameters<typeof originalSetTimeout>) => {
      if (args[1] === 50) liveIndexTimers++;
      return originalSetTimeout(...args);
    }) as typeof globalThis.setTimeout;
    try {
      await liveIndexHandler({}, ctx);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
    await new Promise((resolve) => originalSetTimeout(resolve, 100));
    await shutdownHandler({}, ctx);

    const { DatabaseManager } = await import('../../src/store/db.js');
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
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

