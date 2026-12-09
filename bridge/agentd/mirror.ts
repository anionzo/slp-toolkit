import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CloudClient } from "./cloudClient.ts";
import { redactSecrets, sha256Hex } from "./redact.ts";
import type { DurableSpool, TimedOutMirrorOperation } from "./spool.ts";
import {
  DEFAULT_MIRROR_MAX_FILE_BYTES,
  DEFAULT_MIRROR_OPERATION_TIMEOUT_MS,
  MIRROR_ALLOWED_DIRS,
  MIRROR_MAX_PATH_DEPTH,
  MIRROR_MAX_PATH_LENGTH,
  type MirrorBindingConfig,
  type MirrorBindingRecord,
  type MirrorBindingStatusDto,
  type MirrorEntityType,
  type MirrorLocalState,
  type MirrorObjectRecord,
  type MirrorOperationKind,
  type MirrorPullAckItemDto,
  type MirrorPullItemDto,
  type MirrorPushChangeDto,
  type MirrorPushItemResultDto,
  type MirrorReconcileLocalFileDto,
  type MirrorServerSyncState,
} from "./types.ts";

const KNOWNS_PATH_RE = /^(tasks|docs|memory|decisions)\/[a-zA-Z0-9._/-]+\.md$/;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

export class MirrorSecurityError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MirrorSecurityError";
    this.code = code;
  }
}

export class MirrorStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MirrorStateError";
  }
}

export type MirrorLocalEvent =
  | { type: "remote_rev_changed" }
  | { type: "local_changed" }
  | { type: "begin_pull"; localBackupSaved?: boolean }
  | { type: "pull_completed"; fileWriteOk: boolean; pullAckOk: boolean }
  | { type: "begin_push" }
  | { type: "push_acked"; serverAckOk: boolean }
  | { type: "push_conflict" }
  | { type: "operation_failed"; reason: string }
  | { type: "operation_timeout" }
  | { type: "retry_pull"; lastOperation: MirrorOperationKind | null; localBackupSaved?: boolean }
  | { type: "retry_push"; lastOperation: MirrorOperationKind | null };

/**
 * Pure explicit statechart transition function for local mirror object working state.
 * Enforces forbidden transitions:
 * - pushing -> in_sync without serverAckOk
 * - pulling -> in_sync without fileWriteOk && pullAckOk
 * - local_dirty -> pulling without localBackupSaved
 * - overlapping pulling/pushing operations (Invariant 7)
 */
export function transitionMirrorLocalState(
  current: MirrorLocalState,
  event: MirrorLocalEvent,
): MirrorLocalState {
  switch (current) {
    case "in_sync": {
      if (event.type === "remote_rev_changed") return "remote_dirty";
      if (event.type === "local_changed") return "local_dirty";
      break;
    }
    case "remote_dirty": {
      if (event.type === "remote_rev_changed") return "remote_dirty";
      if (event.type === "local_changed") return "local_dirty";
      if (event.type === "begin_pull") return "pulling";
      break;
    }
    case "local_dirty": {
      if (event.type === "local_changed") return "local_dirty";
      if (event.type === "remote_rev_changed") return "local_dirty";
      if (event.type === "begin_push") return "pushing";
      if (event.type === "begin_pull") {
        if (event.localBackupSaved !== true) {
          throw new MirrorStateError(
            "Forbidden mirror transition: 'local_dirty' -> 'pulling' requires localBackupSaved=true",
          );
        }
        return "pulling";
      }
      break;
    }
    case "pulling": {
      if (event.type === "pull_completed") {
        if (event.fileWriteOk !== true || event.pullAckOk !== true) {
          throw new MirrorStateError(
            "Forbidden mirror transition: 'pulling' -> 'in_sync' requires fileWriteOk=true and pullAckOk=true",
          );
        }
        return "in_sync";
      }
      if (event.type === "operation_failed" || event.type === "operation_timeout") {
        return "error";
      }
      break;
    }
    case "pushing": {
      if (event.type === "push_acked") {
        if (event.serverAckOk !== true) {
          throw new MirrorStateError(
            "Forbidden mirror transition: 'pushing' -> 'in_sync' requires serverAckOk=true",
          );
        }
        return "in_sync";
      }
      if (event.type === "push_conflict") return "local_dirty";
      if (event.type === "operation_failed" || event.type === "operation_timeout") {
        return "error";
      }
      break;
    }
    case "error": {
      if (event.type === "retry_pull") {
        if (event.lastOperation === "pull" || event.localBackupSaved === true) {
          return "pulling";
        }
        throw new MirrorStateError(
          "Forbidden mirror transition: 'error' -> 'pulling' requires lastOperation='pull' or localBackupSaved=true",
        );
      }
      if (event.type === "retry_push") {
        if (event.lastOperation === "push") {
          return "pushing";
        }
        throw new MirrorStateError(
          "Forbidden mirror transition: 'error' -> 'pushing' requires lastOperation='push'",
        );
      }
      if (event.type === "local_changed") return "local_dirty";
      if (event.type === "remote_rev_changed") return "remote_dirty";
      break;
    }
    default: {
      const _exhaustive: never = current;
      throw new MirrorStateError(`Unknown mirror local state: ${String(_exhaustive)}`);
    }
  }

  throw new MirrorStateError(
    `Forbidden mirror local state transition: '${current}' --(${event.type})--> ?`,
  );
}

export function normalizeCanonicalContent(raw: string): string {
  const lf = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return lf.endsWith("\n") ? lf : `${lf}\n`;
}

function formatFrontmatterValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  return JSON.stringify(value);
}

function stripYamlComment(raw: string): string {
  let quote: 'single' | 'double' | null = null;
  let escaped = false;
  let depth = 0;
  let seenNonspace = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === 'double') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === 'single') {
      if (ch === "'") {
        if (raw[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
    if (ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === '"' || ch === "'") {
      let opens = !seenNonspace;
      if (!opens && depth > 0) {
        for (let j = i - 1; j >= 0; j--) {
          if (/\s/.test(raw[j])) continue;
          opens = raw[j] === '[' || raw[j] === '{' || raw[j] === ',' || raw[j] === ':';
          break;
        }
      }
      if (opens) quote = ch === '"' ? 'double' : 'single';
    }
    if (!/\s/.test(ch)) seenNonspace = true;
  }
  return raw;
}

function splitFlowArrayItems(inner: string): string[] | null {
  if (inner.trim() === '') return [];
  const items: string[] = [];
  let itemStart = 0;
  let atItemStart = true;
  let quote: 'single' | 'double' | null = null;
  let escaped = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote === 'double') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === 'single') {
      if (ch === "'") {
        if (inner[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === ',') {
      items.push(inner.slice(itemStart, i));
      itemStart = i + 1;
      atItemStart = true;
      continue;
    }
    if (!atItemStart) continue;
    if (ch === '"' || ch === "'") {
      quote = ch === '"' ? 'double' : 'single';
      atItemStart = false;
    } else if (!/\s/.test(ch)) {
      atItemStart = false;
    }
  }
  if (quote !== null) return null;
  items.push(inner.slice(itemStart));
  if (items.some((item) => item.trim() === '')) return null;
  return items;
}

function parseYamlFlowArray(trimmed: string): unknown[] | null {
  if (!trimmed.endsWith(']')) return null;
  const items = splitFlowArrayItems(trimmed.slice(1, -1));
  if (!items) return null;
  const values: unknown[] = [];
  for (const item of items) {
    const scalar = item.trim();
    if (scalar.startsWith('[') || scalar.startsWith('{')) return null;
    values.push(parseFrontmatterValue(scalar));
  }
  return values;
}

function parseFrontmatterValue(raw: string): unknown {
  const trimmed = stripYamlComment(raw).trim();
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  if (trimmed.startsWith('"') || trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      if (trimmed.startsWith('[')) {
        const flowArray = parseYamlFlowArray(trimmed);
        if (flowArray !== null) return flowArray;
      }
      return trimmed;
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseBlockSequenceScalar(raw: string): unknown {
  const trimmed = stripYamlComment(raw).trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) return trimmed;
  return parseFrontmatterValue(trimmed);
}

function parseFrontmatterBlock(fmRaw: string): Record<string, unknown> {
  const frontmatter: Record<string, unknown> = {};
  const lines = fmRaw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^\s/.test(line)) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    const val = trimmed.slice(colon + 1);
    if (!key) continue;

    if (stripYamlComment(val).trim() !== '') {
      frontmatter[key] = parseFrontmatterValue(val);
      continue;
    }

    const items: string[] = [];
    let j = i + 1;
    let itemIndent: number | null = null;
    let unsupported = false;
    while (j < lines.length) {
      const itemLine = lines[j];
      const itemTrimmed = itemLine.trim();
      if (!itemTrimmed || itemTrimmed.startsWith('#')) {
        j += 1;
        continue;
      }
      if (!/^\s/.test(itemLine)) break;
      const indent = itemLine.length - itemLine.trimStart().length;
      if (itemTrimmed === '-' || itemTrimmed.startsWith('- ')) {
        if (itemIndent === null) itemIndent = indent;
        if (indent !== itemIndent) {
          unsupported = true;
          break;
        }
        items.push(itemTrimmed === '-' ? '' : itemTrimmed.slice(1).trim());
        j += 1;
        continue;
      }
      unsupported = true;
      break;
    }

    if (!unsupported && items.length > 0) {
      frontmatter[key] = items.map((item) => (item === '' ? null : parseBlockSequenceScalar(item)));
      i = j - 1;
    } else {
      frontmatter[key] = null;
    }
  }
  return frontmatter;
}

export function formatCanonicalFrontmatter(fields: Record<string, unknown>): string {
  return Object.keys(fields)
    .sort((a, b) => a.localeCompare(b))
    .map((key) => `${key}: ${formatFrontmatterValue(fields[key])}`)
    .join("\n");
}

export function parseFrontmatterFields(canonicalContent: string): Record<string, unknown> {
  const frontmatter: Record<string, unknown> = {};
  if (!canonicalContent.startsWith("---\n")) return frontmatter;
  const endIdx = canonicalContent.indexOf("\n---", 4);
  if (endIdx === -1) return frontmatter;
  const afterClose = canonicalContent.slice(endIdx + 4);
  if (afterClose !== "" && !afterClose.startsWith("\n")) return frontmatter;
  const fmRaw = canonicalContent.slice(4, endIdx);
  Object.assign(frontmatter, parseFrontmatterBlock(fmRaw));
  return frontmatter;
}

export function extractFrontmatter(canonicalContent: string): string {
  const fields = parseFrontmatterFields(canonicalContent);
  return Object.keys(fields).length > 0 ? formatCanonicalFrontmatter(fields) : "";
}

export function computeCanonicalHashes(rawContent: string): {
  canonicalContent: string;
  fileHash: string;
  frontmatterHash: string;
} {
  const canonicalContent = normalizeCanonicalContent(rawContent);
  const frontmatter = extractFrontmatter(canonicalContent);
  return {
    canonicalContent,
    fileHash: sha256Hex(canonicalContent),
    frontmatterHash: sha256Hex(frontmatter),
  };
}

export function entityTypeFromKnownsPath(knownsPath: string): MirrorEntityType {
  if (knownsPath.startsWith("tasks/")) return "issue";
  if (knownsPath.startsWith("docs/")) return "document";
  if (knownsPath.startsWith("memory/")) return "memory";
  if (knownsPath.startsWith("decisions/")) return "decision";
  throw new MirrorSecurityError(
    "invalid_knowns_path_prefix",
    `Unsupported knownsPath directory: ${knownsPath}`,
  );
}

export function extractKnownsId(knownsPath: string, canonicalContent: string): string {
  const fields = parseFrontmatterFields(canonicalContent);
  for (const candidateKey of ["knownsId", "taskId", "key", "id"] as const) {
    const val = fields[candidateKey];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  const slashIdx = knownsPath.indexOf("/");
  const withoutDir = slashIdx >= 0 ? knownsPath.slice(slashIdx + 1) : knownsPath;
  return withoutDir.replace(/\.md$/, "");
}

export function validateKnownsPath(knownsPath: string): {
  knownsPath: string;
  segments: string[];
  entityType: MirrorEntityType;
} {
  if (typeof knownsPath !== "string" || knownsPath.length === 0) {
    throw new MirrorSecurityError("empty_path", "knownsPath must be a non-empty string");
  }
  if (knownsPath.includes("\0")) {
    throw new MirrorSecurityError("nul_byte_in_path", "knownsPath must not contain NUL bytes");
  }
  if (knownsPath.includes("\\")) {
    throw new MirrorSecurityError("backslash_in_path", "knownsPath must use POSIX forward slashes");
  }
  if (knownsPath.startsWith("/")) {
    throw new MirrorSecurityError("absolute_path", "knownsPath must be a relative POSIX path");
  }
  if (knownsPath.length > MIRROR_MAX_PATH_LENGTH) {
    throw new MirrorSecurityError(
      "path_too_long",
      `knownsPath exceeds ${MIRROR_MAX_PATH_LENGTH} characters`,
    );
  }

  const segments = knownsPath.split("/");
  if (segments.length > MIRROR_MAX_PATH_DEPTH) {
    throw new MirrorSecurityError(
      "path_too_deep",
      `knownsPath depth ${segments.length} exceeds maximum ${MIRROR_MAX_PATH_DEPTH}`,
    );
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new MirrorSecurityError(
        "path_traversal",
        `knownsPath contains forbidden segment '${seg}'`,
      );
    }
  }
  if (!KNOWNS_PATH_RE.test(knownsPath)) {
    throw new MirrorSecurityError(
      "invalid_path_format",
      `knownsPath does not match allowed pattern: ${knownsPath}`,
    );
  }

  return {
    knownsPath,
    segments,
    entityType: entityTypeFromKnownsPath(knownsPath),
  };
}

export function isPathInsideOrEqual(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === "object" && (err as NodeJS.ErrnoException).code === code);
}

