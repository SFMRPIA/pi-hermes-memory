/**
 * Pi Hermes Memory Extension
 *
 * Brings Hermes-style persistent memory and a learning loop to any Pi user.
 * After `pi install`, users get:
 *
 * 1. Persistent Memory — MEMORY.md + USER.md that survive across sessions
 * 2. Background Learning Loop — auto-saves notable facts every N turns
 * 3. Session-End Flush — saves memories before compaction/shutdown
 * 4. Auto-Consolidation — merges memory when full instead of erroring
 * 5. Correction Detection — immediate save on user corrections
 * 6. Procedural Skills — SKILL.md files for reusable procedures
 * 7. Tool-Call-Aware Nudge — review triggers on tool call count too
 * 8. /memory-insights — shows what's stored
 * 9. /memory-skills — lists procedural skills
 * 10. /memory-consolidate — manual consolidation trigger
 * 11. /memory-interview — onboarding interview to pre-fill user profile
 * 12. /memory-switch-project — list project memories
 * 13. Context Fencing — <memory-context> tags prevent injection through stored memory
 * 14. Memory Aging — entry timestamps guide consolidation
 *
 * See docs/ROADMAP.md for full roadmap and Hermes competitive analysis.
 */

import * as path from "node:path";
import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MemoryStore } from "./store/memory-store.js";
import { SkillStore } from "./store/skill-store.js";
import { DatabaseManager } from "./store/db.js";
import { indexSession, pruneEphemeralReviewSessions, pruneOldSessions, retentionCutoffMs, upsertSessionFileMetadata } from "./store/session-indexer.js";
import { scheduleSessionBackfill, waitForSessionBackfill, SESSION_BACKFILL_SHUTDOWN_TIMEOUT_MS } from "./handlers/session-backfill.js";
import {
  closeLiveSessionIndex,
  scheduleLiveSessionIndex,
  waitForLiveSessionIndex,
  SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS,
  type SessionLiveIndexState,
} from "./handlers/session-live-index.js";
import { isExcludedSessionPath, parseSessionFile } from "./store/session-parser.js";
import { registerMemoryTool } from "./tools/memory-tool.js";
import { registerSkillTool } from "./tools/skill-tool.js";
import { registerSessionSearchTool } from "./tools/session-search-tool.js";
import { registerMemorySearchTool } from "./tools/memory-search-tool.js";
import { registerVaultLogTool } from "./tools/vault-log.js";
import { registerVaultSearchTool } from "./tools/vault-search.js";
import { setupVaultPromotion } from "./handlers/vault-promotion.js";
import { runVaultAging } from "./handlers/vault-aging.js";
import { ensureDailyNote, vaultConfigured, todayStr } from "./handlers/vault-notes.js";
import { setupBackgroundReview } from "./handlers/background-review.js";
import { setupSessionFlush } from "./handlers/session-flush.js";
import { registerInsightsCommand } from "./handlers/insights.js";
import { triggerConsolidation, registerConsolidateCommand, consolidationStatusText, isConsolidationSkipError, shortConsolidationFailureReason } from "./handlers/auto-consolidate.js";
import { appendConsolidationLog } from "./handlers/consolidation-log.js";
import { setupCorrectionDetector } from "./handlers/correction-detector.js";
import { registerSkillsCommand } from "./handlers/skills-command.js";
import { registerInterviewCommand } from "./handlers/interview.js";
import { registerSwitchProjectCommand } from "./handlers/switch-project.js";
import { registerIndexSessionsCommand } from "./handlers/index-sessions.js";
import { registerLearnMemoryCommand } from "./handlers/learn-memory.js";
import { migrateThenSyncMarkdownMemories, registerSyncMarkdownMemoriesCommand } from "./handlers/sync-markdown-memories.js";
import { registerPreviewContextCommand } from "./handlers/preview-context.js";
import { registerStandingPinCommand } from "./handlers/standing-pin.js";
import { registerMemoryCleanupCommand } from "./handlers/memory-cleanup-command.js";
import type { CleanupRunnerDeps } from "./handlers/memory-cleanup.js";
import { createLunaAnalyzer } from "./handlers/memory-cleanup-eval.js";
import { createMaintenanceSync } from "./handlers/maintenance-sync.js";
import { StandingInstructions } from "./store/standing-instructions.js";
import { STANDING_FILE, MEMORY_FILE, USER_FILE } from "./constants.js";
import { loadConfig } from "./config.js";
import { detectProject, detectProjectSkills } from "./project.js";
import { buildPromptContext } from "./prompt-context.js";
import { migrateLegacyProjectMemoryDirs } from "./project-memory-migration.js";
import { AGENT_ROOT } from "./paths.js";
import { isDatabaseMigrationPending } from "./extension-root-migration.js";

