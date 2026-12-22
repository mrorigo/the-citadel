import { EventEmitter } from "node:events";
import { logger } from "./logger";

interface PoolItem {
	start?: () => Promise<void> | void;
	stop?: () => void;
	isBusy?: () => boolean;
}

export class WorkerPool extends EventEmitter {
	private workers: PoolItem[] = [];
	private busyWorkers: Set<PoolItem> = new Set();
	private role: string;
	public size: number;
	private factory: (id: string) => PoolItem;
	private running = false;

	private isWorkerBusy(worker: PoolItem): boolean {
		return worker.isBusy ? worker.isBusy() : this.busyWorkers.has(worker);
	}

	constructor(role: string, factory: (id: string) => PoolItem, size = 1) {
		super();
		this.role = role;
		this.factory = factory;
		this.size = size;
		this.initialize();
	}

	private initialize() {
		// Clear existing if any
		this.workers = [];
		this.busyWorkers.clear();
		for (let i = 0; i < this.size; i++) {
			this.addWorker();
		}
	}

	/**
	 * Dynamic Resizing
	 */
	async resize(targetSize: number) {
		if (targetSize === this.size) return;

		logger.info(
			`[WorkerPool:${this.role}] Resizing pool from ${this.size} to ${targetSize}`,
		);

		if (targetSize > this.size) {
			// Scale Up
			const needed = targetSize - this.size;
			for (let i = 0; i < needed; i++) {
				this.addWorker();
			}
		} else {
			// Scale Down (Graceful — never stop actively executing workers)
			const removeCount = this.workers.length - targetSize;
			let removed = 0;

			const idleWorkers = this.workers.filter((w) => !this.isWorkerBusy(w));
			while (removed < removeCount && idleWorkers.length > 0) {
				const worker = idleWorkers.pop();
				if (worker) {
					this.removeWorker(worker);
					removed++;
				}
			}
		}

		this.size = this.workers.length;
	}

	private addWorker() {
		const id = `${this.role}-${this.workers.length + 1}-${Date.now().toString(36)}`;
		const worker = this.factory(id);
		this.workers.push(worker);

		// Only start newly added workers if the pool has been started
		if (this.running && worker && typeof worker.start === "function") {
			try {
				const res = worker.start();
				if (res instanceof Promise) {
					res.catch((err: unknown) =>
						logger.error(`[WorkerPool] Failed to start worker ${id}`, err),
					);
				}
			} catch (err) {
				logger.error(`[WorkerPool] Failed to start worker ${id}`, err);
			}
		}
	}

	private removeWorker(worker: PoolItem) {
		const index = this.workers.indexOf(worker);
		if (index > -1) {
			this.workers.splice(index, 1);
			// If worker has stop/dispose, call it
			if (worker && typeof worker.stop === "function") {
				worker.stop();
			}
		}
	}

	async acquire(): Promise<PoolItem> {
		// Simple FIFO / Wait strategy
		const worker = this.workers.find((w) => !this.busyWorkers.has(w));
		if (worker) {
			this.busyWorkers.add(worker);
			return worker;
		}

		// Wait for worker
		return new Promise((resolve) => {
			this.once("worker_released", () => {
				this.acquire().then(resolve);
			});
		});
	}

	release(worker: PoolItem) {
		this.busyWorkers.delete(worker);
		this.emit("worker_released");
	}

	// Add start method required by Conductor
	start() {
		this.running = true;
		for (const worker of this.workers) {
			if (worker && typeof worker.start === "function") {
				const res = worker.start();
				if (res instanceof Promise) {
					res.catch((err: unknown) =>
						logger.error(`[WorkerPool] Failed to start worker`, err),
					);
				}
			}
		}
	}

	stop() {
		this.running = false;
		for (const worker of this.workers) {
			if (worker && typeof worker.stop === "function") {
				worker.stop();
			}
		}
		this.workers = [];
		this.busyWorkers.clear();
		this.size = 0;
		this.emit("stopped");
	}

	get status() {
		const busy = this.workers.filter((w) => this.isWorkerBusy(w)).length;
		return {
			total: this.workers.length,
			busy,
			idle: this.workers.length - busy,
		};
	}
}

// Global Singleton Pool Store

export function getGlobalSingleton<T>(key: symbol, factory: () => T): T {
	const globalContext = globalThis as unknown as {
		__citadel_pool?: Record<symbol, unknown>;
	};
	if (!globalContext.__citadel_pool) {
		globalContext.__citadel_pool = {};
	}

	if (!globalContext.__citadel_pool[key]) {
		globalContext.__citadel_pool[key] = factory();
	}

	return globalContext.__citadel_pool[key] as T;
}
