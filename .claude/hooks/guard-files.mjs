// PreToolUse (Read, Grep, Glob, Edit, Write, MultiEdit, NotebookEdit): protects secrets, production configuration
// and database configuration.
//   deny = never allowed.  ask = the person must confirm.
import { decide, readInput, relPath } from './lib.mjs';

const HOOK = 'guard-files';

// .env, .env.local, .env.production, and globs such as **/.env* (but not .env.example)
const ENV_FILE = /(^|\/)\.env(\.(?!example$)[\w.*?{},-]+|[*?{][\w.*?{},-]*)?$/;
const KEY_FILE = /(\.(pem|pfx|p12|key|keystore|jks)$)|(^|\/)(id_rsa|id_ed25519|kubeconfig|credentials\.json|service-account[\w-]*\.json)$/i;
const HOME_SECRET_DIR = /(^|\/)\.(ssh|aws|kube|gnupg|docker)\//;
const PRIVATE_DATA = /(^|\/)storage\/(uploads|test-uploads)\//; // students' photos and documents
const GIT_INTERNALS = /(^|\/)\.git\//;

// Changing these needs a person to confirm: they decide what runs in production or how data is reached.
const SENSITIVE_WRITE = [
  { re: /^deploy\/k8s\/overlays\/production\//, why: 'production Kubernetes overlay' },
  { re: /^deploy\/k8s\/secret[\w.-]*\.ya?ml$/, why: 'Kubernetes secret template' },
  { re: /^deploy\/k8s\/optional\/mongo-backup\.yaml$/, why: 'database backup job' },
  { re: /^\.github\/workflows\/(deploy|docker|security)\.yml$/, why: 'deployment or security pipeline' },
  { re: /^docker-compose[\w.-]*\.ya?ml$/, why: 'Docker Compose stack (production-style)' },
  { re: /^deploy\/nginx\//, why: 'production proxy configuration' },
  { re: /^backend\/src\/config\/(database|env|redis)\.ts$/, why: 'database and environment configuration' },
  { re: /^database\/(scripts|seeds)\//, why: 'database scripts (seed, migrate, remove)' },
  { re: /^\.claude\/(settings[\w.-]*\.json|hooks\/)/, why: 'the hooks that protect this project' },
];

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

const input = readInput();
const tool = input.tool_name;
const ti = input.tool_input ?? {};
// Every path the call touches. Glob's `pattern` and Grep's `glob` are path patterns; Grep's `pattern` is a regex
// over file contents, not a path, so it is not checked here.
const raw = [ti.file_path, ti.notebook_path, ti.path, tool === 'Glob' ? ti.pattern : null, tool === 'Grep' ? ti.glob : null].filter((v) => typeof v === 'string' && v);
if (!tool || !raw.length) process.exit(0);

for (const p of raw) {
  const rel = relPath(String(p), input.cwd);
  const norm = (rel ?? String(p)).replace(/\\/g, '/');
  const is = (re) => re.test(norm);

  if (is(ENV_FILE) || is(KEY_FILE) || is(HOME_SECRET_DIR)) {
    decide('deny', { hook: HOOK, tool, rule: 'secret-file', target: norm, reason: `Access to ${norm} is blocked: it holds secrets or keys. Edit .env.example for documentation, and put real values in your own environment or secret manager.` });
  }
  if (is(PRIVATE_DATA)) {
    decide('deny', { hook: HOOK, tool, rule: 'private-student-data', target: norm, reason: 'Uploaded student documents and photos are private data and are not available to the assistant.' });
  }
  if (WRITE_TOOLS.has(tool)) {
    if (is(GIT_INTERNALS)) decide('deny', { hook: HOOK, tool, rule: 'git-internals', target: norm, reason: 'The .git folder is managed by git, not edited by hand.' });
    if (rel === null) decide('ask', { hook: HOOK, tool, rule: 'outside-project', target: norm, reason: `${norm} is outside this project.` });
    const sensitive = SENSITIVE_WRITE.find((s) => s.re.test(norm));
    if (sensitive) decide('ask', { hook: HOOK, tool, rule: 'sensitive-config', target: norm, reason: `${norm} is a ${sensitive.why}. Please confirm this change.` });
  }
}
process.exit(0);
