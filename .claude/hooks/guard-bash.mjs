// PreToolUse (Bash): blocks dangerous shell commands before they run.
//   deny = never runs.  ask = the person must confirm.
// Also scans the staged changes for secrets whenever a `git commit` is about to run.
import { execFileSync } from 'node:child_process';
import { decide, readInput, ROOT } from './lib.mjs';
import { SCAN_EXEMPT, scanText } from './secrets.mjs';

const HOOK = 'guard-bash';
const S = String.raw; // the pieces below are regular expressions
const SEG = S`[^|;&\n]*`; // "anything within the same command segment"

const SECRET_VARS = 'SESSION_SECRET|MONGODB_URI|SMTP_PASS|BREVO_API_KEY|RAZORPAY_KEY_SECRET|RAZORPAY_WEBHOOK_SECRET|METRICS_TOKEN|SENTRY_DSN|COLLEGEDB_API_KEY|KUBE_CONFIG|JWT_SECRET';
const ENV_FILE = S`(?:^|[\s/\\"'=@])\.env(?:\.(?!example\b)[\w.-]+)?(?=[\s"';|&)]|$)`;

const RULES = [
  // ── Destructive filesystem commands ──
  { id: 'rm-recursive-root', level: 'deny', re: new RegExp(S`\brm\s+(?:-[a-z-]*\s+)*-[a-z]*[rR][a-z]*\s+(?:-[a-z-]*\s+)*(?:--no-preserve-root\s+)?(?:/|~|\$HOME|\*|\.|\.\.|/\*|~/\*)(?:\s|$)`), msg: 'Recursive delete of a root, home or whole-project path.' },
  { id: 'windows-recursive-delete', level: 'deny', re: new RegExp(S`\b(?:rd|rmdir)\s+(?:/s|/q)|\bdel\s+(?:/[fsq]\s*)+|\b(?:remove-item|ri)\b${SEG}-recurse${SEG}(?:\s(?:[a-z]:\\?|\\|/|~|\*|\.)(?:\s|$))`, 'i'), msg: 'Recursive delete on Windows.' },
  { id: 'disk-or-system-destruction', level: 'deny', re: /\bmkfs(\.\w+)?\b|\bdd\s+[^|;&\n]*\bof=\/dev\/|\bformat\s+[a-z]:|:\(\)\s*\{\s*:\s*\|\s*:|\bshutdown\b\s+(-[hr]|\/[sr])|chmod\s+-R\s+0?777/i, msg: 'Disk, system or permission-wide destructive command.' },

  // ── Database destruction (never automatic) ──
  { id: 'database-destructive', level: 'deny', re: new RegExp(S`\bdropDatabase\b|\bdropAllUsers\b|\bdropCollection\b|\.drop\s*\(|\bdeleteMany\s*\(\s*\{\s*\}\s*\)|\bmongorestore\b${SEG}--drop\b|\bmongo(?:sh)?\b${SEG}--eval${SEG}\b(?:drop|deleteMany|remove|dropDatabase)\b|\b(?:db|database):(?:reset|drop|wipe|clean|truncate)\b|\b(?:drop|truncate)\s+(?:database|table|schema)\b`, 'i'), msg: 'Destructive database command. Databases are never dropped or emptied automatically.' },
  { id: 'production-data-script', level: 'deny', re: new RegExp(S`NODE_ENV=production${SEG}\b(?:seed|migrate|remove-samples|catalog:rebuild|admin:bootstrap|online:import|db:)`, 'i'), msg: 'Seed, migration or maintenance script against production.' },
  { id: 'database-script', level: 'ask', re: /\bnpm\s+(?:--workspace\s+\S+\s+)?run\s+(?:seed(?::\w[\w-]*)?|migrate:[\w-]+|catalog:rebuild|admin:bootstrap|invite:create|online:import)\b/, msg: 'This script writes to the database in your .env. Confirm that MONGODB_URI is a development database.' },
  { id: 'remote-database', level: 'ask', re: /mongodb\+srv:\/\/|\.mongodb\.net\b|--uri[= ]\s*mongodb/i, msg: 'Command mentions a hosted (Atlas-style) database. Confirm it is not production.' },

  // ── Git ──
  { id: 'git-force-push', level: 'deny', re: new RegExp(S`\bgit\s+push\b${SEG}(?:--force\b|--force-with-lease\b|\s-[a-z]*f[a-z]*\b|\s\+\S)`), msg: 'Force push can overwrite shared history.' },
  { id: 'git-skip-hooks', level: 'deny', re: new RegExp(S`\bgit\s+(?:commit|push|merge|rebase|am)\b${SEG}--no-verify\b|\bgit\s+commit\b${SEG}\s-[a-z]*n[a-z]*\b|core\.hooksPath\s*=?\s*(?:/dev/null|nul)`), msg: 'Skipping git hooks would bypass the secret check.' },
  { id: 'git-add-env-file', level: 'deny', re: new RegExp(S`\bgit\s+(?:add|stage)\b${SEG}(?:\s|/)\.env(?:\.(?!example\b)[\w.-]+)?(?=\s|$)|\bgit\s+add\b${SEG}(?:-f|--force)\b`), msg: 'Environment files must never be committed.' },
  { id: 'git-push-main', level: 'ask', re: new RegExp(S`\bgit\s+push\b${SEG}\b(?:main|master|production|release)\b`), msg: 'Pushing straight to a protected branch.' },
  { id: 'git-lose-work', level: 'ask', re: new RegExp(S`\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*[fd]|checkout\s+--\s+\.|restore\s+\.|branch\s+-D|stash\s+(?:drop|clear))\b`), msg: 'This discards local work that cannot be recovered.' },

  // ── Docker (volumes hold the database and private uploads) ──
  { id: 'docker-delete-data', level: 'deny', re: new RegExp(S`\bdocker(?:[- ]compose)?\b${SEG}\bdown\b${SEG}(?:\s-[a-z]*v\b|--volumes\b)|\bdocker\s+volume\s+(?:rm|prune)\b|\bdocker\s+system\s+prune\b|\bdocker\s+(?:rm|container\s+rm)\b${SEG}(?:-[a-z]*v\b|--volumes\b)`), msg: 'Would delete Docker volumes (database and uploads).' },
  { id: 'docker-push', level: 'ask', re: /\bdocker\s+(?:image\s+)?push\b|\bdocker\s+buildx\b[^|;&\n]*--push\b/, msg: 'Publishes an image to a registry.' },

  // ── Kubernetes, cloud and deployment ──
  { id: 'kubernetes-destructive', level: 'deny', re: new RegExp(S`\bkubectl\b${SEG}\b(?:delete|drain|cordon|replace\s+--force|rollout\s+undo)\b|\bhelm\b${SEG}\b(?:uninstall|delete|rollback)\b`), msg: 'Destructive cluster command.' },
  { id: 'production-deploy', level: 'deny', re: new RegExp(S`\bkubectl\b${SEG}\b(?:apply|patch|scale|set|rollout|create|edit|annotate|label)\b${SEG}(?:production|\bprod\b|overlays/production)|\bkubectl\b${SEG}\s-n\s+education-consultancy(?:\s|$)|\bgh\s+workflow\s+run\b${SEG}(?:deploy|production)|\b(?:vercel|netlify|firebase|fly|flyctl)\b${SEG}(?:--prod\b|\bdeploy\b)|\bnpm\s+publish\b|\bterraform\s+(?:apply|destroy)\b|\b(?:aws|gcloud|az)\b${SEG}\b(?:delete|destroy|terminate|rb|rm)\b`, 'i'), msg: 'Production or destructive deployment commands are never run automatically. Deploy through the reviewed pipeline (.github/workflows/deploy.yml).' },
  { id: 'cluster-change', level: 'ask', re: /\bkubectl\b[^|;&\n]*\b(?:apply|patch|scale|set|rollout|create|edit)\b|\bhelm\s+(?:install|upgrade)\b/, msg: 'Changes a Kubernetes cluster. Confirm the target is not production.' },

  // ── Remote code and secret exposure ──
  { id: 'pipe-to-shell', level: 'deny', re: new RegExp(S`\b(?:curl|wget|iwr|invoke-webrequest|irm)\b${SEG}\|\s*(?:sudo\s+)?(?:sh|bash|zsh|iex|invoke-expression|node|python3?)\b|\b(?:iex|invoke-expression)\s*\(?\s*(?:iwr|irm|invoke-webrequest|\(new-object)`, 'i'), msg: 'Downloading and running remote code.' },
  { id: 'read-env-file', level: 'deny', re: new RegExp(S`\b(?:cat|type|less|more|head|tail|sed|awk|grep|egrep|rg|findstr|get-content|gc|cp|copy|mv|move|scp|base64|xxd|od|strings|bat|code|notepad)\b${SEG}${ENV_FILE}|(?:<|>)\s*\S*${ENV_FILE}|\bcurl\b${SEG}(?:-F|-d|--data\S*|-T|--upload-file)\s*["']?@?\S*${ENV_FILE}`, 'i'), msg: 'Reads or copies a real .env file (it holds secrets). Use .env.example for documentation.' },
  { id: 'read-credential-files', level: 'deny', re: /\b(?:cat|type|less|more|head|tail|get-content|gc|cp|copy|scp|base64)\b[^|;&\n]*(?:\.ssh[/\\]|\.aws[/\\]credentials|\.kube[/\\]config|id_rsa|id_ed25519|\.pem\b|\.pfx\b|\.p12\b|kubeconfig)/i, msg: 'Reads a credential or key file.' },
  { id: 'dump-environment', level: 'ask', re: /(?:^|[;&|]\s*)(?:printenv|env|export\s+-p|set|get-childitem\s+env:|gci\s+env:|dir\s+env:)\s*(?:\||$|>)/i, msg: 'Dumps every environment variable, including secrets.' },
  { id: 'echo-secret-variable', level: 'ask', re: new RegExp(S`\$\{?(?:${SECRET_VARS})\b|\$env:(?:${SECRET_VARS})\b|%(?:${SECRET_VARS})%`, 'i'), msg: 'Uses a secret environment variable on the command line, where it can end up in logs and history.' },
];

const input = readInput();
if (input.tool_name && input.tool_name !== 'Bash') process.exit(0);
const command = String(input.tool_input?.command ?? '');
if (!command.trim()) process.exit(0);
// Normalise line continuations and run-together whitespace so a split command is still matched.
const flat = command.replace(/\\\r?\n/g, ' ').replace(/[ \t]+/g, ' ');

for (const rule of RULES) {
  if (rule.re.test(flat)) decide(rule.level, { hook: HOOK, tool: 'Bash', rule: rule.id, target: command, reason: `${rule.msg} (rule: ${rule.id})` });
}

// Secret check on the staged changes whenever a commit is about to run (cheap: only on `git commit`).
if (/\bgit\s+(?:-C\s+\S+\s+)?commit\b/.test(flat)) {
  try {
    const cwd = input.cwd || ROOT;
    const files = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], { cwd, encoding: 'utf8', timeout: 15_000 }).split('\n').filter(Boolean);
    const problems = [];
    for (const f of files) {
      if (/(^|\/)\.env(\.(?!example$)[\w.-]+)?$/.test(f) || /\.(pem|pfx|p12|key)$/.test(f) || /(^|\/)(id_rsa|id_ed25519|kubeconfig)$/.test(f)) {
        problems.push(`${f}: environment or key file is staged`);
        continue;
      }
      if (SCAN_EXEMPT.test(f)) continue;
      const diff = execFileSync('git', ['diff', '--cached', '-U0', '--no-color', '--', f], { cwd, encoding: 'utf8', timeout: 15_000, maxBuffer: 20_000_000 });
      const added = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n');
      for (const hit of scanText(added)) problems.push(`${f}: possible ${hit.rule}`);
    }
    if (problems.length) {
      decide('deny', { hook: HOOK, tool: 'Bash', rule: 'secret-in-commit', target: `git commit (${problems.length} finding(s))`, reason: `Commit blocked: staged changes contain possible secrets.\n${problems.slice(0, 10).join('\n')}\nRemove them, load them from environment variables, and rotate any real credential that was exposed.` });
    }
  } catch {
    // Not a git repository, or git is unavailable: nothing to scan.
  }
}
process.exit(0);
