import fs from "node:fs";
import path from "node:path";

// Default protected file patterns — merged with user config at runtime
const DEFAULT_PROTECTED = [
  "SOUL.md",
  "AGENTS.md",
  "openclaw.json",
  "MEMORY.md",
  "IDENTITY.md",
  "USER.md",
  "HEARTBEAT.md",
  "writing-prompt.txt",
];

const WRITE_TOOLS = ["write", "edit", "fsWrite", "fsEdit"];
const STATE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours — safety net for leaked sessions
const DEFAULT_MAX_BACKUPS = 5;

function buildProtectedSet(config) {
  const extra = config?.protectedFiles ?? [];
  return [...new Set([...DEFAULT_PROTECTED, ...extra])];
}

function isProtectedFile(filePath, patterns) {
  if (!filePath) return false;
  const basename = path.basename(filePath);
  return patterns.some((p) => basename === p || filePath.endsWith(p));
}

function isMemoryFile(filePath) {
  if (!filePath) return false;
  return filePath.includes("/memory/") || path.basename(filePath) === "MEMORY.md";
}

/**
 * Rotate old backups: keep only the most recent `max` copies per original file.
 * Backup naming convention: {base}.bak-{ISO timestamp}{ext}
 */
function rotateBackups(filePath, max, logger) {
  try {
    const dir = path.dirname(filePath);
    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    const prefix = `${base}.bak-`;
    const suffix = ext;

    const entries = fs.readdirSync(dir).filter(
      (f) => f.startsWith(prefix) && f.endsWith(suffix) && f !== path.basename(filePath),
    );

    if (entries.length <= max) return;

    // Sort ascending by name (ISO timestamps sort lexicographically)
    entries.sort();
    const toDelete = entries.slice(0, entries.length - max);
    for (const f of toDelete) {
      const full = path.join(dir, f);
      fs.unlinkSync(full);
      logger.info(`[safe-guard] rotated old backup: ${full}`);
    }
  } catch {
    // rotation failure is non-critical — don't crash
  }
}

function createBackup(filePath, maxBackups, logger) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const dir = path.dirname(filePath);
    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    const tmpPath = path.join(dir, `${base}.bak-${ts}${ext}.tmp`);
    const bakPath = path.join(dir, `${base}.bak-${ts}${ext}`);

    // Atomic-ish: copy to .tmp then rename
    fs.copyFileSync(filePath, tmpPath);
    fs.renameSync(tmpPath, bakPath);
    logger.info(`[safe-guard] backup: ${filePath} -> ${bakPath}`);

    // Rotate old backups
    rotateBackups(filePath, maxBackups, logger);

    return bakPath;
  } catch (err) {
    logger.error(`[safe-guard] backup failed for ${filePath}: ${err.message}`);
    return null;
  }
}

function extractFilePath(toolName, params) {
  if (params.file_path) return params.file_path;
  if (params.filePath) return params.filePath;
  if (params.path) return params.path;
  // exec is intentionally NOT checked — string matching on shell commands
  // gives false security. This plugin only protects write/edit tool calls.
  return null;
}

const plugin = {
  id: "safe-guard",
  name: "Safe Guard",
  description:
    "Protects critical workspace files by auto-backing up before writes, " +
    "tracking modifications per session, and warning when protected files " +
    "are changed without memory updates.",

  register(api) {
    const logger = api.logger;
    const config = api.config ?? {};
    const protectedPatterns = buildProtectedSet(config);
    const maxBackups = config?.maxBackups ?? DEFAULT_MAX_BACKUPS;

    logger.info(
      `[safe-guard] loaded v0.4.0 — protecting ${protectedPatterns.length} pattern(s), max ${maxBackups} backups each`,
    );

    // Per-session state
    const sessionState = new Map();

    function getState(sessionKey) {
      if (!sessionState.has(sessionKey)) {
        sessionState.set(sessionKey, {
          modifiedFiles: [],
          protectedFilesModified: [],
          memoryWritten: false,
          createdAt: Date.now(),
        });
      }
      return sessionState.get(sessionKey);
    }

    // Periodic cleanup of leaked session state (every 30 min)
    const cleanupInterval = setInterval(() => {
      const now = Date.now();
      for (const [sk, state] of sessionState) {
        if (now - state.createdAt > STATE_TTL_MS) {
          logger.info(`[safe-guard] cleaning up stale session state: ${sk}`);
          sessionState.delete(sk);
        }
      }
    }, 30 * 60 * 1000);
    cleanupInterval.unref?.(); // don't keep process alive

    // --- before_tool_call: auto-backup protected files before write/edit ---
    api.on("before_tool_call", async (event, ctx) => {
      const { toolName, params } = event;
      if (!WRITE_TOOLS.includes(toolName)) return;

      const filePath = extractFilePath(toolName, params);
      if (!filePath) return;

      const sk = ctx.sessionKey || "unknown";
      const state = getState(sk);

      state.modifiedFiles.push(filePath);

      if (isMemoryFile(filePath)) {
        state.memoryWritten = true;
      }

      if (isProtectedFile(filePath, protectedPatterns)) {
        state.protectedFilesModified.push(filePath);
        logger.info(
          `[safe-guard] protected write detected: ${toolName} -> ${filePath} (session: ${sk})`,
        );
        createBackup(filePath, maxBackups, logger);
      }

      return undefined; // never block
    });

    // --- after_tool_call: log success/failure for protected file writes ---
    api.on("after_tool_call", async (event, ctx) => {
      const { toolName, params, error } = event;
      if (!WRITE_TOOLS.includes(toolName)) return;

      const filePath = extractFilePath(toolName, params);
      if (!filePath || !isProtectedFile(filePath, protectedPatterns)) return;

      if (error) {
        logger.warn(`[safe-guard] protected write FAILED: ${filePath} — ${error}`);
      } else {
        logger.info(`[safe-guard] protected write OK: ${filePath}`);
      }
    });

    // --- agent_end: warn only when protected files changed without memory update ---
    api.on("agent_end", async (event, ctx) => {
      const sk = ctx.sessionKey || "unknown";
      const state = sessionState.get(sk);
      if (!state) return;

      const { protectedFilesModified, memoryWritten } = state;

      // Only warn if PROTECTED files were modified without memory update.
      // Regular file edits without memory writes are normal and not worth warning about.
      if (protectedFilesModified.length > 0 && !memoryWritten) {
        logger.warn(
          `[safe-guard] session ${sk} modified protected file(s) without writing memory: ${protectedFilesModified.join(", ")}`,
        );
      }

      if (protectedFilesModified.length > 0) {
        logger.info(
          `[safe-guard] session ${sk} touched protected files: ${protectedFilesModified.join(", ")}`,
        );
      }

      sessionState.delete(sk);

      if (!event.success) {
        logger.warn(
          `[safe-guard] agent ${ctx.agentId || "main"} ended with error: ${event.error || "unknown"}`,
        );
      }
    });
  },
};

export default plugin;
