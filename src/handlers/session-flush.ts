/**
 * Session flush — gives the agent one turn to save memories before context is lost.
 * Ported from hermes-agent/run_agent.py (flush_memories).
 * See PLAN.md → "Hermes Source File Reference Map" for source lines.
 *
 * Default transport: in-process direct completion (same mechanism as
 * background review — see review-memory-ops.ts). Falls back to a `pi -p`
 * subprocess only if direct mode fails or reviewTransport forces subprocess.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MemoryStore } from "../store/memory-store.js";
import { DatabaseManager } from "../store/db.js";
import { DEFAULT_FLUSH_COMPACT_TIMEOUT_MS, DIRECT_FLUSH_SYSTEM_PROMPT, ENTRY_DELIMITER, FLUSH_PROMPT } from "../constants.js";
import type { MemoryConfig } from "../types.js";
import { collectMessageParts } from "./message-parts.js";
import { execChildPrompt } from "./pi-child-process.js";
import { runDirectMemoryCompletion, readSessionId, usesDirectTransport } from "./review-memory-ops.js";
import { isWriteAdmitted } from "../store/maintenance-coordinator.js";

function buildDirectFlushUserPrompt(
  store: MemoryStore,
  projectStore: MemoryStore | null,
  parts: string[],
): string {
  const sections = [
    "--- Current Memory ---",
    store.getMemoryEntries().join(ENTRY_DELIMITER) || "(empty)",
    "",
    "--- Current User Profile ---",
    store.getUserEntries().join(ENTRY_DELIMITER) || "(empty)",
  ];

  if (projectStore) {
    sections.push(
      "",
      "--- Current Project Memory ---",
      projectStore.getMemoryEntries().join(ENTRY_DELIMITER) || "(empty)",
    );
  }

  sections.push(
    "",
    "--- Conversation ---",
    parts.join("\n\n"),
  );

  return sections.join("\n");
}

export function setupSessionFlush(
  pi: ExtensionAPI,
  store: MemoryStore,
  projectStore: MemoryStore | null,
  config: MemoryConfig,
  dbManager: DatabaseManager | null = null,
  projectName?: string | null,
  deps: {
    runDirectMemoryCompletion?: typeof runDirectMemoryCompletion;
    now?: () => number;
    isWriteAdmitted?: typeof isWriteAdmitted;
  } = {},
): void {
  let userTurnCount = 0;
  const runDirect = deps.runDirectMemoryCompletion ?? runDirectMemoryCompletion;
  const now = deps.now ?? Date.now;
  const checkWriteAdmitted = deps.isWriteAdmitted ?? isWriteAdmitted;

  pi.on("message_end", async (event, _ctx) => {
    if (event.message.role === "user") userTurnCount++;
  });

  /** Shared flush logic — builds conversation snapshot and spends one work budget. */
  async function flush(
    ctx: Pick<ExtensionContext, "sessionManager" | "model" | "modelRegistry" | "ui">,
    parentSignal: AbortSignal | undefined,
    budgetMs: number,
    compact: boolean,
  ): Promise<void> {
    if (userTurnCount < config.flushMinTurns || !Number.isFinite(budgetMs) || budgetMs <= 0) return;

    let entries;
    try {
      entries = ctx.sessionManager.getBranch();
    } catch {
      return; // Context already stale
    }

    const parts = collectMessageParts(entries, config.flushRecentMessages);
    const startedAt = now();
    const deadline = new AbortController();
    let parentAborted = false;
    const onParentAbort = () => {
      parentAborted = true;
      deadline.abort(parentSignal?.reason);
    };
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    if (parentSignal?.aborted) onParentAbort();
    const timer = setTimeout(() => deadline.abort(), budgetMs);
    let warningShown = false;
    const warnCompact = (message: string) => {
      if (!compact || warningShown || parentAborted) return;
      warningShown = true;
      try {
        ctx.ui.notify(message, "warning");
      } catch {
        // A stale UI must not prevent compaction.
      }
    };
    const remainingMs = () => budgetMs - Math.max(0, now() - startedAt);
    const warnBudget = () => warnCompact("⚠️ Not enough time remained to save memories before compaction.");

    try {
      if (parentAborted) return;
      if (deadline.signal.aborted || remainingMs() <= 0) {
        warnBudget();
        return;
      }

      if (usesDirectTransport(config)) {
        const directTimeoutMs = remainingMs();
        if (directTimeoutMs <= 0) {
          warnBudget();
          return;
        }
        let directResult: Awaited<ReturnType<typeof runDirectMemoryCompletion>> | undefined;
        try {
          directResult = await runDirect(
            ctx,
            store,
            projectStore,
            {
              systemPrompt: DIRECT_FLUSH_SYSTEM_PROMPT,
              userPrompt: buildDirectFlushUserPrompt(store, projectStore, parts),
              config,
              timeoutMs: directTimeoutMs,
              signal: deadline.signal,
              sessionId: readSessionId(ctx.sessionManager),
            },
            dbManager,
            projectName,
          );
        } catch {
          // Fall through only while the shared budget remains eligible.
        }
        if (parentAborted) return;
        if (directResult?.ok) return;
        if (directResult?.fallbackReason === "maintenance") {
          // Maintenance active: do not fall through to a child that cannot write.
          console.warn("[hermes-memory] session flush deferred — memory maintenance active");
          return;
        }
        if (deadline.signal.aborted || remainingMs() <= 0) {
          warnBudget();
          return;
        }
      }

      if (parentAborted) return;
      if (deadline.signal.aborted || remainingMs() <= 0) {
        warnBudget();
        return;
      }
      const admission = await checkWriteAdmitted();
      if (parentAborted) return;
      if (!admission.admitted) {
        console.warn("[hermes-memory] session flush deferred — memory maintenance active");
        return;
      }

      const flushMessage = [
        FLUSH_PROMPT,
        "",
        "--- Conversation ---",
        parts.join("\n\n"),
      ].join("\n");

      if (parentAborted) return;
      const remaining = remainingMs();
      if (
        deadline.signal.aborted
        || remaining <= 0
        || remaining < Math.min(5_000, budgetMs)
      ) {
        warnBudget();
        return;
      }

      try {
        const result = await execChildPrompt(pi, flushMessage, config, {
          signal: deadline.signal,
          timeoutMs: remaining,
        });
        if (parentAborted) return;
        if (result.killed || result.code !== 0) {
          warnCompact("⚠️ Session memory flush did not complete before compaction.");
        }
      } catch {
        if (!parentAborted) warnCompact("⚠️ Session memory flush did not complete before compaction.");
      }
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }

  // Flush before compaction (can afford to wait)
  pi.on("session_before_compact", async (event, ctx) => {
    const budgetMs = config.flushCompactTimeoutMs ?? DEFAULT_FLUSH_COMPACT_TIMEOUT_MS;
    if (!config.flushOnCompact || !Number.isFinite(budgetMs) || budgetMs <= 0) return;
    await flush(ctx, event.signal, budgetMs, true);
  });

  // Flush before session shutdown (must be fast, non-blocking)
  pi.on("session_shutdown", async (_event, ctx) => {
    if (!config.flushOnShutdown) return;
    // Fire-and-forget with a short work budget so we don't block Pi's shutdown.
    // We intentionally do NOT await — Pi should not wait for the child process.
    flush(ctx, undefined, 10000, false).catch(() => {});
  });
}
