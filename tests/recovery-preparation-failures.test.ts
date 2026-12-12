import * as fs from "node:fs";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildMalformedPdfFixture, buildPdfFixture } from "./fixtures/pdf.js";
import { RecoveryHarness, type RunOptions } from "./fixtures/recovery-harness.js";

// Preparation failures during a forced global re-embed (strategy migration of
// one project in a shared store). Each case records whether completion is
// reported, whether the failure is reported, whether incompatible old chunks
// remain reachable, whether a file proof is retained, and whether a later
// successful preparation reconciles the file without a rebuild.

const pdfControl = vi.hoisted(() => ({ parserUnavailable: false }));

vi.mock("../src/documents/pdf.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/documents/pdf.js")>();
  return {
    ...actual,
    extractPdfText: async (...args: Parameters<typeof actual.extractPdfText>) => {
      if (pdfControl.parserUnavailable) {
        throw new actual.PdfExtractionError({ code: "PARSER_UNAVAILABLE", message: "fixture: PDF parser unavailable" });
      }
      return actual.extractPdfText(...args);
    },
  };
});

const PDF: RunOptions = { include: ["**/*.ts", "**/*.pdf"], additionalInclude: ["**/*.pdf"] };
const PDF_MARKER = "Guide page searchable marker";

describe("preparation failures during forced recovery", () => {
  let h: RecoveryHarness;

  beforeEach(() => {
    pdfControl.parserUnavailable = false;
    h = new RecoveryHarness();
    h.write(h.projectA, "docs/guide.pdf", buildPdfFixture([{ lines: [PDF_MARKER] }]));
  });

  afterEach(() => {
    h.dispose();
  });

  /** A in a shared store with a legacy strategy, force-cleared for migration. */
  async function startForcedMigration(): Promise<void> {
    await h.seedSharedLegacyProject(PDF);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "guide.pdf"]);
    await h.run(h.projectA, "global", (indexer) => indexer.clearIndex(), PDF);
    expect(h.meta()[h.keys(h.projectA).pending]).toBe("true");
  }

  function report(label: string, stats: { parseFailures?: string[]; skippedFiles?: unknown[] } | undefined, extra: object): void {
    const k = h.keys(h.projectA);
    const meta = h.meta();
    console.info(`[prep ${label}]`, JSON.stringify({
      parseFailures: stats?.parseFailures ?? null,
      pending: meta[k.pending] ?? null,
      strategy: meta[k.strategy] ?? null,
      catalog: h.catalogChunkFiles(h.projectA, "global"),
      proofs: h.fileProofNames(),
      ...extra,
    }));
  }

  it("deterministic extraction failure: reported, completes, old chunks removed, retried only when bytes change", async () => {
    await startForcedMigration();
    h.write(h.projectA, "docs/guide.pdf", buildMalformedPdfFixture());

    const forced = await h.attempt(h.projectA, "global", PDF);
    report("invalid-forced", forced.stats, { embedded: forced.embedded });
    expect(forced.error).toBeUndefined();
    expect(forced.stats?.parseFailures.join("\n")).toContain("[INVALID_PDF]");
    // The migration completes for every preparable file.
    expect(h.meta()[h.keys(h.projectA).pending]).toBeUndefined();
    expect(h.meta()[h.keys(h.projectA).strategy]).toBe("3");
    // No legacy PDF chunk remains reachable.
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);
    expect(await h.searchFiles(h.projectA, "global", PDF_MARKER, PDF)).not.toContainEqual(expect.stringContaining("guide.pdf"));
    // The same bytes fail the same way: the proof is kept and the file is not re-prepared.
    expect(h.fileProofNames()).toContain("guide.pdf");
    const again = await h.attempt(h.projectA, "global", PDF);
    expect(again.stats?.parseFailures).toEqual([]);
    expect(again.embedded).toBe(0);

    h.write(h.projectA, "docs/guide.pdf", buildPdfFixture([{ lines: [PDF_MARKER] }]));
    const repaired = await h.attempt(h.projectA, "global", PDF);
    report("invalid-repaired", repaired.stats, { embedded: repaired.embedded });
    expect(repaired.error).toBeUndefined();
    expect(repaired.embedded).toBe(1);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "guide.pdf"]);
  });

  it("transient extraction failure: reported, and retried by the next ordinary run without a rebuild", async () => {
    await startForcedMigration();
    pdfControl.parserUnavailable = true;

    const forced = await h.attempt(h.projectA, "global", PDF);
    report("transient-forced", forced.stats, { embedded: forced.embedded });
    expect(forced.error).toBeUndefined();
    expect(forced.stats?.parseFailures.join("\n")).toContain("[PARSER_UNAVAILABLE]");
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);
    // Never declare a transiently incomplete pass migrated. The successful
    // portion remains reusable on the next ordinary refresh.
    expect(h.meta()[h.keys(h.projectA).pending]).toBe("true");
    expect(h.meta()[h.keys(h.projectA).strategy]).toBeUndefined();
    expect(h.meta()[h.keys(h.projectA).finalized]).toBeUndefined();
    expect(await h.run(h.projectA, "global", indexer => indexer.getIndexFreshness(), PDF))
      .toMatchObject({ current: false });
    expect(h.fileProofNames()).not.toContain("guide.pdf");

    pdfControl.parserUnavailable = false;
    const next = await h.attempt(h.projectA, "global", PDF);
    report("transient-next", next.stats, { embedded: next.embedded });
    expect(next.error).toBeUndefined();
    // The unchanged PDF is prepared again once the parser is available.
    expect(next.embedded).toBe(1);
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "guide.pdf"]);
    expect(await h.searchFiles(h.projectA, "global", PDF_MARKER, PDF)).toContainEqual(expect.stringContaining("guide.pdf"));
    expect(h.meta()[h.keys(h.projectA).pending]).toBeUndefined();
    expect(h.meta()[h.keys(h.projectA).strategy]).toBe("3");
  });

  it("transient extraction failure in an ordinary project-scope index is retried", async () => {
    h.useProjectOwnedIndex();
    pdfControl.parserUnavailable = true;
    const first = await h.attempt(h.projectA, "project", PDF);
    expect(first.stats?.parseFailures.join("\n")).toContain("[PARSER_UNAVAILABLE]");
    expect(h.catalogChunkFiles(h.projectA, "project")).toEqual(["alpha.ts"]);

    pdfControl.parserUnavailable = false;
    const next = await h.attempt(h.projectA, "project", PDF);
    console.info("[prep transient-project]", JSON.stringify({ embedded: next.embedded, proofs: h.fileProofNames() }));
    expect(next.embedded).toBe(1);
    expect(h.catalogChunkFiles(h.projectA, "project")).toEqual(["alpha.ts", "guide.pdf"]);
  });

  it("transient read failure: reported, proof dropped, retried by the next ordinary run", async () => {
    await startForcedMigration();
    const target = path.join(h.projectA, "docs", "guide.pdf");
    const realReadFile = fs.promises.readFile;
    const spy = vi.spyOn(fs.promises, "readFile").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(file)) === target) {
        return Promise.reject(Object.assign(new Error("EBUSY: fixture transient read failure"), { code: "EBUSY" }));
      }
      return (realReadFile as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof fs.promises.readFile);

    const forced = await h.attempt(h.projectA, "global", PDF);
    report("read-forced", forced.stats, { embedded: forced.embedded });
    expect(forced.error).toBeUndefined();
    expect(forced.stats?.parseFailures.join("\n")).toContain("EBUSY");
    expect(h.meta()[h.keys(h.projectA).pending]).toBe("true");
    expect(h.meta()[h.keys(h.projectA).strategy]).toBeUndefined();
    expect(h.fileProofNames()).not.toContain("guide.pdf");
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts"]);

    spy.mockRestore();
    const next = await h.attempt(h.projectA, "global", PDF);
    report("read-next", next.stats, { embedded: next.embedded });
    expect(next.embedded).toBe(1);
    expect(h.meta()[h.keys(h.projectA).pending]).toBeUndefined();
    expect(h.meta()[h.keys(h.projectA).strategy]).toBe("3");
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "guide.pdf"]);
  });

  it("embedding request failure: migration stays pending and the next run completes it", async () => {
    await startForcedMigration();
    h.failEmbedding = (text) => text.includes(PDF_MARKER);

    const forced = await h.attempt(h.projectA, "global", PDF);
    report("embed-forced", forced.stats, { embedded: forced.embedded, failed: forced.stats?.failedChunks });
    expect(forced.error).toBeUndefined();
    // The failing request carries the whole batch.
    expect(forced.stats?.failedChunks).toBeGreaterThan(0);
    expect(h.meta()[h.keys(h.projectA).pending]).toBe("true");
    expect(h.meta()[h.keys(h.projectA).strategy]).toBeUndefined();
    expect(h.catalogChunkFiles(h.projectA, "global")).not.toContain("guide.pdf");

    h.failEmbedding = null;
    const next = await h.attempt(h.projectA, "global", PDF);
    report("embed-next", next.stats, { embedded: next.embedded });
    expect(next.error).toBeUndefined();
    expect(h.meta()[h.keys(h.projectA).pending]).toBeUndefined();
    expect(h.meta()[h.keys(h.projectA).strategy]).toBe("3");
    expect(h.catalogChunkFiles(h.projectA, "global")).toEqual(["alpha.ts", "guide.pdf"]);
  });
});
