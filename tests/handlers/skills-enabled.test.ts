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
  tools: string[];
  commands: string[];
} {
  const handlers = new Map<string, Hook[]>();
  const tools: string[] = [];
  const commands: string[] = [];
  const pi = new Proxy({}, {
    get(_target, property) {
      if (property === "on") {
        return (event: string, handler: Hook) => {
          const callbacks = handlers.get(event) ?? [];
          callbacks.push(handler);
          handlers.set(event, callbacks);
        };
      }
      if (property === "registerTool") return (tool: { name: string }) => tools.push(tool.name);
      if (property === "registerCommand") return (name: string) => commands.push(name);
      return (..._args: unknown[]) => undefined;
    },
  }) as ExtensionAPI;
  return { pi, handlers, tools, commands };
}

test("skillsEnabled gates automatic skill integration but keeps the explicit command", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-skills-enabled-"));
  const agentRoot = path.join(tempRoot, "agent");
  const configPath = path.join(agentRoot, "hermes-memory-config.json");
  const legacySkillsDir = path.join(agentRoot, "memory", "skills");
  const legacySkill = path.join(legacySkillsDir, "legacy.md");
  const legacyContent = "legacy skill must remain untouched\n";
  const globalSkillsDir = path.join(tempRoot, "skills");
  const projectSkillsDir = path.join(agentRoot, "test-projects", path.basename(process.cwd()), "skills");
  const migrationSentinel = path.join(tempRoot, ".skills-migrated-to-extension-storage");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  fs.mkdirSync(legacySkillsDir, { recursive: true });
  fs.writeFileSync(legacySkill, legacyContent);
  fs.mkdirSync(agentRoot, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentRoot;
  process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tempRoot, "sessions");

  const context = {
    cwd: undefined,
    sessionManager: { getSessionFile: () => undefined, getHeader: () => null, getEntries: () => [] },
    ui: { notify: () => undefined },
    hasUI: false,
  } as unknown as ExtensionContext;
  let closeDatabase: (() => Promise<unknown>) | undefined;

  try {
    fs.writeFileSync(configPath, JSON.stringify({
      skillsEnabled: false,
      memoryDir: tempRoot,
      projectsMemoryDir: "test-projects",
      vaultDailyNotes: false,
    }));
    const { default: registerExtension } = await import("../../src/index.js");

    const disabled = captureExtensionApi();
    registerExtension(disabled.pi);
    const shutdown = disabled.handlers.get("session_shutdown")?.at(-1);
    assert.ok(shutdown);
    closeDatabase = () => Promise.resolve(shutdown({}, context));

    assert.ok(!disabled.tools.includes("skill_manage"));
    assert.ok(!disabled.handlers.has("resources_discover"));
    assert.ok(disabled.commands.includes("memory-skills"));

    const sessionStart = disabled.handlers.get("session_start")?.[0];
    assert.ok(sessionStart);
    await sessionStart({}, context);
    assert.ok(!fs.existsSync(globalSkillsDir));
    assert.ok(!fs.existsSync(projectSkillsDir));
    assert.ok(!fs.existsSync(migrationSentinel));
    assert.equal(fs.readFileSync(legacySkill, "utf-8"), legacyContent);
    await closeDatabase();
    closeDatabase = undefined;

    fs.writeFileSync(configPath, JSON.stringify({ skillsEnabled: true, memoryDir: tempRoot }));
    const enabled = captureExtensionApi();
    registerExtension(enabled.pi);
    assert.ok(enabled.tools.includes("skill_manage"));
    assert.ok(enabled.handlers.has("resources_discover"));
    assert.ok(enabled.commands.includes("memory-skills"));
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
