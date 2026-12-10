import fs from "node:fs";
import path from "node:path";
import {
  matchesReportPattern,
  parseSixSectionReport,
  redactSecrets,
  redactValue,
  sha256Hex,
} from "./redact.ts";
import type { DurableSpool } from "./spool.ts";
import {
  DEFAULT_MAX_REPORT_BYTES,
  type HubIdentity,
  type RegistryEventPayload,
  type ReportKind,
  type ReportUploadPayload,
  type SessionIndexEntry,
  type SpoolEnqueueInput,
} from "./types.ts";

const MAX_LINE_BYTES = 16 * 1024;
const EVENT_KINDS = new Set(["created", "registered", "status"]);
const REPORT_KINDS = new Set<ReportKind>(["RESULT", "CHALLENGE", "DECISION_REQUEST", "BLOCKED"]);
const EVENT_FIELDS = [
  "ts",
  "hubId",
  "host",
  "project",
  "by",
  "event",
  "agentId",
  "parentId",
  "name",
  "role",
  "provider",
  "model",
  "thinking",
  "task",
  "report",
  "cwd",
  "status",
  "workspaceId",
  "issueKey",
  "activity",
  "reportKind",
] as const;
const LONG_FIELDS = new Set(["task", "report", "cwd", "status"]);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export interface SlpFileWatcherOptions {
  slpHome: string;
  spool: DurableSpool;
  hub: HubIdentity;
  sendPaths: boolean;
  reportPattern?: string;
  maxReportBytes?: number;
  knownSecrets?: readonly string[];
  enableFsWatch?: boolean;
  onIngested?: (count: number) => void;
  onError?: (err: string) => void;
  nowMs?: () => number;
}

export interface FileSweepResult {
  journalEvents: number;
  journalDuplicates: number;
  journalRejected: number;
  reportsCaptured: number;
  reportsSkipped: number;
  reportsDuplicate: number;
}

function toMs(v: string): string {
  return v.replace(/(\.\d{3})\d+/, "$1");
}

/**
 * B4: Verifies targetPath is NOT a symlink, matches expected file/dir type, and its realpath stays inside rootReal.
 */
export function isContainedNoSymlink(
  rootReal: string,
  targetPath: string,
  expectType: "file" | "dir",
): { ok: true; stat: fs.Stats; realPath: string } | { ok: false } {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return { ok: false };
  }
  if (stat.isSymbolicLink()) return { ok: false };
  if (expectType === "file" && !stat.isFile()) return { ok: false };
  if (expectType === "dir" && !stat.isDirectory()) return { ok: false };

  let realPath: string;
  try {
    realPath = fs.realpathSync(targetPath);
  } catch {
    return { ok: false };
  }
  if (realPath !== rootReal && !realPath.startsWith(rootReal + path.sep)) {
    return { ok: false };
  }
  return { ok: true, stat, realPath };
}

/**
 * B4: Delta reader using positional fs.readSync from `offset` so large sessions.jsonl files
 * are NEVER re-read from byte 0 on every sweep (protects NFR-1 RSS <= 80 MB budget).
 */
