# Claude Code hooks

Guard rails for working on this project with Claude Code. They run automatically, need no install (Node built-ins only), and are configured in [`../settings.json`](../settings.json).

> **Stack note.** This project is Next.js (frontend), Express + Mongoose (backend), with server-side sessions in an HttpOnly cookie, not React + JWT. The hooks are written for what is actually here: ESLint is the formatter and linter (there is no Prettier), Vitest is the test runner, and JWT-shaped tokens are still detected as secrets.

| Event | Matcher | Hook | What it does |
|---|---|---|---|
| PreToolUse | Bash | `guard-bash.mjs` | Blocks dangerous shell commands; scans staged changes for secrets on `git commit` |
| PreToolUse | Read, Grep, Glob, Edit, Write, MultiEdit, NotebookEdit | `guard-files.mjs` | Protects env files, keys, private uploads, production and database configuration |
| PreToolUse | Edit, Write, MultiEdit, NotebookEdit | `scan-secrets.mjs` | Blocks credentials from being written into source files |
| PostToolUse | Edit, Write, MultiEdit | `post-edit.mjs` | ESLint `--fix` on the edited file; reports remaining errors to Claude |
| Stop | (every turn) | `verify-tests.mjs` | Type check + related tests, once, only if source files changed |

`lib.mjs` (shared helpers, logging) and `secrets.mjs` (detection rules) are libraries, not hooks. `test-hooks.mjs` tests all of them.

**Decisions.** *deny*: the action never happens, and Claude is told why. *ask*: you are prompted to confirm. Nothing is silently allowed that should not be.

---

## 1. `guard-bash.mjs`: dangerous commands

| Category | Denied (never runs) | Asks you first |
|---|---|---|
| Filesystem | `rm -rf /`, `~`, `.`, `*`; Windows `rd /s`, `del /f /s`, `Remove-Item -Recurse` on a drive; `mkfs`, `dd of=/dev/…`, `chmod -R 777` | |
| **Database** | `dropDatabase`, `dropCollection`, `.drop()`, `deleteMany({})`, `mongorestore --drop`, `mongosh --eval` with drop/delete/remove, `db:reset`, `drop/truncate database/table`; any seed, migrate or maintenance script with `NODE_ENV=production` | `npm run seed*`, `migrate:*`, `catalog:rebuild`, `admin:bootstrap`, `invite:create`, `online:import` (they write to the database in your `.env`); any command naming `mongodb+srv://` or `*.mongodb.net` |
| Git | `push --force` / `-f` / `+ref`; `--no-verify` and `commit -n` (would skip the secret check); `git add .env*` or `git add -f` | `push` to main/master/production/release; `reset --hard`, `clean -fd`, `checkout -- .`, `branch -D`, `stash drop` |
| Docker | `compose down -v`, `volume rm/prune`, `system prune`, `rm -v` (these delete the database and uploads volumes) | `docker push` |
| **Deploy** | `kubectl delete/drain/cordon/rollout undo`, `helm uninstall/rollback`; `kubectl apply/patch/scale/…` against production or the `education-consultancy` namespace; `gh workflow run deploy`; `terraform apply/destroy`; `npm publish`; `vercel/netlify/firebase --prod`; `aws/gcloud/az … delete/destroy` | other `kubectl apply/patch/scale`, `helm install/upgrade` (for example staging) |
| Remote code | `curl … \| bash`, `wget … \| sh`, `iex (iwr …)` | |
| Secrets | `cat/type/grep/cp/curl -F` of a real `.env*` file (`.env.example` is fine); reading `~/.ssh`, `.pem`, kubeconfig | `printenv`/`env` dumps; `$SESSION_SECRET`, `$MONGODB_URI` and the other secret variables on a command line |

**Commits.** On every `git commit`, the *added lines* of the staged files are scanned for secrets, and any staged `.env*` (except `.env.example`), key or kubeconfig file is rejected. Tests, docs, examples and lockfiles are exempt. Only the rule name and file are reported, never the value.

Production deployment goes through the reviewed pipeline (`.github/workflows/deploy.yml`), not through Claude.

