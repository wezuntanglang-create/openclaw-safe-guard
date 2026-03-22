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

function createBackup(filePath, logger) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const dir = path.dirname(filePath);
    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    const bakPath = path.join(dir, `${base}.bak-${ts}${ext}`);
    fs.copyFileSync(filePath, bakPath);
    logger.info(`[safe-guard] backup: ${filePath} -> ${bakPath}`);
    return bakPath;
  } catch (err) {
    logger.error(`[safe-guard] backup failed for ${filePath}: ${err.message}`);
    return null;
  }
}

function extractFilePath(toolName, params, patterns) {
  if (params.file_path) return params.file_path;
  if (params.filePath) return params.filePath;
  if (params.path) return params.path;
  if (toolName === "exec" && typeof params.command === "string") {
    for (const p of patterns) {
      if (params.command.includes(p)) return p;
    }
  }
  return null;
}

const WRITE_TOOLS = ["write", "edit", "fsWrite", "fsEdit"];

const plugin = {
  id: "safe-guard",
  name: "Safe Guard",
  description:
    "Protects critical workspace files by auto-backing up before writes, " +
    "tracking modifications per session, and warning when sessions end without memory updates.",

  register(api) {
    const logger = api.logger;
    const config = api.config ?? {};
    const protectedPatterns = buildProtectedSet(config);

    logger.info(
      `[safe-guard] loaded v0.3.0 — protecting ${protectedPatterns.length} file pattern(s)`,
    );

    // Per-session state
    const sessionState = new Map();

    function getState(sessionKey) {
      if (!sessionState.has(sessionKey)) {
        sessionState.set(sessionKey, {
          modifiedFiles: [],
          protectedFilesModified: [],
          memoryWritten: false,
          toolCalls: 0,
        });
      }
      return sessionState.get(sessionKey);
    }

    // --- before_tool_call: auto-backup protected files before write/edit ---
    api.on("before_tool_call", async (event, ctx) => {
      const { toolName, params } = event;
      const sk = ctx.sessionKey || "unknown";
      const state = getState(sk);
      state.toolCalls++;

      if (!WRITE_TOOLS.includes(toolName)) return;

      const filePath = extractFilePath(toolName, params, protectedPatterns);
      if (!filePath) return;

      state.modifiedFiles.push(filePath);

      if (isMemoryFile(filePath)) {
        state.memoryWritten = true;
      }

      if (isProtectedFile(filePath, protectedPatterns)) {
        state.protectedFilesModified.push(filePath);
        logger.info(
          `[safe-guard] protected write detected: ${toolName} -> ${filePath} (session: ${sk})`,
        );
        createBackup(filePath, logger);
      }

      return undefined; // never block, backup only
    });

    // --- after_tool_call: log success/failure for protected file writes ---
    api.on("after_tool_call", async (event, ctx) => {
      const { toolName, params, error } = event;
      if (!WRITE_TOOLS.includes(toolName)) return;

      const filePath = extractFilePath(toolName, params, protectedPatterns);
      if (!filePath || !isProtectedFile(filePath, protectedPatterns)) return;

      if (error) {
        logger.warn(`[safe-guard] protected write FAILED: ${filePath} — ${error}`);
      } else {
        logger.info(`[safe-guard] protected write OK: ${filePath}`);
      }
    });

    // --- agent_end: session wrap-up checks ---
    api.on("agent_end", async (event, ctx) => {
      const sk = ctx.sessionKey || "unknown";
      const state = sessionState.get(sk);
      if (!state) return;

      const { modifiedFiles, protectedFilesModified, memoryWritten } = state;

      if (modifiedFiles.length > 0 && !memoryWritten) {
        const sample = modifiedFiles.slice(0, 5).join(", ");
        const suffix = modifiedFiles.length > 5 ? "..." : "";
        logger.warn(
          `[safe-guard] session ${sk} modified ${modifiedFiles.length} file(s) without writing memory. Files: ${sample}${suffix}`,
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
