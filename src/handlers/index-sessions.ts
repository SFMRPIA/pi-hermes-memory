/**
 * Index sessions command — /memory-index-sessions imports past sessions into SQLite.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { DatabaseManager } from '../store/db.js';
import { indexAllSessions, getSessionStats, retentionCutoffMs } from '../store/session-indexer.js';
import { getSessionFiles, isSessionFile } from '../store/session-parser.js';
import { AGENT_ROOT } from '../paths.js';

export interface IndexSessionsCommandOptions {
  sessionsDir: string;
  excludeDirs: readonly string[];
  sessionRetentionDays?: number;
}

export function registerIndexSessionsCommand(pi: ExtensionAPI, options: IndexSessionsCommandOptions): void {
  const { sessionsDir, excludeDirs } = options;
  pi.registerCommand("memory-index-sessions", {
    description: "Import past Pi sessions into the search database",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      // Show initial progress
      ctx.ui.notify('🔍 Scanning session directories...', 'info');

      try {
        const cutoffMs = retentionCutoffMs(options.sessionRetentionDays);
        const files = getSessionFiles(sessionsDir, undefined, excludeDirs);
        const eligibleFiles = cutoffMs > 0 ? files.filter((file) => {
          try {
            return Math.trunc(fs.statSync(file).mtimeMs) >= cutoffMs;
          } catch {
            return true;
          }
        }) : files;
        const sessionFiles = eligibleFiles.filter(isSessionFile);
        const projectDirs = new Set(sessionFiles.flatMap((file) => {
          const relative = path.relative(sessionsDir, file);
          return relative.includes(path.sep) ? [relative.split(path.sep)[0]] : [];
        }));
        const expiredFiles = files.length - eligibleFiles.length;
        const nonSessionFiles = eligibleFiles.length - sessionFiles.length;
        const nonSessionSuffix = nonSessionFiles > 0
          ? ` (${nonSessionFiles} non-session files will be skipped)`
          : '';
        const expiredSuffix = expiredFiles > 0
          ? ` (${expiredFiles} expired files will be skipped)`
          : '';

        ctx.ui.notify(
          `📁 Found ${sessionFiles.length} session files across ${projectDirs.size} projects${nonSessionSuffix}${expiredSuffix}\n⏳ Indexing...`,
          'info',
        );

        const memoryDir = path.join(AGENT_ROOT, 'pi-hermes-memory');
        const dbManager = new DatabaseManager(memoryDir);

        try {
          const result = indexAllSessions(dbManager, sessionsDir, undefined, excludeDirs, cutoffMs);
          const stats = getSessionStats(dbManager);

          let output = `\n✅ Session indexing complete!\n\n`;
          output += `📊 Results:\n`;
          output += `├─ Sessions processed: ${result.sessionsProcessed}\n`;
          output += `├─ Sessions indexed: ${result.sessionsIndexed}\n`;
          output += `├─ Sessions skipped (already indexed): ${result.sessionsSkipped}\n`;
          output += `├─ Messages indexed: ${result.messagesIndexed}\n`;
          if (result.nonSessionSkipped) {
            output += `├─ Non-session files skipped: ${result.nonSessionSkipped}\n`;
          }
          if (result.expiredSkipped) {
            output += `├─ Expired files skipped: ${result.expiredSkipped}\n`;
          }

          if (stats.projects.length > 0) {
            output += `\n📁 Projects indexed:\n`;
            for (const p of stats.projects) {
              output += `├─ ${p.project}: ${p.sessions} sessions, ${p.messages} messages\n`;
            }
          }

          // Show totals
          output += `\n📈 Database totals:\n`;
          output += `├─ ${stats.totalSessions} sessions\n`;
          output += `├─ ${stats.totalMessages} messages\n`;
          output += `└─ ${stats.projects.length} projects\n`;

          if (result.errors.length > 0) {
            output += `\n⚠️ Errors (${result.errors.length}):\n`;
            for (const err of result.errors.slice(0, 3)) {
              output += `├─ ${err}\n`;
            }
            if (result.errors.length > 3) {
              output += `└─ ... and ${result.errors.length - 3} more\n`;
            }
          }

          output += `\n💡 Use the session_search tool to search across indexed sessions.`;

          ctx.ui.notify(output, 'info');
        } finally {
          dbManager.close();
        }
      } catch (err) {
        ctx.ui.notify(`❌ Session indexing failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    },
  });
}
