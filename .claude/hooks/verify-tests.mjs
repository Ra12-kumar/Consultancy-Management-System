// Stop: before Claude finishes, verifies the work. Runs once per turn, and only when source files in backend/ or
// frontend/ were edited since the last successful check:
//   1. the TypeScript type check of each changed workspace, and
//   2. the tests related to the changed files (vitest "related", not the whole suite).
// A failure sends the output back to Claude to fix instead of letting it stop. The backend tests use the dedicated
// MongoDB test database (education_consultancy_test), never the development or production database.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadState, logEvent, readInput, ROOT, saveState, stateFile } from './lib.mjs';

// Escape hatch for long sessions on central files (for example set it in your shell): CLAUDE_HOOKS_SKIP_TESTS=1
if (process.env.CLAUDE_HOOKS_SKIP_TESTS === '1') process.exit(0);

const input = readInput();
const sf = stateFile(input.session_id);
const state = loadState(sf);
const files = (state.files ?? []).filter((f) => fs.existsSync(path.join(ROOT, f)));
if (!files.length) process.exit(0);

// If the previous attempt already asked Claude to fix a failure and it is stopping again, do not loop forever:
// report once more, then let it stop.
const second = input.stop_hook_active === true;

const tail = (text, n = 40) => text.trim().split('\n').slice(-n).join('\n');
const failures = [];
const run = (label, args, cwd, timeout) => {
  const exec = () => spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 20_000_000, env: { ...process.env, CI: '1', FORCE_COLOR: '0', NODE_ENV: 'test' } });
  let r = exec();
  // "Invalid Chai property" means the test setup file (jest-dom matchers) did not load, which is a runner hiccup and
  // not a failing test: run once more before reporting anything.
  if (r.status !== 0 && /Invalid Chai property/.test(`${r.stdout}${r.stderr}`)) r = exec();
  if (r.error || r.status !== 0) failures.push(`${label} failed${r.error ? ` (${r.error.code ?? r.error.message})` : ''}:\n${tail(`${r.stdout ?? ''}\n${r.stderr ?? ''}`)}`);
  return r.status === 0;
};

for (const ws of ['backend', 'frontend']) {
  const changed = files.filter((f) => f.startsWith(`${ws}/`)).map((f) => f.slice(ws.length + 1));
  if (!changed.length) continue;
  const cwd = path.join(ROOT, ws);
  const tsc = [path.join(cwd, 'node_modules', 'typescript', 'bin', 'tsc'), path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')].find((p) => fs.existsSync(p));
  const vitest = [path.join(cwd, 'node_modules', 'vitest', 'vitest.mjs'), path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs')].find((p) => fs.existsSync(p));
  const started = Date.now();
  if (tsc) run(`${ws} type check`, [tsc, '--noEmit'], cwd, 180_000);
  if (vitest) run(`${ws} related tests`, [vitest, 'related', '--run', '--passWithNoTests', ...changed], cwd, 480_000);
  logEvent({ hook: 'verify-tests', action: 'info', rule: failures.length ? 'verification-failed' : 'verification-passed', target: `${ws}: ${changed.length} file(s)`, detail: `${Math.round((Date.now() - started) / 1000)}s` });
}

if (!failures.length) {
  saveState(sf, { files: [] });
  process.exit(0);
}
if (second) {
  saveState(sf, { files: [] });
  process.exit(0);
}
process.stdout.write(JSON.stringify({ decision: 'block', reason: `Verification failed for the files changed in this session. Fix the problems, then finish.\n\n${failures.join('\n\n')}` }));
process.exit(0);
