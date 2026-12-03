// Shared helpers for the Claude Code hooks. Node built-ins only, so the hooks need no install step.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { redact } from './secrets.mjs';

// Project root = the folder that holds .claude (resolved from this file, not from the current directory).
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// CLAUDE_HOOK_LOG_DIR lets the test script write to a throw-away folder instead of the real log.
const LOG_DIR = process.env.CLAUDE_HOOK_LOG_DIR || path.join(ROOT, '.claude', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'security.jsonl');

export function readInput() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

// Security events go to .claude/logs/security.jsonl (git-ignored). Values are redacted and shortened, and secret
// matches are never recorded: only the rule name, the tool and the (redacted) target.
export function logEvent(event) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1_000_000) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    const clean = { ts: new Date().toISOString(), ...event };
    if (clean.target) clean.target = redact(String(clean.target)).replace(/\s+/g, ' ').slice(0, 200);
    if (clean.detail) clean.detail = redact(String(clean.detail)).slice(0, 300);
    fs.appendFileSync(LOG_FILE, `${JSON.stringify(clean)}\n`);
  } catch {
    // Logging must never break the hook.
  }
}

function emit(decision, reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } }));
}

// decision: 'deny' stops the tool call; 'ask' makes the person confirm it.
export function decide(decision, { hook, tool, rule, target, reason }) {
  logEvent({ hook, action: decision, tool, rule, target });
  emit(decision, `[${hook}] ${reason}`);
  process.exit(0);
}

// A path relative to the project root with forward slashes ('' when it is the root, null when outside it).
export function relPath(p, cwd = ROOT) {
  if (!p || typeof p !== 'string') return null;
  const abs = path.resolve(cwd || ROOT, p);
  const rel = path.relative(ROOT, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

// Per-session scratch state (files edited since the last test run), outside the repository.
export function stateFile(sessionId) {
  const key = crypto.createHash('sha1').update(ROOT).digest('hex').slice(0, 10);
  const dir = path.join(os.tmpdir(), `claude-hooks-${key}`);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${String(sessionId || 'default').replace(/[^\w-]/g, '_')}.json`);
}
export const loadState = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return { files: [] };
  }
};
export const saveState = (f, s) => fs.writeFileSync(f, JSON.stringify(s));