export function resolveProjectSkillDiscovery(
  skillStore: SkillStore,
  projectsMemoryDir: string | undefined,
  cwd?: string,
): { skillPaths: string[] } {
  const detected = detectProjectSkills(projectsMemoryDir, cwd);
  skillStore.setProjectContext(detected.name, detected.skillsDir);

  // Pi auto-discovers its own `~/.pi/agent/skills/`, but this extension keeps
  // its generated skills in a directory of its own so users can audit, wipe, or
  // ignore them without touching skills they installed themselves (#126). Both
  // of ours must therefore be contributed here.
  const skillPaths = [skillStore.getGlobalSkillsDir()];
  if (detected.skillsDir) skillPaths.push(detected.skillsDir);
  return { skillPaths };
}

export function registerProjectSkillDiscoveryHandler(
  pi: Pick<ExtensionAPI, "on">,
  skillStore: SkillStore,
  projectsMemoryDir: string | undefined,
): void {
  pi.on("resources_discover", async (event, _ctx) => {
    return resolveProjectSkillDiscovery(skillStore, projectsMemoryDir, (event as { cwd?: string }).cwd);
  });
}

export default function (pi: ExtensionAPI) {
  const config = loadConfig();

  const agentRoot = AGENT_ROOT;
  const legacyGlobalDir = path.join(agentRoot, "memory");
  const defaultGlobalDir = path.join(agentRoot, "pi-hermes-memory");

  const configuredMemoryDir = config.memoryDir?.trim();
  const pointsToLegacyMemoryDir = configuredMemoryDir
    ? path.resolve(configuredMemoryDir) === path.resolve(legacyGlobalDir)
    : false;

  const globalDir = !configuredMemoryDir || pointsToLegacyMemoryDir
    ? defaultGlobalDir
    : configuredMemoryDir;

  const shouldMigrateExtensionRoot = !configuredMemoryDir || pointsToLegacyMemoryDir;
  let persistenceInitialized = false;

  const store = new MemoryStore({ ...config, memoryDir: globalDir });
  const project = detectProject(config.projectsMemoryDir);
  const projectName = project.name ?? "";
  const skillStore = new SkillStore({
    globalSkillsDir: path.join(globalDir, "skills"),
    piGlobalSkillsDir: path.join(agentRoot, "skills"),
    projectSkillsDir: project.memoryDir ? path.join(project.memoryDir, "skills") : null,
    projectName: project.name,
    legacySkillsDir: path.join(legacyGlobalDir, "skills"),
    migrationSentinelPath: path.join(globalDir, ".skills-migrated-to-extension-storage"),
  });
  const dbManager = new DatabaseManager(globalDir);
  dbManager.setQuickCheckOnOpen(config.quickCheckOnOpen ?? true);
  let databaseMigrationPending = shouldMigrateExtensionRoot
    && isDatabaseMigrationPending(legacyGlobalDir, globalDir);
  if (databaseMigrationPending) {
    dbManager.setOpenGuard(() => {
      if (databaseMigrationPending) {
        throw new Error("Legacy sessions.db migration is pending");
      }
    });
  }
  const sessionsDir = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(agentRoot, "sessions");
  const liveSessionIndexState: SessionLiveIndexState = { inProgress: false, promise: null };

  const refreshSkillProjectContext = (cwd?: string) => {
    if (config.skillsEnabled === false) {
      const detected = detectProjectSkills(config.projectsMemoryDir, cwd);
      skillStore.setProjectContext(detected.name, detected.skillsDir);
      return;
    }
    const resource = resolveProjectSkillDiscovery(skillStore, config.projectsMemoryDir, cwd);
    return {
      name: skillStore.getProjectName(),
      skillsDir: skillStore.getProjectSkillsDir(),
      resource,
    };
  };

  // Keep project memory available for users upgrading from the old
  // ~/.pi/agent/<project>/ layout. This is non-destructive: legacy folders
  // remain in place while entries are copied/merged into projects-memory/.
  migrateLegacyProjectMemoryDirs(agentRoot, config.projectsMemoryDir);
  // Detect project from cwd using shared helper
  // Project-scoped store: ~/.pi/agent/<projectsMemoryDir>/<project_name>/
  const projectConfig = project.memoryDir
    ? { ...config, memoryCharLimit: config.projectCharLimit, memoryDir: project.memoryDir }
    : { ...config, memoryDir: undefined };
  const projectStore = project.memoryDir ? new MemoryStore(projectConfig) : null;
  // Never written by review, consolidation or the correction detector — see
  // store/standing-instructions.ts for why provenance has to be structural.
  const standingStore = config.standingInstructionsEnabled !== false
    ? new StandingInstructions(path.join(globalDir, STANDING_FILE))
    : null;

  // ── 1. Load memory from disk on session start ──
  pi.on("session_start", async (_event, ctx) => {
    if (!persistenceInitialized) {
      try {
        // Startup reconciles the global files plus the current project only:
        // a full sweep over every projects-memory folder serialized
        // concurrent startups on the shared mutation-lock database.
        // /memory-sync-markdown remains the repair path for other scopes.
        const startupProject = ctx?.cwd
          ? detectProject(config.projectsMemoryDir, ctx.cwd).name
          : null;
        await migrateThenSyncMarkdownMemories(
          dbManager,
          shouldMigrateExtensionRoot ? legacyGlobalDir : null,
          globalDir,
          config.projectsMemoryDir,
          agentRoot,
          {
            onlyProjects: startupProject ? [startupProject] : [],
            onMigrationSucceeded: () => {
              databaseMigrationPending = false;
              dbManager.setOpenGuard(null);
            },
          },
        );
        persistenceInitialized = true;
      } catch {
        // Best-effort only: migration or SQLite backfill must not block startup.
      }
    }

    refreshSkillProjectContext(ctx.cwd);
    if (config.skillsEnabled !== false) {
      await skillStore.migrateLegacySkills();
      await skillStore.ensureDiscoveredRoots();
    }
    await store.loadFromDisk();
    if (projectStore) await projectStore.loadFromDisk();
    if (standingStore) await standingStore.load();

    if (persistenceInitialized) {
      const cutoffMs = retentionCutoffMs(config.sessionRetentionDays);
      try {
        pruneEphemeralReviewSessions(dbManager);
      } catch (error) {
        console.warn(`⚠️ ephemeral review-session cleanup failed; continuing backfill: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        pruneOldSessions(dbManager, cutoffMs);
      } catch (error) {
        console.warn(`⚠️ session retention cleanup failed; continuing backfill: ${error instanceof Error ? error.message : String(error)}`);
      }
      scheduleSessionBackfill(dbManager, sessionsDir, {
        sessionIndexExclude: config.sessionIndexExclude ?? [],
        retentionCutoffMs: cutoffMs,
        notify: (message, level) => {
          const ui = (ctx as { ui?: { notify?: (message: string, level?: string) => void } }).ui;
          if (ui?.notify) {
            ui.notify(message, level);
          } else if (level === "error" || level === "warning") {
            console.warn(message);
          } else {
            console.info(message);
          }
        },
      });
    }
  });

  if (config.skillsEnabled !== false) {
    registerProjectSkillDiscoveryHandler(pi, skillStore, config.projectsMemoryDir);
  }

  // ── 2. Inject memory policy by default; legacy mode keeps full frozen memory blocks ──
  pi.on("before_agent_start", async (event, _ctx) => {
    const promptContext = await buildPromptContext(config, store, projectStore, projectName, standingStore);
    if (!promptContext) return;

    // SAFETY: older Pi event typings omit this host-normalized field, so keep it unknown until runtime guards below.
    const options = (event as unknown as { systemPromptOptions?: unknown }).systemPromptOptions;
    if (options !== null && typeof options === "object" && "sections" in options) {
      const structuredOptions = options as { appendSystemPrompt?: unknown };
      const existing = structuredOptions.appendSystemPrompt;
      structuredOptions.appendSystemPrompt = typeof existing === "string" && existing.length > 0
        ? `${existing}\n\n${promptContext}`
        : promptContext;
      return;
    }

    return {
      systemPrompt: event.systemPrompt + "\n\n" + promptContext,
    };
  });

  // ── 3. Register the memory tool (with project store + SQLite sync) ──
  registerMemoryTool(pi, store, projectStore, dbManager, projectName);

  // ── 3b. Vault (Obsidian-style long-term memory) ──
  registerVaultLogTool(pi, config);
  registerVaultSearchTool(pi, config);
  setupVaultPromotion(pi, store, projectStore, config);
  pi.on("session_start", async () => {
    // Ensure today's daily note exists — never block session start.
    if (config.vaultDailyNotes !== false && vaultConfigured(config.vaultPath)) {
      try {
        await ensureDailyNote(config.vaultPath);
      } catch {
        /* ignore */
      }
    }
    // Vault aging — once per day, non-destructive, never blocks session start.
    if (vaultConfigured(config.vaultPath)) {
      try {
        const markerPath = path.join(config.vaultPath, "System", ".aging-last-run");
        const lastRun = await fs.promises.readFile(markerPath, "utf-8").catch(() => "");
        if (lastRun !== todayStr()) {
          await runVaultAging(config.vaultPath, config.vaultRetentionDays);
          await fs.promises.writeFile(markerPath, todayStr(), "utf-8");
        }
      } catch {
        /* ignore */
      }
    }
  });

  // ── 4. Register the skill tool ──
  if (config.skillsEnabled !== false) registerSkillTool(pi, skillStore);

  // ── 5. Setup background learning loop (with tool-call-aware nudge) ──
  setupBackgroundReview(pi, store, projectStore, config, {
    dbManager,
    projectName: projectName || null,
  });

  // ── 6. Setup session-end flush ──
  setupSessionFlush(pi, store, projectStore, config, dbManager, projectName);

  // ── 7. Setup auto-consolidation (inject consolidator into stores) ──
  // A failed auto-consolidation is otherwise invisible outside the tool result,
  // so log the reason for whoever is watching the session (#135).
  //
  // Auto runs are serialized (one at a time, any target): concurrent child
  // processes contend for the model API and one can stall for the full timeout
  // with zero output (observed: 3 parallel runs, 1 hung 600s). Manual
  // /memory-consolidate and tests call triggerConsolidation directly and keep
  // their per-target lock semantics.
  let autoConsolidationTail: Promise<unknown> = Promise.resolve();

  // ── Auto-run TUI feedback — footer status line while a run is in flight,
  // one warning toast on real failure. Pure UI: zero LLM cost. pi itself has
  // no `.ui` (only ExtensionContext does), so the freshest context is captured
  // via agent_start; every UI call is best-effort try/catch for stale ctx,
  // mirroring the manual command's notify pattern. Contention skips are not
  // failures and never toast.
  const uiFeedbackOn = config.consolidationUiFeedback !== false;
  type ConsolidationUi = ExtensionContext["ui"];
  let consolidationUi: ConsolidationUi | null = null;
  const showConsolidationStatus = (feedbackToolTarget: "memory" | "user" | "failure" | "project"): void => {
    try {
      if (!uiFeedbackOn) return;
      consolidationUi?.setStatus("hermes-consolidation", consolidationStatusText(feedbackToolTarget));
    } catch { /* stale ctx — best effort */ }
  };
  const clearConsolidationStatus = (): void => {
    try { consolidationUi?.setStatus("hermes-consolidation", undefined); } catch { /* ignore */ }
  };
  pi.on("agent_start", (_event, ctx) => {
    if (uiFeedbackOn && ctx.hasUI) consolidationUi = ctx.ui;
  });

  const runAutoConsolidation = async (
    target: "memory" | "user" | "failure",
    targetStore: MemoryStore,
    toolTarget: "memory" | "user" | "failure" | "project",
    signal?: AbortSignal,
  ) => {
    const run = () => {
      showConsolidationStatus(toolTarget);
      return triggerConsolidation(
      pi,
      targetStore,
      target,
      signal,
      config.consolidationTimeoutMs,
      toolTarget,
      config,
      undefined,
      dbManager,
      toolTarget === "project" ? projectName : null,
      );
    };
    const previous = autoConsolidationTail;
    let release!: () => void;
    autoConsolidationTail = new Promise<void>((resolve) => { release = resolve; });
    let resultConsolidation: Awaited<ReturnType<typeof triggerConsolidation>>;
    try {
      resultConsolidation = await previous.then(run).finally(release);
    } finally {
      clearConsolidationStatus();
    }
    // The subprocess child rewrites the store files on disk; the parent's
    // in-memory entries would otherwise stay stale and re-publish the old set
    // on the next write (the regrowth loop). Reload so memory == disk.
    if (resultConsolidation.consolidated) {
      await targetStore.loadFromDisk();
    }
    if (!resultConsolidation.consolidated) {
      // Failures go to the consolidation log file, not the terminal dump; the log
      // keeps the details greppable. UI additionally shows exactly ONE warning
      // toast with a short reason — EXCEPT for benign lock-contention skips,
      // which only clear (the footer status is cleared in the finally above).
      appendConsolidationLog(`[hermes-memory] auto-consolidation ${resultConsolidation.partial ? "partially " : ""}failed for '${toolTarget}': ${resultConsolidation.error ?? "no reason reported"}`);
      if (uiFeedbackOn && !isConsolidationSkipError(resultConsolidation)) {
        try {
          consolidationUi?.notify(
            `⚠️ auto-consolidation failed for '${toolTarget}': ${shortConsolidationFailureReason(resultConsolidation.error)}`,
            "warning",
          );
        } catch { /* stale ctx — best effort */ }
      }
    }
    return resultConsolidation;
  };

  store.setConsolidator((target, signal) => runAutoConsolidation(target, store, target, signal));
  if (projectStore) {
    projectStore.setConsolidator((target, signal) =>
      runAutoConsolidation(target, projectStore, target === "memory" ? "project" : target, signal),
    );
  }
  registerConsolidateCommand(pi, store, config.consolidationTimeoutMs, projectStore, projectName, config, dbManager);

  // ── 8. Setup correction detection ──
  setupCorrectionDetector(pi, store, projectStore, config, dbManager, projectName);

  // ── 9. Register commands ──
  registerInsightsCommand(pi, store, projectStore, projectName, dbManager);
  registerSkillsCommand(pi, skillStore);
  registerInterviewCommand(pi, store);
  registerSwitchProjectCommand(pi, config);
  registerLearnMemoryCommand(pi);
  registerSyncMarkdownMemoriesCommand(pi, dbManager, globalDir, config.projectsMemoryDir, agentRoot);
  registerPreviewContextCommand(pi, store, projectStore, projectName, config, standingStore);
  if (standingStore) registerStandingPinCommand(pi, standingStore);

  // ── /memory-cleanup: preview / apply / status / recover (Task 6 surface
  // over the Task 5 cleanup runner). Deps are the live stores; the project
  // store is optional and only included when a project was detected.
  const cleanupRunnerDeps: CleanupRunnerDeps = {
    stores: [
      { label: "memory", store, target: "memory", charLimit: store.capacityGoal("memory") },
      { label: "user", store, target: "user", charLimit: store.capacityGoal("user") },
      { label: "failure", store, target: "failure", charLimit: store.capacityGoal("failure") },
      ...(projectStore
        ? [{ label: "project" as const, store: projectStore, target: "memory" as const, charLimit: projectStore.capacityGoal("memory") }]
        : []),
    ],
    sync: createMaintenanceSync(),
    // Luna-low analyzer: the command plans exactly like the validated dry run
    // (strict parsing, deterministic validation, checkpoint cache). Spawn
    // failures degrade gracefully — groups fall back to needs-review.
    analyze: createLunaAnalyzer({
      checkpointPath: path.join(globalDir, ".cleanup-analyzer-checkpoint.jsonl"),
    }).analyzer,
    // Full sweep over the global files plus every project folder — startup
    // only reconciles the current project, so this is the repair path (forced).
    reconcile: () =>
      migrateThenSyncMarkdownMemories(
        dbManager,
        shouldMigrateExtensionRoot ? legacyGlobalDir : null,
        globalDir,
        config.projectsMemoryDir,
        agentRoot,
      ).then(() => ({ warnings: [] })),
    backupSources: [
      { path: path.join(globalDir, MEMORY_FILE), name: "MEMORY.md" },
      { path: path.join(globalDir, USER_FILE), name: "USER.md" },
      { path: path.join(globalDir, "failures.md"), name: "failures.md" },
      ...(project.memoryDir
        ? [{ path: path.join(project.memoryDir, MEMORY_FILE), name: "project-MEMORY.md" }]
        : []),
    ],
  };
  registerMemoryCleanupCommand(pi, { buildRunnerDeps: () => cleanupRunnerDeps });

  // ── 10. Live session indexing ──
  pi.on("message_end", async (_event, ctx) => {
    const hasSessionFileGetter = typeof ctx.sessionManager.getSessionFile === "function";
    const sessionFile = ctx.sessionManager.getSessionFile?.();
    if (hasSessionFileGetter && !sessionFile) return;
    if (sessionFile && isExcludedSessionPath(sessionsDir, sessionFile, config.sessionIndexExclude ?? [])) return;
    scheduleLiveSessionIndex(dbManager, ctx.sessionManager, {
      state: liveSessionIndexState,
      onError: (err) => console.warn(`⚠️ Live session indexing failed: ${err instanceof Error ? err.message : String(err)}`),
    });
  });

  // ── 11. SQLite session search + extended memory ──
  registerSessionSearchTool(pi, dbManager, config.sessionSearch ?? { variant: "legacy" });
  registerMemorySearchTool(pi, dbManager, config.memorySearchRecencyWeight, config);
  registerIndexSessionsCommand(pi, {
    sessionsDir,
    excludeDirs: config.sessionIndexExclude ?? [],
    sessionRetentionDays: config.sessionRetentionDays,
  });

  // ── 12. Auto-index session on shutdown ──
  // Registered last, so this runs after the session-flush shutdown handler and
  // is the final DB activity. Closing here truncates the WAL via
  // PRAGMA wal_checkpoint(TRUNCATE); without it the WAL only grows to its
  // high-water mark and is never reclaimed across sessions.
  //
  // Ordering is safe: Pi's ExtensionRunner.emit() runs same-extension handlers
  // sequentially in registration order and awaits each one, so the flush above
  // fully completes before close() runs. WARNING: do not register another
  // DB-writing session_shutdown handler after this block — it would run after
  // close() and silently no-op.
  pi.on("session_shutdown", async (_event, ctx) => {
    closeLiveSessionIndex(liveSessionIndexState);
    try {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (
        sessionFile
        && !isExcludedSessionPath(sessionsDir, sessionFile, config.sessionIndexExclude ?? [])
        && fs.existsSync(sessionFile)
      ) {
        const sessionData = parseSessionFile(sessionFile);
        if (sessionData) {
          dbManager.withCorruptionRecovery(() => {
            indexSession(dbManager, sessionData);
            // Keep session_files metadata in sync with the final on-disk state.
            // Pi appends the closing session entry on shutdown after the last
            // message_end, so without this upsert the stored size/mtime would be
            // stale and the next startup would re-parse this file unnecessarily.
            upsertSessionFileMetadata(dbManager, sessionFile, sessionData.id);
          });
        }
      }
    } catch {
      // Silent fail — don't block shutdown
    } finally {
      try {
        await Promise.all([
          waitForSessionBackfill(SESSION_BACKFILL_SHUTDOWN_TIMEOUT_MS),
          waitForLiveSessionIndex(SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS, liveSessionIndexState),
        ]);
      } catch {
        // Best effort only — shutdown should not be held up by indexing errors.
      }
      try { dbManager.close(); } catch { /* best effort — never block shutdown */ }
    }
  });
}
