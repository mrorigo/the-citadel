import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { logger } from "./logger";
import { getGlobalSingleton, setGlobalSingleton } from "./registry";

// --- Schema ---

export const TicketStatusSchema = z.enum([
	"queued",
	"processing",
	"completed",
	"failed",
]);
export type TicketStatus = z.infer<typeof TicketStatusSchema>;

export const TicketSchema = z.object({
	id: z.string(),
	pearl_id: z.string(),
	status: TicketStatusSchema,
	priority: z.number().min(0).max(3),
	target_role: z.string(),
	assignee_id: z.string().nullable(),
	created_at: z.number(),
	started_at: z.number().nullable(),
	completed_at: z.number().nullable(),
	heartbeat_at: z.number().nullable(),
	lease_expires_at: z.number().nullable().optional(),
	wake_at: z.number().nullable().optional(),
	blocked_reason: z.string().nullable().optional(),
	retry_count: z.number(),
	next_attempt_at: z.number().nullable(),
	output: z.unknown().optional(),
});

export type Ticket = z.infer<typeof TicketSchema>;

const DEFAULT_LEASE_MS = 300_000;

// --- Queue Implementation ---

export class WorkQueue {
	private db: Database;

	constructor(dbPath?: string) {
		const finalPath =
			dbPath || resolve(process.cwd(), ".citadel", "queue.sqlite");

		// Ensure directory exists
		mkdirSync(dirname(finalPath), { recursive: true });

		this.db = new Database(finalPath);
		this.init();
	}

	private init() {
		this.db.run("PRAGMA journal_mode = WAL");
		this.db.run("PRAGMA busy_timeout = 5000");

		this.db.run(`
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        pearl_id TEXT NOT NULL,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL,
        target_role TEXT NOT NULL,
        assignee_id TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        completed_at INTEGER,
        heartbeat_at INTEGER,
        retry_count INTEGER DEFAULT 0,
        next_attempt_at INTEGER
      )
    `);

		// Indexes for speed
		this.db.run(
			`CREATE INDEX IF NOT EXISTS idx_status_priority ON tickets(status, priority ASC, created_at ASC)`,
		);
		this.db.run(`CREATE INDEX IF NOT EXISTS idx_pearl_id ON tickets(pearl_id)`);

		// Migration: Add output column if not exists
		try {
			this.db.run(`ALTER TABLE tickets ADD COLUMN output TEXT`);
		} catch {
			/* ignore */
		}

		try {
			this.db.run(`ALTER TABLE tickets ADD COLUMN next_attempt_at INTEGER`);
		} catch {
			/* ignore */
		}

		for (const colDef of [
			"lease_expires_at INTEGER",
			"wake_at INTEGER",
			"blocked_reason TEXT",
		]) {
			try {
				this.db.run(`ALTER TABLE tickets ADD COLUMN ${colDef}`);
			} catch {
				/* ignore */
			}
		}

		this.db.run(`
			CREATE TABLE IF NOT EXISTS runtime_sessions (
				pearl_id TEXT PRIMARY KEY,
				runtime TEXT NOT NULL,
				session_id TEXT NOT NULL,
				updated_at INTEGER NOT NULL
			)
		`);
	}

	enqueue(
		pearlId: string,
		priority?: number,
		targetRole?: string,
		options?: { wakeAt?: number; blockedReason?: string },
	): void {
		const id = crypto.randomUUID();
		const now = Date.now();

		// Default to worker/priority 1 if missing
		const finalPriority = priority ?? 1;
		const finalRole = targetRole ?? "worker";

		const tx = this.db.transaction(() => {
			const existing = this.db
				.query(
					`SELECT id FROM tickets WHERE pearl_id = ? AND target_role = ? AND status IN ('queued', 'processing') LIMIT 1`,
				)
				.get(pearlId, finalRole) as { id: string } | null;
			if (existing) {
				logger.debug(
					`[Queue] Skipping duplicate enqueue for ${pearlId} (role: ${finalRole}, active ticket: ${existing.id})`,
				);
				return;
			}
			this.db.run(
				`
      INSERT INTO tickets (id, pearl_id, status, priority, target_role, created_at, retry_count, wake_at, blocked_reason)
      VALUES (?, ?, 'queued', ?, ?, ?, 0, ?, ?)
    `,
				[
					id,
					pearlId,
					finalPriority,
					finalRole,
					now,
					options?.wakeAt ?? null,
					options?.blockedReason ?? null,
				],
			);
		});
		tx();
	}