function splitSubpath(baseReal: string, fullPath: string): string[] {
  if (fullPath === baseReal) return [];
  const prefix = baseReal.endsWith(path.sep) ? baseReal : `${baseReal}${path.sep}`;
  if (!fullPath.startsWith(prefix)) {
    throw new MirrorSecurityError(
      "path_outside_root",
      `Path '${fullPath}' escapes root '${baseReal}'`,
    );
  }
  return fullPath.slice(prefix.length).split(path.sep).filter(Boolean);
}

/**
 * Validates that `knownsRoot` is contained inside (or equal to) `repoPath`,
 * preventing `/repo` vs `/repo-evil` prefix tricks and symlink escapes.
 */
export function validateKnownsRoot(
  repoPath: string,
  knownsRoot: string,
  options: { createIfMissing?: boolean } = {},
): { repoReal: string; knownsReal: string; exists: boolean } {
  if (!repoPath || repoPath.includes("\0")) {
    throw new MirrorSecurityError("invalid_repo_path", "repoPath is empty or contains NUL");
  }
  if (!knownsRoot || knownsRoot.includes("\0")) {
    throw new MirrorSecurityError("invalid_knowns_root", "knownsRoot is empty or contains NUL");
  }

  let repoReal: string;
  try {
    const st = fs.statSync(repoPath);
    if (!st.isDirectory()) {
      throw new MirrorSecurityError("repo_not_directory", `repoPath is not a directory: ${repoPath}`);
    }
    repoReal = fs.realpathSync(repoPath);
  } catch (err) {
    if (err instanceof MirrorSecurityError) throw err;
    throw new MirrorSecurityError("repo_not_found", `repoPath cannot be accessed: ${repoPath}`);
  }

  const resolvedRoot = path.resolve(repoPath, knownsRoot);

  // Check if knownsRoot already exists
  let rootLstat: fs.Stats | null = null;
  try {
    rootLstat = fs.lstatSync(resolvedRoot);
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) {
      throw new MirrorSecurityError("knowns_root_stat_failed", `Cannot stat knownsRoot: ${resolvedRoot}`);
    }
  }

  if (rootLstat !== null) {
    if (rootLstat.isSymbolicLink()) {
      throw new MirrorSecurityError(
        "symlink_not_allowed",
        `knownsRoot must not be a symbolic link: ${resolvedRoot}`,
      );
    }
    if (!rootLstat.isDirectory()) {
      throw new MirrorSecurityError(
        "knowns_root_not_directory",
        `knownsRoot is not a directory: ${resolvedRoot}`,
      );
    }
    const knownsReal = fs.realpathSync(resolvedRoot);
    if (!isPathInsideOrEqual(repoReal, knownsReal)) {
      throw new MirrorSecurityError(
        "knowns_root_outside_repo",
        `knownsRoot '${knownsReal}' is outside repoPath '${repoReal}'`,
      );
    }

    // Verify no symlink exists along any component strictly inside repoReal -> knownsReal
    const subSegments = splitSubpath(repoReal, knownsReal);
    let curr = repoReal;
    for (const seg of subSegments) {
      curr = path.join(curr, seg);
      const st = fs.lstatSync(curr);
      if (st.isSymbolicLink()) {
        throw new MirrorSecurityError(
          "symlink_not_allowed",
          `Symlink component rejected inside repoPath: ${curr}`,
        );
      }
      if (!st.isDirectory()) {
        throw new MirrorSecurityError(
          "not_a_directory",
          `Non-directory component inside knownsRoot path: ${curr}`,
        );
      }
    }

    return { repoReal, knownsReal, exists: true };
  }

  // knownsRoot does not exist yet: walk up to nearest existing ancestor and verify containment before creating anything
  let ancestor = resolvedRoot;
  const missingSegments: string[] = [];
  while (true) {
    try {
      fs.lstatSync(ancestor);
      break;
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        throw new MirrorSecurityError("knowns_root_stat_failed", `Cannot inspect ancestor: ${ancestor}`);
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        throw new MirrorSecurityError("knowns_root_outside_repo", `No existing ancestor for ${resolvedRoot}`);
      }
      missingSegments.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }

  const ancestorReal = fs.realpathSync(ancestor);
  const candidateReal = path.resolve(ancestorReal, ...missingSegments);
  if (!isPathInsideOrEqual(repoReal, candidateReal)) {
    throw new MirrorSecurityError(
      "knowns_root_outside_repo",
      `knownsRoot '${candidateReal}' is outside repoPath '${repoReal}'`,
    );
  }
  const ancestorLstat = fs.lstatSync(ancestor);
  if (ancestorLstat.isSymbolicLink() && ancestorReal !== repoReal) {
    throw new MirrorSecurityError(
      "symlink_not_allowed",
      `Symlink ancestor rejected for knownsRoot: ${ancestor}`,
    );
  }

  // Walk all existing components below repoReal to ensure none are symlinks
  const relSegments = splitSubpath(repoReal, candidateReal);
  let curr = repoReal;
  for (const seg of relSegments) {
    curr = path.join(curr, seg);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(curr);
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        throw new MirrorSecurityError("knowns_root_stat_failed", `Cannot stat component: ${curr}`);
      }
    }
    if (st !== null) {
      if (st.isSymbolicLink()) {
        throw new MirrorSecurityError(
          "symlink_not_allowed",
          `Symlink component rejected inside repoPath: ${curr}`,
        );
      }
      if (!st.isDirectory()) {
        throw new MirrorSecurityError("not_a_directory", `Non-directory component: ${curr}`);
      }
    } else if (options.createIfMissing) {
      fs.mkdirSync(curr);
      const createdSt = fs.lstatSync(curr);
      if (createdSt.isSymbolicLink() || !createdSt.isDirectory()) {
        throw new MirrorSecurityError("knowns_root_create_failed", `Created component invalid: ${curr}`);
      }
      const createdReal = fs.realpathSync(curr);
      if (!isPathInsideOrEqual(repoReal, createdReal)) {
        throw new MirrorSecurityError(
          "knowns_root_outside_repo",
          `Created component '${createdReal}' escaped repoPath '${repoReal}'`,
        );
      }
    }
  }

  if (options.createIfMissing) {
    const knownsReal = fs.realpathSync(curr);
    if (!isPathInsideOrEqual(repoReal, knownsReal)) {
      throw new MirrorSecurityError(
        "knowns_root_outside_repo",
        `knownsRoot '${knownsReal}' escaped repoPath '${repoReal}'`,
      );
    }
    return { repoReal, knownsReal, exists: true };
  }

  return { repoReal, knownsReal: candidateReal, exists: false };
}

/**
 * Resolves and validates a target file path inside `knownsRoot`, inspecting EVERY path component
 * with `lstatSync` to reject symlinks and confirming `realpath` containment within `knownsRoot`.
 */
