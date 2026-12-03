// PostToolUse (Edit, Write, MultiEdit): lints and auto-fixes the one file that was just changed, and remembers it so
// the Stop hook can run the related tests once, at the end, instead of after every edit.
//
// The project has no Prettier; ESLint (with --fix) is its formatter and linter, so that is what runs. Only the
// edited file is checked, only for source files in backend/ or frontend/, and warnings are ignored (the project
// has a few known ones): only errors are sent back to Claude.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadState, logEvent, readInput, relPath, ROOT, saveState, stateFile } from './lib.mjs';

const input = readInput();
const file = input.tool_input?.file_path;
const rel = relPath(file, input.cwd);
if (!rel) process.exit(0);

const m = /^(backend|frontend)\/(.+)$/.exec(rel);
const isSource = /\.(?:[cm]?[jt]sx?)$/.test(rel);
const skip = /(^|\/)(node_modules|dist|\.next|\.next-e2e|coverage|out|storage)\//.test(rel) || /\.d\.ts$/.test(rel);
if (!m || !isSource || skip || !fs.existsSync(path.join(ROOT, rel))) process.exit(0);

// Remember the file for the Stop hook (kept outside the repository).
const sf = stateFile(input.session_id);
const state = loadState(sf);
if (!state.files.includes(rel)) state.files.push(rel);
saveState(sf, state);

const workspace = path.join(ROOT, m[1]);
const bin = [path.join(workspace, 'node_modules', 'eslint', 'bin', 'eslint.js'), path.join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js')].find((p) => fs.existsSync(p));
if (!bin) process.exit(0); // dependencies not installed: nothing to run

// No shell is used and the file path is passed as one argument, so nothing in a file name can run as a command.
const run = spawnSync(process.execPath, [bin, '--fix', '--quiet', '--no-warn-ignored', '--format', 'json', path.join(ROOT, rel)], { cwd: workspace, encoding: 'utf8', timeout: 90_000, maxBuffer: 10_000_000 });
if (run.error) {
  logEvent({ hook: 'post-edit', action: 'info', rule: 'eslint-unavailable', target: rel, detail: run.error.message });
  process.exit(0);
}

let results = [];
try {
  results = JSON.parse(run.stdout || '[]');
} catch {
  results = [];
}
const messages = results.flatMap((r) => r.messages ?? []).filter((x) => x.severity === 2);
if (messages.length) {
  const lines = messages.slice(0, 12).map((x) => `  ${rel}:${x.line}:${x.column} ${x.message}${x.ruleId ? ` (${x.ruleId})` : ''}`);
  process.stdout.write(JSON.stringify({ decision: 'block', reason: `ESLint found ${messages.length} error(s) in ${rel} that could not be fixed automatically:\n${lines.join('\n')}\nPlease fix them.` }));
}
process.exit(0);
