import { getQueue, type Ticket, type WorkQueue } from "./queue";

export type TicketHandler = (ticket: Ticket) => Promise<unknown>;
export type TicketSettledCallback = (ticket: Ticket, outcome: "completed" | "failed") => void;

export class Hook {
	private agentId: string;
	private queue: WorkQueue;
	private handler: TicketHandler;
	private onSettled?: TicketSettledCallback;
	private pollingInterval: number = 1000;
	private isRunning: boolean = false;
	private loopGeneration: number = 0;
	private activeTicketId: string | null = null;
	private heartbeatTimer: Timer | null = null;

	private role: string;
	private maxRetries: number;

	constructor(
		agentId: string,
		role: string,
		handler: TicketHandler,
		queue?: WorkQueue,
		maxRetries: number = 10,
		onSettled?: TicketSettledCallback,
	) {
		this.agentId = agentId;
		this.role = role;
		this.handler = handler;
		this.queue = queue || getQueue();
		this.maxRetries = maxRetries;
		this.onSettled = onSettled;
	}

	isBusy(): boolean {
		return this.activeTicketId !== null;
	}

	start() {
		if (this.isRunning) return;
		this.isRunning = true;
		const gen = ++this.loopGeneration;
		void this.loop(gen);
	}

	stop() {
		if (!this.isRunning) return;
		this.isRunning = false;
		this.loopGeneration++;
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	private async loop(gen: number) {
		while (this.isRunning && this.loopGeneration === gen) {
			let processed = false;
			try {
				processed = await this.cycle();
			} catch (error) {
				if (this.isRunning) {
					console.error(`Hook ${this.agentId} error in loop:`, error);
				} else {
					// Ignore errors during shutdown (e.g. DB closed)
				}
			}

			if (this.isRunning && this.loopGeneration === gen) {
				// Adaptive polling: if we found work, check again sooner.
				// If no work, wait the full polling interval.
				const delay = processed ? 0 : this.pollingInterval;
				await new Promise((resolve) => setTimeout(resolve, delay));
			}
		}
	}

	private async cycle(): Promise<boolean> {
		// 1. Claim ticket
		const ticket = this.queue.claim(this.agentId, this.role);
		if (!ticket) return false; // No work

		// 2. Start heartbeat
		this.activeTicketId = ticket.id;
		this.startHeartbeat(ticket.id);

		let outcome: "completed" | "failed" = "completed";
		let handlerSucceeded = false;
		let output: unknown;
		try {
			// 3. Execute handler
			output = await this.handler(ticket);
			handlerSucceeded = true;
		} catch (error) {
			outcome = "failed";
			console.error(`Hook ${this.agentId} task failed:`, error);
			// 5. Mark failed with maxRetries limit (fenced by agentId so we never fail another worker's ticket)
			this.queue.fail(ticket.id, false, this.maxRetries, this.agentId);
		}

		if (handlerSucceeded) {
			try {
				// 4. Mark complete (fenced by agentId)
				this.queue.complete(ticket.id, output, this.agentId);
			} catch (completeErr) {
				// Lease may have been lost or already settled; do NOT call fail() on another worker's ticket
				outcome = "failed";
				console.error(`Hook ${this.agentId} failed to complete ticket ${ticket.id}:`, completeErr);
			}
		}

		this.activeTicketId = null;
		this.stopHeartbeat();
		try {
			this.onSettled?.(ticket, outcome);
		} catch (cbErr) {
			console.error(`Hook ${this.agentId} onSettled callback failed:`, cbErr);
		}

		return true;
	}

	private startHeartbeat(ticketId: string) {
		// Heartbeat every 10s (assuming 300s timeout)
		this.heartbeatTimer = setInterval(() => {
			try {
				this.queue.heartbeat(ticketId, undefined, this.agentId);
			} catch (e) {
				console.error(`Hook ${this.agentId} heartbeat failed:`, e);
			}
		}, 10000);
	}

	private stopHeartbeat() {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}
}
