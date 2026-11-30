import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { Database } from "../src/native/index.js";

const source = `namespace Shop;
class Basket {
  public int First() => 1;
  public int Calculate(int x) {
${Array.from({ length: 90 }, (_, i) => `    x += ${i};`).join("\n")}
    return x;
  }
  public int Last() => 3;
}`;
let temp: string, project: string, indexPath: string, inputs: string[];
let policy: { strategy: "legacy" | "declarations"; maxBytes?: number } | undefined;
let mode: "structural" | "hybrid", scope: "global" | "project", cap: number;
beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "cs-policy-"));
  project = path.join(temp, "project");
  indexPath = path.join(temp, "index");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "Basket.cs"), source);
  fs.writeFileSync(path.join(project, "control.py"), "def probe():\n    return 42\n");
  mode = "hybrid"; scope = "project"; cap = 100; policy = undefined; inputs = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    inputs.push(...input);
    return Response.json({ data: input.map(() => ({ embedding: [1, 0] })) });
  });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(temp, { recursive: true, force: true }); });

async function withIndex<T>(fn: (i: Indexer) => Promise<T>) {
  const i = new Indexer(project, parseConfig({ scope, embeddingProvider: "custom",
    knowledgeBases: scope === "global" ? [path.join(temp, "shared")] : [],
    customProvider: { baseUrl: "http://localhost:11434/v1", model: "test", dimensions: 2 },
    indexing: { mode, watchFiles: false, autoGc: false, retries: 0, requireProjectMarker: false,
      maxChunksPerFile: cap, fallbackToTextOnMaxChunks: true, ...(policy && { chunking: { csharp: policy } }) },
  }), "opencode", { indexPath });
  try { return await fn(i); } finally { await i.close(); }
}
const index = () => withIndex(i => i.index(undefined, { diagnostics: true }));
function catalog() {
  const db = new Database(path.join(indexPath, mode === "structural" ? "structural" : "", "codebase.db"));
  try { return db.getAllBranches().flatMap(b => db.getBranchChunkIds(b).map(id => ({ id, chunk: db.getChunk(id)! })))
    .sort((a, b) => a.id.localeCompare(b.id)); } finally { db.close(); }
}

it.each([null, [], {}, { strategy: "auto" }, { strategy: "declarations", maxBytes: 255 },
  { strategy: "declarations", maxBytes: 65537 }, { strategy: "legacy", maxBytes: 4096.5 }])("rejects invalid C# policy %j", csharp => {
  expect(() => parseConfig({ indexing: { chunking: { csharp } } })).toThrow(/indexing.chunking.csharp/);
});

it("treats the omitted declaration bound as 4096 bytes on reopen", async () => {
  fs.writeFileSync(path.join(project, "Basket.cs"), source.replace("    return x;", "    x += 9;\n".repeat(700) + "    return x;"));
  policy = { strategy: "declarations" };
  await index();
  const bodies = inputs.filter(t => t.includes("in Basket.cs")).map(t => Buffer.byteLength(t.slice(t.indexOf("\n\n") + 2)));
  expect(Math.max(...bodies)).toBeGreaterThan(4000);
  expect(Math.max(...bodies)).toBeLessThanOrEqual(4096);
  inputs.length = 0;
  policy = { strategy: "declarations", maxBytes: 4096 };
  expect((await index()).diagnostics?.run?.unchangedFiles).toBe(2);
  expect(inputs).toEqual([]);
});