**Test it by hand**

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"docker compose down -v"}}' | node .claude/hooks/guard-bash.mjs
# → {"hookSpecificOutput":{"permissionDecision":"deny", ...}}
echo '{"tool_name":"Bash","tool_input":{"command":"npm test"}}' | node .claude/hooks/guard-bash.mjs
# → (no output: allowed)
```

## 2. `guard-files.mjs`: production and database protection

| Access | Result |
|---|---|
| Read/search/edit `.env`, `.env.local`, `.env.production`, `**/.env*` globs (not `.env.example`); `*.pem`, `*.key`, `*.pfx`, `id_rsa`, `kubeconfig`, `~/.ssh`, `~/.aws`, `~/.kube` | **deny** |
| Anything under `storage/uploads/` (students' photos and documents) | **deny** |
| Editing `.git/` | **deny** |
| Editing `deploy/k8s/overlays/production/**`, `deploy/k8s/secret*.yaml`, `deploy/k8s/optional/mongo-backup.yaml`, `deploy/nginx/**`, `docker-compose*.yml`, the deploy/docker/security workflows, `backend/src/config/{database,env,redis}.ts`, `database/scripts/**`, `database/seeds/**`, and `.claude/settings*.json` / `.claude/hooks/**` (so the guards cannot be quietly removed) | **ask** |
| Writing outside the project folder | **ask** |

```bash
echo '{"tool_name":"Read","tool_input":{"file_path":".env"}}' | node .claude/hooks/guard-files.mjs
# → deny
echo '{"tool_name":"Edit","tool_input":{"file_path":"backend/src/config/database.ts"}}' | node .claude/hooks/guard-files.mjs
# → ask
```

## 3. `scan-secrets.mjs` + `secrets.mjs`: secret detection

Scans only the text being written (cheap). Detects private key blocks; AWS, GitHub, Anthropic/OpenAI, Google, Slack keys; **Brevo API and SMTP keys, Razorpay live keys, CollegeDB keys** (this project's services); JWTs; Sentry DSNs with a key; any URL containing a password (`mongodb+srv://user:pass@…`, `https://user:token@…`); and high-entropy values assigned to names like `secret`, `password`, `token`, `apiKey`.

Not flagged: environment-variable references (`process.env.X`), placeholders (`replace_with…`, `USER:PASSWORD`, `<…>`, `${…}`), low-entropy values, and files that are meant to be fake or public (`.env.example`, tests, `docs/`, `*.md`, lockfiles).

If it blocks something real, load the value from `process.env` (validated in `backend/src/config/env.ts`), document it in `.env.example` with a placeholder, and **rotate the credential if it was ever exposed**.

```bash
node -e "console.log(JSON.stringify({tool_name:'Write',tool_input:{file_path:'backend/src/x.ts',content:'const apiKey = \"'+'q8Zk3Vn7Lp2Xw9Rt5Bm1Hc6Yd4Fs0Ja'+'\";'}}))" | node .claude/hooks/scan-secrets.mjs
# → deny (the message shows the rule and line, not the value)
```

## 4. `post-edit.mjs`: format and lint

After each edit of a `.ts/.tsx/.js/.mjs` file under `backend/` or `frontend/`, runs `eslint --fix` on that one file using that workspace's own config. Auto-fixable problems are fixed silently; remaining **errors** are sent back to Claude with file and line. Warnings are ignored (the project has two known ones). It skips build output, `node_modules`, `.d.ts` files and anything outside the two workspaces, and records the file for the Stop hook. No shell is used, so a file name cannot inject a command.

## 5. `verify-tests.mjs`: test verification

When Claude finishes a turn, and only if source files in `backend/` or `frontend/` changed since the last successful check, it runs for each changed workspace:

1. `tsc --noEmit`
2. `vitest related --run <changed files>` (only tests that import the changed files)

A failure goes back to Claude to fix (a run where the test setup file did not load, "Invalid Chai property", is retried once first). If Claude is stopped again right after, the hook lets it stop (no infinite loop). Backend tests use the dedicated `education_consultancy_test` database (configured in `backend/vitest.config.ts`), never your development or production database.

`related` follows imports, so a change to a central file (such as `app.ts` or a shared utility) selects most of the suite and can take several minutes. To skip for a session: `CLAUDE_HOOKS_SKIP_TESTS=1`.

## 6. Security log

Every deny, ask and verification result is appended as one JSON line to `.claude/logs/security.jsonl` (git-ignored, rotated at 1 MB):

```json
{"ts":"2026-11-18T07:12:44.120Z","hook":"guard-bash","action":"deny","tool":"Bash","rule":"docker-delete-data","target":"docker compose down -v"}
```

Secrets never reach the log: the command or path is run through the same detectors first (`[REDACTED:…]`), shortened to 200 characters, and secret matches are never stored, only the rule name. Review it with `tail -n 20 .claude/logs/security.jsonl`.

## Testing everything

```bash
node .claude/hooks/test-hooks.mjs --fast   # ~20 s: all PreToolUse/PostToolUse hooks, logging, efficiency
node .claude/hooks/test-hooks.mjs          # adds the Stop hook with real type checks and tests (several minutes)
```

The script feeds realistic payloads to every hook, as Claude Code does, and checks the decision: 100+ command cases (deny, ask, allow), a temporary git repository for the commit scan, 12 kinds of fake credentials, redaction in the log, timing, and a deliberately failing test for the Stop hook. It uses a throw-away log folder and cleans up its temporary files. Fake credentials are assembled at run time, so the test file itself contains none.

## Where it applies

`education-consultancy/.claude/settings.json` is the project configuration (commit it). If you open Claude Code from the parent folder (`Consultancy management system`), `../.claude/settings.json` forwards to the same scripts. Hooks are loaded when a session starts: **restart Claude Code (or open `/hooks`) after changing them.** Personal overrides go in `.claude/settings.local.json` (git-ignored).

## Limits (be aware)

- Pattern matching can be evaded by determined obfuscation (for example building a command from variables). These hooks are a safety net against mistakes, not a sandbox against a hostile actor. Keep real secrets out of reach (separate production credentials, least-privilege database users) and keep branch protection and CI checks on.
- `ask` needs someone to answer; in non-interactive runs it counts as a refusal.
- Secret detection is heuristic: it can miss unusual formats and occasionally flag a high-entropy test value. Add a path to `SCAN_EXEMPT` in `secrets.mjs` for a genuinely fake file.
