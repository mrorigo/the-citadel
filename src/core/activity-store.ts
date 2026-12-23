import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface ActivityRecord {
	id: number;
	pearl_id: string;
	ticket_id: string | null;
	ts: number;
	kind: string;
	role: string | null;
	tool_name: string | null;
	content: string;
}

const MAX_EVENTS_PER_PEARL = 5000;
const COALESCE_WINDOW_MS = 15_000;
const COALESCE_MAX_CHARS = 16_000;

const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
	{ pattern: /Bearer\s+[A-Za-z0-9._\-~+/]+=*/gi, replacement: "Bearer [REDACTED]" },
	{ pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: "sk-[REDACTED]" },
	{ pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: "gh_[REDACTED]" },
	{ pattern: /\bctd_rnr_[A-Za-z0-9]{16,}\b/g, replacement: "ctd_rnr_[REDACTED]" },
	{ pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "AKIA[REDACTED]" },
	{
		pattern: /((?:api[_-]?key|token|secret|password)\s*[=:]\s*["']?)([^\s"'&]{8,})/gi,
		replacement: "$1[REDACTED]",
	},
];

export function redactSecrets(input: string): string {
	let out = input;
	for (const { pattern, replacement } of SECRET_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

export class ActivityStore {
	private db: Database;

	constructor(dbPath?: string) {
		const finalPath = dbPath || resolve(process.cwd(), ".citadel", "activity.sqlite");
		mkdirSync(dirname(finalPath), { recursive: true });
		this.db = new Database(finalPath);
		this.init();
	}

	private init(): void {
		this.db.run("PRAGMA journal_mode = WAL");
		this.db.run("PRAGMA busy_timeout = 5000");

		this.db.run(`
			CREATE TABLE IF NOT EXISTS activity_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				pearl_id TEXT NOT NULL,
				ticket_id TEXT,
				ts INTEGER NOT NULL,
				kind TEXT NOT NULL,
				role TEXT,
				tool_name TEXT,
				content TEXT NOT NULL
			)
		`);

		try {
			this.db.run(`ALTER TABLE activity_events ADD COLUMN ticket_id TEXT`);
		} catch {
			/* already exists */
		}

		this.db.run(
			`CREATE INDEX IF NOT EXISTS idx_activity_pearl_ts ON activity_events(pearl_id, id DESC)`,
		);

		this.db.run(`
			CREATE VIRTUAL TABLE IF NOT EXISTS activity_fts USING fts5(
				content,
				tool_name,
				pearl_id UNINDEXED,
				content='activity_events',
				content_rowid='id'
			)
		`);

		this.db.run(`
			CREATE TRIGGER IF NOT EXISTS activity_events_ai AFTER INSERT ON activity_events BEGIN
				INSERT INTO activity_fts(rowid, content, tool_name, pearl_id)
				VALUES (new.id, new.content, COALESCE(new.tool_name, ''), new.pearl_id);
			END
		`);

		this.db.run(`
			CREATE TRIGGER IF NOT EXISTS activity_events_ad AFTER DELETE ON activity_events BEGIN
				INSERT INTO activity_fts(activity_fts, rowid, content, tool_name, pearl_id)
				VALUES ('delete', old.id, old.content, COALESCE(old.tool_name, ''), old.pearl_id);
			END
		`);

		this.db.run(`
			CREATE TRIGGER IF NOT EXISTS activity_events_au AFTER UPDATE ON activity_events BEGIN
				INSERT INTO activity_fts(activity_fts, rowid, content, tool_name, pearl_id)
				VALUES ('delete', old.id, old.content, COALESCE(old.tool_name, ''), old.pearl_id);
				INSERT INTO activity_fts(rowid, content, tool_name, pearl_id)
				VALUES (new.id, new.content, COALESCE(new.tool_name, ''), new.pearl_id);
			END
		`);
	}

	append(entry: {
		pearlId: string;
		ticketId?: string;
		kind: string;
		content: string;
		role?: string;
		toolName?: string;
		ts?: number;
	}): number {
		const sanitized = redactSecrets(entry.content);
		const ts = entry.ts ?? Date.now();
		const ticketId = entry.ticketId ?? null;
		const role = entry.role ?? null;

		// Coalesce consecutive streaming text/thought chunks for the same run
		if (entry.kind === "text" || entry.kind === "thought") {
			const latest = this.db
				.query(
					`SELECT id, ticket_id, ts, kind, role, content
					 FROM activity_events
					 WHERE pearl_id = $pearl_id
					 ORDER BY id DESC
					 LIMIT 1`,
				)
				.get({ $pearl_id: entry.pearlId }) as
				| {
						id: number;
						ticket_id: string | null;
						ts: number;
						kind: string;
						role: string | null;
						content: string;
				  }
				| null;

			if (
				latest &&
				latest.kind === entry.kind &&
				latest.role === role &&
				latest.ticket_id === ticketId &&
				ts - latest.ts <= COALESCE_WINDOW_MS &&
				latest.content.length + sanitized.length <= COALESCE_MAX_CHARS
			) {
				const merged = latest.content + sanitized;
				this.db
					.query(`UPDATE activity_events SET content = $content, ts = $ts WHERE id = $id`)
					.run({ $content: merged, $ts: ts, $id: latest.id });
				return latest.id;
			}
		}

		const res = this.db
			.query(
				`INSERT INTO activity_events (pearl_id, ticket_id, ts, kind, role, tool_name, content)
				 VALUES ($pearl_id, $ticket_id, $ts, $kind, $role, $tool_name, $content)`,
			)
			.run({
				$pearl_id: entry.pearlId,
				$ticket_id: ticketId,
				$ts: ts,
				$kind: entry.kind,
				$role: role,
				$tool_name: entry.toolName ?? null,
				$content: sanitized,
			});

		// Prune oldest rows if pearl exceeds cap
		this.db
			.query(
				`DELETE FROM activity_events
				 WHERE pearl_id = $pearl_id
				   AND id NOT IN (
				     SELECT id FROM activity_events
				     WHERE pearl_id = $pearl_id
				     ORDER BY id DESC
				     LIMIT $limit
				   )`,
			)
			.run({ $pearl_id: entry.pearlId, $limit: MAX_EVENTS_PER_PEARL });

		return Number(res.lastInsertRowid);
	}

	list(
		pearlId: string,
		options?: { q?: string; kind?: string; limit?: number },
	): ActivityRecord[] {
		const limit = Math.min(Math.max(options?.limit ?? 200, 1), 1000);
		const kind = options?.kind?.trim() || null;
		const q = options?.q?.trim() || "";

		if (q) {
			// Escape double quotes and wrap terms for safe FTS5 MATCH
			const ftsQuery = q
				.split(/\s+/)
				.filter(Boolean)
				.map((term) => `"${term.replace(/"/g, '""')}"`)
				.join(" ");

			if (kind) {
				const rows = this.db
					.query(
						`SELECT e.*
						 FROM activity_fts f
						 JOIN activity_events e ON e.id = f.rowid
						 WHERE activity_fts MATCH $q
						   AND e.pearl_id = $pearl_id
						   AND e.kind = $kind
						 ORDER BY e.id DESC
						 LIMIT $limit`,
					)
					.all({ $q: ftsQuery, $pearl_id: pearlId, $kind: kind, $limit: limit }) as ActivityRecord[];
				return rows.reverse();
			}

			const rows = this.db
				.query(
					`SELECT e.*
					 FROM activity_fts f
					 JOIN activity_events e ON e.id = f.rowid
					 WHERE activity_fts MATCH $q
					   AND e.pearl_id = $pearl_id
					 ORDER BY e.id DESC
					 LIMIT $limit`,
				)
				.all({ $q: ftsQuery, $pearl_id: pearlId, $limit: limit }) as ActivityRecord[];
			return rows.reverse();
		}

		if (kind) {
			const rows = this.db
				.query(
					`SELECT * FROM activity_events
					 WHERE pearl_id = $pearl_id AND kind = $kind
					 ORDER BY id DESC
					 LIMIT $limit`,
				)
				.all({ $pearl_id: pearlId, $kind: kind, $limit: limit }) as ActivityRecord[];
			return rows.reverse();
		}

		const rows = this.db
			.query(
				`SELECT * FROM activity_events
				 WHERE pearl_id = $pearl_id
				 ORDER BY id DESC
				 LIMIT $limit`,
			)
			.all({ $pearl_id: pearlId, $limit: limit }) as ActivityRecord[];
		return rows.reverse();
	}

	clearPearl(pearlId: string): void {
		this.db.query(`DELETE FROM activity_events WHERE pearl_id = $pearl_id`).run({
			$pearl_id: pearlId,
		});
	}

	close(): void {
		this.db.close();
	}
}
