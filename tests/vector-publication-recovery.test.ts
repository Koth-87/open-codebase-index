// Deterministic vector-publication failure and recovery coverage.
//
// These tests exercise the publication contract: the previous vector pair and
// BM25 stay in `vectors-publish-backup` until the SQLite transaction that
// commits the `index.hybridPublication` token succeeds. Before that commit the
// backup is authoritative; after it the live pair is authoritative and the
// stale backup is discarded. Faults are injected from the child fixture by
// patching fs and native-wrapper prototypes, never by production test hooks.
//
// Readers are checked both warm (opened before the interruption) and cold
// (opened afterwards), and a sibling project in the shared store must survive.
import { fork } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Indexer, type IndexStats } from "../src/indexer/index.js";
import { InvertedIndex, VectorStore } from "../src/native/index.js";
import {
  MODEL,
  RecoveryHarness,
  source,
  type RunOptions,
  type Scope,
} from "./fixtures/recovery-harness.js";

const DIMENSIONS = 8;
const BACKUP = "vectors-publish-backup";

type FaultAction =
  | "kill-after-commit"
  | "kill-between-renames"
  | "fail-metadata"
  | "fail-commit"
  | "fail-cleanup"
  | "fail-second-rename"
  | "ebusy-once"
  | "ebusy-exhausted"
  | "interrupt-checkpoint";

interface WorkerMarker {
  action?: string;
  boundary?: string;
  result?: string;
  message?: string;
  closeMessage?: string;
  vectorsSaved?: number;
  publicationCommitted?: boolean;
  liveVectorRenames?: number;
  ebusyThrows?: number;
  renameFaultThrown?: boolean;
  cleanupFaultThrown?: boolean;
}

interface WorkerResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  marker: WorkerMarker | null;
}

function readPairNames(baseDir: string): string[] {
  const store = new VectorStore(path.join(baseDir, "vectors"), DIMENSIONS);
  store.loadStrict();
  // Module-level chunks need not have symbol names. Compare the durable IDs.
  return store.getAllKeys().sort();
}

function liveNames(h: RecoveryHarness): string[] {
  return readPairNames(h.indexPath);
}

function backupNames(h: RecoveryHarness): string[] {
  return readPairNames(path.join(h.indexPath, BACKUP));
}

function committedChunkIds(h: RecoveryHarness, project: string, scope: Scope): string[] {
  const pattern = scope === "global" ? `${h.hashOf(project)}:%` : "%";
  return h.withDb((db) => db
    .prepare("SELECT DISTINCT chunk_id FROM branch_chunks WHERE branch LIKE ? ORDER BY chunk_id")
    .all(pattern)
    .map(({ chunk_id }) => String(chunk_id)));
}

function keywordHits(h: RecoveryHarness, query: string): number {
  const keywordPath = path.join(h.indexPath, "inverted-index.json");
  if (!fs.existsSync(keywordPath)) return 0;
  const index = new InvertedIndex(keywordPath);
  index.load();
  return index.search(query).size;
}

function openReader(h: RecoveryHarness, project: string, scope: Scope): Indexer {
  return new Indexer(project, h.config(scope), "jcode", { indexPath: h.indexPath });
}

async function readerNames(indexer: Indexer, query: string): Promise<string[]> {
  return (await indexer.search(query)).map((result) => result.name ?? "");
}

async function runWriter(
  h: RecoveryHarness,
  project: string,
  scope: Scope,
  options: RunOptions = {},
  checkpointIntervalChunks?: number,
): Promise<IndexStats> {
  const indexer = new Indexer(project, h.config(scope, options), "jcode", {
    indexPath: h.indexPath,
    ...(checkpointIntervalChunks === undefined ? {} : { checkpointIntervalChunks }),
  });
  try {
    return await indexer.index();
  } finally {
    await indexer.close();
  }
}

