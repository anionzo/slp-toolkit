import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "./redact.ts";

const SAFE_PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const AGENT_NOT_FOUND_RE =
  /\b(not[\s_-]*found|no\s+such\s+agent|agent_not_found|deleted|does\s+not\s+exist|unknown\s+agent|404)\b/i;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOLKIT_ROOT = path.resolve(MODULE_DIR, "..", "..");

export interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  spawnError?: string;
}

export type SpawnRunner = (
  argv: string[],
  options: { env: Record<string, string>; cwd?: string; timeoutMs: number },
) => Promise<SpawnResult>;

export interface SendToAgentRequest {
  agentId: string;
  messageId: string;
  subject?: string | null;
  body: string;
  behavior?: "steer" | "queue" | "interrupt";
}

export type SendToAgentResult =
  | { ok: true; stdout: string }
  | { ok: false; permanent: true; kind: "agent_not_found"; reason: string }
  | { ok: false; permanent: false; kind: "transient"; reason: string };

export interface DispatchProjectRequest {
  project: string;
  messageId: string;
  subject?: string | null;
  body: string;
  origin?: string;
  taskId?: string;
  issueKey?: string;
  reportPath?: string;
  parentAgentId?: string;
  role?: string;
  name?: string;
  sessionToken?: string;
}

export type DispatchProjectResult =
  | { ok: true; agentId: string; reportPath: string; assignmentFile: string; stdout: string }
  | { ok: false; permanent: boolean; reason: string };

export interface ProcessAdapterOptions {
  slpHome: string;
  paseoBin?: string;
  slpScript?: string;
  platform?: NodeJS.Platform;
  keyEnv?: string;
  knownSecrets?: readonly string[];
  baseEnv?: Record<string, string | undefined>;
  sendTimeoutMs?: number;
  dispatchTimeoutMs?: number;
  spawnRunner?: SpawnRunner;
}

export function resolvePaseoBin(
  override?: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string {
  if (override && override.trim()) return override.trim();
  if (env.PASEO_BIN && env.PASEO_BIN.trim()) return env.PASEO_BIN.trim();
  if (platform === "win32") return "paseo.cmd";
  const localBin = path.join(os.homedir(), ".local", "bin", "paseo");
  if (fs.existsSync(localBin)) return localBin;
  return "paseo";
}

export function resolveSlpScript(
  slpHome: string,
  override?: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = [override, env.SLP_SCRIPT, env.SLP_SH].find(
    (v) => typeof v === "string" && v.trim(),
  );
  if (explicit) return explicit.trim();
  const scriptName = platform === "win32" ? "slp.ps1" : "slp.sh";
  const candidates = [path.join(TOOLKIT_ROOT, scriptName), path.join(slpHome, scriptName)];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

/**
 * Pure arg-array builder for cross-platform `slp run` execution (zero shell interpolation).
 */
export function buildSlpSpawnArgv(
  script: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const isPs1 = /\.ps1$/i.test(script);
  if (isPs1 || platform === "win32") {
    if (isPs1) {
      const mapped: string[] = [];
      for (const arg of args) {
        if (arg === "--issue-key") mapped.push("-IssueKey");
        else if (arg === "--task-id") mapped.push("-TaskId");
        else if (arg === "--origin") mapped.push("-Origin");
        else if (arg === "--role") mapped.push("-Role");
        else if (arg === "--name") mapped.push("-Name");
        else if (arg === "--json") mapped.push("-Json");
        else mapped.push(arg);
      }
      return ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...mapped];
    }
  }
  if (/\.sh$/i.test(script)) {
    return ["bash", script, ...args];
  }
  return [script, ...args];
}

export function sanitizeChildEnv(
  baseEnv: Record<string, string | undefined>,
  opts: {
    slpHome: string;
    keyEnv?: string;
    parentAgentId?: string;
    sessionToken?: string;
    reportPath?: string;
  },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== "string") continue;
    if (opts.keyEnv && k === opts.keyEnv) continue;
    if (/(?:key|token|secret|password|passwd)/i.test(k)) continue;
    out[k] = v;
  }
  out.SLP_HOME = opts.slpHome;
  if (opts.parentAgentId) out.PASEO_AGENT_ID = opts.parentAgentId;
  if (opts.sessionToken) out.PRO_SLP_SESSION_TOKEN = opts.sessionToken;
  if (opts.reportPath) out.SLP_DISPATCH_REPORT_PATH = opts.reportPath;
  return out;
}

