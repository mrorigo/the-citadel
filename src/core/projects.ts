import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface ProjectRecord {
	id: string;
	name: string;
	path: string;
	addedAt: string;
}

function slugifyId(input: string): string {
	return (
		input
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "project"
	);
}

export class ProjectRegistry {
	private registryPath: string;

	constructor(registryPath?: string) {
		this.registryPath = registryPath || join(homedir(), ".sisyphus", "projects.json");
	}

	private readAll(): ProjectRecord[] {
		if (!existsSync(this.registryPath)) return [];
		try {
			const raw = readFileSync(this.registryPath, "utf-8");
			const parsed = JSON.parse(raw);
			return Array.isArray(parsed) ? (parsed as ProjectRecord[]) : [];
		} catch {
			return [];
		}
	}

	private writeAll(projects: ProjectRecord[]): void {
		mkdirSync(dirname(this.registryPath), { recursive: true });
		writeFileSync(this.registryPath, JSON.stringify(projects, null, 2), "utf-8");
	}

	public list(): ProjectRecord[] {
		return this.readAll();
	}

	public get(id: string): ProjectRecord | undefined {
		return this.readAll().find((p) => p.id === id);
	}

	public register(projectPath: string, name?: string): ProjectRecord {
		const absPath = resolve(projectPath);
		if (!existsSync(absPath)) {
			throw new Error(`Project path does not exist: ${absPath}`);
		}

		const projects = this.readAll();
		const existing = projects.find((p) => resolve(p.path) === absPath);
		if (existing) {
			if (name && name.trim() && existing.name !== name.trim()) {
				existing.name = name.trim();
				this.writeAll(projects);
			}
			return existing;
		}

		const finalName = name?.trim() || basename(absPath);
		let id = slugifyId(finalName);
		let counter = 2;
		while (projects.some((p) => p.id === id)) {
			id = `${slugifyId(finalName)}-${counter++}`;
		}

		const record: ProjectRecord = {
			id,
			name: finalName,
			path: absPath,
			addedAt: new Date().toISOString(),
		};
		projects.push(record);
		this.writeAll(projects);
		return record;
	}

	public remove(id: string): boolean {
		const projects = this.readAll();
		const filtered = projects.filter((p) => p.id !== id);
		if (filtered.length === projects.length) return false;
		this.writeAll(filtered);
		return true;
	}
}
