// PreToolUse (Edit, Write, MultiEdit, NotebookEdit): stops credentials from being written into source files.
// Only the text being written is scanned, so the cost is tiny. Matches are never shown or logged, only the rule name
// and line number.
import { decide, readInput, relPath } from './lib.mjs';
import { SCAN_EXEMPT, scanText } from './secrets.mjs';

const HOOK = 'scan-secrets';
const input = readInput();
const tool = input.tool_name;
const ti = input.tool_input ?? {};
if (!['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) process.exit(0);

const rel = relPath(ti.file_path ?? ti.notebook_path, input.cwd) ?? String(ti.file_path ?? ti.notebook_path ?? '');
const norm = rel.replace(/\\/g, '/');
if (SCAN_EXEMPT.test(norm)) process.exit(0);

const pieces = [];
if (typeof ti.content === 'string') pieces.push(ti.content); // Write
if (typeof ti.new_string === 'string') pieces.push(ti.new_string); // Edit
if (typeof ti.new_source === 'string') pieces.push(ti.new_source); // NotebookEdit
if (Array.isArray(ti.edits)) for (const e of ti.edits) if (typeof e?.new_string === 'string') pieces.push(e.new_string); // MultiEdit
if (!pieces.length) process.exit(0);

const hits = scanText(pieces.join('\n'));
if (hits.length) {
  const list = hits.slice(0, 8).map((h) => `line ${h.line}: possible ${h.rule}`).join('; ');
  decide('deny', {
    hook: HOOK,
    tool,
    rule: hits[0].rule,
    target: norm,
    reason: `Blocked: ${norm} would contain a possible secret (${list}). Read it from process.env (validated in backend/src/config/env.ts) and document the variable in .env.example with a placeholder. Rotate the value if it is a real credential.`,
  });
}
process.exit(0);
