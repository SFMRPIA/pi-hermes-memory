import { after, beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';

const testAgentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'index-sessions-agent-'));
const previousAgentRoot = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = testAgentRoot;
const { registerIndexSessionsCommand } = await import('../../src/handlers/index-sessions.js');
if (previousAgentRoot === undefined) delete process.env.PI_CODING_AGENT_DIR;
else process.env.PI_CODING_AGENT_DIR = previousAgentRoot;

const sessionsDir = path.join(testAgentRoot, 'sessions');
const memoryDir = path.join(testAgentRoot, 'pi-hermes-memory');

after(() => {
  fs.rmSync(testAgentRoot, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(sessionsDir, { recursive: true, force: true });
  fs.rmSync(memoryDir, { recursive: true, force: true });
});

function writeSession(filePath: string, id: string, cwd: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({
    type: 'session', id, timestamp: '2026-05-03T00:00:00Z', cwd,
  }));
}

it('uses filtered shared discovery for command progress and reports non-session artifacts', async () => {
  writeSession(path.join(sessionsDir, 'project-a', 'included.jsonl'), 'included', '/work/included');
  writeSession(path.join(sessionsDir, 'temp-project', 'excluded.jsonl'), 'excluded', '/work/excluded');
  writeSession(path.join(sessionsDir, 'root.jsonl'), 'root', '/work/root');
  fs.writeFileSync(path.join(sessionsDir, 'project-a', 'helper.jsonl'), `${JSON.stringify({ type: 'message', id: 'helper' })}\n`);

  let registered: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> } | undefined;
  const pi = {
    registerCommand: (_name: string, command: unknown) => {
      registered = command as typeof registered;
    },
  } as unknown as ExtensionAPI;
  registerIndexSessionsCommand(pi, { sessionsDir, excludeDirs: ['temp-*'] });
  assert.ok(registered);

  const notifications: { message: string; level?: string }[] = [];
  const context = {
    ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
  } as unknown as ExtensionCommandContext;
  await registered.handler('', context);

  assert.match(notifications[1].message, /Found 2 session files across 1 projects/);
  assert.match(notifications.at(-1)!.message, /Sessions processed: 2/);
  assert.match(notifications.at(-1)!.message, /Non-session files skipped: 1/);
  assert.doesNotMatch(notifications.at(-1)!.message, /excluded/);
});
