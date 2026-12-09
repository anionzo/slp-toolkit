import crypto from "node:crypto";
import type { ReportKind } from "./types.ts";

const VALID_REPORT_KINDS = new Set<ReportKind>([
  "RESULT",
  "CHALLENGE",
  "DECISION_REQUEST",
  "BLOCKED",
]);

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

const BASIC_AUTH_RE = /\b(Authorization\s*[:=]\s*["']?Basic\s+|Basic\s+)[A-Za-z0-9+/=]{8,}/gi;

const URL_CREDENTIALS_RE =
  /\b((?:https?|wss?|ftp|postgres(?:ql)?|mysql|redis|amqp):\/\/)([^:@/\s"'<>]{1,128}):([^@/\s"'<>]{1,256})@/gi;

const X_API_KEY_ESCAPED_JSON_RE =
  /(\\"x-api-key\\"\s*:\s*\\")((?:\\\\.|[^"\\]){4,})(\\")/gi;

const X_API_KEY_HEADER_RE =
  /((?:["']?x-api-key["']?)\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{6,})(["']?)/gi;

const PREFIXED_TOKEN_RE =
  /\b(?:itsap_[A-Za-z0-9_-]{8,}|pro_slp_[A-Za-z0-9._-]{6,}|slps_[A-Za-z0-9._-]{6,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16})\b/g;

const SECRET_KEY_PATTERN =
  "[A-Za-z0-9_.-]*(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|session[_-]?token|private[_-]?key|client[_-]?secret)[A-Za-z0-9_.-]*";

// Escaped JSON: \"password\":\"secret\" or \"api_key\": \"secret\"
const ESCAPED_JSON_SECRET_RE = new RegExp(
  `(\\\\"${SECRET_KEY_PATTERN}\\\\"\\s*:\\s*\\\\")((?:\\\\\\\\.|[^"\\\\]){1,})(\\\\")`,
  "gi",
);

// Quoted JSON / JS object: "password": "secret" or 'api_key': 'secret'
const QUOTED_JSON_SECRET_RE = new RegExp(
  `(["'])(${SECRET_KEY_PATTERN})\\1(\\s*:\\s*)(["'])((?:\\\\.|[^"'\\\\]){1,})\\4`,
  "gi",
);

// Plain key=value or key: value assignments (env, YAML, logs)
const ASSIGNMENT_SECRET_RE = new RegExp(
  `\\b(${SECRET_KEY_PATTERN})(\\s*[:=]\\s*)(["']?)([^\\s"',;}\\]\\)]{4,})(\\3)`,
  "gi",
);

export function sha256Hex(input: string | Uint8Array): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function isAlreadyRedacted(val: string): boolean {
  return val === "[REDACTED]" || val === "[REDACTED_PRIVATE_KEY]";
}

export function redactSecrets(input: string, knownSecrets: readonly string[] = []): string {
  let text = String(input ?? "");

  // 1. Dynamic known secrets first (sorted longest-first to avoid partial leaks)
  const uniqueSecrets = [...new Set(knownSecrets.filter((s) => typeof s === "string" && s.length >= 4))]
    .sort((a, b) => b.length - a.length);

  for (const secret of uniqueSecrets) {
    const variants = new Set<string>([secret]);
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped) variants.add(jsonEscaped);
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded) variants.add(encoded);
    } catch {
      // ignore invalid URI sequences
    }
    for (const v of variants) {
      if (v) text = text.split(v).join("[REDACTED]");
    }
  }

  // 2. PEM private key blocks
  text = text.replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]");

  // 3. URL embedded credentials (https://user:pass@host)
  text = text.replace(URL_CREDENTIALS_RE, (_m, scheme: string, user: string, pass: string) => {
    if (isAlreadyRedacted(pass)) return `${scheme}${user}:${pass}@`;
    return `${scheme}${user}:[REDACTED]@`;
  });

  // 4. Bearer & Basic auth headers
  text = text.replace(BEARER_RE, "$1[REDACTED]");
  text = text.replace(BASIC_AUTH_RE, "$1[REDACTED]");

  // 5. x-api-key headers / JSON / escaped JSON entries
  text = text.replace(X_API_KEY_ESCAPED_JSON_RE, (_m, pre: string, val: string, suf: string) => {
    if (isAlreadyRedacted(val)) return `${pre}${val}${suf}`;
    return `${pre}[REDACTED]${suf}`;
  });
  text = text.replace(X_API_KEY_HEADER_RE, "$1[REDACTED]$3");

  // 6. Known API key & SLP session token prefixes (itsap_*, pro_slp_*, slps_*, sk-*, ghp_*, github_pat_*, AKIA*)
  text = text.replace(PREFIXED_TOKEN_RE, "[REDACTED]");

  // 7. Escaped JSON secret fields (e.g. {\"api_key\":\"...\"})
  text = text.replace(ESCAPED_JSON_SECRET_RE, (_m, pre: string, val: string, suf: string) => {
    if (isAlreadyRedacted(val)) return `${pre}${val}${suf}`;
    return `${pre}[REDACTED]${suf}`;
  });

  // 8. Quoted JSON / object secret fields (e.g. {"password":"..."}, {"api_key":"..."})
  text = text.replace(
    QUOTED_JSON_SECRET_RE,
    (_m, kq: string, key: string, sep: string, vq: string, val: string) => {
      if (isAlreadyRedacted(val)) return `${kq}${key}${kq}${sep}${vq}${val}${vq}`;
      return `${kq}${key}${kq}${sep}${vq}[REDACTED]${vq}`;
    },
  );

  // 9. Generic password / secret / token assignments (env, YAML, logs)
  text = text.replace(
    ASSIGNMENT_SECRET_RE,
    (_m, key: string, sep: string, quote: string, val: string) => {
      if (isAlreadyRedacted(val)) {
        return `${key}${sep}${quote}${val}${quote}`;
      }
      return `${key}${sep}${quote}[REDACTED]${quote}`;
    },
  );

  return text;
}

