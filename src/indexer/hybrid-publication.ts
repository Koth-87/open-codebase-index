import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Database } from "../native/database.js";
import type { Logger } from "../utils/logger.js";
import { createLeaseTemporaryPath, removeLeaseTemporaryPath, type IndexLockOwner } from "./index-lock.js";
import { retryTransientFilesystemOperation as retry } from "./transient-filesystem-retry.js";

const KEY = "index.hybridPublication";
const FILES = ["vectors", "vectors.meta.json", "inverted-index.json"] as const;
const MANIFEST = "publication.json";
export const RUNTIME_STATE_ARTIFACT_PATTERN = /^(?:file-hashes|failed-batches)(?:\.[a-f0-9]{16})?\.json$/;

interface Publication {
  next: string;
  previous: string | null;
  present: boolean[];
  runtime?: string[];
}

function snapshot(source: string, target: string): void {
  try {
    linkSync(source, target);
  } catch (error) {
    if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    copyFileSync(source, target);
  }
}

export function publicationBackup(root: string): string {
  return path.join(root, "vectors-publish-backup");
}

function makeStage(backup: string, owner: IndexLockOwner): string {
  const stage = createLeaseTemporaryPath(backup, owner);
  // usearch uses narrow CRT file APIs. Keep staging on the same volume but
  // avoid exceeding MAX_PATH when the actual published paths still fit.
  if (process.platform === "win32" && path.join(stage, "vectors").length >= 260) {
    return mkdtempSync(path.join(path.dirname(backup), ".vec-"));
  }
  mkdirSync(stage);
  return stage;
}

function readManifest(backup: string): Publication {
  const record: Publication = JSON.parse(readFileSync(path.join(backup, MANIFEST), "utf8"));
  if (!record || typeof record.next !== "string" || !record.next || record.next === record.previous ||
    !(record.previous === null || typeof record.previous === "string") ||
    (record.runtime !== undefined && (!Array.isArray(record.runtime) ||
      record.runtime.some(name => typeof name !== "string" || !RUNTIME_STATE_ARTIFACT_PATTERN.test(name)))) ||
    !Array.isArray(record.present) || record.present.length !== FILES.length + (record.runtime?.length ?? 0) ||
    record.present.some((value) => typeof value !== "boolean") || record.present[0] !== record.present[1]) {
    throw new Error("Invalid hybrid publication manifest. Retaining recovery evidence.");
  }
  return record;
}

// With no pending swap the normal read path needs no additional DB connection.
// A writer may have an uncommitted generation on its own connection: recovery
// and concurrent readers must consult only a committed observation.
export function publishedDirectory(root: string, databasePath: string): string {
  const backup = publicationBackup(root);
  if (!existsSync(backup)) return root;
  try {
    const record = readManifest(backup);
    const db = Database.openReadOnly(databasePath);
    try {
      const generation = db.getMetadata(KEY);
      if (generation === record.next) return root;
      if (generation === record.previous) return backup;
      throw new Error("Hybrid publication does not match the catalog generation.");
    } finally {
      db.close();
    }
  } catch (error) {
    // A writer can detach the backup between the existence check and open.
    if (!existsSync(backup)) return root;
    throw error;
  }
}

function cleanStage(stage: string, logger: Logger): void {
  try {
    retry(() => removeLeaseTemporaryPath(stage));
  } catch (error) {
    logger.warn("Hybrid publication temporary files could not be removed", { stage, error: String(error) });
  }
}

// Only called under the index writer lease, outside the catalog transaction.
// Recovery is restartable: the backup is never modified in place.
export function recoverPublication(root: string, owner: IndexLockOwner, logger: Logger): void {
  const backup = publicationBackup(root);
  if (!existsSync(backup)) return;
  const committed = publishedDirectory(root, path.join(root, "codebase.db")) === root;
  const stage = makeStage(backup, owner);
  try {
    if (!committed) {
      const { present, runtime = [] } = readManifest(backup);
      const names = [...FILES, ...runtime];
      // Validate and stage every file before altering even one live name.
      for (const [i, name] of names.entries()) {
        if (present[i]) snapshot(path.join(backup, name), path.join(stage, name));
      }
      for (const [i, name] of names.entries()) {
        const target = path.join(root, name);
        if (present[i]) retry(() => renameSync(path.join(stage, name), target));
        else if (existsSync(target)) retry(() => unlinkSync(target));
      }
    }
    retry(() => renameSync(backup, path.join(stage, "previous")));
  } finally {
    cleanStage(stage, logger);
  }
}

/** Install new sidecars before committing their generation. Until SQLite
 * commits, even a fully installed set is speculative; readers see the backup.
 * A committed marker makes a crash before cleanup distinguishable from abort. */
export function publishHybrid(
  root: string, owner: IndexLockOwner, database: Database, logger: Logger,
  stageFiles: (stage: string) => void,
  runtime: string[] = [],
): void {
  const backup = publicationBackup(root);
  if (existsSync(backup)) throw new Error("Previous hybrid publication still requires recovery.");
  const stage = makeStage(backup, owner);
  const previous = path.join(stage, "previous");
  mkdirSync(previous, { recursive: true });
  try {
    stageFiles(stage);
    if (runtime.some(name => !RUNTIME_STATE_ARTIFACT_PATTERN.test(name))) throw new Error("Invalid clear rollback path.");
    const names = [...FILES, ...runtime];
    const present = names.map((name) => existsSync(path.join(root, name)));
    if (present[0] !== present[1]) throw new Error("Cannot replace an incomplete vector publication.");
    for (const [i, name] of names.entries()) {
      if (!present[i]) continue;
      // Runtime files may be rewritten in place; only link immutable sidecars.
      const copy = i < FILES.length ? snapshot : copyFileSync;
      copy(path.join(root, name), path.join(previous, name));
    }
    const record: Publication = { next: randomUUID(), previous: database.getMetadata(KEY), present, runtime };
    writeFileSync(path.join(previous, MANIFEST), JSON.stringify(record), { flag: "wx" });
    retry(() => renameSync(previous, backup));
    for (const name of FILES) {
      const source = path.join(stage, name);
      if (existsSync(source)) retry(() => renameSync(source, path.join(root, name)));
    }
    database.setMetadata(KEY, record.next);
  } finally {
    cleanStage(stage, logger);
  }
}