function runWorker(
  h: RecoveryHarness,
  project: string,
  scope: Scope,
  action: FaultAction,
  options: { checkpointIntervalChunks?: number } = {},
): Promise<WorkerResult> {
  const worker = fileURLToPath(new URL("./fixtures/vector-recovery-worker.ts", import.meta.url));
  const markerPath = path.join(h.root, `vector-recovery-${action}-${process.pid}-${Date.now()}.json`);
  return new Promise((resolve) => {
    let output = "";
    const child = fork(worker, [], {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        TEST_PROJECT_ROOT: project,
        TEST_INDEX_PATH: h.indexPath,
        TEST_MODEL: MODEL,
        TEST_SCOPE: scope,
        TEST_MODE: "hybrid",
        TEST_ACTION: action,
        TEST_MARKER: markerPath,
        ...(options.checkpointIntervalChunks === undefined
          ? {}
          : { TEST_CHECKPOINT_INTERVAL: String(options.checkpointIntervalChunks) }),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout?.on("data", (data) => { output += String(data); });
    child.stderr?.on("data", (data) => { output += String(data); });
    child.on("close", (code, signal) => {
      let marker: WorkerMarker | null = null;
      try {
        marker = JSON.parse(fs.readFileSync(markerPath, "utf-8")) as WorkerMarker;
      } catch {
        // A missing receipt is reported by the caller as a failed injection.
      }
      resolve({ code, signal, output, marker });
    });
  });
}

function replaceProjectA(h: RecoveryHarness): void {
  h.write(h.projectA, "src/alpha.ts", source(["gammaOne", "gammaTwo"]));
}

async function seedSiblingAndProject(h: RecoveryHarness): Promise<string[]> {
  await h.index(h.projectB, "global");
  await h.index(h.projectA, "global");
  h.inputs.length = 0;
  return committedChunkIds(h, h.projectB, "global");
}

async function expectSiblingPreserved(h: RecoveryHarness, siblingIds: string[]): Promise<void> {
  expect(committedChunkIds(h, h.projectB, "global")).toEqual(siblingIds);
  expect(await h.searchNames(h.projectB, "global", "betaOne")).toContain("betaOne");
}

describe("vector publication recovery", () => {
  let h: RecoveryHarness;

  beforeEach(() => {
    h = new RecoveryHarness();
  });

  afterEach(() => {
    h.dispose();
  });

  it("first publication: kill after the commit keeps committed retrieval and re-embeds nothing", async () => {
    const result = await runWorker(h, h.projectA, "global", "kill-after-commit");
    expect(result.output).toContain("vector-recovery-kill");
    expect(result.marker).toMatchObject({
      action: "kill-after-commit",
      boundary: "after-publication-commit",
    });
    expect(result.code).not.toBe(0);

    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);
    const committed = committedChunkIds(h, h.projectA, "global");
    expect(committed.length).toBeGreaterThan(0);
    expect(liveNames(h)).toEqual(committed);
    expect(keywordHits(h, "alphaOne")).toBeGreaterThan(0);

    const warm = openReader(h, h.projectA, "global");
    try {
      expect(await readerNames(warm, "alphaOne")).toContain("alphaOne");
      expect(await readerNames(warm, "alphaOne")).toContain("alphaOne");
      const cold = openReader(h, h.projectA, "global");
      try {
        expect(await readerNames(cold, "alphaOne")).toContain("alphaOne");
      } finally {
        await cold.close();
      }
    } finally {
      await warm.close();
    }

    h.inputs.length = 0;
    await runWriter(h, h.projectA, "global");
    expect(h.inputs).toHaveLength(0);
    expect(await h.searchNames(h.projectA, "global", "alphaOne")).toContain("alphaOne");
  }, 60_000);

  it("replacement publication: kill after the commit retains the previous pair until cleanup and keeps the new pair", async () => {
    const siblingIds = await seedSiblingAndProject(h);
    const previous = liveNames(h);
    expect(previous.length).toBeGreaterThan(0);

    const warm = openReader(h, h.projectA, "global");
    try {
      await warm.initialize();
      expect(await readerNames(warm, "alphaOne")).toContain("alphaOne");
      replaceProjectA(h);

      const result = await runWorker(h, h.projectA, "global", "kill-after-commit");
      expect(result.output).toContain("vector-recovery-kill");
      expect(result.marker).toMatchObject({
        action: "kill-after-commit",
        boundary: "after-publication-commit",
      });
      expect(result.code).not.toBe(0);

      // SQLite and the keyword sidecar committed the replacement.
      expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);
      expect(keywordHits(h, "gammaOne")).toBeGreaterThan(0);
      expect(keywordHits(h, "alphaOne")).toBe(0);

      // The previous pair stays in the publication backup until cleanup.
      expect(fs.existsSync(path.join(h.indexPath, BACKUP))).toBe(true);
      expect(backupNames(h)).toEqual(previous);
      expect(liveNames(h)).not.toEqual(previous);

      // Warm and cold readers serve the committed replacement, not the backup.
      expect(await readerNames(warm, "gammaOne")).toContain("gammaOne");
      expect(await readerNames(warm, "alphaOne")).not.toContain("alphaOne");
      const cold = openReader(h, h.projectA, "global");
      try {
        expect(await readerNames(cold, "gammaOne")).toContain("gammaOne");
      } finally {
        await cold.close();
      }

      expect(await h.searchNames(h.projectB, "global", "betaOne")).toContain("betaOne");

      // The next ordinary writer discards the stale backup and re-embeds nothing.
      h.inputs.length = 0;
      await runWriter(h, h.projectA, "global");
      expect(h.inputs).toHaveLength(0);
      expect(fs.existsSync(path.join(h.indexPath, BACKUP))).toBe(false);
      expect(await h.searchNames(h.projectA, "global", "gammaOne")).toContain("gammaOne");
      await expectSiblingPreserved(h, siblingIds);
    } finally {
      await warm.close();
    }
  }, 60_000);

  it("cleanup failure after the commit keeps committed retrieval and the next writer discards the stale backup", async () => {
    const siblingIds = await seedSiblingAndProject(h);
    const previous = liveNames(h);

    const warm = openReader(h, h.projectA, "global");
    try {
      await warm.initialize();
      expect(await readerNames(warm, "alphaOne")).toContain("alphaOne");
      replaceProjectA(h);

      const result = await runWorker(h, h.projectA, "global", "fail-cleanup");
      // Cleanup is deferred: the committed transaction succeeds and the next
      // writer retries the stale backup instead of failing the index.
      expect(result.marker, "cleanup fault must fire after the publication commit").toMatchObject({
        action: "fail-cleanup",
        result: "ok",
        cleanupFaultThrown: true,
      });
      expect(result.code).toBe(0);

      expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);
      expect(keywordHits(h, "gammaOne")).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(h.indexPath, BACKUP))).toBe(true);
      expect(backupNames(h)).toEqual(previous);
      expect(liveNames(h)).not.toEqual(previous);

      expect(await readerNames(warm, "gammaOne")).toContain("gammaOne");
      const cold = openReader(h, h.projectA, "global");
      try {
        expect(await readerNames(cold, "gammaOne")).toContain("gammaOne");
      } finally {
        await cold.close();
      }

      h.inputs.length = 0;
      await runWriter(h, h.projectA, "global");
      expect(h.inputs).toHaveLength(0);
      expect(fs.existsSync(path.join(h.indexPath, BACKUP))).toBe(false);
      expect(await h.searchNames(h.projectA, "global", "gammaOne")).toContain("gammaOne");
      await expectSiblingPreserved(h, siblingIds);
    } finally {
      await warm.close();
    }
  }, 60_000);

  it.each<[FaultAction, string]>([
    ["fail-metadata", "fixture-metadata-failure"],
    ["fail-commit", "fixture-commit-failure"],
  ])("%s before the commit leaves the previous catalog authoritative and re-embeds only the replacement", async (action, message) => {
    const siblingIds = await seedSiblingAndProject(h);
    const previous = liveNames(h);

    const warm = openReader(h, h.projectA, "global");
    try {
      await warm.initialize();
      expect(await readerNames(warm, "alphaOne")).toContain("alphaOne");
      replaceProjectA(h);

      const result = await runWorker(h, h.projectA, "global", action);
      expect(result.marker?.message ?? "").toContain(message);
      expect(result.marker?.publicationCommitted).not.toBe(true);

      // SQLite rolled back to the previous committed catalog.
      expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);
      // The failed writer restores the previous pair and removes the backup.
      expect(liveNames(h)).toEqual(previous);
      expect(fs.existsSync(path.join(h.indexPath, BACKUP))).toBe(false);

      // Both readers must serve the last committed catalog, not the attempted replacement.
      expect(await readerNames(warm, "alphaOne")).toContain("alphaOne");
      expect(await readerNames(warm, "gammaOne")).not.toContain("gammaOne");
      const cold = openReader(h, h.projectA, "global");
      try {
        expect(await readerNames(cold, "alphaOne")).toContain("alphaOne");
        expect(await readerNames(cold, "gammaOne")).not.toContain("gammaOne");
      } finally {
        await cold.close();
      }

      // The next ordinary writer re-embeds the replacement and nothing else.
      h.inputs.length = 0;
      await runWriter(h, h.projectA, "global");
      expect(h.inputs.some((input) => input.includes("gammaOne"))).toBe(true);
      expect(h.inputs.some((input) => input.includes("alphaOne"))).toBe(false);
      expect(h.inputs.some((input) => input.includes("betaOne"))).toBe(false);
      expect(await h.searchNames(h.projectA, "global", "gammaOne")).toContain("gammaOne");
      expect(fs.existsSync(path.join(h.indexPath, BACKUP))).toBe(false);
      await expectSiblingPreserved(h, siblingIds);
    } finally {
      await warm.close();
    }
  }, 60_000);

  it("failure between the two vector renames restores the previous pair without a mixed publication", async () => {
    const siblingIds = await seedSiblingAndProject(h);
    const previous = liveNames(h);
    replaceProjectA(h);

    const result = await runWorker(h, h.projectA, "global", "fail-second-rename");
    expect(result.marker?.message ?? "").toContain("fixture-second-rename-failure");
    expect(result.marker?.renameFaultThrown).toBe(true);

    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);
    expect(liveNames(h)).toEqual(previous);
    expect(fs.existsSync(path.join(h.indexPath, BACKUP))).toBe(false);

    const cold = openReader(h, h.projectA, "global");
    try {
      expect(await readerNames(cold, "alphaOne")).toContain("alphaOne");
      expect(await readerNames(cold, "gammaOne")).not.toContain("gammaOne");
    } finally {
      await cold.close();
    }

    h.inputs.length = 0;
    await runWriter(h, h.projectA, "global");
    expect(h.inputs.some((input) => input.includes("gammaOne"))).toBe(true);
    expect(await h.searchNames(h.projectA, "global", "gammaOne")).toContain("gammaOne");
    await expectSiblingPreserved(h, siblingIds);
  }, 60_000);

  it("an actual interruption between the two vector renames serves the previous pair and recovers", async () => {
    const siblingIds = await seedSiblingAndProject(h);
    const previous = liveNames(h);

    const warm = openReader(h, h.projectA, "global");
    try {
      await warm.initialize();
      expect(await readerNames(warm, "alphaOne")).toContain("alphaOne");
      replaceProjectA(h);

      const result = await runWorker(h, h.projectA, "global", "kill-between-renames");
      expect(result.output).toContain("vector-recovery-kill");
      expect(result.marker).toMatchObject({
        action: "kill-between-renames",
        boundary: "between-vector-renames",
      });
      expect(result.code).not.toBe(0);

      // The live pair is mid-swap, so readers must use the retained backup.
      expect(fs.existsSync(path.join(h.indexPath, BACKUP))).toBe(true);
      expect(backupNames(h)).toEqual(previous);
      expect(await readerNames(warm, "alphaOne")).toContain("alphaOne");
      expect(await readerNames(warm, "gammaOne")).not.toContain("gammaOne");
      const cold = openReader(h, h.projectA, "global");
      try {
        expect(await readerNames(cold, "alphaOne")).toContain("alphaOne");
      } finally {
        await cold.close();
      }

      h.inputs.length = 0;
      await runWriter(h, h.projectA, "global");
      expect(h.inputs.some((input) => input.includes("gammaOne"))).toBe(true);
      expect(fs.existsSync(path.join(h.indexPath, BACKUP))).toBe(false);
      expect(liveNames(h)).not.toEqual(previous);
      expect(await h.searchNames(h.projectA, "global", "gammaOne")).toContain("gammaOne");
      await expectSiblingPreserved(h, siblingIds);
    } finally {
      await warm.close();
    }
  }, 60_000);

  it("a transient rename failure is retried and publishes without restoring the previous pair", async () => {
    const siblingIds = await seedSiblingAndProject(h);
    replaceProjectA(h);

    const result = await runWorker(h, h.projectA, "global", "ebusy-once");
    expect(result.marker).toMatchObject({
      action: "ebusy-once",
      result: "ok",
      ebusyThrows: 1,
    });

    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);
    expect(keywordHits(h, "gammaOne")).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(h.indexPath, BACKUP))).toBe(false);
    expect(await h.searchNames(h.projectA, "global", "gammaOne")).toContain("gammaOne");

    h.inputs.length = 0;
    await runWriter(h, h.projectA, "global");
    expect(h.inputs).toHaveLength(0);
    await expectSiblingPreserved(h, siblingIds);
  }, 60_000);

  it("exhausted transient rename failures restore the previous pair and the next writer succeeds", async () => {
    const siblingIds = await seedSiblingAndProject(h);
    const previous = liveNames(h);
    replaceProjectA(h);

    const result = await runWorker(h, h.projectA, "global", "ebusy-exhausted");
    expect(result.marker?.action).toBe("ebusy-exhausted");
    // The retry budget was spent rather than publishing on the first failure.
    expect(result.marker?.ebusyThrows ?? 0).toBeGreaterThanOrEqual(2);
    expect(result.marker?.message ?? "").toContain("fixture-ebusy");

    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);
    expect(liveNames(h)).toEqual(previous);
    expect(fs.existsSync(path.join(h.indexPath, BACKUP))).toBe(false);

    const cold = openReader(h, h.projectA, "global");
    try {
      expect(await readerNames(cold, "alphaOne")).toContain("alphaOne");
      expect(await readerNames(cold, "gammaOne")).not.toContain("gammaOne");
    } finally {
      await cold.close();
    }

    h.inputs.length = 0;
    await runWriter(h, h.projectA, "global");
    expect(h.inputs.some((input) => input.includes("gammaOne"))).toBe(true);
    expect(await h.searchNames(h.projectA, "global", "gammaOne")).toContain("gammaOne");
    await expectSiblingPreserved(h, siblingIds);
  }, 60_000);

  it("checkpoint interruption keeps the committed checkpoint readable and re-embeds only pending content", async () => {
    h.useProjectOwnedIndex();
    h.write(h.projectA, "src/one.ts", source(["checkpointOne"]));
    h.write(h.projectA, "src/two.ts", source(["checkpointTwo"]));
    h.write(h.projectA, "src/three.ts", source(["checkpointThree"]));
    h.write(h.projectA, "src/four.ts", source(["checkpointFour"]));

    const symbols: Record<string, string> = {
      "alpha.ts": "alphaOne",
      "one.ts": "checkpointOne",
      "two.ts": "checkpointTwo",
      "three.ts": "checkpointThree",
      "four.ts": "checkpointFour",
    };

    const result = await runWorker(h, h.projectA, "project", "interrupt-checkpoint", {
      checkpointIntervalChunks: 1,
    });
    expect(result.marker?.message ?? "").toContain("fixture-checkpoint-interruption");
    expect(result.marker?.vectorsSaved ?? 0).toBeGreaterThanOrEqual(1);

    const hashesPath = path.join(h.indexPath, "file-hashes.json");
    const partial = JSON.parse(fs.readFileSync(hashesPath, "utf-8")) as Record<string, string>;
    const committedFiles = Object.keys(partial).map((file) => path.basename(file)).sort();
    expect(committedFiles.length).toBeGreaterThan(0);
    expect(committedFiles.length).toBeLessThan(Object.keys(symbols).length);
    expect(h.catalogChunkFiles(h.projectA, "project")).toEqual(committedFiles);
    expect(liveNames(h)).toEqual(committedChunkIds(h, h.projectA, "project"));

    const cold = openReader(h, h.projectA, "project");
    try {
      for (const file of committedFiles) {
        expect(await readerNames(cold, symbols[file]!)).toContain(symbols[file]!);
      }
    } finally {
      await cold.close();
    }

    h.inputs.length = 0;
    const stats = await runWriter(h, h.projectA, "project", {}, 1);
    expect(stats.failedChunks).toBe(0);
    expect(h.inputs.length).toBeGreaterThan(0);
    for (const file of committedFiles) {
      const symbol = symbols[file]!;
      expect(h.inputs.some((input) => input.includes(symbol))).toBe(false);
    }
    expect(h.catalogChunkFiles(h.projectA, "project")).toEqual(Object.keys(symbols).sort());
    expect(await h.searchNames(h.projectA, "project", "checkpointOne")).toContain("checkpointOne");
  }, 60_000);
});