export function redactValue<T>(value: T, knownSecrets: readonly string[] = []): T {
  if (typeof value === "string") {
    return redactSecrets(value, knownSecrets) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, knownSecrets)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v, knownSecrets);
    }
    return out as T;
  }
  return value;
}

export function collectEnvSecrets(env: Record<string, string | undefined>, extra: readonly string[] = []): string[] {
  const values = new Set<string>();
  for (const s of extra) {
    if (typeof s === "string" && s.length >= 4) values.add(s);
  }
  for (const [k, v] of Object.entries(env)) {
    if (!v || v.length < 8) continue;
    if (/(?:key|token|secret|password|passwd|auth)/i.test(k)) {
      values.add(v);
    }
  }
  return [...values];
}

export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/\\\\]*")
    .replace(/\?/g, "[^/\\\\]");
  return new RegExp(`^${escaped}$`);
}

export function matchesReportPattern(fileName: string, pattern = "*-report.md"): boolean {
  if (!fileName || fileName.includes("/") || fileName.includes("\\")) return false;
  return globToRegExp(pattern).test(fileName);
}

export interface ParsedSixSectionReport {
  title: string;
  reportKind: ReportKind;
  sections: Record<1 | 2 | 3 | 4 | 5 | 6, string>;
  baseSha?: string;
  candidateSha?: string;
  branch?: string;
  issueKey?: string;
}

/**
 * Strict parser for the SLP 6-section report format:
 * - Must contain `Loại: RESULT | CHALLENGE | DECISION_REQUEST | BLOCKED` near the header
 * - Must contain all six headings `## 1.` through `## 6.` in ascending order
 */
export function parseSixSectionReport(rawMarkdown: string): ParsedSixSectionReport | null {
  const text = rawMarkdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");

  let title = "";
  let reportKind: ReportKind | null = null;
  let kindLineIdx = -1;

  for (let i = 0; i < Math.min(lines.length, 25); i++) {
    const trimmed = lines[i].trim();
    if (!title && trimmed.startsWith("# ")) {
      title = trimmed.slice(2).trim();
    }
    const kindMatch = trimmed.match(/^(?:\*\*)?Loại(?:\*\*)?\s*:\s*([A-Z_]+)\s*$/);
    if (kindMatch) {
      const candidate = kindMatch[1] as ReportKind;
      if (VALID_REPORT_KINDS.has(candidate)) {
        reportKind = candidate;
        kindLineIdx = i;
        break;
      }
    }
  }

  if (!reportKind || kindLineIdx < 0) return null;

  const sectionIndices: Partial<Record<1 | 2 | 3 | 4 | 5 | 6, number>> = {};
  let expected = 1;
  for (let i = kindLineIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const match = trimmed.match(/^##\s+([1-6])\.\s+\S+/);
    if (match) {
      const num = Number(match[1]) as 1 | 2 | 3 | 4 | 5 | 6;
      if (num === expected) {
        sectionIndices[num] = i;
        expected += 1;
        if (expected > 6) break;
      }
    }
  }

  if (expected <= 6) return null;

  const sections = {} as Record<1 | 2 | 3 | 4 | 5 | 6, string>;
  for (let n = 1 as 1 | 2 | 3 | 4 | 5 | 6; n <= 6; n = (n + 1) as 1 | 2 | 3 | 4 | 5 | 6) {
    const start = (sectionIndices[n] as number) + 1;
    const end = n < 6 ? (sectionIndices[(n + 1) as 1 | 2 | 3 | 4 | 5 | 6] as number) : lines.length;
    sections[n] = lines.slice(start, end).join("\n").trim();
  }

  const sec2 = sections[2];
  const baseMatch = sec2.match(/base\s+SHA\s*:\s*`?([0-9a-f]{7,40})`?/i);
  const candMatch = sec2.match(/candidate\s+SHA\s*:\s*`?([0-9a-f]{7,40})`?/i);
  const branchMatch = sec2.match(/branch\s*:\s*`?([^\s·`]+)`?/i);
  const issueMatch = `${title}\n${sections[1]}\n${sec2}`.match(/\b([A-Z][A-Z0-9]+-[0-9]+)\b/);

  return {
    title: title || `SLP ${reportKind} report`,
    reportKind,
    sections,
    baseSha: baseMatch?.[1],
    candidateSha: candMatch?.[1],
    branch: branchMatch?.[1],
    issueKey: issueMatch?.[1],
  };
}
