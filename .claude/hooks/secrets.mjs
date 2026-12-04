// Secret detection rules. Matches are never returned or logged: callers get rule names and line numbers only.
export const RULES = [
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY-----/ },
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{50,}\b/ },
  { id: 'anthropic-or-openai-key', re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}\b/ },
  { id: 'brevo-api-key', re: /\bxkeysib-[A-Za-z0-9-]{20,}\b/ },
  { id: 'brevo-smtp-key', re: /\bxsmtpsib-[A-Za-z0-9-]{20,}\b/ },
  { id: 'razorpay-live-key', re: /\brzp_live_[A-Za-z0-9]{10,}\b/ },
  { id: 'collegedb-key', re: /\bcdb_[a-f0-9]{32,64}\b/ },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { id: 'sentry-dsn-with-key', re: /https:\/\/[a-f0-9]{16,}@[\w.-]*sentry\.io\/\d+/ },
  {
    // Any URL with a password in it: database URIs, https://user:token@github.com/..., ftp://, amqp://, and so on.
    id: 'url-with-credentials',
    re: /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s:@/'"`]+:([^\s@/'"`]+)@/i,
    value: 1,
  },
  {
    id: 'hard-coded-credential',
    re: /\b[\w.-]*(?:secret|passw(?:or)?d|token|api[_-]?key|private[_-]?key|access[_-]?key)[\w.-]*["']?\s*[:=]\s*["'`]([^"'`\s]{20,})["'`]/i,
    value: 1,
    entropy: 3.4,
  },
];

// Obvious placeholders and references are not secrets.
const PLACEHOLDER = /replace|example|your[_-]|xxx|changeme|placeholder|dummy|sample|<[^>]+>|\$\{|\$\(|process\.env|USER:PASSWORD|password@|\.\.\.|…|redacted|^\*+$|test[-_]|^(?:pass(?:word)?|pwd|secret|token)$/i;

export function shannon(s) {
  const counts = {};
  for (const c of s) counts[c] = (counts[c] ?? 0) + 1;
  return -Object.values(counts).reduce((sum, n) => sum + (n / s.length) * Math.log2(n / s.length), 0);
}

// Files whose content is intentionally fake or public: examples, tests, docs, lockfiles.
export const SCAN_EXEMPT = /(^|\/)(tests?|__tests__|e2e|docs)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.example(\.\w+)?$|(^|\/)vitest\.config|package-lock\.json$|\.md$|(^|\/)\.claude\/hooks\/test-hooks\.mjs$/;

// Returns [{ rule, line }] for every likely secret in the text.
export function scanText(text) {
  const hits = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.length > 2000) line = line.slice(0, 2000);
    for (const rule of RULES) {
      const m = rule.re.exec(line);
      if (!m) continue;
      const value = rule.value ? m[rule.value] : m[0];
      if (rule.value && (PLACEHOLDER.test(value) || PLACEHOLDER.test(line.slice(Math.max(0, m.index - 20), m.index + 5)))) continue;
      if (rule.entropy && shannon(value) < rule.entropy) continue;
      hits.push({ rule: rule.id, line: i + 1 });
      break;
    }
  });
  return hits;
}

// Replaces anything secret-looking, so logs and messages can show a command without exposing it.
export function redact(text) {
  let out = text;
  for (const rule of RULES) {
    const g = new RegExp(rule.re.source, rule.re.flags.replace('g', '') + 'g');
    out = out.replace(g, (match, ...groups) => {
      const value = rule.value ? groups[rule.value - 1] : match;
      if (rule.value && (PLACEHOLDER.test(value) || (rule.entropy && shannon(value) < rule.entropy))) return match;
      return rule.value ? match.replace(value, '[REDACTED]') : `[REDACTED:${rule.id}]`;
    });
  }
  return out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[REDACTED]');
}
