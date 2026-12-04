#!/usr/bin/env node
// Mirrors the Knowns of ONE project repository (its own .knowns/) onto one cloud project
// of an Itsaplan instance: columns, one issue per task, one document tree per docs.
// Safe to run again: issues are matched by the Knowns task id in the title, documents by
// metadata.slpSource. It only reads the repository; it writes nothing on the local machine.
//
//   ITSAPLAN_URL=http://host:3100 ITSAPLAN_API_KEY=... \
//     node bridge/itsaplan/mirror-project.mjs --team 4 --repo D:\path\to\repo \
//       --key DAOTAO --name daotao [--statuses todo,in-progress,in-review,blocked,done,cancelled] [--dry-run]

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";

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
const MIRROR_NOTE = "Bản mirror từ Knowns của repo trên máy. Sửa ở nguồn rồi chạy lại mirror; sửa ở đây sẽ bị ghi đè.";

function parseArgs(argv) {
  const out = { dryRun: false, statuses: ["todo", "in-progress", "in-review", "blocked", "done", "cancelled"], concurrency: 8 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--team") out.team = argv[++i];
    else if (a === "--key") out.key = argv[++i];
    else if (a === "--name") out.name = argv[++i];
    else if (a === "--repo") out.repo = argv[++i];
    else if (a === "--statuses") out.statuses = argv[++i].split(",");
    else if (a === "--concurrency") out.concurrency = Number(argv[++i]);
    else if (a === "--dry-run") out.dryRun = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!out.team) throw new Error("--team <teamId> is required (see list_teams).");
  if (!out.key || !out.name || !out.repo) throw new Error("--key, --name and --repo are required.");
  return out;
}

class Mcp {
  constructor(url, key) {
    this.url = `${url.replace(/\/+$/, "")}/mcp`;
    this.key = key;
    this.id = 0;
  }
  async call(name, args = {}, retries = 5) {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(this.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${this.key}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method: "tools/call", params: { name, arguments: args } }),
          signal: AbortSignal.timeout(60_000),
        });
        const text = await res.text();
        const data = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n") || text;
        let msg;
        try {
          msg = JSON.parse(data);
        } catch {
          throw new Error(`${name}: non-JSON response HTTP ${res.status}: ${text.slice(0, 120)}`);
        }
        if (msg.error) throw new Error(`${name}: rpc ${msg.error.message ?? JSON.stringify(msg.error).slice(0, 200)}`);
        const sc = msg.result?.structuredContent;
        if (!sc) throw new Error(`${name}: no result in response: ${data.slice(0, 200)}`);
        if (!sc.ok) throw new Error(`${name}: ${sc.error?.message ?? JSON.stringify(sc).slice(0, 300)}`);
        return sc.data;
      } catch (err) {
        if (attempt >= retries) throw err;
        await new Promise((r) => setTimeout(r, 800 * attempt * attempt));
      }
    }
  }
}

