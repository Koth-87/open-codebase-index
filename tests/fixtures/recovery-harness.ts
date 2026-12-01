// Shared fixtures for recovery interruption tests: disposable projects and
// stores, a deterministic embedding provider, durable-state inspection, and
// SQLite-trigger fault injection on a single metadata INSERT.
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { vi } from "vitest";

import { parseConfig } from "../../src/config/schema.js";
import { Indexer, type IndexStats } from "../../src/indexer/index.js";
import { hashContent } from "../../src/native/index.js";

export type Scope = "project" | "global";
export type Mode = "hybrid" | "structural";

export const MODEL = "recovery-fixture-model";
export const CRASH = "recovery-fixture-crash";

export function vectorFor(input: string): number[] {
  const digest = createHash("sha256").update(input).digest();
  return Array.from({ length: 8 }, (_, i) => (digest[i]! + 1) / 256);
}

export function source(symbols: string[]): string {
  return symbols.map((name, i) => `export function ${name}() {\n  return ${i} * 2;\n}\n`).join("\n");
}

export interface RunOptions {
  exclude?: string[];
  include?: string[];
  additionalInclude?: string[];
  mode?: Mode;
  model?: string;
}

export class RecoveryHarness {
  readonly root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-recovery-")));
  readonly projectA = path.join(this.root, "project-a");
  readonly projectB = path.join(this.root, "project-b");
  indexPath = path.join(this.root, "index");
  /** Structural stores live in a subdirectory of the configured index path. */
  structuralStore = false;

  get storeDir(): string {
    return this.structuralStore ? path.join(this.indexPath, "structural") : this.indexPath;
  }
  readonly inputs: string[] = [];
  /** Fail embedding requests containing a matching input. */
  failEmbedding: ((text: string) => boolean) | null = null;