export function resolveSafeMirrorTarget(
  repoPath: string,
  knownsRoot: string,
  knownsPath: string,
  options: { createRootIfMissing?: boolean; createParents?: boolean } = {},
): {
  rootReal: string;
  parentReal: string;
  targetPath: string;
  exists: boolean;
  entityType: MirrorEntityType;
} {
  const validated = validateKnownsPath(knownsPath);
  const rootInfo = validateKnownsRoot(repoPath, knownsRoot, {
    createIfMissing: options.createRootIfMissing,
  });

  const rootReal = rootInfo.knownsReal;
  const dirSegments = validated.segments.slice(0, -1);
  const fileName = validated.segments[validated.segments.length - 1];

  let curr = rootReal;
  let parentExists = rootInfo.exists;
  let lastExistingReal = rootReal;

  for (const seg of dirSegments) {
    curr = path.join(curr, seg);
    if (!parentExists) {
      if (options.createParents) {
        fs.mkdirSync(curr);
        const createdSt = fs.lstatSync(curr);
        if (createdSt.isSymbolicLink() || !createdSt.isDirectory()) {
          throw new MirrorSecurityError("invalid_directory", `Created directory invalid: ${curr}`);
        }
        const createdReal = fs.realpathSync(curr);
        if (!isPathInsideOrEqual(rootReal, createdReal)) {
          throw new MirrorSecurityError(
            "symlink_escape",
            `Directory '${createdReal}' escaped knownsRoot '${rootReal}'`,
          );
        }
        lastExistingReal = createdReal;
        parentExists = true;
      }
      continue;
    }

    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(curr);
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        throw new MirrorSecurityError("stat_failed", `Cannot inspect path component: ${curr}`);
      }
    }

    if (st !== null) {
      if (st.isSymbolicLink()) {
        throw new MirrorSecurityError(
          "symlink_not_allowed",
          `Symlink directory rejected inside knownsRoot: ${curr}`,
        );
      }
      if (!st.isDirectory()) {
        throw new MirrorSecurityError("not_a_directory", `Expected directory at: ${curr}`);
      }
      const dirReal = fs.realpathSync(curr);
      if (!isPathInsideOrEqual(rootReal, dirReal)) {
        throw new MirrorSecurityError(
          "symlink_escape",
          `Directory '${dirReal}' escaped knownsRoot '${rootReal}'`,
        );
      }
      lastExistingReal = dirReal;
    } else if (options.createParents) {
      fs.mkdirSync(curr);
      const createdSt = fs.lstatSync(curr);
      if (createdSt.isSymbolicLink() || !createdSt.isDirectory()) {
        throw new MirrorSecurityError("invalid_directory", `Created directory invalid: ${curr}`);
      }
      const createdReal = fs.realpathSync(curr);
      if (!isPathInsideOrEqual(rootReal, createdReal)) {
        throw new MirrorSecurityError(
          "symlink_escape",
          `Directory '${createdReal}' escaped knownsRoot '${rootReal}'`,
        );
      }
      lastExistingReal = createdReal;
    } else {
      parentExists = false;
    }
  }

  const targetPath = path.join(curr, fileName);
  if (!parentExists) {
    return {
      rootReal,
      parentReal: lastExistingReal,
      targetPath,
      exists: false,
      entityType: validated.entityType,
    };
  }

  let targetSt: fs.Stats | null = null;
  try {
    targetSt = fs.lstatSync(targetPath);
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) {
      throw new MirrorSecurityError("stat_failed", `Cannot inspect target file: ${targetPath}`);
    }
  }

  if (targetSt !== null) {
    if (targetSt.isSymbolicLink()) {
      throw new MirrorSecurityError(
        "symlink_not_allowed",
        `Symlink file rejected inside knownsRoot: ${targetPath}`,
      );
    }
    if (!targetSt.isFile()) {
      throw new MirrorSecurityError(
        "not_a_regular_file",
        `Mirror target is not a regular file: ${targetPath}`,
      );
    }
    const targetReal = fs.realpathSync(targetPath);
    if (!isPathInsideOrEqual(rootReal, targetReal)) {
      throw new MirrorSecurityError(
        "symlink_escape",
        `Target '${targetReal}' escaped knownsRoot '${rootReal}'`,
      );
    }
    return {
      rootReal,
      parentReal: lastExistingReal,
      targetPath,
      exists: true,
      entityType: validated.entityType,
    };
  }

  return {
    rootReal,
    parentReal: lastExistingReal,
    targetPath,
    exists: false,
    entityType: validated.entityType,
  };
}

export function validateMirrorContentBytes(
  bytes: Uint8Array,
  maxBytes: number = DEFAULT_MIRROR_MAX_FILE_BYTES,
): string {
  if (bytes.byteLength > maxBytes) {
    throw new MirrorSecurityError(
      "file_too_large",
      `Mirror file size ${bytes.byteLength} exceeds maximum ${maxBytes} bytes`,
    );
  }
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) {
      throw new MirrorSecurityError(
        "binary_or_nul_byte",
        "Mirror file contains NUL byte (binary content rejected)",
      );
    }
  }
  try {
    return UTF8_FATAL_DECODER.decode(bytes);
  } catch {
    throw new MirrorSecurityError("invalid_utf8", "Mirror file is not valid UTF-8 text");
  }
}

export function validateMirrorContentText(
  content: string,
  maxBytes: number = DEFAULT_MIRROR_MAX_FILE_BYTES,
): string {
  if (typeof content !== "string") {
    throw new MirrorSecurityError("invalid_content", "Mirror content must be a string");
  }
  const byteLen = Buffer.byteLength(content, "utf8");
  if (byteLen > maxBytes) {
    throw new MirrorSecurityError(
      "file_too_large",
      `Mirror content size ${byteLen} exceeds maximum ${maxBytes} bytes`,
    );
  }
  if (content.includes("\0")) {
    throw new MirrorSecurityError(
      "binary_or_nul_byte",
      "Mirror content contains NUL byte (binary content rejected)",
    );
  }
  return content;
}

const fsLowLevel = fs as unknown as {
  constants?: { O_RDONLY?: number; O_NOFOLLOW?: number };
  openSync: (p: string, flags: string | number) => number;
};

/**
 * Opens the leaf file with `O_RDONLY | O_NOFOLLOW` and reads exclusively from the opened
 * file descriptor after `fstatSync` checks to eliminate leaf symlink TOCTOU races.
 */
