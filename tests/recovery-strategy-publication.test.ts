import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { Indexer, type IndexStats } from "../src/indexer/index.js";
import { hashContent } from "../src/native/index.js";

// Recovery investigation fixtures for two review concerns:
// 1. interrupted publication of the per-project embedding strategy;
// 2. forced global recovery of a project with no embeddable chunks.
// A SQLite trigger aborts one metadata statement after the catalog commit.
// Statements that ran before it are durable, as after a crash at that point.

type Scope = "project" | "global";

const MODEL = "recovery-fixture-model";
const CRASH = "recovery-fixture-crash";

function vectorFor(input: string): number[] {
  const digest = createHash("sha256").update(input).digest();
  return Array.from({ length: 8 }, (_, i) => (digest[i]! + 1) / 256);
}

describe("embedding strategy publication recovery", () => {
  let root: string;
  let projectA: string;
  let projectB: string;
  let indexPath: string;
  let inputs: string[];

  const hashOf = (project: string): string => hashContent(project).slice(0, 16);
  const keys = (project: string) => ({
    strategy: `index.embeddingStrategyVersion.${hashOf(project)}`,
    pending: `index.forceReembed.${hashOf(project)}`,
    finalized: `index.migrationFinalized.${hashOf(project)}`,
    legacy: `index.globalBranchMigration.${hashOf(project)}`,
  });

  function write(project: string, file: string, body: string): void {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.writeFileSync(path.join(project, file), body);
  }

  function source(symbols: string[]): string {
    return symbols.map((name, i) => `export function ${name}() {\n  return ${i} * 2;\n}\n`).join("\n");
  }

  function config(scope: Scope, exclude: string[] = []) {
    return parseConfig({
      scope,
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: MODEL, dimensions: 8, concurrency: 1, requestIntervalMs: 0 },
      indexing: { watchFiles: false, requireProjectMarker: false, autoGc: false, retries: 0, gitBlame: { enabled: false } },
      include: ["**/*.ts"],
      exclude,
    });
  }

  async function run<T>(project: string, scope: Scope, use: (indexer: Indexer) => Promise<T>, exclude?: string[]): Promise<T> {
    const indexer = new Indexer(project, config(scope, exclude), "jcode", { indexPath });
    try {
      return await use(indexer);
    } finally {
      await indexer.close();
    }
  }

  const index = (project: string, scope: Scope, exclude?: string[]): Promise<IndexStats> =>
    run(project, scope, (indexer) => indexer.index(), exclude);

  async function embedCount<T>(work: () => Promise<T>): Promise<{ result: T; embedded: string[] }> {
    const start = inputs.length;
    const result = await work();
    return { result, embedded: inputs.slice(start) };
  }

  function withDb<T>(use: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path.join(indexPath, "codebase.db"));
    try {
      return use(db);
    } finally {
      db.close();
    }
  }

  const meta = (): Record<string, string> => withDb((db) => Object.fromEntries(
    db.prepare("SELECT key, value FROM metadata").all().map(({ key, value }) => [key, value]),
  ));

  function crashOnInsert(key: string, value?: string): void {
    const when = value === undefined ? `NEW.key = '${key}'` : `NEW.key = '${key}' AND NEW.value = '${value}'`;
    withDb((db) => db.exec(`CREATE TRIGGER fixture_crash BEFORE INSERT ON metadata
      WHEN ${when} BEGIN SELECT RAISE(ABORT, '${CRASH}'); END;`));
  }

  const resume = (): void => withDb((db) => db.exec("DROP TRIGGER fixture_crash"));

  const vectorIds = (project: string): string[] => withDb((db) => db.prepare(
    "SELECT chunk_id FROM branch_chunks WHERE branch LIKE ? ORDER BY chunk_id",
  ).all(`${hashOf(project)}:%`).map(({ chunk_id }) => String(chunk_id)));

  /** Shared global store: A has a legacy (v1) strategy, B is current. */
  async function seedSharedLegacyProject(): Promise<void> {
    expect((await index(projectA, "global")).indexedChunks).toBe(1);
    expect((await index(projectB, "global")).indexedChunks).toBe(1);
    withDb((db) => db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)").run(keys(projectA).strategy, "1"));
    await expect(index(projectA, "global")).rejects.toThrow(/Embedding strategy mismatch/);
  }

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-recovery-")));
    projectA = path.join(root, "project-a");
    projectB = path.join(root, "project-b");
    indexPath = path.join(root, "index");
    write(projectA, "src/alpha.ts", source(["alphaOne", "alphaTwo"]));
    write(projectB, "src/beta.ts", source(["betaOne", "betaTwo"]));
    inputs = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      inputs.push(...input);
      return Response.json({ data: input.map((text) => ({ embedding: vectorFor(text) })), usage: { total_tokens: input.length } });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function searchNames(project: string, scope: Scope, query: string): Promise<string[]> {
    return run(project, scope, async (indexer) => (await indexer.search(query)).map((result) => result.name ?? ""));
  }

  async function attempt(work: () => Promise<IndexStats>): Promise<{ stats?: IndexStats; error?: string }> {
    try {
      return { stats: await work() };
    } catch (error) {
      return { error: String(error) };
    }
  }

  function killWorker(crashOnSetKey: string): Promise<{ code: number | null; output: string }> {
    const worker = fileURLToPath(new URL("./fixtures/recovery-crash-worker.ts", import.meta.url));
    return new Promise((resolve) => {
      let output = "";
      const child = fork(worker, [], {
        execArgv: ["--import", "tsx"],
        env: { ...process.env, TEST_PROJECT_ROOT: projectA, TEST_INDEX_PATH: indexPath, TEST_MODEL: MODEL, TEST_CRASH_ON_SET: crashOnSetKey },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      child.stdout?.on("data", (data) => { output += String(data); });
      child.stderr?.on("data", (data) => { output += String(data); });
      child.on("close", (code) => resolve({ code, output }));
    });
  }

  describe("concern 1: interrupted strategy publication", () => {
    // The first post-commit shared metadata write. Earlier writes stay durable.
    const POST_COMMIT = "index.embeddingModel";

    it("forced shared migration interrupted after its catalog commit resumes without regeneration", async () => {
      await seedSharedLegacyProject();
      const k = keys(projectA);
      await run(projectA, "global", (indexer) => indexer.clearIndex());
      expect(meta()[k.pending]).toBe("true");

      crashOnInsert(POST_COMMIT, MODEL);
      const forced = await embedCount(() => expect(index(projectA, "global")).rejects.toThrow(CRASH));
      expect(forced.embedded).toHaveLength(1);
      resume();
      const interrupted = meta();
      const migratedIds = vectorIds(projectA);
      expect(migratedIds).toHaveLength(1);

      const next = await embedCount(() => attempt(() => index(projectA, "global")));
      console.info("[concern-1 marker] persisted", JSON.stringify({
        pending: interrupted[k.pending] ?? null,
        strategy: interrupted[k.strategy] ?? null,
        finalized: interrupted[k.finalized] ?? null,
        sharedLegacy: interrupted["index.embeddingStrategyVersion"] ?? null,
      }), "next", JSON.stringify(next.result), "embedded", next.embedded.length);

      // The committed v3 catalog must not read as a legacy v1 catalog.
      expect(interrupted[k.pending]).toBeUndefined();
      expect(interrupted[k.strategy]).toBe("3");
      expect(interrupted[k.finalized]).toBe("true");
      expect(next.result.error).toBeUndefined();
      expect(next.embedded).toHaveLength(0);
      expect(meta()[k.strategy]).toBe("3");
      expect(meta()[k.pending]).toBeUndefined();
      expect(vectorIds(projectA)).toEqual(migratedIds);
      expect(await searchNames(projectA, "global", "alphaOne")).toContain("alphaOne");
      const b = await embedCount(() => index(projectB, "global"));
      expect(b.embedded).toHaveLength(0);
      expect(meta()[keys(projectB).strategy]).toBe("3");
      expect(vectorIds(projectB)).toHaveLength(1);
    });

    it("forced shared migration interrupted before its catalog commit stays pending and is redone", async () => {
      await seedSharedLegacyProject();
      const k = keys(projectA);
      await run(projectA, "global", (indexer) => indexer.clearIndex());
      // Abort the strategy publication; it is now part of the catalog commit.
      crashOnInsert(k.strategy, "3");
      await expect(index(projectA, "global")).rejects.toThrow(CRASH);
      resume();
      const interrupted = meta();
      expect(interrupted[k.pending]).toBe("true");
      expect(interrupted[k.strategy]).toBeUndefined();
      expect(interrupted[k.finalized]).toBeUndefined();
      expect(vectorIds(projectA)).toEqual([]);

      const next = await embedCount(() => attempt(() => index(projectA, "global")));
      console.info("[concern-1 pre-commit] next", JSON.stringify(next.result), "embedded", next.embedded.length);
      expect(next.result.error).toBeUndefined();
      expect(next.embedded).toHaveLength(1);
      expect(meta()[k.strategy]).toBe("3");
      expect(meta()[k.pending]).toBeUndefined();
    });

    it("new project joining a shared store interrupted after its catalog commit", async () => {
      expect((await index(projectB, "global")).indexedChunks).toBe(1);
      const k = keys(projectA);
      crashOnInsert(POST_COMMIT, MODEL);
      await expect(index(projectA, "global")).rejects.toThrow(CRASH);
      resume();
      const interrupted = meta();

      const next = await embedCount(() => attempt(() => index(projectA, "global")));
      console.info("[concern-1 join] persisted", JSON.stringify({ strategy: interrupted[k.strategy] ?? null }),
        "next", JSON.stringify(next.result), "embedded", next.embedded.length);
      expect(interrupted[k.strategy]).toBe("3");
      expect(next.result.error).toBeUndefined();
      expect(next.embedded).toHaveLength(0);
      expect(meta()[k.strategy]).toBe("3");
      expect(vectorIds(projectA)).toHaveLength(1);
    });

    it("project-scope rebuild after force clear interrupted after its catalog commit", async () => {
      indexPath = path.join(projectA, ".codebase-index", "index");
      expect((await index(projectA, "project")).indexedChunks).toBe(1);
      await run(projectA, "project", (indexer) => indexer.clearIndex());
      expect(meta()["index.version"]).toBeUndefined();
      // After the dimensions write and before the original strategy write. An earlier
      // crash on a store without a compatibility record is a separate limitation.
      crashOnInsert("index.embeddingContract");
      await expect(index(projectA, "project")).rejects.toThrow(CRASH);
      resume();
      const interrupted = meta();
      expect(interrupted["index.version"]).toBeDefined();

      const next = await embedCount(() => attempt(() => index(projectA, "project")));
      console.info("[concern-1 project] persisted", JSON.stringify({
        version: interrupted["index.version"] ?? null, strategy: interrupted["index.embeddingStrategyVersion"] ?? null,
      }), "next", JSON.stringify(next.result), "embedded", next.embedded.length);
      expect(interrupted["index.embeddingStrategyVersion"]).toBe("3");
      expect(next.result.error).toBeUndefined();
      expect(next.embedded).toHaveLength(0);
      expect(meta()).toMatchObject({ "index.embeddingStrategyVersion": "3", "index.embeddingModel": MODEL });
    });

    it("real process kill after the forced catalog commit", async () => {
      await seedSharedLegacyProject();
      const k = keys(projectA);
      await run(projectA, "global", (indexer) => indexer.clearIndex());

      const exit = await killWorker(POST_COMMIT);
      expect(exit.output).toContain("crashing-on-set");
      expect(exit.code).not.toBe(0);
      expect(exit.output).not.toContain("index-complete");
      const interrupted = meta();
      // The killed process left its lease behind; the next run recovers it.
      expect(fs.readdirSync(indexPath).some((name) => name.startsWith("indexing.lock"))).toBe(true);

      const next = await embedCount(() => attempt(() => index(projectA, "global")));
      console.info("[concern-1 kill] exit", exit.code, "persisted", JSON.stringify({
        pending: interrupted[k.pending] ?? null, strategy: interrupted[k.strategy] ?? null,
      }), "next", JSON.stringify(next.result), "embedded", next.embedded.length);
      expect(interrupted[k.pending]).toBeUndefined();
      expect(interrupted[k.strategy]).toBe("3");
      expect(next.result.error).toBeUndefined();
      expect(next.embedded).toHaveLength(0);
      expect(meta()[k.strategy]).toBe("3");
      expect(vectorIds(projectA)).toHaveLength(1);
      expect(await searchNames(projectA, "global", "alphaOne")).toContain("alphaOne");
    }, 60_000);
  });

  describe("concern 2: forced global recovery with no embeddable chunks", () => {
    const corpora: Array<[string, () => string[] | undefined]> = [
      ["deleted", () => { fs.rmSync(path.join(projectA, "src"), { recursive: true, force: true }); return undefined; }],
      ["empty", () => { fs.writeFileSync(path.join(projectA, "src", "alpha.ts"), ""); return undefined; }],
      ["excluded", () => ["**/src/**"]],
    ];

    it.each(corpora)("%s corpus: marker lifecycle after forced global recovery", async (_label, mutate) => {
      await seedSharedLegacyProject();
      const k = keys(projectA);
      const exclude = mutate();
      await run(projectA, "global", (indexer) => indexer.clearIndex(), exclude);
      expect(meta()[k.pending]).toBe("true");

      const first = await embedCount(() => index(projectA, "global", exclude));
      const afterFirst = meta();
      const second = await embedCount(() => index(projectA, "global", exclude));
      const afterSecond = meta();
      console.info(`[concern-2 ${_label}]`, JSON.stringify({
        firstTotalChunks: first.result.totalChunks,
        firstEmbedded: first.embedded.length,
        pendingAfterFirst: afterFirst[k.pending] ?? null,
        strategyAfterFirst: afterFirst[k.strategy] ?? null,
        finalizedAfterFirst: afterFirst[k.finalized] ?? null,
        pendingAfterSecond: afterSecond[k.pending] ?? null,
        strategyAfterSecond: afterSecond[k.strategy] ?? null,
        vectorsA: vectorIds(projectA).length,
      }));
      expect(first.result.totalChunks).toBe(0);
      expect(first.embedded).toHaveLength(0);
      expect(vectorIds(projectA)).toEqual([]);
      // A project with no embeddable chunks has completed its migration vacuously.
      expect(afterFirst[k.pending]).toBeUndefined();
      expect(afterFirst[k.strategy]).toBe("3");
      expect(afterFirst[k.finalized]).toBe("true");
      expect(afterSecond[k.pending]).toBeUndefined();
      expect(afterSecond[k.strategy]).toBe("3");

      // The neighbouring project is unaffected.
      const b = await embedCount(() => index(projectB, "global"));
      expect(b.embedded).toHaveLength(0);
      expect(vectorIds(projectB)).toHaveLength(1);
    });

    it("restored content after an empty forced recovery is embedded and finalizes the migration", async () => {
      await seedSharedLegacyProject();
      const k = keys(projectA);
      fs.writeFileSync(path.join(projectA, "src", "alpha.ts"), "");
      await run(projectA, "global", (indexer) => indexer.clearIndex());
      await index(projectA, "global");

      write(projectA, "src/alpha.ts", source(["alphaOne", "alphaTwo"]));
      const restored = await embedCount(() => index(projectA, "global"));
      expect(restored.embedded).toHaveLength(1);
      expect(meta()[k.pending]).toBeUndefined();
      expect(meta()[k.strategy]).toBe("3");
      expect(await searchNames(projectA, "global", "alphaOne")).toContain("alphaOne");
      const again = await embedCount(() => index(projectA, "global"));
      expect(again.embedded).toHaveLength(0);
    });

    it("project scope never creates a pending marker for an empty corpus", async () => {
      indexPath = path.join(projectA, ".codebase-index", "index");
      expect((await index(projectA, "project")).indexedChunks).toBe(1);
      fs.writeFileSync(path.join(projectA, "src", "alpha.ts"), "");
      await run(projectA, "project", (indexer) => indexer.clearIndex());
      const stats = await index(projectA, "project");
      expect(stats.totalChunks).toBe(0);
      const stored = meta();
      expect(Object.keys(stored).filter((key) => key.startsWith("index.forceReembed."))).toEqual([]);
      expect(stored["index.embeddingStrategyVersion"]).toBe("3");
    });
  });
});