export function loadProjectAllowlist(slpHome: string): Map<string, string> {
  const file = path.join(slpHome, "projects.json");
  const projects = new Map<string, string>();
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return projects;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return projects;
  const obj = raw as Record<string, unknown>;
  const source =
    obj.projects && typeof obj.projects === "object" && !Array.isArray(obj.projects)
      ? (obj.projects as Record<string, unknown>)
      : obj;

  for (const [name, value] of Object.entries(source)) {
    let repoPath = "";
    if (typeof value === "string") repoPath = value;
    else if (value && typeof value === "object" && typeof (value as Record<string, unknown>).path === "string") {
      repoPath = (value as Record<string, unknown>).path as string;
    }
    if (repoPath && SAFE_PROJECT_NAME.test(name)) {
      projects.set(name, repoPath);
    }
  }
  return projects;
}

export function validateProjectAllowlist(
  slpHome: string,
  project: string,
): { ok: true; projectPath: string } | { ok: false; reason: string } {
  const trimmed = String(project || "").trim();
  if (!trimmed || !SAFE_PROJECT_NAME.test(trimmed)) {
    return { ok: false, reason: "unsafe_project_name" };
  }
  const allowlist = loadProjectAllowlist(slpHome);
  const projectPath = allowlist.get(trimmed);
  if (!projectPath) {
    return { ok: false, reason: "project_not_allowed" };
  }
  return { ok: true, projectPath };
}

export function formatPromptWithMarker(
  messageId: string,
  subject: string | null | undefined,
  body: string,
): string {
  const marker = `[slp-msg:${messageId}]`;
  const parts: string[] = [];
  if (!body.includes(marker)) {
    parts.push(marker);
  }
  if (subject && subject.trim()) {
    parts.push(`# ${subject.trim()}`);
  }
  parts.push(body.trim());
  return parts.join("\n\n") + "\n";
}

function parseLastJsonObject(text: string): Record<string, unknown> {
  const lines = String(text || "").trim().split("\n").reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // keep scanning
    }
  }
  return {};
}

export async function defaultBunSpawnRunner(
  argv: string[],
  options: { env: Record<string, string>; cwd?: string; timeoutMs: number },
): Promise<SpawnResult> {
  if (!Array.isArray(argv) || argv.length === 0) {
    return { exitCode: 1, stdout: "", stderr: "", spawnError: "empty argv" };
  }
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      env: options.env,
      cwd: options.cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "",
      spawnError: err instanceof Error ? err.message : String(err),
    };
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }, options.timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      proc.stdout && typeof proc.stdout !== "number"
        ? new Response(proc.stdout).text()
        : Promise.resolve(""),
      proc.stderr && typeof proc.stderr !== "number"
        ? new Response(proc.stderr).text()
        : Promise.resolve(""),
      proc.exited,
    ]);
    return {
      exitCode: timedOut ? 124 : exitCode,
      stdout,
      stderr,
      timedOut,
    };
  } finally {
    clearTimeout(timer);
  }
}

export class ProcessAdapter {
  private readonly slpHome: string;
  private readonly paseoBin: string;
  private readonly slpScript: string;
  private readonly platform: NodeJS.Platform;
  private readonly keyEnv: string;
  private readonly knownSecrets: readonly string[];
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly sendTimeoutMs: number;
  private readonly dispatchTimeoutMs: number;
  private readonly spawnRunner: SpawnRunner;

  constructor(options: ProcessAdapterOptions) {
    this.slpHome = options.slpHome;
    this.platform = options.platform ?? process.platform;
    this.baseEnv = options.baseEnv ?? process.env;
    this.paseoBin = resolvePaseoBin(options.paseoBin, this.platform, this.baseEnv);
    this.slpScript = resolveSlpScript(options.slpHome, options.slpScript, this.platform, this.baseEnv);
    this.keyEnv = options.keyEnv ?? "ITSAPLAN_API_KEY";
    this.knownSecrets = options.knownSecrets ?? [];
    this.sendTimeoutMs = options.sendTimeoutMs ?? 30_000;
    this.dispatchTimeoutMs = options.dispatchTimeoutMs ?? 120_000;
    this.spawnRunner = options.spawnRunner ?? defaultBunSpawnRunner;
  }

  private redact(text: string): string {
    return redactSecrets(text, this.knownSecrets);
  }

