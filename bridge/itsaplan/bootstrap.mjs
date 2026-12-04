#!/usr/bin/env node
// Creates or updates the SLP coordination project on an Itsaplan instance: columns, labels,
// custom fields, pinned mirror documents and one issue per open Knowns task of the hub.
// Safe to run again: everything is matched by name, title or Knowns id before it is created.
// It only reads SLP_HOME and the toolkit; it writes nothing on the local machine.
//
//   ITSAPLAN_URL=http://host:3100 ITSAPLAN_API_KEY=... SLP_HOME=/path/to/hub \
//     node bridge/itsaplan/bootstrap.mjs --team 4 [--key SLP] [--name Supervision] [--dry-run]

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TOOLKIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const COLUMNS = [
  { name: "Inbox", stateType: "backlog", color: "#71717a", from: ["Backlog"] },
  { name: "Ready", stateType: "unstarted", color: "#6b7280", from: ["Todo", "To do"] },
  { name: "Queued", stateType: "unstarted", color: "#a855f7" },
  { name: "Running", stateType: "started", color: "#eab308", from: ["In Progress"] },
  { name: "In review", stateType: "started", color: "#3b82f6" },
  { name: "Blocked", stateType: "started", color: "#ef4444" },
  { name: "Done", stateType: "completed", color: "#22c55e" },
  { name: "Canceled", stateType: "canceled", color: "#52525b" },
];

const FIELDS = [
  { name: "knowns_ref", fieldType: "text" },
  { name: "paseo_agent", fieldType: "text" },
  { name: "candidate_sha", fieldType: "text" },
  { name: "report_kind", fieldType: "select", options: ["RESULT", "CHALLENGE", "DECISION_REQUEST", "BLOCKED"] },
];

const STATUS_COLUMN = {
  "todo": "Ready",
  "in-progress": "Running",
  "in-review": "In review",
  "blocked": "Blocked",
  "done": "Done",
  "cancelled": "Canceled",
  "canceled": "Canceled",
};
const MIRROR_NOTE = "Bản mirror từ Knowns/SLP trên máy. Sửa ở nguồn rồi chạy lại bootstrap; sửa ở đây sẽ bị ghi đè.";

function parseArgs(argv) {
  const out = { key: "SLP", name: "Supervision", dryRun: false, statuses: ["in-progress", "in-review"] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--team") out.team = argv[++i];
    else if (a === "--key") out.key = argv[++i];
    else if (a === "--name") out.name = argv[++i];
    else if (a === "--status") out.statuses = argv[++i].split(",");
    else if (a === "--dry-run") out.dryRun = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!out.team) throw new Error("--team <teamId> is required (see list_teams).");
  return out;
}

class Mcp {
  constructor(url, key) {
    this.url = `${url.replace(/\/+$/, "")}/mcp`;
    this.key = key;
    this.id = 0;
  }
  async call(name, args = {}) {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${this.key}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    const data = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n") || text;
    const msg = JSON.parse(data);
    if (msg.error) throw new Error(`${name}: ${msg.error.message}`);
    const sc = msg.result?.structuredContent;
    if (!sc?.ok) throw new Error(`${name}: ${sc?.error?.message ?? JSON.stringify(msg.result).slice(0, 300)}`);
    return sc.data;
  }
}