export function readNewCompleteLines(
  filePath: string,
  offset: number,
): { lines: Array<{ text: string; end: number }>; nextOffset: number; bytesRead: number } {
  const fd = fs.openSync(filePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    let effectiveOffset = offset;
    if (!Number.isFinite(effectiveOffset) || effectiveOffset < 0 || effectiveOffset > fileSize) {
      effectiveOffset = 0;
    }

    const toRead = fileSize - effectiveOffset;
    if (toRead <= 0) {
      return { lines: [], nextOffset: effectiveOffset, bytesRead: 0 };
    }

    const buf = Buffer.allocUnsafe(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const n = fs.readSync(fd, buf, totalRead, toRead - totalRead, effectiveOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }

    const slice = totalRead === toRead ? buf : buf.subarray(0, totalRead);
    const lines: Array<{ text: string; end: number }> = [];
    let start = 0;
    let lastEnd = effectiveOffset;

    for (let i = 0; i < slice.length; i++) {
      if (slice[i] !== 0x0a) continue;
      const text = slice
        .subarray(start, i)
        .toString("utf8")
        .replace(/^\uFEFF/, "")
        .replace(/\r$/, "");
      lastEnd = effectiveOffset + i + 1;
      lines.push({ text, end: lastEnd });
      start = i + 1;
    }

    return { lines, nextOffset: lastEnd, bytesRead: totalRead };
  } finally {
    fs.closeSync(fd);
  }
}

export function parseJournalLine(
  line: string,
  hubId: string,
  sendPaths: boolean,
  multiProjectSupervisors: ReadonlySet<string>,
  knownSecrets: readonly string[],
): { event: RegistryEventPayload; issueId?: number } | { reason: string } {
  if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) return { reason: "line exceeds 16 KiB" };
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { reason: "invalid JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { reason: "not an object" };
  const obj = raw as Record<string, unknown>;
  const ev: Record<string, unknown> = {};

  for (const key of EVENT_FIELDS) {
    const val = obj[key];
    if (val === undefined || val === null || val === "") continue;
    if (typeof val !== "string") return { reason: `field ${key} is not a string` };
    if (key === "cwd" && !sendPaths) continue;
    const limit = LONG_FIELDS.has(key) ? 4000 : 2000;
    if (val.length > limit) return { reason: `field ${key} too long` };
    if (key === "activity" && /[\r\n]/.test(val)) return { reason: "field activity is not one line" };
    if (key === "reportKind" && !REPORT_KINDS.has(val as ReportKind)) {
      return { reason: `invalid reportKind ${val}` };
    }
    ev[key] = key === "ts" ? toMs(val) : val;
  }

  if (typeof ev.ts !== "string" || typeof ev.event !== "string" || typeof ev.agentId !== "string") {
    return { reason: "missing ts, event or agentId" };
  }
  if (!ISO_RE.test(ev.ts)) return { reason: "invalid ts" };
  if (!EVENT_KINDS.has(ev.event)) return { reason: `unknown event ${ev.event}` };
  if (typeof ev.hubId === "string" && hubId && ev.hubId !== hubId) {
    return { reason: "hubId differs from hub.json" };
  }
  if (!ev.hubId && hubId) ev.hubId = hubId;

  if (multiProjectSupervisors.has(ev.agentId)) {
    ev.project = "";
  }

  const issueId =
    typeof obj.issueId === "number" && Number.isInteger(obj.issueId) && obj.issueId > 0
      ? obj.issueId
      : undefined;

  return { event: redactValue(ev as RegistryEventPayload, knownSecrets), issueId };
}

export class SlpFileWatcher {
  private readonly slpHome: string;
  private readonly spool: DurableSpool;
  private readonly hub: HubIdentity;
  private readonly sendPaths: boolean;
  private readonly reportPattern: string;
  private readonly maxReportBytes: number;
  private readonly knownSecrets: readonly string[];
  private readonly enableFsWatch: boolean;
  private readonly onIngested?: (count: number) => void;
  private readonly onError?: (err: string) => void;
  private readonly nowMs: () => number;

  private readonly sessionIndex = new Map<string, SessionIndexEntry>();
  private readonly supervisorProjects = new Map<string, Set<string>>();
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private sessionIndexInitialized = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private sweeping = false;

  constructor(options: SlpFileWatcherOptions) {
    this.slpHome = options.slpHome;
    this.spool = options.spool;
    this.hub = options.hub;
    this.sendPaths = options.sendPaths;
    this.reportPattern = options.reportPattern ?? "*-report.md";
    this.maxReportBytes = options.maxReportBytes ?? DEFAULT_MAX_REPORT_BYTES;
    this.knownSecrets = options.knownSecrets ?? [];
    this.enableFsWatch = options.enableFsWatch ?? true;
    this.onIngested = options.onIngested;
    this.onError = options.onError;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  start(): void {
    this.rebuildSessionIndexFromDisk();
    if (this.enableFsWatch) {
      this.refreshWatchers();
    }
  }

  stop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const w of this.watchers.values()) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.watchers.clear();
  }

  getSessionIndex(): ReadonlyMap<string, SessionIndexEntry> {
    return this.sessionIndex;
  }

  private resolveHomeReal(): string | null {
    try {
      return fs.realpathSync(this.slpHome);
    } catch {
      return null;
    }
  }

  private projectsDir(): string {
    return path.join(this.slpHome, "projects");
  }

  private listProjectNames(homeReal: string): string[] {
    const dir = this.projectsDir();
    const check = isContainedNoSymlink(homeReal, dir, "dir");
    if (!check.ok) return [];
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.isSymbolicLink())
        .map((d) => d.name)
        .filter((name) => isContainedNoSymlink(homeReal, path.join(dir, name), "dir").ok)
        .sort();
    } catch {
      return [];
    }
  }

  private watchDirectory(homeReal: string, dirPath: string): void {
    if (!this.enableFsWatch || this.watchers.has(dirPath)) return;
    if (!isContainedNoSymlink(homeReal, dirPath, "dir").ok) return;
    try {
      const w = fs.watch(dirPath, () => {
        this.scheduleSweep();
      });
      w.on("error", (err) => {
        this.onError?.(`fs.watch ${dirPath}: ${err instanceof Error ? err.message : String(err)}`);
      });
      this.watchers.set(dirPath, w);
    } catch (err) {
      this.onError?.(`fs.watch init ${dirPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private refreshWatchers(homeReal?: string): void {
    const resolved = homeReal ?? this.resolveHomeReal();
    if (!resolved) return;
    const pDir = this.projectsDir();
    this.watchDirectory(resolved, pDir);
    for (const project of this.listProjectNames(resolved)) {
      const projPath = path.join(pDir, project);
      this.watchDirectory(resolved, projPath);
      const inboxPath = path.join(projPath, "inbox");
      this.watchDirectory(resolved, inboxPath);
    }
  }

  private scheduleSweep(): void {
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.sweep();
    }, 60);
    if (typeof (this.debounceTimer as unknown as { unref?: () => void }).unref === "function") {
      (this.debounceTimer as unknown as { unref: () => void }).unref();
    }
  }

  private updateSessionIndexFromRaw(project: string, raw: Record<string, unknown>): void {
    const agentId = typeof raw.agentId === "string" ? raw.agentId.trim() : "";
    if (!agentId) return;
    const rawProject = typeof raw.project === "string" && raw.project.trim() ? raw.project.trim() : "";
    const effectiveProject = rawProject || project;

    // B4: maintain multi-project supervisor membership incrementally (no full re-reads per sweep!)
    if (raw.role === "supervisor" && effectiveProject) {
      let set = this.supervisorProjects.get(agentId);
      if (!set) {
        set = new Set<string>();
        this.supervisorProjects.set(agentId, set);
      }
      set.add(effectiveProject);
    }

    const prev = this.sessionIndex.get(agentId);
    const next: SessionIndexEntry = {
      agentId,
      project: rawProject || prev?.project || project,
      role: typeof raw.role === "string" && raw.role.trim() ? raw.role.trim() : prev?.role,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : prev?.name,
      task: typeof raw.task === "string" && raw.task.trim() ? raw.task.trim() : prev?.task,
      report: typeof raw.report === "string" && raw.report.trim() ? raw.report.trim() : prev?.report,
      issueKey: typeof raw.issueKey === "string" && raw.issueKey.trim() ? raw.issueKey.trim() : prev?.issueKey,
      issueId:
        typeof raw.issueId === "number" && Number.isInteger(raw.issueId) && raw.issueId > 0
          ? raw.issueId
          : prev?.issueId,
      parentId: typeof raw.parentId === "string" && raw.parentId.trim() ? raw.parentId.trim() : prev?.parentId,
      status: typeof raw.status === "string" && raw.status.trim() ? raw.status.trim() : prev?.status,
    };
    this.sessionIndex.set(agentId, next);
  }

  private getMultiProjectSupervisors(): Set<string> {
    const multi = new Set<string>();
    for (const [agentId, projects] of this.supervisorProjects) {
      if (projects.size > 1) multi.add(agentId);
    }
    return multi;
  }

  /**
   * One-time startup scan to hydrate sessionIndex and supervisorProjects from existing sessions.jsonl files.
   * M1: also called lazily on the first sweep() so `--once` mode always has full session/issue linkage.
   */
  rebuildSessionIndexFromDisk(): void {
    this.sessionIndexInitialized = true;
    const homeReal = this.resolveHomeReal();
    if (!homeReal) return;
    const pDir = this.projectsDir();
    for (const project of this.listProjectNames(homeReal)) {
      const file = path.join(pDir, project, "sessions.jsonl");
      if (!isContainedNoSymlink(homeReal, file, "file").ok) continue;
      let text: string;
      try {
        text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const raw = JSON.parse(line) as Record<string, unknown>;
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            this.updateSessionIndexFromRaw(project, raw);
          }
        } catch {
          // ignore malformed historical line
        }
      }
    }
  }

  private findSessionForReport(project: string, filePath: string, fileName: string): SessionIndexEntry | undefined {
    const normalizedPath = path.resolve(filePath);
    const derivedName = fileName.endsWith("-report.md")
      ? fileName.slice(0, -"-report.md".length)
      : "";

    let fallbackByName: SessionIndexEntry | undefined;
    for (const entry of this.sessionIndex.values()) {
      if (entry.report && path.resolve(entry.report) === normalizedPath) {
        return entry;
      }
      if (derivedName && entry.project === project && entry.name === derivedName) {
        fallbackByName = entry;
      }
    }
    return fallbackByName;
  }

  private appendDeadLetter(relPath: string, reason: string, line: string): void {
    try {
      const deadPath = path.join(this.slpHome, "cloud", "dead-letter.jsonl");
      fs.mkdirSync(path.dirname(deadPath), { recursive: true });
      const entry = {
        at: new Date(this.nowMs()).toISOString(),
        file: relPath,
        reason,
        line: redactSecrets(line.slice(0, 4000), this.knownSecrets),
      };
      fs.appendFileSync(deadPath, JSON.stringify(entry) + "\n", "utf8");
    } catch {
      // best effort
    }
  }

  sweep(): FileSweepResult {
    const result: FileSweepResult = {
      journalEvents: 0,
      journalDuplicates: 0,
      journalRejected: 0,
      reportsCaptured: 0,
      reportsSkipped: 0,
      reportsDuplicate: 0,
    };
    if (this.sweeping) return result;
    this.sweeping = true;

    try {
      // M1: ensure sessionIndex & supervisorProjects are populated even when called via --once without start()
      if (!this.sessionIndexInitialized) {
        this.rebuildSessionIndexFromDisk();
      }

      const homeReal = this.resolveHomeReal();
      if (!homeReal) return result;

      const projects = this.listProjectNames(homeReal);
      if (this.enableFsWatch) this.refreshWatchers(homeReal);

      const pDir = this.projectsDir();

      // 1. Sweep sessions.jsonl files using delta positional reads (never re-reading from byte 0)
      const pendingJournals: Array<{
        project: string;
        relPath: string;
        cursorKey: string;
        lines: Array<{ text: string; end: number }>;
        nextOffset: number;
      }> = [];

      for (const project of projects) {
        const relPath = path.posix.join("projects", project, "sessions.jsonl");
        const fullPath = path.join(pDir, project, "sessions.jsonl");
        // B4: reject symlink or escaped sessions.jsonl
        if (!isContainedNoSymlink(homeReal, fullPath, "file").ok) continue;

        const cursorKey = `sessions:${relPath}`;
        const prevCursorRaw = this.spool.getCursor(cursorKey);
        const prevOffset = prevCursorRaw ? Number(prevCursorRaw) : 0;

        let readRes: { lines: Array<{ text: string; end: number }>; nextOffset: number; bytesRead: number };
        try {
          readRes = readNewCompleteLines(fullPath, prevOffset);
        } catch (err) {
          this.onError?.(`read ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }

        if (readRes.lines.length === 0) continue;

        // First update sessionIndex & supervisorProjects incrementally from the new delta lines
        for (const item of readRes.lines) {
          if (!item.text.trim()) continue;
          try {
            const rawObj = JSON.parse(item.text) as Record<string, unknown>;
            if (rawObj && typeof rawObj === "object" && !Array.isArray(rawObj)) {
              this.updateSessionIndexFromRaw(project, rawObj);
            }
          } catch {
            // handled by parseJournalLine below
          }
        }

        pendingJournals.push({
          project,
          relPath,
          cursorKey,
          lines: readRes.lines,
          nextOffset: readRes.nextOffset,
        });
      }

      const multiSupervisors = this.getMultiProjectSupervisors();
      for (const journal of pendingJournals) {
        const toEnqueue: SpoolEnqueueInput[] = [];
        const now = this.nowMs();

        for (const item of journal.lines) {
          if (!item.text.trim()) continue;
          const parsed = parseJournalLine(
            item.text,
            this.hub.hubId,
            this.sendPaths,
            multiSupervisors,
            this.knownSecrets,
          );
          if ("reason" in parsed) {
            result.journalRejected += 1;
            this.appendDeadLetter(journal.relPath, `journal: ${parsed.reason}`, item.text);
            continue;
          }

          const dedupKey = `journal:${sha256Hex(`${journal.relPath}\n${item.text}`)}`;
          toEnqueue.push({
            kind: "registry_event",
            dedupKey,
            payload: parsed.event,
            priority: 2,
            nowMs: now,
          });
        }

        // Atomic commit of both events and updated cursor offset
        const committed = this.spool.enqueueEventsWithCursor(
          journal.cursorKey,
          String(journal.nextOffset),
          toEnqueue,
          now,
        );
        result.journalEvents += committed.insertedCount;
        result.journalDuplicates += committed.duplicates;
      }

      // 2. Sweep projects/*/inbox/ for valid 6-section SLP reports
      for (const project of projects) {
        const inboxDir = path.join(pDir, project, "inbox");
        // B4: verify inboxDir is not a symlink and stays contained inside slpHome
        const inboxCheck = isContainedNoSymlink(homeReal, inboxDir, "dir");
        if (!inboxCheck.ok) continue;

        let files: string[];
        try {
          files = fs.readdirSync(inboxDir).sort();
        } catch (err) {
          this.onError?.(`readdir inbox ${project}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }

        for (const fileName of files) {
          if (!matchesReportPattern(fileName, this.reportPattern)) {
            result.reportsSkipped += 1;
            continue;
          }

          const fullPath = path.join(inboxDir, fileName);
          // B4: lstat (reject symlink) + realpath containment inside inboxReal (and thus slpHome)
          const fileCheck = isContainedNoSymlink(inboxCheck.realPath, fullPath, "file");
          if (!fileCheck.ok) {
            result.reportsSkipped += 1;
            continue;
          }
          if (fileCheck.stat.size === 0 || fileCheck.stat.size > this.maxReportBytes) {
            result.reportsSkipped += 1;
            continue;
          }

          let rawBuf: Buffer;
          try {
            rawBuf = fs.readFileSync(fullPath);
          } catch (err) {
            this.onError?.(`read report ${fileName}: ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }

          // B4: re-check actual read length against maxReportBytes to prevent TOCTOU growth bypass
          if (rawBuf.length === 0 || rawBuf.length > this.maxReportBytes) {
            result.reportsSkipped += 1;
            continue;
          }

          // Reject binary files containing NUL bytes
          if (rawBuf.includes(0)) {
            result.reportsSkipped += 1;
            continue;
          }

          const rawText = rawBuf.toString("utf8");
          const parsedReport = parseSixSectionReport(rawText);
          if (!parsedReport) {
            // AC-7: file missing valid 6-section SLP report structure MUST NOT be uploaded as report
            result.reportsSkipped += 1;
            continue;
          }

          const fileSha256 = sha256Hex(rawBuf);
          const relPath = path.posix.join("projects", project, "inbox", fileName);
          const uploadDedupKey = sha256Hex(`${relPath}|${rawBuf.length}|${fileSha256}`);

          if (this.spool.hasReportUpload(uploadDedupKey)) {
            result.reportsDuplicate += 1;
            continue;
          }

          // Redact all secrets BEFORE building payload or writing to spool!
          const redactedBody = redactSecrets(rawText, this.knownSecrets);
          const redactedSubject = redactSecrets(parsedReport.title, this.knownSecrets).slice(0, 300);

          const linked = this.findSessionForReport(project, fullPath, fileName);
          const issueKey = linked?.issueKey || parsedReport.issueKey;
          const issueId = linked?.issueId;

          const recipientType = linked?.parentId ? "session" : "project";
          const recipientId = linked?.parentId || project;

          const reportPayload: ReportUploadPayload = {
            recipientType,
            recipientId,
            kind: "report",
            reportKind: parsedReport.reportKind,
            projectKey: project,
            subject: redactedSubject,
            body: redactedBody,
            idempotencyKey: `report:${uploadDedupKey}`,
            origin: {
              source: "agentd_file_capture",
              hubId: this.hub.hubId,
              ...(linked?.agentId ? { agentId: linked.agentId } : {}),
              ...(linked?.task ? { taskRef: linked.task } : {}),
              reportPath: this.sendPaths ? fullPath : relPath,
            },
            structuredPayload: {
              reportPath: this.sendPaths ? fullPath : relPath,
              ...(parsedReport.candidateSha ? { candidateSha: parsedReport.candidateSha } : {}),
              ...(issueKey ? { issueKey } : {}),
              ...(issueId ? { issueId } : {}),
              ...(linked?.task ? { taskRef: linked.task } : {}),
              metadata: {
                project,
                ...(linked?.role ? { role: linked.role } : {}),
                ...(linked?.name ? { agentName: linked.name } : {}),
                fileSha256,
                fileSize: rawBuf.length,
                ...(parsedReport.baseSha ? { baseSha: parsedReport.baseSha } : {}),
                ...(parsedReport.branch ? { branch: parsedReport.branch } : {}),
              },
            },
          };

          const spoolPayload = redactValue(
            reportPayload as unknown as Record<string, unknown>,
            this.knownSecrets,
          );
          // Redaction can expand secret assignments; enforce the server limit on the upload body.
          if (Buffer.byteLength(String(spoolPayload.body ?? ""), "utf8") > this.maxReportBytes) {
            result.reportsSkipped += 1;
            continue;
          }

          const now = this.nowMs();
          const enq = this.spool.enqueueReportWithUploadRecord(
            {
              dedupKey: uploadDedupKey,
              path: relPath,
              size: rawBuf.length,
              sha256: fileSha256,
              uploadedAt: now,
            },
            {
              kind: "report_upload",
              dedupKey: `report:${uploadDedupKey}`,
              payload: spoolPayload,
              priority: 3, // high coordination priority
              nowMs: now,
            },
          );

          if (enq.inserted) {
            result.reportsCaptured += 1;

            // Also record reportKind onto registry session event when linked session is known
            if (linked?.agentId) {
              const statusEv: RegistryEventPayload = {
                ts: new Date(now).toISOString(),
                event: "status",
                agentId: linked.agentId,
                hubId: this.hub.hubId,
                ...(this.hub.host ? { host: this.hub.host } : {}),
                project,
                ...(linked.role ? { role: linked.role } : {}),
                ...(linked.name ? { name: linked.name } : {}),
                ...(issueKey ? { issueKey } : {}),
                reportKind: parsedReport.reportKind,
                activity: `report captured (${parsedReport.reportKind})`,
              };
              this.spool.enqueueEvent({
                kind: "registry_event",
                dedupKey: `report-status:${uploadDedupKey}`,
                payload: redactValue(statusEv, this.knownSecrets),
                priority: 3,
                nowMs: now,
              });
            }
          } else {
            result.reportsDuplicate += 1;
          }
        }
      }

      const totalNew = result.journalEvents + result.reportsCaptured;
      if (totalNew > 0) {
        this.onIngested?.(totalNew);
      }

      return result;
    } finally {
      this.sweeping = false;
    }
  }
}
