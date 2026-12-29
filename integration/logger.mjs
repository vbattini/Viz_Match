/**
 * Shared structured console logging for the Node.js worker modules.
 *
 * Usage:
 *   import { createLogger } from "./logger.mjs";
 *   const log = createLogger("server");
 *   log.info("Extraction started", { dashboards: 2 });
 *
 * Controlled by PBI_LOG_LEVEL (or LOG_LEVEL), default INFO.
 * Tokens, cookies, base64 payloads, and URL query strings are redacted.
 */

const LEVELS = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 };
const configuredLevel = String(
  process.env.PBI_LOG_LEVEL || process.env.LOG_LEVEL || "INFO",
).toUpperCase();
const threshold = LEVELS[configuredLevel] ?? LEVELS.INFO;

const SENSITIVE_PATTERNS = [
  [/(authorization["']?\s*[:=]\s*["']?bearer\s+)[^\s"',}]+/gi, "$1[redacted]"],
  [
    /(api[_-]?key|access[_-]?token|token|password|secret|cookie)["']?\s*[:=]\s*["']?[^\s"',}]+/gi,
    "$1=[redacted]",
  ],
  /(https?:\/\/[^\s"'<>()]+)\?[^\s"'<>()]*/g, "$1?[redacted]",
  /[A-Za-z0-9+/]{48,}={0,2}/g, "[redacted]",
];

export function sanitizeLogText(text) {
  let sanitized = text;
  for (const [pattern, replacement] of SENSITIVE_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized.length > 2000 ? `${sanitized.slice(0, 2000)}...[truncated]` : sanitized;
}

function formatDetail(value) {
  if (value instanceof Error) {
    return value.message;
  }
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    return JSON.stringify(value, (_key, nested) => (
      typeof nested === "bigint" ? nested.toString() : nested
    ));
  } catch {
    return String(value);
  }
}

export function createLogger(component) {
  const emit = (level, args) => {
    if (LEVELS[level] < threshold) return;
    const message = args.map(formatDetail).filter(Boolean).join(" ");
    const line = `${new Date().toISOString()} [${level}] [${component}] ${sanitizeLogText(message)}`;
    if (level === "ERROR") console.error(line);
    else if (level === "WARN") console.warn(line);
    else console.log(line);
  };
  return {
    debug: (...args) => emit("DEBUG", args),
    info: (...args) => emit("INFO", args),
    warn: (...args) => emit("WARN", args),
    error: (...args) => emit("ERROR", args),
  };
}