function knowns(cwd, args) {
  return execFileSync("knowns", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
}

function readIf(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n") : null;
}

const hash = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

function projectLabels(labels) {
  return (labels ?? []).flatMap((l) => l.split(",")).map((l) => l.trim()).filter((l) => l.startsWith("project:"));
}

function issueBody(task) {
  const parts = [`> ${MIRROR_NOTE}`, `> Knowns: \`${task.id}\` · trạng thái \`${task.status}\` · cập nhật ${task.updatedAt}`, ""];
  if (task.description) parts.push("## Mô tả", task.description, "");
  if (task.acceptanceCriteria?.length) {
    parts.push("## Acceptance criteria");
    task.acceptanceCriteria.forEach((ac, i) => parts.push(`${i + 1}. [${ac.completed ? "x" : " "}] ${ac.text}`));
    parts.push("");
  }
  if (task.implementationNotes) {
    const notes = task.implementationNotes.length > 12000 ? task.implementationNotes.slice(-12000) : task.implementationNotes;
    parts.push("## Ghi chú (phần cuối)", notes, "");
  }
  return parts.join("\n").slice(0, 49000);
}

function docSources(home, registry) {
  const docs = [];
  const add = (title, source, body) => body && docs.push({ title, source, content: `> ${MIRROR_NOTE}\n> Nguồn: \`${source}\`\n\n${body}` });
  add("SLP: cách làm việc", "docs/slp/README.md", readIf(path.join(home, "docs", "slp", "README.md")) ?? readIf(path.join(TOOLKIT, "docs", "slp", "README.md")));
  for (const role of ["lead", "peer", "supervisor"]) {
    const file = [path.join(home, "slp", "roles", `${role}.md`), path.join(TOOLKIT, "slp", "roles", `${role}.md`)].find(fs.existsSync);
    add(`SLP: vai trò ${role}`, `slp/roles/${role}.md`, file && readIf(file));
  }
  const rows = Object.entries(registry).sort(([a], [b]) => a.localeCompare(b)).map(([name, dir]) => {
    const hasKnowns = fs.existsSync(path.join(dir, ".knowns"));
    const taskRepo = readIf(path.join(home, "projects", name, "task-repo.txt"))?.trim();
    return `| \`${name}\` | ${hasKnowns ? "có" : "không (hub Knowns, tag \`project:" + name + "\`)"} | ${taskRepo ? `\`${taskRepo}\`` : "-"} | \`${dir}\` |`;
  });
  add("SLP: sổ project", "projects.json", [
    `Máy: \`${os.hostname()}\`. Task của project có Knowns nằm ở Knowns của project; project không có Knowns dùng Knowns của kho điều phối.`,
    "",
    "| Project | Knowns riêng | Task ở repo khác | Đường dẫn trên máy |",
    "|---|---|---|---|",
    ...rows,
  ].join("\n"));
  add("SLP: cầu nối Itsaplan (thiết kế)", "slp-toolkit/docs/slp/itsaplan-bridge.md", readIf(path.join(TOOLKIT, "docs", "slp", "itsaplan-bridge.md")));
  add("SLP: ghi chép Itsaplan", "slp-toolkit/docs/slp/itsaplan-notes.md", readIf(path.join(TOOLKIT, "docs", "slp", "itsaplan-notes.md")));
  return docs;
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  const url = process.env.ITSAPLAN_URL, key = process.env.ITSAPLAN_API_KEY;
  const home = process.env.SLP_HOME || path.join(os.homedir(), ".slp");
  if (!url || !key) throw new Error("Set ITSAPLAN_URL and ITSAPLAN_API_KEY.");
  const registry = JSON.parse(readIf(path.join(home, "projects.json")) ?? "{}");
  const mcp = new Mcp(url, key);
  const log = (...a) => console.log(...a);
  const write = async (name, args, what) => {
    if (opt.dryRun) { log(`[dry-run] ${what}`); return null; }
    log(what);
    return mcp.call(name, args);
  };

  // 1. Project
  let project = (await mcp.call("list_projects", { q: opt.key })).find((p) => p.key === opt.key && String(p.teamId) === String(opt.team));
  if (!project) {
    project = await write("create_project", { teamId: Number(opt.team), key: opt.key, name: opt.name, preset: "software",
      description: "Bảng điều phối SLP: task đang làm và chờ duyệt của các project, report của agent. Việc thực thi chạy bằng Paseo trên máy; Knowns là nguồn gốc của task." },
      `create project ${opt.key} (${opt.name})`);
    if (!project) return log("[dry-run] stop: project does not exist yet");
  }
  const ref = project.ref;
  log(`project ${ref} id=${project.id}`);
  let setup = await mcp.call("get_project", { projectKey: ref });

  // 2. Columns: rename the preset ones, create the rest, then order them.
  for (const col of COLUMNS) {
    const have = setup.columns.find((c) => c.name.toLowerCase() === col.name.toLowerCase());
    const old = !have && setup.columns.find((c) => (col.from ?? []).some((f) => f.toLowerCase() === c.name.toLowerCase()));
    if (have) continue;
    if (old) await write("update_column", { projectKey: ref, columnId: old.id, name: col.name, stateType: col.stateType, color: col.color }, `rename column ${old.name} -> ${col.name}`);
    else await write("create_column", { projectKey: ref, name: col.name, stateType: col.stateType, color: col.color }, `create column ${col.name}`);
  }
  setup = await mcp.call("get_project", { projectKey: ref });
  const colByName = Object.fromEntries(setup.columns.map((c) => [c.name.toLowerCase(), c]));
  const ordered = [...COLUMNS.map((c) => colByName[c.name.toLowerCase()]).filter(Boolean), ...setup.columns.filter((c) => !COLUMNS.some((t) => t.name.toLowerCase() === c.name.toLowerCase()))];
  if (ordered.map((c) => c.id).join() !== [...setup.columns].sort((a, b) => a.position - b.position).map((c) => c.id).join())
    await write("reorder_columns", { projectKey: ref, orderedIds: ordered.map((c) => c.id) }, "reorder columns");

  // 3. Custom fields
  const fields = await mcp.call("list_custom_fields", { projectKey: ref });
  for (const f of FIELDS) {
    if (!fields.some((x) => x.name === f.name)) await write("create_custom_field", { projectKey: ref, ...f }, `create field ${f.name}`);
  }
  const fieldByName = Object.fromEntries((await mcp.call("list_custom_fields", { projectKey: ref })).map((f) => [f.name, f]));

  // 4. Tasks from the hub Knowns
  const tasks = opt.statuses.flatMap((s) => JSON.parse(knowns(home, ["task", "list", "--json", "--status", s])) ?? []);
  const wantLabels = new Set([...Object.keys(registry).map((n) => `project:${n}`), ...tasks.flatMap((t) => projectLabels(t.labels))]);
  const labelByName = Object.fromEntries(setup.labels.map((l) => [l.name, l]));
  for (const name of [...wantLabels].sort()) {
    if (!labelByName[name]) {
      const made = await write("create_label", { projectKey: ref, name, color: "#0ea5e9" }, `create label ${name}`);
      if (made) labelByName[name] = made;
    }
  }

  let created = 0, updated = 0, same = 0;
  for (const t of tasks) {
    const column = colByName[(STATUS_COLUMN[t.status] ?? "Inbox").toLowerCase()];
    const title = `${t.id} ${t.title}`.slice(0, 250);
    const description = issueBody(t);
    const labels = projectLabels(t.labels);
    const labelIds = labels.map((l) => labelByName[l]?.id).filter(Boolean);
    const knownsRef = `${labels[0]?.slice("project:".length) ?? "hub"}:${t.id}`;
    const priority = ["urgent", "high", "medium", "low"].includes(t.priority) ? t.priority : null;
    const hits = await mcp.call("search_issues", { projectKey: ref, q: t.id, limit: 10 });
    const found = (Array.isArray(hits) ? hits : hits.items ?? []).find((i) => i.title.startsWith(`${t.id} `));
    let issueId = found?.id;
    if (!found) {
      const made = await write("create_issue", { projectKey: ref, columnId: column.id, title, description, priority, labelIds }, `create issue ${t.id} -> ${column.name}`);
      issueId = made?.id;
      created++;
    } else {
      const full = await mcp.call("get_issue", { issueId: found.id });
      const changed = full.title !== title || full.description !== description || full.columnId !== column.id || full.priority !== priority
        || [...(full.labelIds ?? [])].sort().join() !== [...labelIds].sort().join();
      if (changed) {
        await write("update_issue", { issueId: found.id, title, description, columnId: column.id, priority, labelIds }, `update issue ${t.id}`);
        updated++;
      } else same++;
      if ((full.fields ?? []).some((v) => v.fieldId === fieldByName.knowns_ref?.id && v.value === knownsRef)) continue;
    }
    if (issueId && fieldByName.knowns_ref) await write("set_issue_field_value", { issueId, fieldId: fieldByName.knowns_ref.id, value: knownsRef }, `  knowns_ref=${knownsRef}`);
  }
  log(`issues: ${created} created, ${updated} updated, ${same} unchanged`);

  // 5. Documents, matched by metadata.slpSource so equal titles ("Overview") stay apart.
  const docs = (await mcp.call("list_documents", { projectKey: ref })).filter((x) => !x.archivedAt);
  const bySource = new Map(docs.filter((x) => x.metadata?.slpSource).map((x) => [x.metadata.slpSource, x]));
  const stats = { created: 0, updated: 0, same: 0 };
  async function upsertDoc({ title, source, content, parentId = null, pin = false }) {
    const meta = { slpSource: source, slpHash: hash(`${title}\n${content}`) };
    const have = bySource.get(source) ?? (pin ? docs.find((x) => x.title === title && !x.metadata?.slpSource) : undefined);
    let docId = have?.id;
    if (!have) {
      const made = await write("create_document", { projectKey: ref, title, content, parentId, metadata: meta }, `create doc ${source}`);
      docId = made?.id;
      if (made) bySource.set(source, made);
      stats.created++;
    } else if (have.metadata?.slpHash !== meta.slpHash || (have.parentId ?? null) !== (parentId ?? null)) {
      const full = await mcp.call("get_document", { projectKey: ref, documentId: have.id });
      await write("update_document", { projectKey: ref, documentId: have.id, version: full.version, title, content, parentId, metadata: meta }, `update doc ${source}`);
      stats.updated++;
    } else stats.same++;
    if (pin && docId && !have?.isPinned) await write("set_document_pin", { projectKey: ref, documentId: docId, isPinned: true }, `  pin ${title}`);
    return docId;
  }

  for (const d of docSources(home, registry)) await upsertDoc({ ...d, pin: true });

  // Every Knowns doc of the hub, under one folder document per path segment.
  const kdocs = JSON.parse(knowns(home, ["doc", "list", "--json"])).sort((a, b) => a.path.localeCompare(b.path));
  const rootId = await upsertDoc({ title: "Knowns (kho điều phối)", source: "knowns-folder:", content: `> ${MIRROR_NOTE}\n\nDoc trong Knowns của kho điều phối (\`${home}\`), giữ cây thư mục. ${kdocs.length} doc.` });
  const folderIds = new Map([["", rootId]]);
  async function folderId(folder) {
    if (folderIds.has(folder)) return folderIds.get(folder);
    const parent = folder.includes("/") ? folder.slice(0, folder.lastIndexOf("/")) : "";
    const parentId = await folderId(parent);
    const id = await upsertDoc({ title: folder.split("/").pop(), source: `knowns-folder:${folder}`, parentId, content: `> ${MIRROR_NOTE}\n\nThư mục \`${folder}\` trong Knowns của kho điều phối.` });
    folderIds.set(folder, id);
    return id;
  }
  for (const k of kdocs) {
    const folder = k.folder ?? (k.path.includes("/") ? k.path.slice(0, k.path.lastIndexOf("/")) : "");
    const parentId = await folderId(folder);
    const prefix = folder ? `${folder.split("/").pop()}: ` : "";
    const header = [`> ${MIRROR_NOTE}`, `> Knowns: \`${k.path}\`${k.tags?.length ? ` · tag ${k.tags.map((t) => `\`${t}\``).join(", ")}` : ""} · cập nhật ${k.updatedAt}`];
    if (k.description) header.push(`>`, `> ${k.description}`);
    await upsertDoc({ title: `${prefix}${k.title}`.slice(0, 250), source: `knowns:${k.path}`, parentId, content: `${header.join("\n")}\n\n${k.content ?? ""}`.slice(0, 249000) });
  }

  // The short protocol of each project.
  const protoRoot = await upsertDoc({ title: "Protocol các project", source: "protocol-folder:", content: `> ${MIRROR_NOTE}\n\n\`projects/<tên>/protocol.md\` của kho điều phối: lệnh test, vùng cấm, cách làm việc riêng của từng project.` });
  for (const name of Object.keys(registry).sort()) {
    const body = readIf(path.join(home, "projects", name, "protocol.md"));
    if (body) await upsertDoc({ title: `${name}: protocol`, source: `protocol:${name}`, parentId: protoRoot, content: `> ${MIRROR_NOTE}\n> Nguồn: \`projects/${name}/protocol.md\`\n\n${body}` });
  }
  log(`docs: ${stats.created} created, ${stats.updated} updated, ${stats.same} unchanged`);
  log("done");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
