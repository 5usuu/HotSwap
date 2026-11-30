const SECRET_PATTERNS = [
  {
    name: 'PEM_KEY',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => '[REDACTED:PEM_KEY]',
  },
  {
    name: 'ANTHROPIC_KEY',
    regex: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
    replace: () => '[REDACTED:ANTHROPIC_KEY]',
  },
  {
    name: 'OPENAI_OR_SK_KEY',
    regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    replace: () => '[REDACTED:API_KEY]',
  },
  {
    name: 'GITHUB_TOKEN',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
    replace: () => '[REDACTED:GITHUB_TOKEN]',
  },
  {
    name: 'GITHUB_PAT',
    regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: () => '[REDACTED:GITHUB_PAT]',
  },
  {
    name: 'GOOGLE_API_KEY',
    regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replace: () => '[REDACTED:GOOGLE_API_KEY]',
  },
  {
    name: 'AWS_ACCESS_KEY',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: () => '[REDACTED:AWS_ACCESS_KEY]',
  },
  {
    name: 'SLACK_TOKEN',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replace: () => '[REDACTED:SLACK_TOKEN]',
  },
  {
    name: 'BEARER_TOKEN',
    regex: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
    replace: (_m, prefix) => `${prefix} [REDACTED:BEARER_TOKEN]`,
  },
  {
    name: 'ENV_SECRET',
    regex: /^(\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY)[A-Z0-9_]*\s*=\s*)(['"]?)([^\r\n'"]{6,})\2/gim,
    replace: (_m, lhs, quote) => `${lhs}${quote}[REDACTED:ENV_SECRET]${quote}`,
  },
];

/**
 * Scrub common API keys, bearer tokens, private keys, and .env secrets before persisting logs/handoffs.
 */
export function redactSecrets(input) {
  if (typeof input !== 'string' || !input) return '';
  let out = input;
  for (const rule of SECRET_PATTERNS) {
    out = out.replace(rule.regex, rule.replace);
  }
  return out;
}
