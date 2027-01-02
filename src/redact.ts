// Secret redaction for local logs and transcripts: tokens, keys, passwords and login URLs never reach a file.
const SECRET = [
  /\b(sk-(?:ant|proj|live|test)?-?[\w-]{16,})/g, /\b(gh[pousr]_[A-Za-z0-9]{20,})/g, /\b(xox[abpr]-[\w-]{10,})/g,
  /\b(github_pat_\w{20,})/g, /\b(glpat-[\w-]{15,})/g, /\b(npm_[A-Za-z0-9]{30,})/g, /\b(hf_[A-Za-z0-9]{25,})/g, /\b([rs]k_(?:live|test)_\w{10,})/g,
  /\b(AIza[\w-]{30,})/g, /\b(AQ\.[\w.-]{20,})/g, /\b(ya29\.[\w.-]{20,})/g, /\b(GOCSPX-[\w-]{15,})/g,
  /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g, /\b(eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[\w.~+\/-]{16,}=*/g, /\b[a-z][a-z0-9+.-]*:\/\/[^\s:\/@]+:[^\s\/@]+@/gi,
  /((?:password|passwd|secret|token|api[_-]?key|access[_-]?key)["']?\s*[:=：]\s*)(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\S+)/gi, /\b[0-9a-f]{32,}\b/gi,
  /\bm_[A-Za-z0-9_-]{24,}\b/g, /\bHUB_TOKEN\s*[:=：]\s*\S+/g,
];
export function redact(s: string): string {
  let out = s.replace(/[\w.+-]{2000,}/g, "[REDACTED]");
  out = out.replace(/(\bhttps?:\/\/(?:[\w.-]+|\[[\da-f:.]+\])(?::\d+)?\/login\?)([^\s"'`<>()[\]#*]+)/gi,
    (_url, endpoint, query) => endpoint + query.replace(/(^|&)(cli=)[^&]+?(?=&|[.,;:!?]{0,3}$)/gi, "$1$2[REDACTED]"));
  for (const re of SECRET) out = out.replace(re, (_m, g1) => (typeof g1 === "string" && /[:=：]\s*$/.test(g1) ? `${g1}[REDACTED]` : "[REDACTED]"));
  return out.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]");
}
