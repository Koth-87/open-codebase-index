import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { Database } from "../src/native/index.js";

let temp: string;
let store: string;
beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-proof-"));
  store = path.join(temp, "store");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ data: input.map(() => ({ embedding: [0, 1] })), usage: { total_tokens: input.length } });
  });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(temp, { recursive: true, force: true }); });

async function index(project: string, linesPerChunk: number, knowledgeBases: string[] = []) {
  const config = parseConfig({ scope: "global", embeddingProvider: "custom", knowledgeBases,
    include: ["**/*.txt"], customProvider: { baseUrl: "http://localhost:11434/v1", model: "catalog-test", dimensions: 2 },
    indexing: { linesPerChunk, watchFiles: false, retries: 0 } });
  const indexer = new Indexer(project, config, "opencode", { indexPath: store });
  try { return await indexer.index(); } finally { await indexer.close(); }
}

function memberships() {
  const db = Database.openReadOnly(path.join(store, "codebase.db"));
  try { return db.getAllBranches().map(key => ({ key, ids: db.getBranchChunkIds(key).sort() })); }
  finally { db.close(); }
}

it("rechecks the active branch's selection when a sibling wrote the same global file hash", async () => {
  const project = path.join(temp, "project");
  fs.mkdirSync(project);
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { stdio: "pipe" });
  git("init", "-b", "A");
  fs.writeFileSync(path.join(project, "source.txt"), Array.from({ length: 24 }, (_, i) => `line ${i}`).join("\n"));
  git("add", "source.txt");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "fixture");
  await index(project, 30);
  git("checkout", "-b", "B");
  await index(project, 30);
  expect(memberships().find(row => row.key.endsWith(":B"))?.ids).toHaveLength(1);
  git("checkout", "A");
  await index(project, 4);
  const expected = memberships().find(row => row.key.endsWith(":A"))!.ids;
  expect(expected.length).toBeGreaterThan(1);
  git("checkout", "B");
  await index(project, 4);
  expect(memberships().find(row => row.key.endsWith(":B"))?.ids).toEqual(expected);
  expect((await index(project, 4)).totalChunks).toBe(0);
});

it("does not require a legacy rebuild for a new tenant which shares only a knowledge base", async () => {
  const [a, b, kb] = ["first", "second", "shared"].map(name => path.join(temp, name));
  for (const dir of [a, b, kb]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(kb, "guide.txt"), "shared content\n");
  await index(a, 30, [kb]);
  const first = memberships();
  expect(first).toHaveLength(1);
  expect(first[0].ids).toHaveLength(1);
  await index(b, 30, [kb]);
  const both = memberships();
  expect(both).toHaveLength(2);
  expect(both.map(row => row.ids)).toEqual([first[0].ids, first[0].ids]);
});
