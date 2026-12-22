import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainIndex } from "../../src/core/brain";
import { BrainProvider } from "../../src/core/instruction";

describe("BrainIndex & BrainProvider", () => {
	let tempDir: string;
	let brain: BrainIndex;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "citadel-brain-test-"));
		brain = new BrainIndex(tempDir);
	});

	afterEach(() => {
		brain.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	test("resolves scoped concepts via path globs, tags, and FTS5 BM25", () => {
		brain.writeEntry(
			"concepts",
			"auth-jwt",
			`---
title: JWT Authentication Architecture
paths:
  - src/auth/**
tags:
  - auth
  - security
---

# JWT Authentication Architecture
All tokens use rotating RS256 keys stored in Vault.
`,
		);

		brain.writeEntry(
			"concepts",
			"csv-export",
			`---
title: CSV Export Pipeline
paths:
  - src/export/**
tags:
  - export
---

# CSV Export Pipeline
Streaming writer emits RFC-4180 CSV chunks inside a zip archive.
`,
		);

		const byPath = brain.resolveForTicket({ affectedPaths: ["src/auth/jwt.ts"] });
		expect(byPath.length).toBe(1);
		expect(byPath[0]?.slug).toBe("auth-jwt");

		const byQuery = brain.resolveForTicket({ query: "streaming zip archive" });
		expect(byQuery[0]?.slug).toBe("csv-export");
	});

	test("recordDecision writes append-only ADR markdown and BrainProvider injects it", async () => {
		const entry = brain.recordDecision({
			title: "Export Format v1",
			question: "Which format should v1 export?",
			chosenOption: "CSV per table inside a zip archive",
			resolvedBy: "origo",
			pearlId: "prl-99",
			paths: ["src/export/**"],
		});

		expect(existsSync(entry.filePath)).toBe(true);
		expect(entry.kind).toBe("decisions");
		expect(entry.body).toContain("CSV per table inside a zip archive");

		const provider = new BrainProvider();
		const injected = await provider.getInstructions({
			role: "worker",
			workspacePath: tempDir,
			context: {
				pearl: { title: "Implement export format", description: "zip archive" },
				plan: { affected_files: ["src/export/zip.ts"] },
			},
		});

		expect(injected).not.toBeNull();
		expect(injected).toContain("PROJECT BRAIN (Scoped Memory)");
		expect(injected).toContain("Export Format v1");
	});
});
