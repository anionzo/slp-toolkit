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

export function readNewCompleteLines(
  filePath: string,
  offset: number,
): { lines: Array<{ text: string; end: number }>; nextOffset: number } {
  const buf = fs.readFileSync(filePath);
  let effectiveOffset = offset;
  if (!Number.isFinite(effectiveOffset) || effectiveOffset < 0 || effectiveOffset > buf.length) {
    effectiveOffset = 0;
  }
  const lines: Array<{ text: string; end: number }> = [];
  let start = effectiveOffset;
  let lastEnd = effectiveOffset;

  for (let i = effectiveOffset; i < buf.length; i++) {
    if (buf[i] !== 0x0a) continue;
    const text = buf
      .subarray(start, i)
      .toString("utf8")
      .replace(/^\uFEFF/, "")
      .replace(/\r$/, "");
    lastEnd = i + 1;
    lines.push({ text, end: lastEnd });
    start = lastEnd;
  }

  return { lines, nextOffset: lastEnd };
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
  private readonly watchers = new Map<string, fs.FSWatcher>();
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

  private projectsDir(): string {
    return path.join(this.slpHome, "projects");
  }

  private listProjectNames(): string[] {
    const dir = this.projectsDir();
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
  }

  private watchDirectory(dirPath: string): void {
    if (!this.enableFsWatch || this.watchers.has(dirPath)) return;
    if (!fs.existsSync(dirPath)) return;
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

  private refreshWatchers(): void {
    const pDir = this.projectsDir();
    if (fs.existsSync(pDir)) {
      this.watchDirectory(pDir);
    }
    for (const project of this.listProjectNames()) {
      const projPath = path.join(pDir, project);
      this.watchDirectory(projPath);
      const inboxPath = path.join(projPath, "inbox");
      if (fs.existsSync(inboxPath)) {
        this.watchDirectory(inboxPath);
      }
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
    const prev = this.sessionIndex.get(agentId);
    const next: SessionIndexEntry = {
      agentId,
      project: typeof raw.project === "string" && raw.project.trim() ? raw.project.trim() : prev?.project || project,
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

  private rebuildSessionIndexFromDisk(): void {
    const pDir = this.projectsDir();
    for (const project of this.listProjectNames()) {
      const file = path.join(pDir, project, "sessions.jsonl");
      if (!fs.existsSync(file)) continue;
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

  private findMultiProjectSupervisors(projects: readonly string[]): Set<string> {
    const pDir = this.projectsDir();
    const byAgent = new Map<string, Set<string>>();
    for (const project of projects) {
      const file = path.join(pDir, project, "sessions.jsonl");
      if (!fs.existsSync(file)) continue;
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
          if (raw?.role !== "supervisor" || typeof raw.agentId !== "string" || typeof raw.project !== "string") {
            continue;
          }
          if (!raw.project.trim()) continue;
          const set = byAgent.get(raw.agentId) ?? new Set<string>();
          set.add(raw.project.trim());
          byAgent.set(raw.agentId, set);
        } catch {
          // ignore
        }
      }
    }
    const multi = new Set<string>();
    for (const [agentId, set] of byAgent) {
      if (set.size > 1) multi.add(agentId);
    }
    return multi;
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
      const projects = this.listProjectNames();
      if (this.enableFsWatch) this.refreshWatchers();

      const multiSupervisors = this.findMultiProjectSupervisors(projects);
      const pDir = this.projectsDir();

      // 1. Sweep sessions.jsonl files with durable byte offsets
      for (const project of projects) {
        const relPath = path.posix.join("projects", project, "sessions.jsonl");
        const fullPath = path.join(pDir, project, "sessions.jsonl");
        if (!fs.existsSync(fullPath)) continue;

        const cursorKey = `sessions:${relPath}`;
        const prevCursorRaw = this.spool.getCursor(cursorKey);
        const prevOffset = prevCursorRaw ? Number(prevCursorRaw) : 0;

        let readRes: { lines: Array<{ text: string; end: number }>; nextOffset: number };
        try {
          readRes = readNewCompleteLines(fullPath, prevOffset);
        } catch (err) {
          this.onError?.(`read ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }

        if (readRes.lines.length === 0) continue;

        const toEnqueue: SpoolEnqueueInput[] = [];
        const now = this.nowMs();

        for (const item of readRes.lines) {
          if (!item.text.trim()) continue;

          // Update session index before parsing so inbox reports in the same sweep see new sessions
          try {
            const rawObj = JSON.parse(item.text) as Record<string, unknown>;
            if (rawObj && typeof rawObj === "object" && !Array.isArray(rawObj)) {
              this.updateSessionIndexFromRaw(project, rawObj);
            }
          } catch {
            // handled by parseJournalLine below
          }

          const parsed = parseJournalLine(
            item.text,
            this.hub.hubId,
            this.sendPaths,
            multiSupervisors,
            this.knownSecrets,
          );
          if ("reason" in parsed) {
            result.journalRejected += 1;
            this.appendDeadLetter(relPath, `journal: ${parsed.reason}`, item.text);
            continue;
          }

          const dedupKey = `journal:${sha256Hex(`${relPath}\n${item.text}`)}`;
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
          cursorKey,
          String(readRes.nextOffset),
          toEnqueue,
          now,
        );
        result.journalEvents += committed.insertedCount;
        result.journalDuplicates += committed.duplicates;
      }

      // 2. Sweep projects/*/inbox/ for valid 6-section SLP reports
      for (const project of projects) {
        const inboxDir = path.join(pDir, project, "inbox");
        if (!fs.existsSync(inboxDir)) continue;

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
          let stat: fs.Stats;
          try {
            stat = fs.lstatSync(fullPath);
          } catch {
            continue;
          }
          if (!stat.isFile() || stat.isSymbolicLink()) {
            result.reportsSkipped += 1;
            continue;
          }
          if (stat.size === 0 || stat.size > this.maxReportBytes) {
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
          const uploadDedupKey = sha256Hex(`${relPath}|${stat.size}|${fileSha256}`);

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
              project,
              role: linked?.role,
              agentId: linked?.agentId,
              agentName: linked?.name,
              reportPath: this.sendPaths ? fullPath : relPath,
              fileSha256,
              fileSize: stat.size,
            },
            structuredPayload: {
              reportPath: this.sendPaths ? fullPath : relPath,
              reportKind: parsedReport.reportKind,
              ...(parsedReport.candidateSha ? { candidateSha: parsedReport.candidateSha } : {}),
              ...(parsedReport.baseSha ? { baseSha: parsedReport.baseSha } : {}),
              ...(parsedReport.branch ? { branch: parsedReport.branch } : {}),
              ...(issueKey ? { issueKey } : {}),
              ...(issueId ? { issueId } : {}),
              ...(linked?.agentId ? { agentId: linked.agentId } : {}),
            },
          };

          const now = this.nowMs();
          const enq = this.spool.enqueueReportWithUploadRecord(
            {
              dedupKey: uploadDedupKey,
              path: relPath,
              size: stat.size,
              sha256: fileSha256,
              uploadedAt: now,
            },
            {
              kind: "report_upload",
              dedupKey: `report:${uploadDedupKey}`,
              payload: redactValue(reportPayload as unknown as Record<string, unknown>, this.knownSecrets),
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