	/**
	 * Claim a ticket for processing (The Hook)
	 */
	claim(assigneeId: string, role: string, leaseMs: number = DEFAULT_LEASE_MS): Ticket | null {
		// Atomic update to claim the highest priority, oldest ticket
		// Bun SQLite is synchronous, so we can do this in a transaction

		const transaction = this.db.transaction(() => {
			// Find candidate
			const now = Date.now();
			const candidate = this.db
				.query(`
            SELECT * FROM tickets 
            WHERE status = 'queued' AND target_role = ? 
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
            AND (wake_at IS NULL OR wake_at <= ?)
            ORDER BY priority ASC, created_at ASC 
            LIMIT 1
        `)
				.get(role, now, now) as Ticket | null;

			if (!candidate) return null;

			logger.info(`[Queue] Claiming ticket ${candidate.id} for ${assigneeId} (role: ${role})`);

			this.db.run(
				`
            UPDATE tickets 
            SET status = 'processing', assignee_id = ?, started_at = ?, heartbeat_at = ?, lease_expires_at = ?, blocked_reason = NULL
            WHERE id = ?
        `,
				[assigneeId, now, now, now + leaseMs, candidate.id],
			);

			// Return fresh record
			return this.db
				.query(`SELECT * FROM tickets WHERE id = ?`)
				.get(candidate.id) as Ticket;
		});

		return transaction();
	}

	/**
	 * Signal that the worker is still alive
	 */
	heartbeat(
		ticketId: string,
		leaseMs: number = DEFAULT_LEASE_MS,
		assigneeId?: string,
	): void {
		const now = Date.now();
		if (assigneeId) {
			this.db.run(
				`
        UPDATE tickets 
        SET heartbeat_at = ?, lease_expires_at = ?
        WHERE id = ? AND status = 'processing' AND assignee_id = ?
    `,
				[now, now + leaseMs, ticketId, assigneeId],
			);
			return;
		}
		this.db.run(
			`
        UPDATE tickets 
        SET heartbeat_at = ?, lease_expires_at = ?
        WHERE id = ? AND status = 'processing'
    `,
			[now, now + leaseMs, ticketId],
		);
	}

	private resetTicketToQueued(
		pearlId: string,
		options?: { targetRole?: string; reason?: string },
	): Ticket | null {
		const tx = this.db.transaction(() => {
			const latest = this.db
				.query(
					`SELECT * FROM tickets WHERE pearl_id = ? AND status IN ('queued', 'processing', 'failed') ORDER BY created_at DESC LIMIT 1`,
				)
				.get(pearlId) as Ticket | null;
			if (!latest) return null;

			const role = options?.targetRole ?? latest.target_role;
			this.db.run(
				`
        UPDATE tickets
        SET target_role = ?, status = 'queued', assignee_id = NULL, started_at = NULL,
            heartbeat_at = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
            wake_at = NULL, blocked_reason = ?
        WHERE id = ?
      `,
				[role, options?.reason ?? null, latest.id],
			);
			return this.db.query(`SELECT * FROM tickets WHERE id = ?`).get(latest.id) as Ticket;
		});
		return tx();
	}

	/**
	 * Reassign a pearl's active/latest ticket to a different role and make it immediately claimable.
	 */
	reassign(pearlId: string, targetRole: string, reason?: string): Ticket | null {
		return this.resetTicketToQueued(pearlId, { targetRole, reason });
	}

	/**
	 * Clear any backoff/wake timer on a pearl's queued or failed ticket so it can be claimed immediately.
	 */
	wakeNow(pearlId: string): Ticket | null {
		const tx = this.db.transaction(() => {
			const latest = this.db
				.query(
					`SELECT * FROM tickets WHERE pearl_id = ? AND status IN ('queued', 'failed') ORDER BY created_at DESC LIMIT 1`,
				)
				.get(pearlId) as Ticket | null;
			if (!latest) return null;

			this.db.run(
				`
        UPDATE tickets
        SET status = 'queued', assignee_id = NULL, started_at = NULL,
            heartbeat_at = NULL, lease_expires_at = NULL,
            next_attempt_at = NULL, wake_at = NULL, blocked_reason = NULL
        WHERE id = ?
      `,
				[latest.id],
			);
			return this.db.query(`SELECT * FROM tickets WHERE id = ?`).get(latest.id) as Ticket;
		});
		return tx();
	}