// Run fn over items with a fixed number of workers.
async function pool(items, concurrency, fn) {
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

function knowns(cwd, args) {
  return execFileSync("knowns", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
}

const hash = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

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

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  const url = process.env.ITSAPLAN_URL, key = process.env.ITSAPLAN_API_KEY;
  if (!url || !key) throw new Error("Set ITSAPLAN_URL and ITSAPLAN_API_KEY.");
  const mcp = new Mcp(url, key);
  const log = (...a) => console.log(...a);
  const write = async (name, args, what) => {
    if (opt.dryRun) { log(`[dry-run] ${what}`); return null; }
    return mcp.call(name, args);
  };

  // 1. Project
  let project = (await mcp.call("list_projects", { q: opt.key })).find((p) => p.key === opt.key && String(p.teamId) === String(opt.team));
  if (!project) {
    project = await write("create_project", { teamId: Number(opt.team), key: opt.key, name: opt.name, preset: "software",
      description: `Mirror Knowns của repo ${opt.repo}. Việc thực thi chạy trên máy; Knowns là nguồn gốc của task.` },
      `create project ${opt.key} (${opt.name})`);
    if (!project) return log("[dry-run] stop: project does not exist yet");
  }
  const ref = project.ref;
  log(`project ${ref} id=${project.id}`);
  let setup = await mcp.call("get_project", { projectKey: ref });

  // 2. Columns
  for (const col of COLUMNS) {
    const have = setup.columns.find((c) => c.name.toLowerCase() === col.name.toLowerCase());
    const old = !have && setup.columns.find((c) => (col.from ?? []).some((f) => f.toLowerCase() === c.name.toLowerCase()));
    if (have) continue;
    if (old) await write("update_column", { projectKey: ref, columnId: old.id, name: col.name, stateType: col.stateType, color: col.color }, `rename column ${old.name} -> ${col.name}`);
    else await write("create_column", { projectKey: ref, name: col.name, stateType: col.stateType, color: col.color }, `create column ${col.name}`);
  }
  setup = await mcp.call("get_project", { projectKey: ref });
  const colByName = Object.fromEntries(setup.columns.map((c) => [c.name.toLowerCase(), c]));

  // 3. Custom fields
  const fields = await mcp.call("list_custom_fields", { projectKey: ref });
  for (const f of FIELDS) {
    if (!fields.some((x) => x.name === f.name)) await write("create_custom_field", { projectKey: ref, ...f }, `create field ${f.name}`);
  }
  const fieldByName = Object.fromEntries((await mcp.call("list_custom_fields", { projectKey: ref })).map((f) => [f.name, f]));

  // 4. Tasks: read every status in one pass per status, then upsert with limited concurrency.
  const tasks = opt.statuses.flatMap((s) => JSON.parse(knowns(opt.repo, ["task", "list", "--json", "--status", s])) ?? []);
  log(`${tasks.length} task trong Knowns, mirror với concurrency ${opt.concurrency}`);

  // Index existing issues once: search per id is the matching rule, but listing all columns
  // up front avoids one search call per task when nothing exists yet.
  let created = 0, updated = 0, same = 0, failed = 0;
  const t0 = Date.now();
  let done = 0;
  await pool(tasks, opt.concurrency, async (t) => {
    try {
      const column = colByName[(STATUS_COLUMN[t.status] ?? "Inbox").toLowerCase()];
      const title = `${t.id} ${t.title}`.slice(0, 250);
      const description = issueBody(t);
      const knownsRef = `${opt.name}:${t.id}`;
      const priority = ["urgent", "high", "medium", "low"].includes(t.priority) ? t.priority : null;
      const hits = await mcp.call("search_issues", { projectKey: ref, q: t.id, limit: 10 });
      const found = (Array.isArray(hits) ? hits : hits.items ?? []).find((i) => i.title.startsWith(`${t.id} `));
      let issueId = found?.id;
      if (!found) {
        const made = await write("create_issue", { projectKey: ref, columnId: column.id, title, description, priority }, `create issue ${t.id} -> ${column.name}`);
        issueId = made?.id;
        created++;
      } else {
        const full = await mcp.call("get_issue", { issueId: found.id });
        const changed = full.title !== title || full.description !== description || full.columnId !== column.id || full.priority !== priority;
        if (changed) {
          await write("update_issue", { issueId: found.id, title, description, columnId: column.id, priority }, `update issue ${t.id}`);
          updated++;
        } else same++;
        if ((full.fields ?? []).some((v) => v.fieldId === fieldByName.knowns_ref?.id && v.value === knownsRef)) return;
      }
      if (issueId && fieldByName.knowns_ref) await write("set_issue_field_value", { issueId, fieldId: fieldByName.knowns_ref.id, value: knownsRef }, `  knowns_ref=${knownsRef}`);
    } catch (err) {
      failed++;
      log(`FAIL ${t.id}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      done++;
      if (done % 50 === 0) log(`  … ${done}/${tasks.length} (${Math.round((Date.now() - t0) / 1000)}s)`);
    }
  });
  log(`issues: ${created} created, ${updated} updated, ${same} unchanged, ${failed} failed`);

  // 5. Documents under one folder tree, matched by metadata.slpSource.
  const docs = (await mcp.call("list_documents", { projectKey: ref })).filter((x) => !x.archivedAt);
  const bySource = new Map(docs.filter((x) => x.metadata?.slpSource).map((x) => [x.metadata.slpSource, x]));
  const stats = { created: 0, updated: 0, same: 0, failed: 0 };
  async function upsertDoc({ title, source, content, parentId = null }) {
    const meta = { slpSource: source, slpHash: hash(`${title}\n${content}`) };
    const have = bySource.get(source);
    if (!have) {
      const made = await write("create_document", { projectKey: ref, title, content, parentId, metadata: meta }, `create doc ${source}`);
      if (made) bySource.set(source, made);
      stats.created++;
      return made?.id;
    }
    if (have.metadata?.slpHash !== meta.slpHash || (have.parentId ?? null) !== (parentId ?? null)) {
      const full = await mcp.call("get_document", { projectKey: ref, documentId: have.id });
      await write("update_document", { projectKey: ref, documentId: have.id, version: full.version, title, content, parentId, metadata: meta }, `update doc ${source}`);
      stats.updated++;
    } else stats.same++;
    return have.id;
  }

  const kdocs = JSON.parse(knowns(opt.repo, ["doc", "list", "--json"])).sort((a, b) => a.path.localeCompare(b.path));
  const rootId = await upsertDoc({ title: `Knowns (${opt.name})`, source: "knowns-folder:", content: `> ${MIRROR_NOTE}\n\nDoc trong Knowns của repo \`${opt.repo}\`, giữ cây thư mục. ${kdocs.length} doc.` });
  const folderIds = new Map([["", rootId]]);
  async function folderId(folder) {
    if (folderIds.has(folder)) return folderIds.get(folder);
    const parent = folder.includes("/") ? folder.slice(0, folder.lastIndexOf("/")) : "";
    const parentId = await folderId(parent);
    const id = await upsertDoc({ title: folder.split("/").pop(), source: `knowns-folder:${folder}`, parentId, content: `> ${MIRROR_NOTE}\n\nThư mục \`${folder}\` trong Knowns của repo.` });
    folderIds.set(folder, id);
    return id;
  }
  for (const k of kdocs) {
    try {
      const folder = k.folder ?? (k.path.includes("/") ? k.path.slice(0, k.path.lastIndexOf("/")) : "");
      const parentId = await folderId(folder);
      const prefix = folder ? `${folder.split("/").pop()}: ` : "";
      const header = [`> ${MIRROR_NOTE}`, `> Knowns: \`${k.path}\`${k.tags?.length ? ` · tag ${k.tags.map((t) => `\`${t}\``).join(", ")}` : ""} · cập nhật ${k.updatedAt}`];
      if (k.description) header.push(`>`, `> ${k.description}`);
      await upsertDoc({ title: `${prefix}${k.title}`.slice(0, 250), source: `knowns:${k.path}`, parentId, content: `${header.join("\n")}\n\n${k.content ?? ""}`.slice(0, 249000) });
    } catch (err) {
      stats.failed++;
      log(`FAIL doc ${k.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  log(`docs: ${stats.created} created, ${stats.updated} updated, ${stats.same} unchanged, ${stats.failed} failed`);
  log("done");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
