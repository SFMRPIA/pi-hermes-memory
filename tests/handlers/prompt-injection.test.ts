import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Hook = (event: unknown, ctx: ExtensionContext) => unknown;

function captureExtensionApi(): {
  pi: ExtensionAPI;
  handlers: Map<string, Hook[]>;
} {
  const handlers = new Map<string, Hook[]>();
  const pi = new Proxy({}, {
    get(_target, property) {
      if (property === "on") {
        return (event: string, handler: Hook) => {
          const callbacks = handlers.get(event) ?? [];
          callbacks.push(handler);
          handlers.set(event, callbacks);
        };
      }
      return (..._args: unknown[]) => undefined;
    },
  }) as ExtensionAPI;
  return { pi, handlers };
}

test("before_agent_start preserves structured options and legacy compatibility", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-prompt-injection-"));
  const agentRoot = path.join(tempRoot, "agent");
  const configPath = path.join(agentRoot, "hermes-memory-config.json");
  const standingFile = path.join(tempRoot, "STANDING.md");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_DIR = agentRoot;
  process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tempRoot, "sessions");
  fs.mkdirSync(agentRoot, { recursive: true });

  const context = {
    cwd: undefined,
    sessionManager: { getSessionFile: () => undefined, getHeader: () => null, getEntries: () => [] },
    ui: { notify: () => undefined },
    hasUI: false,
  } as unknown as ExtensionContext;
  let closeDatabase: (() => Promise<unknown>) | undefined;

  try {
    const { default: registerExtension } = await import("../../src/index.js");
    const registerPromptHandler = (memoryPolicyStyle: "custom" | "none") => {
      fs.writeFileSync(configPath, JSON.stringify({
        memoryMode: "policy-only",
        memoryPolicyStyle,
        memoryPolicyCustomText: "<context>",
        memoryDir: tempRoot,
        projectsMemoryDir: "test-projects",
        skillsEnabled: false,
        vaultDailyNotes: false,
      }));
      const api = captureExtensionApi();
      registerExtension(api.pi);
      const handler = api.handlers.get("before_agent_start")?.at(-1);
      assert.ok(handler);
      return { handler, handlers: api.handlers };
    };

    const custom = registerPromptHandler("custom");
    const sections: unknown[] = [];
    const structuredOptions = { sections, appendSystemPrompt: "prior", forceSystemPrompt: true };
    const structuredResult = await custom.handler(
      { systemPrompt: "base", systemPromptOptions: structuredOptions },
      context,
    );
    assert.equal(structuredResult, undefined);
    assert.equal(structuredOptions.appendSystemPrompt, "prior\n\n<context>");
    assert.strictEqual(structuredOptions.sections, sections);
    assert.equal(structuredOptions.forceSystemPrompt, true);

    const withoutPrior = { sections: [], appendSystemPrompt: "", forceSystemPrompt: false };
    await custom.handler({ systemPrompt: "base", systemPromptOptions: withoutPrior }, context);
    assert.equal(withoutPrior.appendSystemPrompt, "<context>");
    assert.equal(withoutPrior.forceSystemPrompt, false);

    const legacyOptions = { appendSystemPrompt: "legacy prior", forceSystemPrompt: false };
    const legacyEvent = { systemPrompt: "base", systemPromptOptions: legacyOptions };
    const expectedLegacyResult = { systemPrompt: "base\n\n<context>" };
    assert.deepStrictEqual(await custom.handler(legacyEvent, context), expectedLegacyResult);
    assert.deepStrictEqual(legacyOptions, { appendSystemPrompt: "legacy prior", forceSystemPrompt: false });
    assert.deepStrictEqual(await custom.handler(legacyEvent, context), expectedLegacyResult);
    assert.deepStrictEqual(legacyOptions, { appendSystemPrompt: "legacy prior", forceSystemPrompt: false });
    assert.deepStrictEqual(
      await custom.handler({ systemPrompt: "base", systemPromptOptions: null }, context),
      expectedLegacyResult,
    );
    assert.deepStrictEqual(await custom.handler({ systemPrompt: "base" }, context), expectedLegacyResult);

    const empty = registerPromptHandler("none");
    const emptyStructuredOptions = { sections: [], appendSystemPrompt: "prior", forceSystemPrompt: true };
    assert.equal(
      await empty.handler({ systemPrompt: "base", systemPromptOptions: emptyStructuredOptions }, context),
      undefined,
    );
    assert.deepStrictEqual(emptyStructuredOptions, { sections: [], appendSystemPrompt: "prior", forceSystemPrompt: true });
    const emptyLegacyOptions = { appendSystemPrompt: "legacy prior", forceSystemPrompt: false };
    assert.equal(
      await empty.handler({ systemPrompt: "base", systemPromptOptions: emptyLegacyOptions }, context),
      undefined,
    );
    assert.deepStrictEqual(emptyLegacyOptions, { appendSystemPrompt: "legacy prior", forceSystemPrompt: false });
    assert.equal(await empty.handler({ systemPrompt: "base" }, context), undefined);

    fs.writeFileSync(standingFile, "# Standing Instructions\n\nKeep this standing rule.\n");
    const standing = registerPromptHandler("none");
    const sessionStart = standing.handlers.get("session_start")?.[0];
    const shutdown = standing.handlers.get("session_shutdown")?.at(-1);
    assert.ok(sessionStart);
    assert.ok(shutdown);
    closeDatabase = () => Promise.resolve(shutdown({}, context));
    await sessionStart({}, context);
    const standingOptions = { sections: [], appendSystemPrompt: "prior", forceSystemPrompt: false };
    assert.equal(
      await standing.handler({ systemPrompt: "base", systemPromptOptions: standingOptions }, context),
      undefined,
    );
    assert.match(standingOptions.appendSystemPrompt, /prior\n\n<standing-instructions>/);
    assert.match(standingOptions.appendSystemPrompt, /Keep this standing rule\./);
    await closeDatabase();
    closeDatabase = undefined;
  } finally {
    if (closeDatabase) {
      try { await closeDatabase(); } catch { /* best-effort fixture cleanup */ }
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
