import { promises as fsp } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { createTwoFilesPatch } from "diff";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { fromUtf8, removeBlocks, sha256, shortId, utf8 } from "@nomad/core";
import { assertNoSymlinks, atomicWrite, displayPath, ensureDir, isKeyMaterialPath } from "@nomad/core/node";
import type { NomadStore } from "@nomad/storage";

export interface BackupFileEntry {
  root: string;
  abs: string;
  existed: boolean;
  sha256: string | null;
  mode: number | null;
  stored: string | null;
  /** For a file that did not exist: what Nomad wrote into it, so a restore can take out just that. */
  written?: string | null;
}

export interface BackupManifest {
  id: string;
  kind: "pre-migration" | "agent-snapshot" | "pre-restore" | "pre-sync" | "pre-connect";
  createdAt: string;
  operationId: string | null;
  agentId: string | null;
  description: string;
  files: BackupFileEntry[];
}

/** Copy the current state of files (including "did not exist") into the backup store. */
export async function createBackup(
  store: NomadStore,
  files: Array<{ root: string; abs: string; after?: Uint8Array | null }>,
  meta: { kind: BackupManifest["kind"]; operationId?: string | null; agentId?: string | null; description: string }
): Promise<BackupManifest> {
  const id = shortId("bk");
  const dir = join(store.home, "backups", id);
  await ensureDir(join(dir, "files"));
  const manifest: BackupManifest = { id, kind: meta.kind, createdAt: new Date().toISOString(), operationId: meta.operationId ?? null, agentId: meta.agentId ?? null, description: meta.description, files: [] };
  let n = 0;
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.abs)) continue;
    seen.add(f.abs);
    if (isKeyMaterialPath(f.abs)) continue; // never copy wallet keys, even into a backup
    try {
      const st = await fsp.lstat(f.abs);
      if (!st.isFile()) continue;
      const data = await fsp.readFile(f.abs);
      const stored = `files/${String(n++).padStart(5, "0")}`;
      await fsp.writeFile(join(dir, stored), data, { mode: 0o600 });
      manifest.files.push({ root: f.root, abs: f.abs, existed: true, sha256: sha256(new Uint8Array(data)), mode: st.mode & 0o777, stored });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
      let written: string | null = null;
      if (f.after) {
        written = `files/${String(n++).padStart(5, "0")}`;
        await fsp.writeFile(join(dir, written), f.after, { mode: 0o600 });
      }
      manifest.files.push({ root: f.root, abs: f.abs, existed: false, sha256: null, mode: null, stored: null, ...(written ? { written } : {}) });
    }
  }
  await fsp.writeFile(join(dir, "backup.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  store.addBackup({ id, operationId: meta.operationId, agentId: meta.agentId, kind: meta.kind, path: dir, fileCount: manifest.files.length, description: meta.description });
  return manifest;
}

export async function loadBackup(store: NomadStore, id: string): Promise<BackupManifest> {
  const row = store.getBackup(id);
  if (!row) throw new Error(`Backup ${id} not found`);
  return JSON.parse(await fsp.readFile(join(row.path, "backup.json"), "utf8"));
}

export interface RestoreItem {
  path: string;
  abs: string;
  action: "restore" | "delete" | "unchanged" | "skip";
  reason?: string;
  diff?: string;
  /** For a file Nomad created that was edited since: its content with only Nomad's part taken out. */
  content?: string;
}

export interface RestorePreview {
  backupId: string;
  createdAt: string;
  description: string;
  items: RestoreItem[];
  changes: number;
  /** Later backups of the same files: those moves are undone by restoring them first, newest first. */
  later: string[];
}

type Tree = Record<string, unknown>;
const isTable = (v: unknown): v is Tree => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);

/**
 * Takes out of `current` what Nomad wrote (`written`), keeping everything added since. A table Nomad wrote is removed
 * whole (an MCP server with anything the app later saved under it); a table that only groups others (mcp_servers)
 * is gone into, so other servers stay. Empty groups left behind are removed.
 */
function withoutWritten(current: Tree, written: Tree, root = true): Tree {
  const out: Tree = { ...current };
  for (const [k, v] of Object.entries(written)) {
    if (!(k in out)) continue;
    const groups = isTable(v) && Object.values(v).length > 0 && Object.values(v).every(isTable);
    if ((root || groups) && isTable(v) && isTable(out[k]) && groups) {
      const rest = withoutWritten(out[k] as Tree, v, false);
      if (Object.keys(rest).length) out[k] = rest;
      else delete out[k];
    } else delete out[k];
  }
  return out;
}

/** The file without what Nomad wrote into it, or null when that cannot be told apart safely. */
export function takeOutNomad(abs: string, current: string, written: string): string | null {
  const ext = extname(abs).toLowerCase();
  try {
    if (ext === ".toml") {
      const rest = withoutWritten(parseToml(current) as Tree, parseToml(written) as Tree);
      return Object.keys(rest).length ? stringifyToml(rest) + "\n" : "";
    }
    if (ext === ".json") {
      const rest = withoutWritten(JSON.parse(current) as Tree, JSON.parse(written) as Tree);
      return Object.keys(rest).length ? JSON.stringify(rest, null, 2) + "\n" : "";
    }
    if (ext === ".md") {
      if (!/<!-- nomad:begin /.test(current)) return null;
      const rest = removeBlocks(current);
      return rest.trim() ? rest : "";
    }
  } catch {
    return null;
  }
  return null;
}

