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

export interface RunUsageInput {
	ticketId: string;
	pearlId: string;
	moleculeId?: string | null;
	role?: string | null;
	runtime?: string | null;
	model?: string | null;
	inputTokens?: number;
	outputTokens?: number;
	usedTokens?: number;
	contextSize?: number;
	costUsd?: number;
	costEstimated?: boolean;
	updatedAt?: number;
}

export interface RunUsageRecord {
	ticketId: string;
	pearlId: string;
	role: string | null;
	runtime: string | null;
	model: string | null;
	inputTokens: number;
	outputTokens: number;
	usedTokens: number;
	contextSize: number;
	costUsd: number;
	costEstimated: boolean;
	updatedAt: number;
}

export interface UsageSummary {
	runs: number;
	inputTokens: number;
	outputTokens: number;
	usedTokens: number;
	costUsd: number;
	costEstimated: boolean;
	byModel?: Record<string, { runs: number; usedTokens: number; costUsd: number }>;
	byRole?: Record<string, { runs: number; usedTokens: number; costUsd: number }>;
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
			CREATE TABLE IF NOT EXISTS run_usage (
				ticket_id TEXT PRIMARY KEY,
				pearl_id TEXT NOT NULL,
				molecule_id TEXT,
				role TEXT,
				runtime TEXT,
				model TEXT,
				input_tokens INTEGER NOT NULL DEFAULT 0,
				output_tokens INTEGER NOT NULL DEFAULT 0,
				used_tokens INTEGER NOT NULL DEFAULT 0,
				context_size INTEGER NOT NULL DEFAULT 0,
				cost_usd REAL NOT NULL DEFAULT 0,
				cost_estimated INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL
			)
		`);

		this.db.run(`CREATE INDEX IF NOT EXISTS idx_run_usage_pearl ON run_usage(pearl_id)`);
		this.db.run(`CREATE INDEX IF NOT EXISTS idx_run_usage_molecule ON run_usage(molecule_id)`);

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

	recordRunUsage(entry: RunUsageInput): void {
		const ts = entry.updatedAt ?? Date.now();
		this.db
			.query(
				`INSERT INTO run_usage (
					ticket_id, pearl_id, molecule_id, role, runtime, model,
					input_tokens, output_tokens, used_tokens, context_size,
					cost_usd, cost_estimated, updated_at
				) VALUES (
					$ticket_id, $pearl_id, $molecule_id, $role, $runtime, $model,
					$input_tokens, $output_tokens, $used_tokens, $context_size,
					$cost_usd, $cost_estimated, $updated_at
				)
				ON CONFLICT(ticket_id) DO UPDATE SET
					molecule_id = COALESCE(excluded.molecule_id, run_usage.molecule_id),
					role = COALESCE(excluded.role, run_usage.role),
					runtime = COALESCE(excluded.runtime, run_usage.runtime),
					model = COALESCE(excluded.model, run_usage.model),
					input_tokens = MAX(run_usage.input_tokens, excluded.input_tokens),
					output_tokens = MAX(run_usage.output_tokens, excluded.output_tokens),
					used_tokens = MAX(run_usage.used_tokens, excluded.used_tokens),
					context_size = MAX(run_usage.context_size, excluded.context_size),
					cost_usd = MAX(run_usage.cost_usd, excluded.cost_usd),
					cost_estimated = CASE WHEN excluded.cost_usd > run_usage.cost_usd THEN excluded.cost_estimated ELSE run_usage.cost_estimated END,
					updated_at = excluded.updated_at`,
			)
			.run({
				$ticket_id: entry.ticketId,
				$pearl_id: entry.pearlId,
				$molecule_id: entry.moleculeId ?? null,
				$role: entry.role ?? null,
				$runtime: entry.runtime ?? null,
				$model: entry.model ?? null,
				$input_tokens: Math.max(0, Math.round(entry.inputTokens ?? 0)),
				$output_tokens: Math.max(0, Math.round(entry.outputTokens ?? 0)),
				$used_tokens: Math.max(0, Math.round(entry.usedTokens ?? 0)),
				$context_size: Math.max(0, Math.round(entry.contextSize ?? 0)),
				$cost_usd: Math.max(0, entry.costUsd ?? 0),
				$cost_estimated: entry.costEstimated ? 1 : 0,
				$updated_at: ts,
			});
	}

	private summarizeRows(
		rows: Array<{
			role: string | null;
			model: string | null;
			input_tokens: number;
			output_tokens: number;
			used_tokens: number;
			cost_usd: number;
			cost_estimated: number;
		}>,
		includeBreakdowns = false,
	): UsageSummary {
		let inputTokens = 0;
		let outputTokens = 0;
		let usedTokens = 0;
		let costUsd = 0;
		let costEstimated = false;
		const byModel: Record<string, { runs: number; usedTokens: number; costUsd: number }> = {};
		const byRole: Record<string, { runs: number; usedTokens: number; costUsd: number }> = {};

		for (const r of rows) {
			const effUsed = r.used_tokens || r.input_tokens + r.output_tokens;
			inputTokens += r.input_tokens;
			outputTokens += r.output_tokens;
			usedTokens += effUsed;
			costUsd += r.cost_usd;
			if (r.cost_estimated) costEstimated = true;

			if (includeBreakdowns) {
				const mKey = r.model || "unknown";
				byModel[mKey] = byModel[mKey] || { runs: 0, usedTokens: 0, costUsd: 0 };
				byModel[mKey].runs += 1;
				byModel[mKey].usedTokens += effUsed;
				byModel[mKey].costUsd = Number((byModel[mKey].costUsd + r.cost_usd).toFixed(6));

				const rKey = r.role || "worker";
				byRole[rKey] = byRole[rKey] || { runs: 0, usedTokens: 0, costUsd: 0 };
				byRole[rKey].runs += 1;
				byRole[rKey].usedTokens += effUsed;
				byRole[rKey].costUsd = Number((byRole[rKey].costUsd + r.cost_usd).toFixed(6));
			}
		}

		return {
			runs: rows.length,
			inputTokens,
			outputTokens,
			usedTokens,
			costUsd: Number(costUsd.toFixed(6)),
			costEstimated,
			...(includeBreakdowns ? { byModel, byRole } : {}),
		};
	}

	getRunUsageForPearl(pearlId: string): RunUsageRecord[] {
		type Row = {
			ticket_id: string;
			pearl_id: string;
			role: string | null;
			runtime: string | null;
			model: string | null;
			input_tokens: number;
			output_tokens: number;
			used_tokens: number;
			context_size: number;
			cost_usd: number;
			cost_estimated: number;
			updated_at: number;
		};
		const rows = this.db
			.query(
				`SELECT ticket_id, pearl_id, role, runtime, model, input_tokens, output_tokens,
				        used_tokens, context_size, cost_usd, cost_estimated, updated_at
				 FROM run_usage
				 WHERE pearl_id = $pearl_id
				 ORDER BY updated_at ASC`,
			)
			.all({ $pearl_id: pearlId }) as Row[];
		return rows.map((r) => ({
			ticketId: r.ticket_id,
			pearlId: r.pearl_id,
			role: r.role,
			runtime: r.runtime,
			model: r.model,
			inputTokens: Number(r.input_tokens || 0),
			outputTokens: Number(r.output_tokens || 0),
			usedTokens: Number(r.used_tokens || 0),
			contextSize: Number(r.context_size || 0),
			costUsd: Number((r.cost_usd || 0).toFixed(6)),
			costEstimated: Boolean(r.cost_estimated),
			updatedAt: Number(r.updated_at || 0),
		}));
	}

	getUsageRollup(filter?: { pearlId?: string; moleculeId?: string }): UsageSummary {
		type Row = {
			role: string | null;
			model: string | null;
			input_tokens: number;
			output_tokens: number;
			used_tokens: number;
			cost_usd: number;
			cost_estimated: number;
		};
		let rows: Row[];
		if (filter?.pearlId) {
			rows = this.db
				.query(
					`SELECT role, model, input_tokens, output_tokens, used_tokens, cost_usd, cost_estimated
					 FROM run_usage WHERE pearl_id = $pearl_id`,
				)
				.all({ $pearl_id: filter.pearlId }) as Row[];
		} else if (filter?.moleculeId) {
			rows = this.db
				.query(
					`SELECT role, model, input_tokens, output_tokens, used_tokens, cost_usd, cost_estimated
					 FROM run_usage WHERE molecule_id = $molecule_id OR pearl_id = $molecule_id`,
				)
				.all({ $molecule_id: filter.moleculeId }) as Row[];
		} else {
			rows = this.db
				.query(
					`SELECT role, model, input_tokens, output_tokens, used_tokens, cost_usd, cost_estimated
					 FROM run_usage`,
				)
				.all() as Row[];
		}
		return this.summarizeRows(rows, true);
	}

	getUsageGrouped(): {
		workspace: UsageSummary;
		byPearl: Record<string, UsageSummary>;
		byMolecule: Record<string, UsageSummary>;
	} {
		type Row = {
			pearl_id: string;
			molecule_id: string | null;
			role: string | null;
			model: string | null;
			input_tokens: number;
			output_tokens: number;
			used_tokens: number;
			cost_usd: number;
			cost_estimated: number;
		};
		const rows = this.db
			.query(
				`SELECT pearl_id, molecule_id, role, model, input_tokens, output_tokens, used_tokens, cost_usd, cost_estimated
				 FROM run_usage`,
			)
			.all() as Row[];

		const pearlBuckets = new Map<string, Row[]>();
		const molBuckets = new Map<string, Row[]>();
		for (const r of rows) {
			const pList = pearlBuckets.get(r.pearl_id) || [];
			pList.push(r);
			pearlBuckets.set(r.pearl_id, pList);

			const mId = r.molecule_id || r.pearl_id;
			const mList = molBuckets.get(mId) || [];
			mList.push(r);
			molBuckets.set(mId, mList);
		}

		const byPearl: Record<string, UsageSummary> = {};
		for (const [k, list] of pearlBuckets) {
			byPearl[k] = this.summarizeRows(list, false);
		}
		const byMolecule: Record<string, UsageSummary> = {};
		for (const [k, list] of molBuckets) {
			byMolecule[k] = this.summarizeRows(list, false);
		}

		return {
			workspace: this.summarizeRows(rows, true),
			byPearl,
			byMolecule,
		};
	}

	close(): void {
		this.db.close();
	}
}
