import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import yaml from "js-yaml";
import { slugify } from "./slug";
import { minimatch } from "minimatch";
import { logger } from "./logger";

export type BrainKind = "concepts" | "decisions" | "lessons";

export interface RecordLessonOptions {
	slug?: string;
	title: string;
	pearlId?: string;
	rejectionFeedback: string;
	resolutionNote?: string;
	paths?: string[];
	tags?: string[];
}

export interface BrainEntry {
	id: string;
	kind: BrainKind;
	slug: string;
	title: string;
	paths: string[];
	tags: string[];
	body: string;
	filePath: string;
	meta: Record<string, unknown>;
	status?: string;
	pearlId?: string | null;
	date?: string;
	promotedAt?: string;
	raw: string;
}

export interface BrainQueryOptions {
	query?: string;
	affectedPaths?: string[];
	tags?: string[];
	limit?: number;
}

export interface RecordDecisionOptions {
	slug?: string;
	title: string;
	question: string;
	chosenOption: string;
	rationale?: string;
	resolvedBy?: string;
	pearlId?: string;
	paths?: string[];
	tags?: string[];
}

function parseFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
	const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match?.[1]) {
		return { meta: {}, body: raw.trim() };
	}
	try {
		const parsed = yaml.load(match[1]);
		return {
			meta: parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {},
			body: (match[2] || "").trim(),
		};
	} catch {
		return { meta: {}, body: raw.trim() };
	}
}

export class BrainIndex {
	private rootDir: string;
	private brainDir: string;
	private db: Database;

	constructor(rootDir?: string, dbPath?: string) {
		this.rootDir = resolve(rootDir || process.cwd());
		this.brainDir = join(this.rootDir, ".citadel", "brain");
		const finalDbPath = dbPath || ":memory:";
		this.db = new Database(finalDbPath);
		this.initSchema();
	}

	private initSchema(): void {
		this.db.run(`
			CREATE TABLE IF NOT EXISTS brain_entries (
				id TEXT PRIMARY KEY,
				kind TEXT NOT NULL,
				slug TEXT NOT NULL,
				title TEXT NOT NULL,
				paths_json TEXT NOT NULL,
				tags_json TEXT NOT NULL,
				meta_json TEXT NOT NULL DEFAULT '{}',
				raw TEXT NOT NULL DEFAULT '',
				body TEXT NOT NULL,
				file_path TEXT NOT NULL
			)
		`);
		try {
			this.db.run(`ALTER TABLE brain_entries ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}'`);
		} catch {
			/* already exists */
		}
		try {
			this.db.run(`ALTER TABLE brain_entries ADD COLUMN raw TEXT NOT NULL DEFAULT ''`);
		} catch {
			/* already exists */
		}
		this.db.run(`
			CREATE VIRTUAL TABLE IF NOT EXISTS brain_fts USING fts5(
				id UNINDEXED,
				title,
				tags,
				body
			)
		`);
	}