export function readSafeMirrorFile(
  targetPath: string,
  maxBytes: number = DEFAULT_MIRROR_MAX_FILE_BYTES,
): {
  bytes: Buffer;
  content: string;
  canonicalContent: string;
  fileHash: string;
  frontmatterHash: string;
} {
  const openFlags: string | number =
    fsLowLevel.constants && typeof fsLowLevel.constants.O_RDONLY === "number"
      ? fsLowLevel.constants.O_RDONLY | (fsLowLevel.constants.O_NOFOLLOW ?? 0)
      : "r";

  let fd: number;
  try {
    fd = fsLowLevel.openSync(targetPath, openFlags);
  } catch (err) {
    if (isErrnoCode(err, "ELOOP")) {
      throw new MirrorSecurityError(
        "symlink_not_allowed",
        `Refusing to open symlink (O_NOFOLLOW): ${targetPath}`,
      );
    }
    throw err;
  }

  let bytes: Buffer;
  try {
    const st = fs.fstatSync(fd);
    if (st.isSymbolicLink()) {
      throw new MirrorSecurityError("symlink_not_allowed", `Refusing to read symlink: ${targetPath}`);
    }
    if (!st.isFile()) {
      throw new MirrorSecurityError("not_a_regular_file", `Not a regular file: ${targetPath}`);
    }
    if (st.size > maxBytes) {
      throw new MirrorSecurityError(
        "file_too_large",
        `Mirror file size ${st.size} exceeds maximum ${maxBytes} bytes`,
      );
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(65536, Math.max(4096, st.size + 1));
    const scratch = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const n = fs.readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new MirrorSecurityError(
          "file_too_large",
          `Mirror file size exceeds maximum ${maxBytes} bytes`,
        );
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }

    bytes = Buffer.alloc(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } finally {
    fs.closeSync(fd);
  }

  const content = validateMirrorContentBytes(bytes, maxBytes);
  const hashes = computeCanonicalHashes(content);
  return {
    bytes,
    content,
    canonicalContent: hashes.canonicalContent,
    fileHash: hashes.fileHash,
    frontmatterHash: hashes.frontmatterHash,
  };
}

function isSamePhysicalFile(
  oldAbsPath: string,
  newAbsPath: string,
  oldKnownsPath: string,
  newKnownsPath: string,
): boolean {
  const caseFoldMatch = oldKnownsPath.toLowerCase() === newKnownsPath.toLowerCase();
  try {
    const oldStat = fs.lstatSync(oldAbsPath) as fs.Stats & { ino?: number; dev?: number };
    const newStat = fs.lstatSync(newAbsPath) as fs.Stats & { ino?: number; dev?: number };
    const hasValidInodes =
      typeof oldStat.ino === "number" &&
      typeof newStat.ino === "number" &&
      typeof oldStat.dev === "number" &&
      typeof newStat.dev === "number" &&
      oldStat.ino > 0 &&
      newStat.ino > 0;
    if (hasValidInodes) {
      return oldStat.ino === newStat.ino && oldStat.dev === newStat.dev;
    }
    return caseFoldMatch;
  } catch {
    return caseFoldMatch;
  }
}

export function writeFileAtomicSafe(targetPath: string, content: string, rootReal: string): void {
  const parentDir = path.dirname(targetPath);
  const parentSt = fs.lstatSync(parentDir);
  if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
    throw new MirrorSecurityError(
      "symlink_not_allowed",
      `Refusing atomic write into unsafe parent directory: ${parentDir}`,
    );
  }
  const parentReal = fs.realpathSync(parentDir);
  if (!isPathInsideOrEqual(rootReal, parentReal)) {
    throw new MirrorSecurityError(
      "symlink_escape",
      `Parent directory '${parentReal}' escaped knownsRoot '${rootReal}'`,
    );
  }

  try {
    const existing = fs.lstatSync(targetPath);
    if (existing.isSymbolicLink()) {
      throw new MirrorSecurityError(
        "symlink_not_allowed",
        `Refusing to overwrite symlink: ${targetPath}`,
      );
    }
    if (!existing.isFile()) {
      throw new MirrorSecurityError(
        "not_a_regular_file",
        `Refusing to overwrite non-file: ${targetPath}`,
      );
    }
    const existingReal = fs.realpathSync(targetPath);
    if (!isPathInsideOrEqual(rootReal, existingReal)) {
      throw new MirrorSecurityError(
        "symlink_escape",
        `Existing file '${existingReal}' escaped knownsRoot '${rootReal}'`,
      );
    }
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) throw err;
  }

  const tmpName = `.slp-mirror-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(parentReal, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, path.join(parentReal, path.basename(targetPath)));
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // best effort cleanup
    }
    throw err;
  }
}

export interface ConflictBackupMeta {
  bindingId: number;
  knownsPath: string;
  conflictId: string | null;
  conflictKind: string;
  fileHash: string;
  frontmatterHash: string;
  baseDbRev: number;
  baseFileHash: string;
  savedAt: string;
  backupPath: string;
  metaPath: string;
}

export interface MirrorFileRejection {
  knownsPath: string;
  code: string;
  reason: string;
}

export interface MirrorPullResult {
  ok: boolean;
  bindingId: number;
  sinceRev: number;
  headRev: number;
  lastPulledRev: number;
  acked: boolean;
  appliedCount: number;
  deletedCount: number;
  conflictsPreserved: ConflictBackupMeta[];
  rejectedItems: MirrorFileRejection[];
  error?: string;
}

export interface MirrorPushResult {
  ok: boolean;
  bindingId: number;
  currentRev: number;
  pushedCount: number;
  acceptedCount: number;
  conflictCount: number;
  staleCount: number;
  rejectedCount: number;
  results: MirrorPushItemResultDto[];
  conflictsSaved: ConflictBackupMeta[];
  rejectedFiles: MirrorFileRejection[];
  error?: string;
}

export interface MirrorReconcileResult {
  ok: boolean;
  bindingId: number;
  currentRev: number;
  created: number;
  updated: number;
  tombstoned: number;
  conflictsOpened: number;
  reconciledAt: string | null;
  pullResult?: MirrorPullResult;
  rejectedFiles: MirrorFileRejection[];
  error?: string;
}

export interface MirrorStatusResult {
  ok: boolean;
  bindingId: number;
  localBinding: MirrorBindingRecord | null;
  localCounts: Record<MirrorLocalState, number>;
  serverStateCounts: Record<MirrorServerSyncState, number>;
  localObjectCount: number;
  lagRev: number;
  conflictBackups: ConflictBackupMeta[];
  remoteStatus?: MirrorBindingStatusDto;
  remoteError?: string;
}

export interface MirrorEngineOptions {
  slpHome: string;
  spool: DurableSpool;
  cloudClient: CloudClient;
  operationTimeoutMs?: number;
  maxFileBytes?: number;
  knownSecrets?: readonly string[];
  nowMs?: () => number;
  onError?: (msg: string) => void;
  /** Test hook: override atomic file writer (defaults to writeFileAtomicSafe). */
  writeFileFn?: (targetPath: string, content: string, rootReal: string) => void;
  /** Test hook: override file unlink (defaults to fs.unlinkSync). */
  unlinkFileFn?: (targetPath: string) => void;
}

interface ScannedLocalFile {
  knownsPath: string;
  entityType: MirrorEntityType;
  knownsId: string;
  canonicalContent: string;
  fileHash: string;
  frontmatterHash: string;
}

export class MirrorEngine {
  readonly slpHome: string;
  readonly spool: DurableSpool;
  readonly cloudClient: CloudClient;
  readonly operationTimeoutMs: number;
  readonly maxFileBytes: number;

  private readonly knownSecrets: readonly string[];
  private readonly nowMs: () => number;
  private readonly onError?: (msg: string) => void;
  private readonly writeFileFn: (targetPath: string, content: string, rootReal: string) => void;
  private readonly unlinkFileFn: (targetPath: string) => void;
  private readonly bindingLocks = new Map<number, Promise<unknown>>();

  constructor(options: MirrorEngineOptions) {
    this.slpHome = options.slpHome;
    this.spool = options.spool;
    this.cloudClient = options.cloudClient;
    this.operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_MIRROR_OPERATION_TIMEOUT_MS;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MIRROR_MAX_FILE_BYTES;
    this.knownSecrets = options.knownSecrets ?? [];
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onError = options.onError;
    this.writeFileFn = options.writeFileFn ?? writeFileAtomicSafe;
    this.unlinkFileFn = options.unlinkFileFn ?? ((p: string) => fs.unlinkSync(p));
  }

  private sanitizeError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    return redactSecrets(raw, this.knownSecrets).slice(0, 500);
  }

  private recordError(msg: string): string {
    const clean = redactSecrets(msg, this.knownSecrets).slice(0, 500);
    if (this.onError) this.onError(clean);
    return clean;
  }

  /**
   * Invariant 6: serializes all mutating mirror operations per bindingId so two local writers
   * never race on the same binding or file object.
   */
  private async withBindingLock<T>(bindingId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.bindingLocks.get(bindingId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.bindingLocks.set(bindingId, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.bindingLocks.get(bindingId) === chained) {
        this.bindingLocks.delete(bindingId);
      }
    }
  }

  registerBinding(cfg: MirrorBindingConfig): MirrorBindingRecord {
    return this.spool.upsertMirrorBinding({
      bindingId: cfg.bindingId,
      projectKey: cfg.projectKey,
      repoPath: cfg.repoPath,
      knownsRoot: cfg.knownsRoot,
      branch: cfg.branch,
      nowMs: this.nowMs(),
    });
  }

  syncConfigBindings(bindings: readonly MirrorBindingConfig[]): MirrorBindingRecord[] {
    const records: MirrorBindingRecord[] = [];
    for (const cfg of bindings) {
      if (!Number.isInteger(cfg.bindingId) || cfg.bindingId <= 0) continue;
      if (!cfg.repoPath || !cfg.knownsRoot) continue;
      records.push(this.registerBinding(cfg));
    }
    return records;
  }

  recoverTimedOutOperations(nowMs?: number): TimedOutMirrorOperation[] {
    if (this.spool.isClosed()) return [];
    return this.spool.recoverTimedOutMirrorOperations(
      this.operationTimeoutMs,
      nowMs ?? this.nowMs(),
    );
  }

  conflictDirForBinding(bindingId: number): string {
    return path.join(this.slpHome, "mirror-conflicts", String(bindingId));
  }

  /**
   * Preserves local file content outside `.knowns/` under `<SLP_HOME>/mirror-conflicts/<bindingId>/`
   * together with a `.meta.json` descriptor so local work is never lost and can be restored.
   */
  saveConflictBackup(params: {
    bindingId: number;
    knownsPath: string;
    content: string;
    fileHash?: string;
    frontmatterHash?: string;
    conflictId?: string | null;
    conflictKind: string;
    baseDbRev?: number;
    baseFileHash?: string;
  }): ConflictBackupMeta {
    const conflictDir = this.conflictDirForBinding(params.bindingId);
    fs.mkdirSync(conflictDir, { recursive: true });
    const conflictDirReal = fs.realpathSync(conflictDir);

    const hashes = computeCanonicalHashes(params.content);
    const fileHash = params.fileHash || hashes.fileHash;
    const frontmatterHash = params.frontmatterHash || hashes.frontmatterHash;
    const now = this.nowMs();
    const savedAt = new Date(now).toISOString();
    const safeName = params.knownsPath.replace(/[^a-zA-Z0-9._-]/g, "__");
    const uniquePrefix = `${now}-${crypto.randomBytes(4).toString("hex")}`;
    const backupFileName = `${uniquePrefix}-${safeName}`;
    const backupPath = path.join(conflictDirReal, backupFileName);
    const metaPath = `${backupPath}.meta.json`;

    const meta: ConflictBackupMeta = {
      bindingId: params.bindingId,
      knownsPath: params.knownsPath,
      conflictId: params.conflictId ?? null,
      conflictKind: params.conflictKind,
      fileHash,
      frontmatterHash,
      baseDbRev: params.baseDbRev ?? 0,
      baseFileHash: params.baseFileHash ?? "",
      savedAt,
      backupPath,
      metaPath,
    };

    writeFileAtomicSafe(backupPath, params.content, conflictDirReal);
    writeFileAtomicSafe(metaPath, JSON.stringify(meta, null, 2) + "\n", conflictDirReal);
    return meta;
  }

  listConflictBackups(bindingId: number): ConflictBackupMeta[] {
    const conflictDir = this.conflictDirForBinding(bindingId);
    if (!fs.existsSync(conflictDir)) return [];
    const entries = fs.readdirSync(conflictDir);
    const metas: ConflictBackupMeta[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".meta.json")) continue;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(conflictDir, entry), "utf8"),
        ) as ConflictBackupMeta;
        if (parsed && typeof parsed.knownsPath === "string" && typeof parsed.backupPath === "string") {
          metas.push(parsed);
        }
      } catch {
        // skip unreadable meta
      }
    }
    metas.sort((a, b) => a.savedAt.localeCompare(b.savedAt));
    return metas;
  }

  async restoreConflictBackup(
    bindingId: number,
    backupPath: string,
  ): Promise<{ knownsPath: string; restoredPath: string; fileHash: string }> {
    return this.withBindingLock(bindingId, async () => {
      const binding = this.spool.getMirrorBinding(bindingId);
      if (!binding) {
        throw new Error(`Mirror binding ${bindingId} is not registered locally`);
      }

      const conflictDir = this.conflictDirForBinding(bindingId);
      const conflictDirReal = fs.realpathSync(conflictDir);
      const resolvedBackup = path.resolve(backupPath);
      const backupSt = fs.lstatSync(resolvedBackup);
      if (backupSt.isSymbolicLink() || !backupSt.isFile()) {
        throw new MirrorSecurityError(
          "invalid_backup_file",
          `Invalid conflict backup file: ${backupPath}`,
        );
      }
      const backupReal = fs.realpathSync(resolvedBackup);
      if (!isPathInsideOrEqual(conflictDirReal, backupReal)) {
        throw new MirrorSecurityError(
          "backup_outside_conflict_dir",
          `Backup path escapes conflict directory: ${backupPath}`,
        );
      }

      const metaPath = `${backupReal}.meta.json`;
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as ConflictBackupMeta;
      const read = readSafeMirrorFile(backupReal, this.maxFileBytes);
      const target = resolveSafeMirrorTarget(binding.repoPath, binding.knownsRoot, meta.knownsPath, {
        createRootIfMissing: true,
        createParents: true,
      });

      this.writeFileFn(target.targetPath, read.canonicalContent, target.rootReal);

      const now = this.nowMs();
      const existing = this.spool.getMirrorObject(bindingId, meta.knownsPath);
      const nextState: MirrorLocalState = existing
        ? existing.localState === "local_dirty"
          ? "local_dirty"
          : transitionMirrorLocalState(existing.localState, { type: "local_changed" })
        : "local_dirty";

      this.spool.upsertMirrorObject({
        bindingId,
        knownsPath: meta.knownsPath,
        objectId: existing?.objectId ?? null,
        entityType: target.entityType,
        entityId: existing?.entityId ?? null,
        knownsId: existing?.knownsId ?? extractKnownsId(meta.knownsPath, read.canonicalContent),
        localState: nextState,
        serverSyncState: existing?.serverSyncState ?? "conflicted",
        dbRev: existing?.dbRev ?? meta.baseDbRev,
        baseDbRev: existing?.baseDbRev ?? meta.baseDbRev,
        fileHash: read.fileHash,
        frontmatterHash: read.frontmatterHash,
        baseFileHash: existing?.baseFileHash ?? meta.baseFileHash,
        lastOperation: existing?.lastOperation ?? null,
        operationStartedAt: null,
        lastError: null,
        nowMs: now,
      });

      return {
        knownsPath: meta.knownsPath,
        restoredPath: target.targetPath,
        fileHash: read.fileHash,
      };
    });
  }

  private scanLocalFiles(
    binding: MirrorBindingRecord,
    explicitPaths?: readonly string[],
  ): { files: ScannedLocalFile[]; rejected: MirrorFileRejection[] } {
    const files: ScannedLocalFile[] = [];
    const rejected: MirrorFileRejection[] = [];

    const rootInfo = validateKnownsRoot(binding.repoPath, binding.knownsRoot, {
      createIfMissing: false,
    });
    if (!rootInfo.exists) {
      if (explicitPaths && explicitPaths.length > 0) {
        for (const p of explicitPaths) {
          try {
            validateKnownsPath(p);
          } catch (err) {
            rejected.push({
              knownsPath: p,
              code: err instanceof MirrorSecurityError ? err.code : "invalid_path",
              reason: this.sanitizeError(err),
            });
          }
        }
      }
      return { files, rejected };
    }

    if (explicitPaths && explicitPaths.length > 0) {
      for (const rawPath of explicitPaths) {
        try {
          const target = resolveSafeMirrorTarget(binding.repoPath, binding.knownsRoot, rawPath, {
            createRootIfMissing: false,
            createParents: false,
          });
          if (!target.exists) continue;
          const read = readSafeMirrorFile(target.targetPath, this.maxFileBytes);
          files.push({
            knownsPath: rawPath,
            entityType: target.entityType,
            knownsId: extractKnownsId(rawPath, read.canonicalContent),
            canonicalContent: read.canonicalContent,
            fileHash: read.fileHash,
            frontmatterHash: read.frontmatterHash,
          });
        } catch (err) {
          rejected.push({
            knownsPath: rawPath,
            code: err instanceof MirrorSecurityError ? err.code : "validation_error",
            reason: this.sanitizeError(err),
          });
        }
      }
      return { files, rejected };
    }

    const walk = (absDir: string, relPrefix: string, depth: number): void => {
      if (depth > MIRROR_MAX_PATH_DEPTH + 3) {
        rejected.push({
          knownsPath: relPrefix,
          code: "path_too_deep",
          reason: `Directory depth exceeded safe walk limit at ${relPrefix}`,
        });
        return;
      }

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch (err) {
        if (isErrnoCode(err, "ENOENT")) return;
        rejected.push({
          knownsPath: relPrefix,
          code: "readdir_failed",
          reason: this.sanitizeError(err),
        });
        return;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (entry.name.startsWith(".slp-mirror-") && entry.name.endsWith(".tmp")) continue;
        const relPath = path.posix.join(relPrefix, entry.name);
        const fullPath = path.join(absDir, entry.name);

        if (entry.isSymbolicLink()) {
          rejected.push({
            knownsPath: relPath,
            code: "symlink_not_allowed",
            reason: `Symlink rejected inside knownsRoot: ${relPath}`,
          });
          continue;
        }

        if (entry.isDirectory()) {
          try {
            const dirReal = fs.realpathSync(fullPath);
            if (!isPathInsideOrEqual(rootInfo.knownsReal, dirReal)) {
              rejected.push({
                knownsPath: relPath,
                code: "symlink_escape",
                reason: `Directory '${relPath}' escaped knownsRoot`,
              });
              continue;
            }
          } catch (err) {
            rejected.push({
              knownsPath: relPath,
              code: "stat_failed",
              reason: this.sanitizeError(err),
            });
            continue;
          }
          walk(fullPath, relPath, depth + 1);
          continue;
        }

        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;

        try {
          const target = resolveSafeMirrorTarget(binding.repoPath, binding.knownsRoot, relPath, {
            createRootIfMissing: false,
            createParents: false,
          });
          const read = readSafeMirrorFile(target.targetPath, this.maxFileBytes);
          files.push({
            knownsPath: relPath,
            entityType: target.entityType,
            knownsId: extractKnownsId(relPath, read.canonicalContent),
            canonicalContent: read.canonicalContent,
            fileHash: read.fileHash,
            frontmatterHash: read.frontmatterHash,
          });
        } catch (err) {
          rejected.push({
            knownsPath: relPath,
            code: err instanceof MirrorSecurityError ? err.code : "validation_error",
            reason: this.sanitizeError(err),
          });
        }
      }
    };

    for (const topDir of MIRROR_ALLOWED_DIRS) {
      const topAbs = path.join(rootInfo.knownsReal, topDir);
      let topSt: fs.Stats | null = null;
      try {
        topSt = fs.lstatSync(topAbs);
      } catch (err) {
        if (isErrnoCode(err, "ENOENT")) continue;
        rejected.push({
          knownsPath: topDir,
          code: "stat_failed",
          reason: this.sanitizeError(err),
        });
        continue;
      }
      if (topSt.isSymbolicLink()) {
        rejected.push({
          knownsPath: topDir,
          code: "symlink_not_allowed",
          reason: `Top-level directory '${topDir}' must not be a symlink`,
        });
        continue;
      }
      if (!topSt.isDirectory()) continue;
      walk(topAbs, topDir, 1);
    }

    return { files, rejected };
  }

  async pullBinding(
    bindingId: number,
    options: { sinceRev?: number } = {},
  ): Promise<MirrorPullResult> {
    return this.withBindingLock(bindingId, () => this.pullBindingLocked(bindingId, options));
  }

  private async pullBindingLocked(
    bindingId: number,
    options: { sinceRev?: number } = {},
  ): Promise<MirrorPullResult> {
    this.recoverTimedOutOperations();

    const binding = this.spool.getMirrorBinding(bindingId);
    if (!binding) {
      const error = this.recordError(`Mirror binding ${bindingId} is not registered locally`);
      return {
        ok: false,
        bindingId,
        sinceRev: 0,
        headRev: 0,
        lastPulledRev: 0,
        acked: false,
        appliedCount: 0,
        deletedCount: 0,
        conflictsPreserved: [],
        rejectedItems: [],
        error,
      };
    }

    const sinceRev = options.sinceRev ?? binding.lastPulledRev;

    try {
      validateKnownsRoot(binding.repoPath, binding.knownsRoot, { createIfMissing: false });
    } catch (err) {
      const error = this.recordError(this.sanitizeError(err));
      this.spool.updateMirrorBindingSync(bindingId, { lastError: error, nowMs: this.nowMs() });
      return {
        ok: false,
        bindingId,
        sinceRev,
        headRev: binding.currentRev,
        lastPulledRev: binding.lastPulledRev,
        acked: false,
        appliedCount: 0,
        deletedCount: 0,
        conflictsPreserved: [],
        rejectedItems: [],
        error,
      };
    }

    const pullRes = await this.cloudClient.pullMirrorChanges(bindingId, {
      sinceRev,
      includeContent: true,
    });

    if (!pullRes.ok || !pullRes.data) {
      const error = this.recordError(pullRes.error || `pull HTTP ${pullRes.status}`);
      this.spool.updateMirrorBindingSync(bindingId, { lastError: error, nowMs: this.nowMs() });
      return {
        ok: false,
        bindingId,
        sinceRev,
        headRev: binding.currentRev,
        lastPulledRev: binding.lastPulledRev,
        acked: false,
        appliedCount: 0,
        deletedCount: 0,
        conflictsPreserved: [],
        rejectedItems: [],
        error,
      };
    }

    const pullData = pullRes.data;
    const items = Array.isArray(pullData.items) ? pullData.items : [];
    const headRev = Number(pullData.headRev ?? sinceRev);
    const now = this.nowMs();

    // Update observed server head revision (without advancing lastPulledRev yet)
    if (headRev > binding.currentRev) {
      this.spool.updateMirrorBindingSync(bindingId, { currentRev: headRev, nowMs: now });
    }

    // Step 1: Pre-validate EVERY item path, symlink safety, and content BEFORE modifying any file or acking
    const rejectedItems: MirrorFileRejection[] = [];
    for (const item of items) {
      try {
        validateKnownsPath(item.knownsPath);
        if (item.action === "upsert") {
          if (typeof item.content !== "string") {
            throw new MirrorSecurityError(
              "missing_content",
              `Upsert item '${item.knownsPath}' missing content`,
            );
          }
          validateMirrorContentText(item.content, this.maxFileBytes);
        }
        resolveSafeMirrorTarget(binding.repoPath, binding.knownsRoot, item.knownsPath, {
          createRootIfMissing: false,
          createParents: false,
        });
      } catch (err) {
        rejectedItems.push({
          knownsPath: String(item.knownsPath ?? ""),
          code: err instanceof MirrorSecurityError ? err.code : "validation_error",
          reason: this.sanitizeError(err),
        });
      }
    }

    if (rejectedItems.length > 0) {
      const error = this.recordError(
        `Rejected ${rejectedItems.length} unsafe pull item(s): ${rejectedItems[0].reason}`,
      );
      this.spool.updateMirrorBindingSync(bindingId, { lastError: error, nowMs: this.nowMs() });
      return {
        ok: false,
        bindingId,
        sinceRev,
        headRev,
        lastPulledRev: binding.lastPulledRev,
        acked: false,
        appliedCount: 0,
        deletedCount: 0,
        conflictsPreserved: [],
        rejectedItems,
        error,
      };
    }

    if (items.length === 0) {
      if (headRev > binding.lastPulledRev) {
        const ackRes = await this.cloudClient.ackMirrorPull(bindingId, {
          lastPulledRev: headRev,
          ackedItems: [],
        });
        if (!ackRes.ok) {
          const error = this.recordError(ackRes.error || `pull/ack HTTP ${ackRes.status}`);
          this.spool.updateMirrorBindingSync(bindingId, { lastError: error, nowMs: this.nowMs() });
          return {
            ok: false,
            bindingId,
            sinceRev,
            headRev,
            lastPulledRev: binding.lastPulledRev,
            acked: false,
            appliedCount: 0,
            deletedCount: 0,
            conflictsPreserved: [],
            rejectedItems: [],
            error,
          };
        }
        const nextPulledRev = Math.max(headRev, Number(ackRes.data?.lastPulledRev ?? headRev));
        const finalRev = Math.max(nextPulledRev, Number(ackRes.data?.currentRev ?? nextPulledRev));
        this.spool.updateMirrorBindingSync(bindingId, {
          lastPulledRev: nextPulledRev,
          currentRev: finalRev,
          lastPullAt: this.nowMs(),
          lastError: null,
          nowMs: this.nowMs(),
        });
        return {
          ok: true,
          bindingId,
          sinceRev,
          headRev,
          lastPulledRev: nextPulledRev,
          acked: true,
          appliedCount: 0,
          deletedCount: 0,
          conflictsPreserved: [],
          rejectedItems: [],
        };
      }

      this.spool.updateMirrorBindingSync(bindingId, {
        lastPullAt: this.nowMs(),
        lastError: null,
        nowMs: this.nowMs(),
      });
      return {
        ok: true,
        bindingId,
        sinceRev,
        headRev,
        lastPulledRev: binding.lastPulledRev,
        acked: false,
        appliedCount: 0,
        deletedCount: 0,
        conflictsPreserved: [],
        rejectedItems: [],
      };
    }

    // Step 2: Apply each item locally while tracking pulling state in SQLite
    const conflictsPreserved: ConflictBackupMeta[] = [];
    const ackedItems: MirrorPullAckItemDto[] = [];
    const pullingItems: Array<{
      item: MirrorPullItemDto;
      canonicalContent: string;
      fileHash: string;
      frontmatterHash: string;
      replacedOldPath: string | null;
    }> = [];

    let appliedCount = 0;
    let deletedCount = 0;

    const failPullingBatch = (reason: string): MirrorPullResult => {
      const failNow = this.nowMs();
      this.spool.runMirrorTransaction(() => {
        for (const entry of pullingItems) {
          const row = this.spool.getMirrorObject(bindingId, entry.item.knownsPath);
          if (!row) continue;
          const nextState =
            row.localState === "pulling"
              ? transitionMirrorLocalState("pulling", { type: "operation_failed", reason })
              : "error";
          this.spool.upsertMirrorObject({
            ...row,
            localState: nextState,
            operationStartedAt: null,
            lastError: reason,
            nowMs: failNow,
          });
        }
      });
      const cleanErr = this.recordError(reason);
      this.spool.updateMirrorBindingSync(bindingId, { lastError: cleanErr, nowMs: failNow });
      return {
        ok: false,
        bindingId,
        sinceRev,
        headRev,
        lastPulledRev: binding.lastPulledRev,
        acked: false,
        appliedCount,
        deletedCount,
        conflictsPreserved,
        rejectedItems: [],
        error: cleanErr,
      };
    };

    try {
      for (const item of items) {
        const opNow = this.nowMs();
        const existing = this.spool.getMirrorObject(bindingId, item.knownsPath);

        // Invariant 1: detect if same (entityType, entityId) was mapped to another knownsPath
        let replacedOldPath: string | null = null;
        if (item.entityId) {
          const byEntity = this.spool.findMirrorObjectByEntity(
            bindingId,
            item.entityType,
            String(item.entityId),
          );
          if (byEntity && byEntity.knownsPath !== item.knownsPath) {
            replacedOldPath = byEntity.knownsPath;
          }
        }

        const canonical =
          item.action === "upsert"
            ? computeCanonicalHashes(item.content ?? "")
            : { canonicalContent: "", fileHash: item.fileHash || "", frontmatterHash: item.frontmatterHash || "" };

        // Inspect existing file on disk before modifying or deleting
        const targetCheck = resolveSafeMirrorTarget(
          binding.repoPath,
          binding.knownsRoot,
          item.knownsPath,
          { createRootIfMissing: item.action === "upsert", createParents: false },
        );

        let localBackupSaved = false;
        if (targetCheck.exists) {
          const diskRead = readSafeMirrorFile(targetCheck.targetPath, this.maxFileBytes);
          const isLocalDirty =
            item.action === "delete"
              ? !existing ||
                existing.localState === "local_dirty" ||
                diskRead.fileHash !== existing.baseFileHash
              : diskRead.fileHash !== canonical.fileHash &&
                (!existing ||
                  existing.localState === "local_dirty" ||
                  diskRead.fileHash !== existing.baseFileHash);

          if (isLocalDirty) {
            const backup = this.saveConflictBackup({
              bindingId,
              knownsPath: item.knownsPath,
              content: diskRead.canonicalContent,
              fileHash: diskRead.fileHash,
              frontmatterHash: diskRead.frontmatterHash,
              conflictId: null,
              conflictKind: item.action === "delete" ? "delete_vs_edit" : "dual_edit",
              baseDbRev: existing?.baseDbRev ?? 0,
              baseFileHash: existing?.baseFileHash ?? "",
            });
            conflictsPreserved.push(backup);
            localBackupSaved = true;
          } else if (existing?.localState === "local_dirty") {
            // Disk already matches incoming canonical content; safe to pull without data loss
            localBackupSaved = true;
          }
        } else if (existing?.localState === "local_dirty") {
          // Local file no longer exists on disk; nothing to overwrite
          localBackupSaved = true;
        }

        // Transition SQLite state -> pulling BEFORE mutating disk
        let pullingState: MirrorLocalState;
        if (!existing) {
          pullingState = transitionMirrorLocalState("remote_dirty", { type: "begin_pull" });
        } else if (existing.localState === "in_sync") {
          const dirty = transitionMirrorLocalState("in_sync", { type: "remote_rev_changed" });
          pullingState = transitionMirrorLocalState(dirty, { type: "begin_pull" });
        } else if (existing.localState === "remote_dirty") {
          pullingState = transitionMirrorLocalState("remote_dirty", { type: "begin_pull" });
        } else if (existing.localState === "local_dirty") {
          pullingState = transitionMirrorLocalState("local_dirty", {
            type: "begin_pull",
            localBackupSaved,
          });
        } else if (existing.localState === "error") {
          pullingState = transitionMirrorLocalState("error", {
            type: "retry_pull",
            lastOperation: existing.lastOperation,
            localBackupSaved: true,
          });
        } else {
          // pulling or pushing: reject via statechart (Invariant 7)
          pullingState = transitionMirrorLocalState(existing.localState, { type: "begin_pull" });
        }

        this.spool.upsertMirrorObject({
          bindingId,
          knownsPath: item.knownsPath,
          objectId: item.objectId ?? existing?.objectId ?? null,
          entityType: item.entityType,
          entityId: item.entityId != null ? String(item.entityId) : existing?.entityId ?? null,
          knownsId: item.knownsId || existing?.knownsId || null,
          localState: pullingState,
          serverSyncState: item.syncState || existing?.serverSyncState || "active",
          dbRev: Number(item.dbRev ?? existing?.dbRev ?? 0),
          baseDbRev: existing?.baseDbRev ?? 0,
          fileHash: existing?.fileHash ?? "",
          frontmatterHash: existing?.frontmatterHash ?? "",
          baseFileHash: existing?.baseFileHash ?? "",
          lastOperation: "pull",
          operationStartedAt: opNow,
          lastError: null,
          nowMs: opNow,
        });

        pullingItems.push({
          item,
          canonicalContent: canonical.canonicalContent,
          fileHash: canonical.fileHash,
          frontmatterHash: canonical.frontmatterHash,
          replacedOldPath,
        });

        // Perform local filesystem mutation
        if (item.action === "upsert") {
          const target = resolveSafeMirrorTarget(
            binding.repoPath,
            binding.knownsRoot,
            item.knownsPath,
            { createRootIfMissing: true, createParents: true },
          );
          this.writeFileFn(target.targetPath, canonical.canonicalContent, target.rootReal);
          appliedCount += 1;

          // If entity moved from an old knownsPath, safely preserve/remove old file
          if (replacedOldPath) {
            const oldTarget = resolveSafeMirrorTarget(
              binding.repoPath,
              binding.knownsRoot,
              replacedOldPath,
              { createRootIfMissing: false, createParents: false },
            );
            if (oldTarget.exists) {
              const oldRow = this.spool.getMirrorObject(bindingId, replacedOldPath);
              const oldDisk = readSafeMirrorFile(oldTarget.targetPath, this.maxFileBytes);
              if (!oldRow || oldRow.localState === "local_dirty" || oldDisk.fileHash !== oldRow.baseFileHash) {
                const backup = this.saveConflictBackup({
                  bindingId,
                  knownsPath: replacedOldPath,
                  content: oldDisk.canonicalContent,
                  fileHash: oldDisk.fileHash,
                  frontmatterHash: oldDisk.frontmatterHash,
                  conflictId: null,
                  conflictKind: "path_collision",
                  baseDbRev: oldRow?.baseDbRev ?? 0,
                  baseFileHash: oldRow?.baseFileHash ?? "",
                });
                conflictsPreserved.push(backup);
              }
              this.unlinkFileFn(oldTarget.targetPath);
            }
          }
        } else if (item.action === "delete") {
          if (targetCheck.exists) {
            this.unlinkFileFn(targetCheck.targetPath);
          }
          deletedCount += 1;
        }

        ackedItems.push({
          entityType: item.entityType,
          entityId: String(item.entityId),
          knownsId: item.knownsId,
          knownsPath: item.knownsPath,
          dbRev: Number(item.dbRev),
          fileHash: item.action === "upsert" ? canonical.fileHash : item.fileHash,
          frontmatterHash: item.action === "upsert" ? canonical.frontmatterHash : item.frontmatterHash,
          action: item.action,
        });
      }
    } catch (err) {
      return failPullingBatch(this.sanitizeError(err));
    }

    // Step 3: ONLY call pull/ack AFTER every file operation in the batch succeeded
    const ackRes = await this.cloudClient.ackMirrorPull(bindingId, {
      lastPulledRev: headRev,
      ackedItems,
    });

    if (!ackRes.ok) {
      return failPullingBatch(ackRes.error || `pull/ack HTTP ${ackRes.status}`);
    }

    // Step 4: Commit pulling -> in_sync (or remove tombstoned row) atomically in SQLite
    const ackNow = this.nowMs();
    const nextPulledRev = Math.max(headRev, Number(ackRes.data?.lastPulledRev ?? headRev));
    this.spool.runMirrorTransaction(() => {
      for (const entry of pullingItems) {
        if (entry.replacedOldPath) {
          this.spool.deleteMirrorObject(bindingId, entry.replacedOldPath);
        }
        if (entry.item.action === "delete") {
          this.spool.deleteMirrorObject(bindingId, entry.item.knownsPath);
          continue;
        }
        const syncedState = transitionMirrorLocalState("pulling", {
          type: "pull_completed",
          fileWriteOk: true,
          pullAckOk: true,
        });
        this.spool.upsertMirrorObject({
          bindingId,
          knownsPath: entry.item.knownsPath,
          objectId: entry.item.objectId ?? null,
          entityType: entry.item.entityType,
          entityId: entry.item.entityId != null ? String(entry.item.entityId) : null,
          knownsId: entry.item.knownsId || extractKnownsId(entry.item.knownsPath, entry.canonicalContent),
          localState: syncedState,
          serverSyncState: entry.item.syncState || "active",
          dbRev: Number(entry.item.dbRev),
          baseDbRev: Number(entry.item.dbRev),
          fileHash: entry.fileHash,
          frontmatterHash: entry.frontmatterHash,
          baseFileHash: entry.fileHash,
          lastOperation: "pull",
          operationStartedAt: null,
          lastError: null,
          nowMs: ackNow,
        });
      }

      const finalRev = Math.max(nextPulledRev, Number(ackRes.data?.currentRev ?? nextPulledRev));
      this.spool.updateMirrorBindingSync(bindingId, {
        lastPulledRev: nextPulledRev,
        currentRev: finalRev,
        lastPullAt: ackNow,
        lastError: null,
        nowMs: ackNow,
      });
    });

    return {
      ok: true,
      bindingId,
      sinceRev,
      headRev,
      lastPulledRev: nextPulledRev,
      acked: true,
      appliedCount,
      deletedCount,
      conflictsPreserved,
      rejectedItems: [],
    };
  }

  async pushBinding(
    bindingId: number,
    options: { paths?: readonly string[] } = {},
  ): Promise<MirrorPushResult> {
    return this.withBindingLock(bindingId, () => this.pushBindingLocked(bindingId, options));
  }

  private async pushBindingLocked(
    bindingId: number,
    options: { paths?: readonly string[] } = {},
  ): Promise<MirrorPushResult> {
    this.recoverTimedOutOperations();

    const binding = this.spool.getMirrorBinding(bindingId);
    if (!binding) {
      const error = this.recordError(`Mirror binding ${bindingId} is not registered locally`);
      return {
        ok: false,
        bindingId,
        currentRev: 0,
        pushedCount: 0,
        acceptedCount: 0,
        conflictCount: 0,
        staleCount: 0,
        rejectedCount: 0,
        results: [],
        conflictsSaved: [],
        rejectedFiles: [],
        error,
      };
    }

    let scan: { files: ScannedLocalFile[]; rejected: MirrorFileRejection[] };
    let rootExists = false;
    try {
      rootExists = validateKnownsRoot(binding.repoPath, binding.knownsRoot, {
        createIfMissing: false,
      }).exists;
      scan = this.scanLocalFiles(binding, options.paths);
    } catch (err) {
      const error = this.recordError(this.sanitizeError(err));
      this.spool.updateMirrorBindingSync(bindingId, { lastError: error, nowMs: this.nowMs() });
      return {
        ok: false,
        bindingId,
        currentRev: binding.currentRev,
        pushedCount: 0,
        acceptedCount: 0,
        conflictCount: 0,
        staleCount: 0,
        rejectedCount: 0,
        results: [],
        conflictsSaved: [],
        rejectedFiles: [],
        error,
      };
    }

    const existingRows = this.spool.listMirrorObjects(bindingId);
    const existingMap = new Map<string, MirrorObjectRecord>();
    for (const row of existingRows) {
      existingMap.set(row.knownsPath, row);
    }

    interface DirtyPushEntry {
      knownsPath: string;
      entityType: MirrorEntityType;
      knownsId: string;
      canonicalContent: string;
      fileHash: string;
      frontmatterHash: string;
      isDelete: boolean;
      existing: MirrorObjectRecord | null;
      change: MirrorPushChangeDto;
    }

    const dirtyEntries: DirtyPushEntry[] = [];
    const scannedPathSet = new Set<string>();
    const rejectedPathSet = new Set<string>(scan.rejected.map((r) => r.knownsPath));

    for (const file of scan.files) {
      scannedPathSet.add(file.knownsPath);
      const existing = existingMap.get(file.knownsPath) ?? null;
      const isDirty =
        !existing ||
        file.fileHash !== existing.baseFileHash ||
        existing.localState === "local_dirty" ||
        (existing.localState === "error" && existing.lastOperation === "push");

      if (!isDirty) continue;

      dirtyEntries.push({
        knownsPath: file.knownsPath,
        entityType: file.entityType,
        knownsId: existing?.knownsId || file.knownsId,
        canonicalContent: file.canonicalContent,
        fileHash: file.fileHash,
        frontmatterHash: file.frontmatterHash,
        isDelete: false,
        existing,
        change: {
          entityType: file.entityType,
          ...(existing?.entityId ? { entityId: existing.entityId } : {}),
          knownsId: existing?.knownsId || file.knownsId,
          knownsPath: file.knownsPath,
          baseDbRev: existing?.baseDbRev ?? 0,
          ...(existing?.baseFileHash ? { baseFileHash: existing.baseFileHash } : {}),
          fileHash: file.fileHash,
          frontmatterHash: file.frontmatterHash,
          content: file.canonicalContent,
        },
      });
    }

    // M5: detect tracked local files deleted from `.knowns/` on disk and propagate `deleted: true`
    if (rootExists) {
      const explicitSet =
        options.paths && options.paths.length > 0 ? new Set<string>(options.paths) : null;
      for (const row of existingRows) {
        if (explicitSet && !explicitSet.has(row.knownsPath)) continue;
        if (scannedPathSet.has(row.knownsPath) || rejectedPathSet.has(row.knownsPath)) continue;
        if (
          row.serverSyncState === "tombstoned" ||
          (row.localState === "error" && row.lastOperation !== "push") ||
          row.localState === "pulling" ||
          row.localState === "pushing"
        ) {
          continue;
        }
        try {
          const check = resolveSafeMirrorTarget(binding.repoPath, binding.knownsRoot, row.knownsPath, {
            createRootIfMissing: false,
            createParents: false,
          });
          if (check.exists) continue;
        } catch {
          continue;
        }
        const delFileHash = row.baseFileHash || row.fileHash;
        dirtyEntries.push({
          knownsPath: row.knownsPath,
          entityType: row.entityType,
          knownsId: row.knownsId || extractKnownsId(row.knownsPath, ""),
          canonicalContent: "",
          fileHash: delFileHash,
          frontmatterHash: row.frontmatterHash,
          isDelete: true,
          existing: row,
          change: {
            entityType: row.entityType,
            ...(row.entityId ? { entityId: row.entityId } : {}),
            ...(row.knownsId ? { knownsId: row.knownsId } : {}),
            knownsPath: row.knownsPath,
            baseDbRev: row.baseDbRev,
            ...(row.baseFileHash ? { baseFileHash: row.baseFileHash } : {}),
            fileHash: delFileHash,
            frontmatterHash: row.frontmatterHash,
            content: "",
            deleted: true,
          },
        });
      }
    }

    if (dirtyEntries.length === 0) {
      const now = this.nowMs();
      this.spool.updateMirrorBindingSync(bindingId, {
        lastPushAt: now,
        lastError: scan.rejected.length > 0 ? scan.rejected[0].reason : null,
        nowMs: now,
      });
      return {
        ok: scan.rejected.length === 0,
        bindingId,
        currentRev: binding.currentRev,
        pushedCount: 0,
        acceptedCount: 0,
        conflictCount: 0,
        staleCount: 0,
        rejectedCount: scan.rejected.length,
        results: [],
        conflictsSaved: [],
        rejectedFiles: scan.rejected,
        ...(scan.rejected.length > 0 ? { error: scan.rejected[0].reason } : {}),
      };
    }

    // Mark every dirty object as `pushing` BEFORE calling server
    const opNow = this.nowMs();
    try {
      this.spool.runMirrorTransaction(() => {
        for (const entry of dirtyEntries) {
          const ex = entry.existing;
          let pushingState: MirrorLocalState;
          if (!ex) {
            pushingState = transitionMirrorLocalState("local_dirty", { type: "begin_push" });
          } else if (ex.localState === "in_sync") {
            const dirty = transitionMirrorLocalState("in_sync", { type: "local_changed" });
            pushingState = transitionMirrorLocalState(dirty, { type: "begin_push" });
          } else if (ex.localState === "remote_dirty") {
            const dirty = transitionMirrorLocalState("remote_dirty", { type: "local_changed" });
            pushingState = transitionMirrorLocalState(dirty, { type: "begin_push" });
          } else if (ex.localState === "local_dirty") {
            pushingState = transitionMirrorLocalState("local_dirty", { type: "begin_push" });
          } else if (ex.localState === "error") {
            if (ex.lastOperation === "push") {
              pushingState = transitionMirrorLocalState("error", {
                type: "retry_push",
                lastOperation: ex.lastOperation,
              });
            } else {
              const dirty = transitionMirrorLocalState("error", { type: "local_changed" });
              pushingState = transitionMirrorLocalState(dirty, { type: "begin_push" });
            }
          } else {
            // pulling or pushing -> throws MirrorStateError (Invariant 7)
            pushingState = transitionMirrorLocalState(ex.localState, { type: "begin_push" });
          }

          this.spool.upsertMirrorObject({
            bindingId,
            knownsPath: entry.knownsPath,
            objectId: ex?.objectId ?? null,
            entityType: entry.entityType,
            entityId: ex?.entityId ?? null,
            knownsId: ex?.knownsId ?? entry.knownsId,
            localState: pushingState,
            serverSyncState: ex?.serverSyncState ?? "active",
            dbRev: ex?.dbRev ?? 0,
            baseDbRev: ex?.baseDbRev ?? 0,
            fileHash: entry.fileHash,
            frontmatterHash: entry.frontmatterHash,
            baseFileHash: ex?.baseFileHash ?? "",
            lastOperation: "push",
            operationStartedAt: opNow,
            lastError: null,
            nowMs: opNow,
          });
        }
      });
    } catch (err) {
      const error = this.recordError(this.sanitizeError(err));
      return {
        ok: false,
        bindingId,
        currentRev: binding.currentRev,
        pushedCount: 0,
        acceptedCount: 0,
        conflictCount: 0,
        staleCount: 0,
        rejectedCount: scan.rejected.length,
        results: [],
        conflictsSaved: [],
        rejectedFiles: scan.rejected,
        error,
      };
    }

    const pushRes = await this.cloudClient.pushMirrorChanges(bindingId, {
      changes: dirtyEntries.map((e) => e.change),
    });

    const hasPartialResults =
      Boolean(pushRes.data) && Array.isArray(pushRes.data?.results) && pushRes.data!.results.length > 0;

    if ((!pushRes.ok || !pushRes.data || !Array.isArray(pushRes.data.results)) && !hasPartialResults) {
      const reason = this.recordError(pushRes.error || `push HTTP ${pushRes.status}`);
      const failNow = this.nowMs();
      this.spool.runMirrorTransaction(() => {
        for (const entry of dirtyEntries) {
          const row = this.spool.getMirrorObject(bindingId, entry.knownsPath);
          if (!row) continue;
          const nextState =
            row.localState === "pushing"
              ? transitionMirrorLocalState("pushing", { type: "operation_failed", reason })
              : "error";
          this.spool.upsertMirrorObject({
            ...row,
            localState: nextState,
            operationStartedAt: null,
            lastError: reason,
            nowMs: failNow,
          });
        }
        this.spool.updateMirrorBindingSync(bindingId, { lastError: reason, nowMs: failNow });
      });
      return {
        ok: false,
        bindingId,
        currentRev: binding.currentRev,
        pushedCount: dirtyEntries.length,
        acceptedCount: 0,
        conflictCount: 0,
        staleCount: 0,
        rejectedCount: scan.rejected.length,
        results: [],
        conflictsSaved: [],
        rejectedFiles: scan.rejected,
        error: reason,
      };
    }

    const data = pushRes.data!;
    const resultByPath = new Map<string, MirrorPushItemResultDto>();
    for (const r of data.results) {
      resultByPath.set(r.knownsPath, r);
    }

    // B3 & M2: Apply canonicalPath renames and canonicalContent writes on disk BEFORE committing SQLite in_sync
    interface PreparedAcceptedSync {
      targetPath: string;
      renamedFrom: string | null;
      finalFileHash: string;
      finalFrontmatterHash: string;
      finalKnownsId: string | null;
      syncError: string | null;
    }

    const preparedAccepted = new Map<string, PreparedAcceptedSync>();

    for (const entry of dirtyEntries) {
      if (entry.isDelete) continue;
      const itemRes = resultByPath.get(entry.knownsPath);
      if (!itemRes || (itemRes.status !== "accepted" && itemRes.status !== "unchanged")) continue;

      const canonicalPath =
        itemRes.canonicalPath && itemRes.canonicalPath !== entry.knownsPath
          ? itemRes.canonicalPath
          : null;
      const targetKnownsPath = canonicalPath ?? entry.knownsPath;

      try {
        let finalContent = entry.canonicalContent;
        let finalFileHash = itemRes.fileHash || entry.fileHash;
        let finalFrontmatterHash = itemRes.frontmatterHash || entry.frontmatterHash;

        if (typeof itemRes.canonicalContent === "string") {
          validateMirrorContentText(itemRes.canonicalContent, this.maxFileBytes);
          const canonHashes = computeCanonicalHashes(itemRes.canonicalContent);
          finalContent = canonHashes.canonicalContent;
          finalFileHash = itemRes.fileHash || canonHashes.fileHash;
          finalFrontmatterHash = itemRes.frontmatterHash || canonHashes.frontmatterHash;
        }

        if (canonicalPath !== null) {
          const destTarget = resolveSafeMirrorTarget(
            binding.repoPath,
            binding.knownsRoot,
            canonicalPath,
            { createRootIfMissing: true, createParents: true },
          );
          this.writeFileFn(destTarget.targetPath, finalContent, destTarget.rootReal);

          const oldTarget = resolveSafeMirrorTarget(
            binding.repoPath,
            binding.knownsRoot,
            entry.knownsPath,
            { createRootIfMissing: false, createParents: false },
          );
          if (
            oldTarget.exists &&
            !isSamePhysicalFile(
              oldTarget.targetPath,
              destTarget.targetPath,
              entry.knownsPath,
              canonicalPath,
            )
          ) {
            this.unlinkFileFn(oldTarget.targetPath);
          }
        } else if (typeof itemRes.canonicalContent === "string" && finalContent !== entry.canonicalContent) {
          const sameTarget = resolveSafeMirrorTarget(
            binding.repoPath,
            binding.knownsRoot,
            entry.knownsPath,
            { createRootIfMissing: true, createParents: true },
          );
          this.writeFileFn(sameTarget.targetPath, finalContent, sameTarget.rootReal);
        }

        preparedAccepted.set(entry.knownsPath, {
          targetPath: targetKnownsPath,
          renamedFrom: canonicalPath ? entry.knownsPath : null,
          finalFileHash,
          finalFrontmatterHash,
          finalKnownsId: extractKnownsId(targetKnownsPath, finalContent),
          syncError: null,
        });
      } catch (err) {
        preparedAccepted.set(entry.knownsPath, {
          targetPath: targetKnownsPath,
          renamedFrom: null,
          finalFileHash: entry.fileHash,
          finalFrontmatterHash: entry.frontmatterHash,
          finalKnownsId: null,
          syncError: this.sanitizeError(err),
        });
      }
    }

    const conflictsSaved: ConflictBackupMeta[] = [];
    let acceptedCount = 0;
    let conflictCount = 0;
    let staleCount = 0;
    let rejectedCount = scan.rejected.length;
    const doneNow = this.nowMs();
    const serverRev = Number(data.currentRev ?? binding.currentRev);

    this.spool.runMirrorTransaction(() => {
      for (const entry of dirtyEntries) {
        const row = this.spool.getMirrorObject(bindingId, entry.knownsPath);
        if (!row) continue;
        const itemRes = resultByPath.get(entry.knownsPath);

        if (!itemRes) {
          const reason = pushRes.ok ? "missing_server_ack" : pushRes.error || "push_chunk_failed";
          const errState = transitionMirrorLocalState("pushing", {
            type: "operation_failed",
            reason,
          });
          this.spool.upsertMirrorObject({
            ...row,
            localState: errState,
            operationStartedAt: null,
            lastError: reason,
            nowMs: doneNow,
          });
          rejectedCount += 1;
          continue;
        }

        if (itemRes.status === "accepted" || itemRes.status === "unchanged") {
          if (entry.isDelete) {
            transitionMirrorLocalState("pushing", {
              type: "push_acked",
              serverAckOk: true,
            });
            this.spool.deleteMirrorObject(bindingId, entry.knownsPath);
            acceptedCount += 1;
            continue;
          }

          const prep = preparedAccepted.get(entry.knownsPath);
          if (prep?.syncError) {
            const errState = transitionMirrorLocalState("pushing", {
              type: "operation_failed",
              reason: prep.syncError,
            });
            this.spool.upsertMirrorObject({
              ...row,
              localState: errState,
              operationStartedAt: null,
              lastError: prep.syncError,
              nowMs: doneNow,
            });
            rejectedCount += 1;
            continue;
          }

          const syncedState = transitionMirrorLocalState("pushing", {
            type: "push_acked",
            serverAckOk: true,
          });
          const nextRev = Number(itemRes.dbRev ?? serverRev);
          const finalPath = prep?.targetPath ?? entry.knownsPath;
          const finalFileHash = prep?.finalFileHash ?? itemRes.fileHash ?? entry.fileHash;
          const finalFrontmatterHash =
            prep?.finalFrontmatterHash ?? itemRes.frontmatterHash ?? entry.frontmatterHash;

          if (prep?.renamedFrom && prep.renamedFrom !== finalPath) {
            this.spool.deleteMirrorObject(bindingId, prep.renamedFrom);
          }

          this.spool.upsertMirrorObject({
            ...row,
            knownsPath: finalPath,
            entityId: itemRes.entityId != null ? String(itemRes.entityId) : row.entityId,
            knownsId: prep?.finalKnownsId ?? row.knownsId,
            localState: syncedState,
            serverSyncState: "active",
            dbRev: nextRev,
            baseDbRev: nextRev,
            fileHash: finalFileHash,
            frontmatterHash: finalFrontmatterHash,
            baseFileHash: finalFileHash,
            operationStartedAt: null,
            lastError: null,
            nowMs: doneNow,
          });
          acceptedCount += 1;
        } else if (itemRes.status === "conflict" || itemRes.status === "stale") {
          if (!entry.isDelete) {
            const backup = this.saveConflictBackup({
              bindingId,
              knownsPath: entry.knownsPath,
              content: entry.canonicalContent,
              fileHash: entry.fileHash,
              frontmatterHash: entry.frontmatterHash,
              conflictId: itemRes.conflictId != null ? String(itemRes.conflictId) : null,
              conflictKind:
                itemRes.conflictKind || (itemRes.status === "stale" ? "stale_lock" : "dual_edit"),
              baseDbRev: entry.change.baseDbRev,
              baseFileHash: entry.change.baseFileHash ?? "",
            });
            conflictsSaved.push(backup);
          }

          const dirtyState = transitionMirrorLocalState("pushing", { type: "push_conflict" });
          this.spool.upsertMirrorObject({
            ...row,
            entityId: itemRes.entityId != null ? String(itemRes.entityId) : row.entityId,
            localState: dirtyState,
            serverSyncState: "conflicted",
            dbRev: itemRes.dbRev !== undefined ? Number(itemRes.dbRev) : row.dbRev,
            operationStartedAt: null,
            lastError: itemRes.reason || itemRes.conflictKind || itemRes.status,
            nowMs: doneNow,
          });

          if (itemRes.status === "conflict") conflictCount += 1;
          else staleCount += 1;
        } else {
          const reason = itemRes.reason || "rejected";
          const errState = transitionMirrorLocalState("pushing", {
            type: "operation_failed",
            reason,
          });
          this.spool.upsertMirrorObject({
            ...row,
            localState: errState,
            operationStartedAt: null,
            lastError: reason,
            nowMs: doneNow,
          });
          rejectedCount += 1;
        }
      }

      this.spool.updateMirrorBindingSync(bindingId, {
        currentRev: Math.max(binding.currentRev, serverRev),
        lastPushAt: doneNow,
        lastError:
          !pushRes.ok
            ? pushRes.error || "push_chunk_failed"
            : conflictCount > 0 || staleCount > 0
              ? "push_conflict"
              : null,
        nowMs: doneNow,
      });
    });

    const ok = pushRes.ok && conflictCount === 0 && staleCount === 0 && rejectedCount === 0;
    return {
      ok,
      bindingId,
      currentRev: Math.max(binding.currentRev, serverRev),
      pushedCount: dirtyEntries.length,
      acceptedCount,
      conflictCount,
      staleCount,
      rejectedCount,
      results: data.results,
      conflictsSaved,
      rejectedFiles: scan.rejected,
      ...(ok
        ? {}
        : {
            error: !pushRes.ok
              ? pushRes.error || "mirror_push_failed"
              : conflictCount > 0
                ? "mirror_push_conflict"
                : "mirror_push_incomplete",
          }),
    };
  }

  async reconcileBinding(
    bindingId: number,
    options: { pullAfter?: boolean } = {},
  ): Promise<MirrorReconcileResult> {
    return this.withBindingLock(bindingId, async () => {
      this.recoverTimedOutOperations();

      const binding = this.spool.getMirrorBinding(bindingId);
      if (!binding) {
        const error = this.recordError(`Mirror binding ${bindingId} is not registered locally`);
        return {
          ok: false,
          bindingId,
          currentRev: 0,
          created: 0,
          updated: 0,
          tombstoned: 0,
          conflictsOpened: 0,
          reconciledAt: null,
          rejectedFiles: [],
          error,
        };
      }

      let scan: { files: ScannedLocalFile[]; rejected: MirrorFileRejection[] };
      try {
        scan = this.scanLocalFiles(binding);
      } catch (err) {
        const error = this.recordError(this.sanitizeError(err));
        this.spool.updateMirrorBindingSync(bindingId, { lastError: error, nowMs: this.nowMs() });
        return {
          ok: false,
          bindingId,
          currentRev: binding.currentRev,
          created: 0,
          updated: 0,
          tombstoned: 0,
          conflictsOpened: 0,
          reconciledAt: null,
          rejectedFiles: [],
          error,
        };
      }

      const existingMap = new Map<string, MirrorObjectRecord>();
      for (const row of this.spool.listMirrorObjects(bindingId)) {
        existingMap.set(row.knownsPath, row);
      }

      const localFiles: MirrorReconcileLocalFileDto[] = scan.files.map((f) => {
        const existing = existingMap.get(f.knownsPath);
        return {
          knownsPath: f.knownsPath,
          fileHash: f.fileHash,
          frontmatterHash: f.frontmatterHash,
          content: f.canonicalContent,
          baseDbRev: existing?.baseDbRev ?? 0,
        };
      });

      const recRes = await this.cloudClient.reconcileMirrorBinding(bindingId, { localFiles });
      if (!recRes.ok || !recRes.data) {
        const error = this.recordError(recRes.error || `reconcile HTTP ${recRes.status}`);
        this.spool.updateMirrorBindingSync(bindingId, { lastError: error, nowMs: this.nowMs() });
        return {
          ok: false,
          bindingId,
          currentRev: binding.currentRev,
          created: 0,
          updated: 0,
          tombstoned: 0,
          conflictsOpened: 0,
          reconciledAt: null,
          rejectedFiles: scan.rejected,
          error,
        };
      }

      const data = recRes.data;
      const now = this.nowMs();
      this.spool.updateMirrorBindingSync(bindingId, {
        currentRev: Math.max(binding.currentRev, Number(data.currentRev ?? binding.currentRev)),
        lastReconcileAt: now,
        lastError: null,
        nowMs: now,
      });

      let pullResult: MirrorPullResult | undefined;
      if (options.pullAfter !== false) {
        pullResult = await this.pullBindingLocked(bindingId);
      }

      return {
        ok: pullResult ? pullResult.ok : true,
        bindingId,
        currentRev: Number(data.currentRev ?? binding.currentRev),
        created: Number(data.created ?? 0),
        updated: Number(data.updated ?? 0),
        tombstoned: Number(data.tombstoned ?? 0),
        conflictsOpened: Number(data.conflictsOpened ?? 0),
        reconciledAt: data.reconciledAt ?? new Date(now).toISOString(),
        pullResult,
        rejectedFiles: scan.rejected,
        ...(pullResult && !pullResult.ok ? { error: pullResult.error } : {}),
      };
    });
  }

  async getBindingStatus(
    bindingId: number,
    options: { fetchRemote?: boolean } = {},
  ): Promise<MirrorStatusResult> {
    this.recoverTimedOutOperations();

    const localBinding = this.spool.getMirrorBinding(bindingId);
    const objects = this.spool.listMirrorObjects(bindingId);
    const localCounts: Record<MirrorLocalState, number> = {
      in_sync: 0,
      local_dirty: 0,
      remote_dirty: 0,
      pulling: 0,
      pushing: 0,
      error: 0,
    };
    const serverStateCounts: Record<MirrorServerSyncState, number> = {
      active: 0,
      conflicted: 0,
      tombstoned: 0,
    };

    for (const obj of objects) {
      localCounts[obj.localState] += 1;
      serverStateCounts[obj.serverSyncState] += 1;
    }

    const conflictBackups = this.listConflictBackups(bindingId);
    let remoteStatus: MirrorBindingStatusDto | undefined;
    let remoteError: string | undefined;

    if (options.fetchRemote !== false) {
      const res = await this.cloudClient.getMirrorBindingStatus(bindingId);
      if (res.ok && res.data) {
        remoteStatus = res.data;
      } else {
        remoteError = res.error || `status HTTP ${res.status}`;
      }
    }

    const currentRev = remoteStatus?.currentRev ?? localBinding?.currentRev ?? 0;
    const lastPulledRev = localBinding?.lastPulledRev ?? remoteStatus?.lastPulledRev ?? 0;

    return {
      ok: Boolean(localBinding || remoteStatus),
      bindingId,
      localBinding,
      localCounts,
      serverStateCounts,
      localObjectCount: objects.length,
      lagRev: Math.max(0, currentRev - lastPulledRev),
      conflictBackups,
      remoteStatus,
      remoteError,
    };
  }
}