it.each(["hybrid", "structural"] as const)("reopens %s with equivalent cold catalogs in both directions", async selectedMode => {
  mode = selectedMode;
  await index();
  const original = catalog();
  inputs.length = 0;
  policy = { strategy: "legacy", maxBytes: 256 };
  expect((await index()).diagnostics?.run?.unchangedFiles).toBe(2);
  expect(inputs).toEqual([]);
  policy = { strategy: "declarations", maxBytes: 256 };
  expect((await withIndex(i => i.getIndexFreshness())).current).toBe(false);
  await index();
  const changed = catalog();
  expect(changed).not.toEqual(original);
  expect(changed.filter(row => row.chunk.filePath.endsWith(".py"))).toEqual(original.filter(row => row.chunk.filePath.endsWith(".py")));
  expect(inputs.every(t => !t.includes("control.py"))).toBe(true);
  const incremental = indexPath;
  indexPath = path.join(temp, "cold");
  await index();
  expect(catalog()).toEqual(changed);
  indexPath = incremental;
  policy = undefined;
  expect((await withIndex(i => i.getIndexFreshness())).current).toBe(false);
  await index();
  expect(catalog()).toEqual(original);
});

it("counts and samples native bounded units without text fallback; wire source stays exact", async () => {
  policy = { strategy: "declarations", maxBytes: 256 };
  cap = 5;
  const dry = await withIndex(i => i.dryRunCost({ diagnostics: true }));
  const cold = await index();
  expect(cold.diagnostics?.preparation).toEqual(dry.diagnostics?.preparation);
  expect(dry.diagnostics?.preparation).toMatchObject({ csharpDeclarationFiles: 1, csharpSelectedUnits: cap,
    csharpSplitDeclarations: 1, textFallbackFiles: 0 });
  expect(dry.diagnostics!.preparation.csharpOutputUnits).toBeGreaterThan(cap);
  expect(dry.tokensToEmbed).toBe(inputs.reduce((sum, t) => sum + Math.ceil(t.length / 4), 0));
  const cs = inputs.filter(t => t.includes("in Basket.cs"));
  expect(cs).toHaveLength(cap);
  expect(cs.some(t => /Parent: .*Basket/.test(t))).toBe(true);
  expect(cs.some(t => /Signature: .*Calculate/.test(t))).toBe(true);
  for (const text of cs) {
    const body = text.slice(text.indexOf("\n\n") + 2);
    expect(source).toContain(body);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(256);
  }
});

it("rejects stale pending C# input after a cap change and replays the current cap unchanged", async () => {
  fs.unlinkSync(path.join(project, "control.py"));
  policy = { strategy: "declarations", maxBytes: 256 };
  const fetch = vi.mocked(globalThis.fetch);
  const success = fetch.getMockImplementation()!;
  fetch.mockResolvedValue(new Response("fixture failure", { status: 400 }));
  expect((await index()).failedChunks).toBeGreaterThan(0);
  policy = { strategy: "declarations", maxBytes: 512 };
  fetch.mockImplementation(success);
  await expect(withIndex(i => i.retryFailedBatches())).rejects.toThrow(/reindex|index_codebase|index again/i);
  expect(inputs).toEqual([]);
  fetch.mockResolvedValue(new Response("fixture failure", { status: 400 }));
  expect((await index()).failedChunks).toBeGreaterThan(0);
  fetch.mockImplementation(success);
  expect((await withIndex(i => i.retryFailedBatches())).succeeded).toBeGreaterThan(0);
  const replayed = inputs.splice(0).sort();
  indexPath = path.join(temp, "cold");
  await index();
  expect(inputs.sort()).toEqual(replayed);
});

it.each(["hybrid", "structural"] as const)("does not remove sibling global %s memberships", async selectedMode => {
  mode = selectedMode; scope = "global";
  fs.mkdirSync(path.join(temp, "shared"));
  fs.writeFileSync(path.join(temp, "shared", "Library.cs"), source);
  const primary = project;
  project = path.join(temp, "sibling"); fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "Sibling.cs"), "class Sibling { public int N() => 2; }");
  await index();
  const sibling = catalog();
  expect(sibling.length).toBeGreaterThan(0);
  project = primary;
  await index();
  policy = { strategy: "declarations", maxBytes: 256 };
  await index();
  const changed = catalog();
  await index();
  expect(catalog()).toEqual(changed);
  for (const row of sibling) expect(changed).toContainEqual(row);
});