	/**
	 * Requeue a pearl's active or failed ticket back to queued state.
	 */
	requeue(pearlId: string, reason?: string): Ticket | null {
		return this.resetTicketToQueued(pearlId, { reason });
	}

	/**
	 * Requeue processing tickets whose lease has expired.
	 */
	expireStaleLeases(now: number = Date.now()): Ticket[] {
		const tx = this.db.transaction(() => {
			const stale = this.db
				.query(
					`SELECT * FROM tickets WHERE status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
				)
				.all(now) as Ticket[];

			for (const ticket of stale) {
				logger.warn(
					`[Queue] Lease expired for ticket ${ticket.id} (pearl ${ticket.pearl_id}, assignee ${ticket.assignee_id}); requeuing.`,
				);
				this.db.run(
					`
          UPDATE tickets
          SET status = 'queued', assignee_id = NULL, started_at = NULL,
              heartbeat_at = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
              blocked_reason = 'lease_expired'
          WHERE id = ?
        `,
					[ticket.id],
				);
			}
			return stale;
		});
		return tx();
	}

	/**
	 * Cancel any active (queued/processing) tickets for a pearl (e.g., on human escalation).
	 */
	cancelActiveTickets(pearlId: string, reason?: string): number {
		const now = Date.now();
		const res = this.db.run(
			`
        UPDATE tickets
        SET status = 'failed', assignee_id = NULL, lease_expires_at = NULL,
            completed_at = ?, blocked_reason = ?
        WHERE pearl_id = ? AND status IN ('queued', 'processing')
      `,
			[now, reason ?? null, pearlId],
		) as { changes: number };
		return res.changes;
	}

	/**
	 * Mark ticket as complete with optional output
	 */
	complete(ticketId: string, output?: unknown, assigneeId?: string): void {
		logger.info(`[Queue] Completing ticket ${ticketId}`);

		const now = Date.now();
		let result: { changes: number };

		if (output !== undefined && output !== null) {
			const outputJson = JSON.stringify(output);
			result = assigneeId
				? (this.db.run(
						`
            UPDATE tickets 
            SET status = 'completed', completed_at = ?, lease_expires_at = NULL, output = ? 
            WHERE id = ? AND status = 'processing' AND assignee_id = ?
        `,
						[now, outputJson, ticketId, assigneeId],
					) as { changes: number })
				: (this.db.run(
						`
            UPDATE tickets 
            SET status = 'completed', completed_at = ?, lease_expires_at = NULL, output = ? 
            WHERE id = ? AND status = 'processing'
        `,
						[now, outputJson, ticketId],
					) as { changes: number });
		} else {
			// Preserve existing output
			result = assigneeId
				? (this.db.run(
						`
            UPDATE tickets 
            SET status = 'completed', completed_at = ?, lease_expires_at = NULL
            WHERE id = ? AND status = 'processing' AND assignee_id = ?
        `,
						[now, ticketId, assigneeId],
					) as { changes: number })
				: (this.db.run(
						`
            UPDATE tickets 
            SET status = 'completed', completed_at = ?, lease_expires_at = NULL
            WHERE id = ? AND status = 'processing'
        `,
						[now, ticketId],
					) as { changes: number });
		}

		if (result.changes === 0) {
			// Check if it was already completed (idempotency)
			const current = this.db
				.query(`SELECT status FROM tickets WHERE id = ?`)
				.get(ticketId) as { status: string } | null;
			
			if (current && current.status === "completed") {
				logger.debug(`[Queue] Ticket ${ticketId} already completed (idempotent).`);
				return;
			}

			const status = current?.status || "unknown";
			logger.warn(`[Queue] Failed to complete ticket ${ticketId}: Expected 'processing', found '${status}'.`);
			
			throw new Error(
				`Failed to complete ticket ${ticketId}: Ticket is not in 'processing' state (current: ${status}).`,
			);
		}
	}

	/**
	 * Get output of a completed ticket by Pearl ID
	 */
	getOutput(pearlId: string): unknown {
		const result = this.db
			.query(`
            SELECT output FROM tickets 
            WHERE pearl_id = ? AND status = 'completed'
            ORDER BY completed_at DESC
            LIMIT 1
        `)
			.get(pearlId) as { output: string | null } | null;

		if (result?.output) {
			return JSON.parse(result.output);
		}
		return null;
	}

	/**
	 * Release a failed ticket back to queue (or fail permanently)
	 */
	fail(
		ticketId: string,
		permanent: boolean = false,
		maxRetries: number = 10,
		assigneeId?: string,
	): void {
		const now = Date.now();
		if (permanent) {
			if (assigneeId) {
				this.db.run(
					`
            UPDATE tickets 
            SET status = 'failed', assignee_id = NULL, lease_expires_at = NULL, completed_at = ?
            WHERE id = ? AND status = 'processing' AND assignee_id = ?
        `,
					[now, ticketId, assigneeId],
				);
			} else {
				this.db.run(
					`
            UPDATE tickets 
            SET status = 'failed', assignee_id = NULL, lease_expires_at = NULL, completed_at = ?
            WHERE id = ? AND status = 'processing'
        `,
					[now, ticketId],
				);
			}
		} else {
			// Re-queue with incremented retry count AND next_attempt_at
			const current = this.db
				.query(`SELECT retry_count FROM tickets WHERE id = ?`)
				.get(ticketId) as { retry_count: number } | null;
			const nextRetry = (current?.retry_count || 0) + 1;

			if (nextRetry > maxRetries) {
				logger.warn(
					`[Queue] Ticket ${ticketId} exceeded max retries (${maxRetries}). Failing permanently.`,
				);
				if (assigneeId) {
					this.db.run(
						`
                    UPDATE tickets 
                    SET status = 'failed', assignee_id = NULL, lease_expires_at = NULL, completed_at = ?
                    WHERE id = ? AND status = 'processing' AND assignee_id = ?
                `,
						[now, ticketId, assigneeId],
					);
				} else {
					this.db.run(
						`
                    UPDATE tickets 
                    SET status = 'failed', assignee_id = NULL, lease_expires_at = NULL, completed_at = ?
                    WHERE id = ? AND status = 'processing'
                `,
						[now, ticketId],
					);
				}
				return;
			}

			// Exponential delay
			const nextAttempt = now + Math.min(1000 * 2 ** nextRetry, 300000);

			logger.info(`[Queue] Failing ticket ${ticketId} (retry ${nextRetry}/${maxRetries}, next attempt at ${new Date(nextAttempt).toISOString()})`);

			if (assigneeId) {
				this.db.run(
					`
            UPDATE tickets 
            SET status = 'queued', assignee_id = NULL, started_at = NULL, heartbeat_at = NULL, 
                lease_expires_at = NULL, retry_count = ?, next_attempt_at = ?
            WHERE id = ? AND status = 'processing' AND assignee_id = ?
        `,
					[nextRetry, nextAttempt, ticketId, assigneeId],
				);
			} else {
				this.db.run(
					`
            UPDATE tickets 
            SET status = 'queued', assignee_id = NULL, started_at = NULL, heartbeat_at = NULL, 
                lease_expires_at = NULL, retry_count = ?, next_attempt_at = ?
            WHERE id = ? AND status = 'processing'
        `,
					[nextRetry, nextAttempt, ticketId],
				);
			}
		}
	}

	/**
	 * Find stalled tickets and release them atomically
	 */
	releaseStalled(timeoutMs: number): number {
		const tx = this.db.transaction(() => {
			const now = Date.now();
			const cutoff = now - timeoutMs;
			const stalled = this.db
				.query(`
        SELECT id, retry_count FROM tickets 
        WHERE status = 'processing' AND heartbeat_at IS NOT NULL AND heartbeat_at < ?
    `)
				.all(cutoff) as Array<{ id: string; retry_count: number }>;

			if (stalled.length === 0) return 0;

			const releaseStmt = this.db.prepare(`
        UPDATE tickets 
        SET status = 'queued', assignee_id = NULL, started_at = NULL, heartbeat_at = NULL, 
            lease_expires_at = NULL, retry_count = retry_count + 1, next_attempt_at = ?
        WHERE id = ? AND status = 'processing'
    `);

			let released = 0;
			for (const ticket of stalled) {
				const nextRetry = (ticket.retry_count || 0) + 1;
				const nextAttempt = now + Math.min(1000 * 2 ** nextRetry, 300000);
				const res = releaseStmt.run(nextAttempt, ticket.id) as { changes: number };
				released += res.changes;
			}
			return released;
		});

		return tx();
	}

	/**
	 * Check if a pearl has an active ticket (queued or processing)
	 */
	getActiveTicket(pearlId: string): Ticket | null {
		return this.db
			.query(`
            SELECT * FROM tickets 
            WHERE pearl_id = ? AND status IN ('queued', 'processing')
            ORDER BY created_at DESC
            LIMIT 1
        `)
			.get(pearlId) as Ticket | null;
	}

	/**
	 * Get the latest ticket for a pearl (regardless of status)
	 */
	getLatestTicket(pearlId: string): Ticket | null {
		return this.db
			.query(`
            SELECT * FROM tickets 
            WHERE pearl_id = ?
            ORDER BY created_at DESC
            LIMIT 1
        `)
			.get(pearlId) as Ticket | null;
	}

	/**
	 * Reset tickets for a specific pearl
	 */
	resetPearl(pearlId: string): void {
		this.db.run("DELETE FROM tickets WHERE pearl_id = ?", [pearlId]);
	}

	/**
	 * Get tickets currently being processed
	 */
	listActive(timeoutMs?: number): Ticket[] {
		if (timeoutMs) {
			const cutoff = Date.now() - timeoutMs;
			return this.db
				.query("SELECT * FROM tickets WHERE status = 'processing' AND heartbeat_at > ?")
				.all(cutoff) as Ticket[];
		}
		return this.db
			.query("SELECT * FROM tickets WHERE status = 'processing'")
			.all() as Ticket[];
	}

	/**
	 * Get tickets by status
	 */
	getTicketsByStatus(status: TicketStatus): Ticket[] {
		return this.db
			.query("SELECT * FROM tickets WHERE status = ?")
			.all(status) as Ticket[];
	}

	/**
	 * Get all tickets, optionally filtered by status
	 */
	getAllTickets(status?: TicketStatus): Ticket[] {
		if (status) {
			return this.db
				.query("SELECT * FROM tickets WHERE status = ? ORDER BY created_at DESC")
				.all(status) as Ticket[];
		}
		return this.db
			.query("SELECT * FROM tickets ORDER BY created_at DESC")
			.all() as Ticket[];
	}

	/**
	 * Get count of pending (queued) tickets for a specific role
	 */
	getPendingCount(role: string): number {
		const result = this.db
			.query(`
            SELECT COUNT(*) as count 
            FROM tickets 
            WHERE status = 'queued' AND target_role = ?
        `)
			.get(role) as { count: number };
		return result.count;
	}
	/**
	 * Persist external runtime session ID (e.g., ACP sessionId) for resume
	 */
	saveSession(pearlId: string, runtime: string, sessionId: string): void {
		this.db.run(
			`
			INSERT OR REPLACE INTO runtime_sessions (pearl_id, runtime, session_id, updated_at)
			VALUES (?, ?, ?, ?)
		`,
			[pearlId, runtime, sessionId, Date.now()],
		);
	}

	/**
	 * Retrieve saved runtime session ID for a pearl
	 */
	getSession(pearlId: string): { pearl_id: string; runtime: string; session_id: string; updated_at: number } | null {
		return this.db
			.query(`SELECT * FROM runtime_sessions WHERE pearl_id = ?`)
			.get(pearlId) as { pearl_id: string; runtime: string; session_id: string; updated_at: number } | null;
	}

	/**
	 * Clear saved runtime session ID so the next run starts a fresh session
	 */
	clearSession(pearlId: string): boolean {
		const res = this.db.run(`DELETE FROM runtime_sessions WHERE pearl_id = ?`, [pearlId]) as {
			changes: number;
		};
		return res.changes > 0;
	}

	/**
	 * Close the database connection
	 */
	close(): void {
		this.db.close();
	}
}

// Singleton accessor (defaulting to .citadel/queue.sqlite)
const QUEUE_KEY = "work_queue";
export function getQueue(): WorkQueue {
	return getGlobalSingleton(QUEUE_KEY, () => new WorkQueue());
}

export function setQueueInstance(queue: WorkQueue) {
	setGlobalSingleton(QUEUE_KEY, queue);
}
