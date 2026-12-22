import type { Pearl } from "../../src/core/pearls";

export class MockPearlsClient {
	public store = new Map<string, Pearl>();
	public comments: Array<{ id: string; text: string; author: string; created_at: string }> = [];

	constructor(seed: Pearl[] = []) {
		for (const pearl of seed) {
			this.store.set(pearl.id, pearl);
		}
	}

	async doctor() {
		return true;
	}

	async getAll() {
		return Array.from(this.store.values());
	}

	async list(status?: string) {
		return Array.from(this.store.values()).filter((p) => !status || p.status === status);
	}

	async ready() {
		return this.list("open");
	}

	async get(id: string) {
		const p = this.store.get(id);
		if (!p) throw new Error(`Pearl ${id} not found`);
		return p;
	}

	async create(
		title: string,
		opts: {
			description?: string;
			priority?: number;
			labels?: string[];
			context?: Record<string, unknown>;
		} = {},
	) {
		const now = new Date().toISOString();
		const id = `prl-new-${this.store.size + 1}`;
		const pearl: Pearl = {
			id,
			title,
			description: opts.description,
			status: "open",
			priority: (opts.priority ?? 2) as 0 | 1 | 2 | 3 | 4,
			labels: opts.labels || [],
			context: opts.context,
			created_at: now,
			updated_at: now,
		};
		this.store.set(id, pearl);
		return pearl;
	}

	async update(id: string, changes: Partial<Pearl> & { remove_labels?: string[] }) {
		const existing = await this.get(id);
		let labels = changes.labels
			? [...(existing.labels || []), ...changes.labels]
			: [...(existing.labels || [])];
		if (changes.remove_labels) {
			labels = labels.filter((l) => !changes.remove_labels?.includes(l));
		}
		const updated: Pearl = {
			...existing,
			...changes,
			labels,
			updated_at: new Date().toISOString(),
		};
		this.store.set(id, updated);
		return updated;
	}

	async addComment(id: string, text: string, author = "human") {
		this.comments.push({ id, text, author, created_at: new Date().toISOString() });
		return "ok";
	}

	async listComments(id: string) {
		return this.comments
			.filter((c) => c.id === id)
			.map((c) => ({ author: c.author, content: c.text, created_at: c.created_at }));
	}
}