  async sendToAgent(req: SendToAgentRequest): Promise<SendToAgentResult> {
    const tmpDir = path.join(this.slpHome, "agentd", "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    const safeId = req.messageId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
    const tmpFile = path.join(tmpDir, `msg-${safeId}-${crypto.randomBytes(6).toString("hex")}.txt`);
    const promptText = formatPromptWithMarker(req.messageId, req.subject, req.body);

    try {
      fs.writeFileSync(tmpFile, promptText, { encoding: "utf8", mode: 0o600 });
      const argv = [
        this.paseoBin,
        "send",
        req.agentId,
        "--prompt-file",
        tmpFile,
        "--no-wait",
      ];
      if (req.behavior) {
        argv.push("--behavior", req.behavior);
      }

      const env = sanitizeChildEnv(this.baseEnv, {
        slpHome: this.slpHome,
        keyEnv: this.keyEnv,
      });

      const res = await this.spawnRunner(argv, { env, timeoutMs: this.sendTimeoutMs });
      if (res.exitCode === 0 && !res.spawnError && !res.timedOut) {
        return { ok: true, stdout: this.redact(res.stdout).slice(0, 1000) };
      }

      const combined = this.redact(
        [res.spawnError, res.stderr, res.stdout].filter(Boolean).join(" ").trim(),
      ).slice(0, 500);

      if (AGENT_NOT_FOUND_RE.test(combined)) {
        return {
          ok: false,
          permanent: true,
          kind: "agent_not_found",
          reason: combined || "agent_not_found",
        };
      }

      return {
        ok: false,
        permanent: false,
        kind: "transient",
        reason: res.timedOut ? "paseo_send_timeout" : combined || `paseo send exited with ${res.exitCode}`,
      };
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // best-effort cleanup
      }
    }
  }

  async dispatchProject(req: DispatchProjectRequest): Promise<DispatchProjectResult> {
    const allow = validateProjectAllowlist(this.slpHome, req.project);
    if (!allow.ok) {
      return { ok: false, permanent: true, reason: allow.reason };
    }

    const inboxDir = path.join(this.slpHome, "projects", req.project, "inbox");
    fs.mkdirSync(inboxDir, { recursive: true });

    const safeMsgId = req.messageId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
    const assignmentFile = path.join(inboxDir, `dispatch-${safeMsgId}.md`);
    const assignmentContent = formatPromptWithMarker(req.messageId, req.subject, req.body);
    fs.writeFileSync(assignmentFile, assignmentContent, "utf8");

    const slpArgs: string[] = ["run", req.project, assignmentFile, "--json"];
    if (req.role && /^(peer|lead|supervisor)$/.test(req.role)) {
      slpArgs.push("--role", req.role);
    }
    if (req.name && /^[a-z0-9-]+$/.test(req.name)) {
      slpArgs.push("--name", req.name);
    }
    if (req.origin && req.origin.trim()) {
      slpArgs.push("--origin", req.origin.trim());
    }
    if (req.taskId && req.taskId.trim()) {
      slpArgs.push("--task-id", req.taskId.trim());
    }
    if (req.issueKey && /^[A-Z0-9]+-[0-9]+$/.test(req.issueKey.trim())) {
      slpArgs.push("--issue-key", req.issueKey.trim());
    }

    const argv = buildSlpSpawnArgv(this.slpScript, slpArgs, this.platform);
    const env = sanitizeChildEnv(this.baseEnv, {
      slpHome: this.slpHome,
      keyEnv: this.keyEnv,
      parentAgentId: req.parentAgentId,
      sessionToken: req.sessionToken,
      reportPath: req.reportPath,
    });

    const res = await this.spawnRunner(argv, { env, timeoutMs: this.dispatchTimeoutMs });
    if (res.exitCode !== 0 || res.spawnError || res.timedOut) {
      const detail = this.redact(
        [res.spawnError, res.stderr, res.stdout].filter(Boolean).join(" ").trim(),
      ).slice(0, 500);
      return {
        ok: false,
        permanent: !res.timedOut,
        reason: res.timedOut ? "dispatch_timeout" : detail || `slp run exited with ${res.exitCode}`,
      };
    }

    const parsed = parseLastJsonObject(res.stdout);
    const agentId = typeof parsed.agentId === "string" ? parsed.agentId : "";
    const reportPath =
      typeof parsed.reportPath === "string" ? parsed.reportPath : req.reportPath || "";

    return {
      ok: true,
      agentId,
      reportPath,
      assignmentFile,
      stdout: this.redact(res.stdout).slice(0, 1000),
    };
  }
}