  constructor() {
    this.write(this.projectA, "src/alpha.ts", source(["alphaOne", "alphaTwo"]));
    this.write(this.projectB, "src/beta.ts", source(["betaOne", "betaTwo"]));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      if (this.failEmbedding && input.some(this.failEmbedding)) {
        return Response.json({ error: "recovery-fixture embedding failure" }, { status: 500 });
      }
      this.inputs.push(...input);
      return Response.json({ data: input.map((text) => ({ embedding: vectorFor(text) })), usage: { total_tokens: input.length } });
    });
  }

  dispose(): void {
    vi.restoreAllMocks();
    fs.rmSync(this.root, { recursive: true, force: true });
  }

  /** Use an index directory owned by project A, as project-scope force clears require. */
  useProjectOwnedIndex(): void {
    this.indexPath = path.join(this.projectA, ".codebase-index", "index");
  }

  write(project: string, file: string, body: string | Uint8Array): void {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.writeFileSync(path.join(project, file), body);
  }

  hashOf(project: string): string {
    return hashContent(project).slice(0, 16);
  }

  keys(project: string) {
    const hash = this.hashOf(project);
    return {
      strategy: `index.embeddingStrategyVersion.${hash}`,
      pending: `index.forceReembed.${hash}`,
      finalized: `index.migrationFinalized.${hash}`,
    };
  }

  config(scope: Scope, options: RunOptions = {}) {
    return parseConfig({
      scope,
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: options.model ?? MODEL, dimensions: 8, concurrency: 1, requestIntervalMs: 0 },
      indexing: {
        mode: options.mode ?? "hybrid",
        watchFiles: false, requireProjectMarker: false, autoGc: false, retries: 0, gitBlame: { enabled: false },
      },
      include: options.include ?? ["**/*.ts"],
      ...(options.additionalInclude ? { additionalInclude: options.additionalInclude } : {}),
      exclude: options.exclude ?? [],
    });
  }

  async run<T>(project: string, scope: Scope, use: (indexer: Indexer) => Promise<T>, options?: RunOptions): Promise<T> {
    const indexer = new Indexer(project, this.config(scope, options), "jcode", { indexPath: this.indexPath });
    try {
      return await use(indexer);
    } finally {
      await indexer.close();
    }
  }

  index(project: string, scope: Scope, options?: RunOptions): Promise<IndexStats> {
    return this.run(project, scope, (indexer) => indexer.index(), options);
  }

  async attempt(project: string, scope: Scope, options?: RunOptions): Promise<{ stats?: IndexStats; error?: string; embedded: number }> {
    const start = this.inputs.length;
    try {
      const stats = await this.index(project, scope, options);
      return { stats, embedded: this.inputs.length - start };
    } catch (error) {
      return { error: String(error), embedded: this.inputs.length - start };
    }
  }

  async searchNames(project: string, scope: Scope, query: string, options?: RunOptions): Promise<string[]> {
    return this.run(project, scope, async (indexer) => (await indexer.search(query)).map((result) => result.name ?? ""), options);
  }

  async searchFiles(project: string, scope: Scope, query: string, options?: RunOptions): Promise<string[]> {
    return this.run(project, scope, async (indexer) => (await indexer.search(query)).map((result) => result.filePath), options);
  }

  withDb<T>(use: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path.join(this.storeDir, "codebase.db"));
    try {
      return use(db);
    } finally {
      db.close();
    }
  }

  meta(): Record<string, string> {
    return this.withDb((db) => Object.fromEntries(
      db.prepare("SELECT key, value FROM metadata").all().map(({ key, value }) => [String(key), String(value)]),
    ));
  }

  /** Abort the first INSERT of a metadata key matching a SQL LIKE pattern. */
  crashOnInsert(keyPattern: string): void {
    this.withDb((db) => db.exec(`CREATE TRIGGER fixture_crash BEFORE INSERT ON metadata
      WHEN NEW.key LIKE '${keyPattern}' BEGIN SELECT RAISE(ABORT, '${CRASH}'); END;`));
  }

  resume(): void {
    this.withDb((db) => db.exec("DROP TRIGGER IF EXISTS fixture_crash"));
  }

  /** Files with chunks in a project's committed catalog (all catalogs in project scope). */
  catalogChunkFiles(project: string, scope: Scope): string[] {
    return this.withDb((db) => db.prepare(
      `SELECT DISTINCT c.file_path AS file FROM branch_chunks b JOIN chunks c ON c.chunk_id = b.chunk_id
       WHERE b.branch LIKE ? ORDER BY file`,
    ).all(scope === "global" ? `${this.hashOf(project)}:%` : "%").map(({ file }) => path.basename(String(file))).sort());
  }

  /** File names with a persisted file proof in any runtime file-hash cache. */
  fileProofNames(): string[] {
    if (!fs.existsSync(this.storeDir)) return [];
    return fs.readdirSync(this.storeDir)
      .filter((name) => /^file-hashes(?:\.[a-f0-9]{16})?\.json$/.test(name))
      .flatMap((name) => Object.keys(JSON.parse(fs.readFileSync(path.join(this.storeDir, name), "utf-8")) as Record<string, string>))
      .map((file) => path.basename(file))
      .sort();
  }

  /** Seed a shared global store in which project A holds a legacy (v1) strategy. */
  async seedSharedLegacyProject(options?: RunOptions): Promise<void> {
    await this.index(this.projectA, "global", options);
    await this.index(this.projectB, "global");
    this.withDb((db) => db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)")
      .run(this.keys(this.projectA).strategy, "1"));
  }

  /** Run one index in a child process killed without cleanup before a matching metadata write. */
  killWorker(project: string, scope: Scope, keyPrefix: string, mode: Mode = "hybrid", afterVectorSave = false, onVectorSave = false): Promise<{ code: number | null; output: string }> {
    const worker = fileURLToPath(new URL("./recovery-crash-worker.ts", import.meta.url));
    return new Promise((resolve) => {
      let output = "";
      const child = fork(worker, [], {
        execArgv: ["--import", "tsx"],
        env: {
          ...process.env, TEST_PROJECT_ROOT: project, TEST_INDEX_PATH: this.indexPath, TEST_MODEL: MODEL,
          TEST_SCOPE: scope, TEST_MODE: mode, TEST_CRASH_ON_SET_PREFIX: keyPrefix,
          TEST_CRASH_AFTER_VECTOR_SAVE: afterVectorSave ? "1" : "0",
          TEST_CRASH_ON_VECTOR_SAVE: onVectorSave ? "1" : "0",
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      child.stdout?.on("data", (data) => { output += String(data); });
      child.stderr?.on("data", (data) => { output += String(data); });
      child.on("close", (code) => resolve({ code, output }));
    });
  }
}