async function current(abs: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await fsp.readFile(abs));
  } catch {
    return null;
  }
}

/** Show what restoring a backup would change. Nothing is written. */
export async function previewRestore(store: NomadStore, id: string): Promise<RestorePreview> {
  const m = await loadBackup(store, id);
  const row = store.getBackup(id)!;
  const items: RestoreItem[] = [];
  for (const f of m.files) {
    const now = await current(f.abs);
    const nowHash = now ? sha256(now) : null;
    if (f.existed) {
      if (nowHash === f.sha256) items.push({ path: displayPath(f.abs), abs: f.abs, action: "unchanged" });
      else {
        const saved = new Uint8Array(await fsp.readFile(join(row.path, f.stored!)));
        items.push({
          path: displayPath(f.abs),
          abs: f.abs,
          action: "restore",
          diff: createTwoFilesPatch(displayPath(f.abs), displayPath(f.abs), now ? fromUtf8(now) : "", fromUtf8(saved), "current", "backup", { context: 2 }).split("\n").slice(0, 200).join("\n")
        });
      }
    } else if (now) {
      const rec = store.lastWrite(f.abs);
      if (rec && rec.sha256 === nowHash) {
        items.push({ path: displayPath(f.abs), abs: f.abs, action: "delete", reason: "Created by Nomad and unchanged since" });
        continue;
      }
      // Edited since (the app itself often saves settings into its file): take out only what Nomad wrote.
      const written = f.written ? fromUtf8(new Uint8Array(await fsp.readFile(join(row.path, f.written)))) : null;
      const text = fromUtf8(now);
      const rest = written !== null ? takeOutNomad(f.abs, text, written) : null;
      if (rest === "") items.push({ path: displayPath(f.abs), abs: f.abs, action: "delete", reason: "Created by Nomad. Only Nomad's part was in it" });
      else if (rest !== null && rest !== text)
        items.push({
          path: displayPath(f.abs),
          abs: f.abs,
          action: "restore",
          reason: "Created by Nomad and edited since: only what Nomad added is taken out",
          content: rest,
          diff: createTwoFilesPatch(displayPath(f.abs), displayPath(f.abs), text, rest, "current", "after restore", { context: 2 }).split("\n").slice(0, 200).join("\n")
        });
      else if (rest === text) items.push({ path: displayPath(f.abs), abs: f.abs, action: "unchanged", reason: "What Nomad added is already gone" });
      else items.push({ path: displayPath(f.abs), abs: f.abs, action: "skip", reason: "Did not exist before, and was edited since in a way Nomad cannot separate. Left in place: remove what Nomad added by hand." });
    } else items.push({ path: displayPath(f.abs), abs: f.abs, action: "unchanged" });
  }
  // A later move into the same files has its own backup; this one cannot undo it.
  const mine = new Set(m.files.map((f) => f.abs));
  const roots = new Set(m.files.map((f) => f.root));
  const later: string[] = [];
  for (const b of store.listBackups()) {
    if (b.id === id || b.kind === "pre-restore" || Date.parse(b.createdAt) <= Date.parse(m.createdAt)) continue;
    try {
      const other = JSON.parse(await fsp.readFile(join(b.path, "backup.json"), "utf8")) as BackupManifest;
      if (other.files.some((f) => mine.has(f.abs) || roots.has(f.root))) later.push(b.id);
    } catch {
      /* unreadable backup */
    }
  }
  return { backupId: id, createdAt: m.createdAt, description: m.description, items, changes: items.filter((i) => i.action === "restore" || i.action === "delete").length, later };
}

/** Restore a backup. The current state is backed up first, so a restore can be undone. */
export async function restoreBackup(store: NomadStore, id: string): Promise<{ preview: RestorePreview; safetyBackup: string }> {
  const preview = await previewRestore(store, id);
  const m = await loadBackup(store, id);
  const row = store.getBackup(id)!;
  const affected = m.files.filter((f) => preview.items.find((i) => i.abs === f.abs && (i.action === "restore" || i.action === "delete")));
  const safety = await createBackup(store, affected.map((f) => ({ root: f.root, abs: f.abs })), { kind: "pre-restore", agentId: m.agentId, description: `State before restoring ${id}` });
  for (const f of affected) {
    const item = preview.items.find((i) => i.abs === f.abs)!;
    assertNoSymlinks(f.root, f.abs);
    if (item.action === "restore" && item.content !== undefined) {
      const st = await fsp.stat(f.abs).catch(() => null);
      await atomicWrite(f.abs, utf8(item.content), st ? st.mode & 0o777 : undefined);
      store.forgetWrite(f.abs);
    } else if (item.action === "restore") {
      const saved = new Uint8Array(await fsp.readFile(join(row.path, f.stored!)));
      await atomicWrite(f.abs, saved, f.mode ?? undefined);
      store.forgetWrite(f.abs);
    } else if (item.action === "delete") {
      await fsp.rm(f.abs, { force: true });
      store.forgetWrite(f.abs);
      await removeEmptyDirs(dirname(f.abs), f.root);
    }
  }
  store.markRestored(id);
  return { preview, safetyBackup: safety.id };
}

/** Removes folders left empty by a restore (a skill's folder Nomad created), up to the destination's root. */
async function removeEmptyDirs(dir: string, root: string) {
  for (let d = dir; relative(root, d) && !relative(root, d).startsWith(".."); d = dirname(d)) {
    try {
      if ((await fsp.readdir(d)).length) return;
      await fsp.rmdir(d);
    } catch {
      return;
    }
  }
}