	public syncFromDisk(): number {
		this.db.run("DELETE FROM brain_entries");
		this.db.run("DELETE FROM brain_fts");

		let count = 0;
		for (const kind of ["concepts", "decisions", "lessons"] as const) {
			const dir = join(this.brainDir, kind);
			if (!existsSync(dir)) continue;

			const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
			for (const file of files) {
				const filePath = join(dir, file);
				const raw = readFileSync(filePath, "utf-8");
				const { meta, body } = parseFrontmatter(raw);
				const slug = basename(file, ".md");
				const id = `${kind}/${slug}`;
				const headingMatch = body.match(/^#\s+(.+)$/m);
				const title =
					typeof meta.title === "string"
						? meta.title
						: headingMatch?.[1]?.trim() || slug;
				const paths = Array.isArray(meta.paths) ? meta.paths.map(String) : [];
				const tags = Array.isArray(meta.tags) ? meta.tags.map(String) : [];

				this.db.run(
					`INSERT INTO brain_entries (id, kind, slug, title, paths_json, tags_json, meta_json, raw, body, file_path)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					[
						id,
						kind,
						slug,
						title,
						JSON.stringify(paths),
						JSON.stringify(tags),
						JSON.stringify(meta),
						raw,
						body,
						filePath,
					],
				);
				this.db.run(
					`INSERT INTO brain_fts (id, title, tags, body) VALUES (?, ?, ?, ?)`,
					[id, title, tags.join(" "), body],
				);
				count++;
			}
		}
		return count;
	}

	private rowToEntry(row: {
		id: string;
		kind: string;
		slug: string;
		title: string;
		paths_json: string;
		tags_json: string;
		meta_json?: string;
		raw?: string;
		body: string;
		file_path: string;
	}): BrainEntry {
		let meta: Record<string, unknown> = {};
		try {
			meta = row.meta_json ? (JSON.parse(row.meta_json) as Record<string, unknown>) : {};
		} catch {
			meta = {};
		}
		return {
			id: row.id,
			kind: row.kind as BrainKind,
			slug: row.slug,
			title: row.title,
			paths: JSON.parse(row.paths_json) as string[],
			tags: JSON.parse(row.tags_json) as string[],
			body: row.body,
			filePath: row.file_path,
			meta,
			status: typeof meta.status === "string" ? meta.status : undefined,
			pearlId: typeof meta.pearl_id === "string" ? meta.pearl_id : null,
			date: typeof meta.date === "string" ? meta.date : undefined,
			promotedAt: typeof meta.promoted_at === "string" ? meta.promoted_at : undefined,
			raw: row.raw || "",
		};
	}

	public listEntries(options?: { includeLessons?: boolean }): BrainEntry[] {
		this.syncFromDisk();
		const sql = options?.includeLessons
			? "SELECT * FROM brain_entries ORDER BY kind ASC, CASE WHEN kind = 'concepts' THEN slug END ASC, slug DESC"
			: "SELECT * FROM brain_entries WHERE kind != 'lessons' ORDER BY kind ASC, CASE WHEN kind = 'concepts' THEN slug END ASC, slug DESC";
		const rows = this.db.query(sql).all() as Array<{
			id: string;
			kind: string;
			slug: string;
			title: string;
			paths_json: string;
			tags_json: string;
			body: string;
			file_path: string;
		}>;
		return rows.map((r) => this.rowToEntry(r));
	}

	public listLessons(): BrainEntry[] {
		this.syncFromDisk();
		const rows = this.db
			.query("SELECT * FROM brain_entries WHERE kind = 'lessons' ORDER BY slug DESC")
			.all() as Array<{
			id: string;
			kind: string;
			slug: string;
			title: string;
			paths_json: string;
			tags_json: string;
			body: string;
			file_path: string;
		}>;
		return rows.map((r) => this.rowToEntry(r));
	}

	public resolveForTicket(options: BrainQueryOptions): BrainEntry[] {
		this.syncFromDisk();
		const limit = options.limit ?? 5;
		const scores = new Map<string, number>();

		const allEntries = this.listEntries();
		const byId = new Map(allEntries.map((e) => [e.id, e]));

		// 1. Path-glob matches (highest relevance weight)
		if (options.affectedPaths && options.affectedPaths.length > 0) {
			for (const entry of allEntries) {
				for (const targetPath of options.affectedPaths) {
					if (entry.paths.some((pat) => minimatch(targetPath, pat, { dot: true }))) {
						scores.set(entry.id, (scores.get(entry.id) || 0) + 10);
					}
				}
			}
		}

		// 2. Tag matches
		if (options.tags && options.tags.length > 0) {
			const lowerTags = new Set(options.tags.map((t) => t.toLowerCase()));
			for (const entry of allEntries) {
				for (const tag of entry.tags) {
					if (lowerTags.has(tag.toLowerCase())) {
						scores.set(entry.id, (scores.get(entry.id) || 0) + 5);
					}
				}
			}
		}

		// 3. FTS5 BM25 keyword search
		if (options.query && options.query.trim().length > 0) {
			const tokens = options.query
				.toLowerCase()
				.replace(/[^a-z0-9\s]/g, " ")
				.split(/\s+/)
				.filter((w) => w.length >= 3)
				.slice(0, 8);

			if (tokens.length > 0) {
				const ftsQuery = tokens.join(" OR ");
				try {
					const matches = this.db
						.query(
							`SELECT id, bm25(brain_fts) as rank FROM brain_fts WHERE brain_fts MATCH ? ORDER BY rank LIMIT ?`,
						)
						.all(ftsQuery, limit * 2) as Array<{ id: string; rank: number }>;

					for (const m of matches) {
						// BM25 returns negative numbers where more negative = better match
						const boost = Math.max(1, Math.min(8, Math.abs(m.rank)));
						scores.set(m.id, (scores.get(m.id) || 0) + boost);
					}
				} catch (err) {
					logger.debug("[BrainIndex] FTS query skipped:", { error: String(err) });
				}
			}
		}

		return Array.from(scores.entries())
			.sort((a, b) => b[1] - a[1])
			.slice(0, limit)
			.map(([id]) => byId.get(id)!)
			.filter(Boolean);
	}

	public recordDecision(opts: RecordDecisionOptions): BrainEntry {
		const decisionsDir = join(this.brainDir, "decisions");
		mkdirSync(decisionsDir, { recursive: true });

		const datePrefix = new Date().toISOString().slice(0, 10);
		const baseSlug = `${datePrefix}-${slugify(opts.slug || opts.title)}`;
		let slug = baseSlug;
		let filePath = join(decisionsDir, `${slug}.md`);
		let suffix = 2;
		while (existsSync(filePath)) {
			slug = `${baseSlug}-${suffix}`;
			filePath = join(decisionsDir, `${slug}.md`);
			suffix++;
		}

		const frontmatter = yaml.dump({
			title: opts.title,
			date: datePrefix,
			pearl_id: opts.pearlId || null,
			resolved_by: opts.resolvedBy || "human",
			paths: opts.paths || [],
			tags: opts.tags || ["decision"],
		});

		const content = `---
${frontmatter.trim()}
---

# ${opts.title}

## Question
${opts.question}

## Decision
${opts.chosenOption}
${opts.rationale ? `\n## Rationale\n${opts.rationale}\n` : ""}`;

		writeFileSync(filePath, content, "utf-8");
		this.syncFromDisk();
		return this.listEntries().find((e) => e.id === `decisions/${slug}`)!;
	}

	public writeEntry(kind: BrainKind, slug: string, content: string): string {
		const safeSlug = slugify(slug);
		const dir = join(this.brainDir, kind);
		mkdirSync(dir, { recursive: true });
		const filePath = join(dir, `${safeSlug}.md`);
		writeFileSync(filePath, content, "utf-8");
		this.syncFromDisk();
		return filePath;
	}

	public recordLessonCandidate(opts: RecordLessonOptions): BrainEntry {
		const lessonsDir = join(this.brainDir, "lessons");
		mkdirSync(lessonsDir, { recursive: true });

		const datePrefix = new Date().toISOString().slice(0, 10);
		const slug = `${datePrefix}-${slugify(opts.slug || opts.title)}`;
		const filePath = join(lessonsDir, `${slug}.md`);

		const frontmatter = yaml.dump({
			title: opts.title,
			date: datePrefix,
			status: "candidate",
			pearl_id: opts.pearlId || null,
			paths: opts.paths || [],
			tags: opts.tags?.length ? opts.tags : ["lesson", "gatekeeper"],
		});

		const content = `---
${frontmatter.trim()}
---

# ${opts.title}

## What the Gatekeeper caught
${opts.rejectionFeedback.trim()}
${opts.resolutionNote ? `\n## Verified resolution\n${opts.resolutionNote.trim()}\n` : ""}`;

		writeFileSync(filePath, content, "utf-8");
		this.syncFromDisk();
		return this.listLessons().find((e) => e.id === `lessons/${slug}`)!;
	}

	public promoteLesson(
		slug: string,
		targetKind: "concepts" | "decisions" = "concepts",
		targetSlug?: string,
	): BrainEntry | null {
		const safeSlug = slugify(slug);
		const srcPath = join(this.brainDir, "lessons", `${safeSlug}.md`);
		if (!existsSync(srcPath)) return null;

		const raw = readFileSync(srcPath, "utf-8");
		const { meta, body } = parseFrontmatter(raw);
		const nextMeta: Record<string, unknown> = {
			...meta,
			status: "promoted",
			promoted_at: new Date().toISOString(),
		};
		const frontmatter = yaml.dump(nextMeta).trim();
		const promotedContent = `---\n${frontmatter}\n---\n\n${body}\n`;

		const destSlug = slugify(targetSlug || safeSlug);
		const destDir = join(this.brainDir, targetKind);
		mkdirSync(destDir, { recursive: true });
		writeFileSync(join(destDir, `${destSlug}.md`), promotedContent, "utf-8");
		unlinkSync(srcPath);
		this.syncFromDisk();
		return this.listEntries().find((e) => e.id === `${targetKind}/${destSlug}`) || null;
	}

	public dismissLesson(slug: string): boolean {
		const safeSlug = slugify(slug);
		const srcPath = join(this.brainDir, "lessons", `${safeSlug}.md`);
		if (!existsSync(srcPath)) return false;
		unlinkSync(srcPath);
		this.syncFromDisk();
		return true;
	}

	public close(): void {
		this.db.close();
	}
}
