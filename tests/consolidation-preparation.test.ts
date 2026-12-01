import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Indexer, type IndexStats } from "../src/indexer/index.js";
import { RecoveryHarness, source, type RunOptions, type Scope } from "./fixtures/recovery-harness.js";

const STRATEGY = "3";
const KB_MARKER = "kbMarker";

function brokenUtf8(marker: string): Buffer {
  return Buffer.concat([
    Buffer.from(`export function ${marker}() {\r\n  return "`),
    Buffer.from([0xc3, 0x28]),
    Buffer.from('";\r\n}\r\n'),
  ]);
}

function utf16leBom(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

function knowledgeBaseSource(marker: string): string {
  return `export function ${marker}() {\r\n  return "café 😀";\r\n}\r\n`;
}

async function runWithKnowledgeBase<T>(
  h: RecoveryHarness,
  project: string,
  scope: Scope,
  knowledgeBase: string,
  use: (indexer: Indexer) => Promise<T>,
  options?: RunOptions,
): Promise<T> {
  const indexer = new Indexer(
    project,
    { ...h.config(scope, options), knowledgeBases: [knowledgeBase] },
    "jcode",
    { indexPath: h.indexPath },
  );
  try {
    return await use(indexer);
  } finally {
    await indexer.close();
  }
}

async function attemptWithKnowledgeBase(
  h: RecoveryHarness,
  project: string,
  scope: Scope,
  knowledgeBase: string,
  options?: RunOptions,
): Promise<{ stats?: IndexStats; error?: string; embedded: number }> {
  const start = h.inputs.length;
  try {
    const stats = await runWithKnowledgeBase(h, project, scope, knowledgeBase, (indexer) => indexer.index(), options);
    return { stats, embedded: h.inputs.length - start };
  } catch (error) {
    return { error: String(error), embedded: h.inputs.length - start };
  }
}

function searchWithKnowledgeBase(
  h: RecoveryHarness,
  project: string,
  scope: Scope,
  knowledgeBase: string,
  query: string,
  options?: RunOptions,
) {
  return runWithKnowledgeBase(
    h,
    project,
    scope,
    knowledgeBase,
    (indexer) => indexer.search(query, 5, { definitionIntent: true, contextLines: 0 }),
    options,
  );
}

function knowledgeBaseProofs(h: RecoveryHarness): string {
  return Object.entries(h.meta())
    .filter(([key]) => key.startsWith("index.kbFileProofs."))
    .map(([, value]) => value)
    .join("\n");
}

function guideMembership(h: RecoveryHarness, project: string, guide: string): string[] {
  return h.withDb(db => db.prepare(`
    SELECT c.chunk_id AS id FROM branch_chunks b JOIN chunks c ON c.chunk_id = b.chunk_id
    WHERE b.branch LIKE ? AND c.file_path = ? ORDER BY c.chunk_id
  `).all(`${h.hashOf(project)}:%`, guide).map(({ id }) => String(id)));
}

describe("combined preparation and recovery", () => {
  let h: RecoveryHarness;

  beforeEach(() => {
    h = new RecoveryHarness();
  });

  afterEach(() => {
    h.dispose();
  });

  it("forced global recovery keeps a raw proof for a zero-embeddable unsupported source", async () => {
    await h.seedSharedLegacyProject();
    const k = h.keys(h.projectA);
    h.write(h.projectA, "src/alpha.ts", brokenUtf8("alphaOne"));
    await h.run(h.projectA, "global", (indexer) => indexer.clearIndex());
    expect(h.meta()[k.pending]).toBe("true");
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual([]);
    expect(h.fileProofNames()).not.toContain("alpha.ts");
    expect(h.fileProofNames()).toContain("beta.ts");

    const first = await h.attempt(h.projectA, "global");
    expect(first.error).toBeUndefined();
    expect(first.stats?.totalFiles).toBe(1);
    expect(first.stats?.totalChunks).toBe(0);
    expect(first.stats?.indexedChunks).toBe(0);
    expect(first.embedded).toBe(0);
    expect(first.stats?.parseFailures.join("\n")).toContain("alpha.ts");
    expect(first.stats?.parseFailures.join("\n")).toContain("[unsupported_source_encoding]");
    expect(h.meta()[k.pending]).toBeUndefined();
    expect(h.meta()[k.strategy]).toBe(STRATEGY);
    expect(h.meta()[k.finalized]).toBe("true");
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual([]);
    expect(h.fileProofNames()).toContain("alpha.ts");

    const second = await h.attempt(h.projectA, "global");
    expect(second.error).toBeUndefined();
    expect(second.stats?.totalChunks).toBe(0);
    expect(second.embedded).toBe(0);
    expect(second.stats?.parseFailures).toEqual([]);
    expect(h.meta()[k.pending]).toBeUndefined();
    expect(h.meta()[k.strategy]).toBe(STRATEGY);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual([]);

    const b = await h.attempt(h.projectB, "global");
    expect(b.error).toBeUndefined();
    expect(b.embedded).toBe(0);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual([]);
    expect(h.catalogChunkFiles(h.projectB, "global")).toEqual(["beta.ts"]);
    expect(await h.searchNames(h.projectB, "global", "betaOne")).toContain("betaOne");
    expect(await h.searchNames(h.projectA, "global", "alphaOne")).toEqual([]);

    h.write(h.projectA, "src/alpha.ts", source(["alphaOne", "alphaTwo"]));
    const restored = await h.attempt(h.projectA, "global");
    expect(restored.error).toBeUndefined();
    expect(restored.stats?.totalChunks).toBe(1);
    expect(restored.embedded).toBe(1);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);
    expect(h.catalogChunkFiles(h.projectB, "global")).toEqual(["beta.ts"]);
    expect(h.meta()[k.pending]).toBeUndefined();
    expect(h.meta()[k.strategy]).toBe(STRATEGY);
    expect(h.meta()[k.finalized]).toBe("true");
    expect(await h.searchNames(h.projectA, "global", "alphaOne")).toContain("alphaOne");

    const stable = await h.attempt(h.projectA, "global");
    expect(stable.error).toBeUndefined();
    expect(stable.embedded).toBe(0);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);
  });

  it("forces a BOM knowledge base through supported, unsupported, and restored input in both catalogs", async () => {
    const kb = path.join(h.root, "external-kb");
    const guide = path.join(kb, "guide.ts");
    const k = h.keys(h.projectA);
    h.write(kb, "guide.ts", utf16leBom(knowledgeBaseSource(KB_MARKER)));

    const seeded = await attemptWithKnowledgeBase(h, h.projectA, "global", kb);
    expect(seeded.error).toBeUndefined();
    await h.index(h.projectB, "global");
    h.withDb((db) => db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)").run(k.strategy, "1"));
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "guide.ts"]);
    expect(h.catalogChunkFiles(h.projectB, "global")).toEqual(["beta.ts"]);

    await runWithKnowledgeBase(h, h.projectA, "global", kb, (indexer) => indexer.clearIndex());
    expect(h.meta()[k.pending]).toBe("true");
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual([]);
    expect(h.catalogChunkFiles(h.projectB, "global")).toEqual(["beta.ts"]);

    const forced = await attemptWithKnowledgeBase(h, h.projectA, "global", kb);
    expect(forced.error).toBeUndefined();
    expect(forced.stats?.totalChunks).toBe(2);
    expect(forced.embedded).toBe(2);
    expect(h.meta()[k.pending]).toBeUndefined();
    expect(h.meta()[k.strategy]).toBe(STRATEGY);
    expect(h.meta()[k.finalized]).toBe("true");
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "guide.ts"]);
    expect(h.catalogChunkFiles(h.projectB, "global")).toEqual(["beta.ts"]);
    expect(knowledgeBaseProofs(h)).toContain("guide.ts");
    const forcedExcerpt = (await searchWithKnowledgeBase(h, h.projectA, "global", kb, KB_MARKER))
      .find((result) => result.filePath.endsWith("guide.ts"));
    expect(forcedExcerpt).toBeDefined();
    expect(forcedExcerpt!.content).not.toContain("\uFEFF");
    expect(forcedExcerpt!.content).toContain("café 😀");
    expect(forcedExcerpt!.content).toContain("\r\n");
    expect(await h.searchNames(h.projectB, "global", "betaOne")).toContain("betaOne");
    expect(await h.searchFiles(h.projectB, "global", KB_MARKER)).not.toContain(guide);

    const bJoined = await attemptWithKnowledgeBase(h, h.projectB, "global", kb);
    expect(bJoined.error).toBeUndefined();
    expect(bJoined.embedded).toBe(0);
    const sharedIds = guideMembership(h, h.projectA, guide);
    expect(sharedIds).toHaveLength(1);
    expect(guideMembership(h, h.projectB, guide)).toEqual(sharedIds);

    h.write(h.projectA, "src/gamma.ts", source(["gammaOne"]));
    h.write(kb, "guide.ts", brokenUtf8(KB_MARKER));
    const omitted = await attemptWithKnowledgeBase(h, h.projectA, "global", kb);
    expect(omitted.error).toBeUndefined();
    expect(omitted.stats?.parseFailures.join("\n")).toContain("guide.ts");
    expect(omitted.stats?.parseFailures.join("\n")).toContain("[unsupported_source_encoding]");
    expect(omitted.stats?.totalChunks).toBe(1);
    expect(omitted.stats?.removedChunks).toBe(1);
    expect(omitted.embedded).toBe(1);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "gamma.ts"]);
    expect(guideMembership(h, h.projectA, guide)).toEqual([]);
    expect(guideMembership(h, h.projectB, guide)).toEqual(sharedIds);
    expect(knowledgeBaseProofs(h)).toContain("guide.ts");
    expect(await h.searchNames(h.projectA, "global", "gammaOne")).toContain("gammaOne");
    expect((await searchWithKnowledgeBase(h, h.projectA, "global", kb, KB_MARKER)).map(result => result.filePath)).not.toContain(guide);

    const stableOmission = await attemptWithKnowledgeBase(h, h.projectA, "global", kb);
    expect(stableOmission.error).toBeUndefined();
    expect(stableOmission.stats?.parseFailures).toEqual([]);
    expect(stableOmission.stats?.totalChunks).toBe(0);
    expect(stableOmission.embedded).toBe(0);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "gamma.ts"]);
    expect(guideMembership(h, h.projectB, guide)).toEqual(sharedIds);

    const bOmitted = await attemptWithKnowledgeBase(h, h.projectB, "global", kb);
    expect(bOmitted.error).toBeUndefined();
    expect(bOmitted.embedded).toBe(0);
    expect(bOmitted.stats?.parseFailures.join("\n")).toContain("[unsupported_source_encoding]");
    expect(h.catalogChunkFiles(h.projectB, "global")).toEqual(["beta.ts"]);

    h.write(kb, "guide.ts", utf16leBom(knowledgeBaseSource(KB_MARKER)));
    const restored = await attemptWithKnowledgeBase(h, h.projectA, "global", kb);
    expect(restored.error).toBeUndefined();
    expect(restored.stats?.totalChunks).toBe(1);
    expect(restored.embedded).toBe(1);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "gamma.ts", "guide.ts"]);
    expect(h.catalogChunkFiles(h.projectB, "global")).toEqual(["beta.ts"]);
    const restoredExcerpt = (await searchWithKnowledgeBase(h, h.projectA, "global", kb, KB_MARKER))
      .find((result) => result.filePath.endsWith("guide.ts"));
    expect(restoredExcerpt).toBeDefined();
    expect(restoredExcerpt!.content).not.toContain("\uFEFF");
    expect(restoredExcerpt!.content).toContain("café 😀");
    expect(restoredExcerpt!.content).toContain("\r\n");
    expect(guideMembership(h, h.projectB, guide)).toEqual([]);

    const stableRestore = await attemptWithKnowledgeBase(h, h.projectA, "global", kb);
    expect(stableRestore.error).toBeUndefined();
    expect(stableRestore.embedded).toBe(0);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "gamma.ts", "guide.ts"]);
    expect(h.catalogChunkFiles(h.projectB, "global")).toEqual(["beta.ts"]);

    const b = await attemptWithKnowledgeBase(h, h.projectB, "global", kb);
    expect(b.error).toBeUndefined();
    expect(b.embedded).toBe(0);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "gamma.ts", "guide.ts"]);
    expect(h.catalogChunkFiles(h.projectB, "global")).toEqual(["beta.ts", "guide.ts"]);
    expect(guideMembership(h, h.projectB, guide)).toEqual(guideMembership(h, h.projectA, guide));
    expect(h.meta()[k.pending]).toBeUndefined();
    expect(h.meta()[k.strategy]).toBe(STRATEGY);
  });

  it("reconciles the same BOM knowledge base in an isolated project scope", async () => {
    h.useProjectOwnedIndex();
    const kb = path.join(h.root, "external-kb");
    h.write(kb, "guide.ts", utf16leBom(knowledgeBaseSource(KB_MARKER)));

    const seeded = await attemptWithKnowledgeBase(h, h.projectA, "project", kb);
    expect(seeded.error).toBeUndefined();
    expect(seeded.stats?.totalChunks).toBe(2);
    expect(seeded.embedded).toBe(2);
    expect(h.catalogChunkFiles(h.projectA, "project")).toEqual(["alpha.ts", "guide.ts"]);

    h.write(kb, "guide.ts", brokenUtf8(KB_MARKER));
    const omitted = await attemptWithKnowledgeBase(h, h.projectA, "project", kb);
    expect(omitted.error).toBeUndefined();
    expect(omitted.stats?.parseFailures.join("\n")).toContain("[unsupported_source_encoding]");
    expect(omitted.stats?.totalChunks).toBe(0);
    expect(omitted.stats?.removedChunks).toBe(1);
    expect(omitted.embedded).toBe(0);
    expect(h.catalogChunkFiles(h.projectA, "project")).toEqual(["alpha.ts"]);

    const stableOmission = await attemptWithKnowledgeBase(h, h.projectA, "project", kb);
    expect(stableOmission.error).toBeUndefined();
    expect(stableOmission.stats?.parseFailures).toEqual([]);
    expect(stableOmission.embedded).toBe(0);
    expect(h.catalogChunkFiles(h.projectA, "project")).toEqual(["alpha.ts"]);

    h.write(kb, "guide.ts", utf16leBom(knowledgeBaseSource(KB_MARKER)));
    const restored = await attemptWithKnowledgeBase(h, h.projectA, "project", kb);
    expect(restored.error).toBeUndefined();
    expect(restored.stats?.totalChunks).toBe(1);
    expect(restored.embedded).toBe(1);
    expect(h.catalogChunkFiles(h.projectA, "project")).toEqual(["alpha.ts", "guide.ts"]);
    const excerpt = (await searchWithKnowledgeBase(h, h.projectA, "project", kb, KB_MARKER))
      .find((result) => result.filePath.endsWith("guide.ts"));
    expect(excerpt).toBeDefined();
    expect(excerpt!.content).not.toContain("\uFEFF");
    expect(excerpt!.content).toContain("café 😀");
    expect(excerpt!.content).toContain("\r\n");

    const stableRestore = await attemptWithKnowledgeBase(h, h.projectA, "project", kb);
    expect(stableRestore.error).toBeUndefined();
    expect(stableRestore.embedded).toBe(0);
    expect(h.catalogChunkFiles(h.projectA, "project")).toEqual(["alpha.ts", "guide.ts"]);
    expect(Object.keys(h.meta()).filter((key) => key.startsWith("index.forceReembed."))).toEqual([]);
  });
});
