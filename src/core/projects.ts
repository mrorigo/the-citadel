import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface ProjectRecord {
	id: string;
	name: string;
	path: string;
	addedAt: string;
}

interface RegistryFile {
	lastActiveProjectId: string | null;
	projects: ProjectRecord[];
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

	private readState(): RegistryFile {
		if (!existsSync(this.registryPath)) {
			return { lastActiveProjectId: null, projects: [] };
		}
		try {
			const raw = readFileSync(this.registryPath, "utf-8");
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				return { lastActiveProjectId: null, projects: parsed as ProjectRecord[] };
			}
			if (parsed && typeof parsed === "object" && Array.isArray(parsed.projects)) {
				return {
					lastActiveProjectId:
						typeof parsed.lastActiveProjectId === "string"
							? parsed.lastActiveProjectId
							: null,
					projects: parsed.projects as ProjectRecord[],
				};
			}
			return { lastActiveProjectId: null, projects: [] };
		} catch {
			return { lastActiveProjectId: null, projects: [] };
		}
	}

	private writeState(state: RegistryFile): void {
		mkdirSync(dirname(this.registryPath), { recursive: true });
		writeFileSync(this.registryPath, JSON.stringify(state, null, 2), "utf-8");
	}

	public list(): ProjectRecord[] {
		return this.readState().projects;
	}

	public get(id: string): ProjectRecord | undefined {
		return this.readState().projects.find((p) => p.id === id);
	}

	public getLastActiveId(): string | null {
		return this.readState().lastActiveProjectId;
	}

	public setLastActiveId(id: string | null): void {
		const state = this.readState();
		state.lastActiveProjectId = id;
		this.writeState(state);
	}

	public register(projectPath: string, name?: string): ProjectRecord {
		const absPath = resolve(projectPath);
		if (!existsSync(absPath)) {
			throw new Error(`Project path does not exist: ${absPath}`);
		}

		const state = this.readState();
		const existing = state.projects.find((p) => resolve(p.path) === absPath);
		if (existing) {
			if (name && name.trim() && existing.name !== name.trim()) {
				existing.name = name.trim();
				this.writeState(state);
			}
			return existing;
		}

		const finalName = name?.trim() || basename(absPath);
		let id = slugifyId(finalName);
		let counter = 2;
		while (state.projects.some((p) => p.id === id)) {
			id = `${slugifyId(finalName)}-${counter++}`;
		}

		const record: ProjectRecord = {
			id,
			name: finalName,
			path: absPath,
			addedAt: new Date().toISOString(),
		};
		state.projects.push(record);
		this.writeState(state);
		return record;
	}

	public remove(id: string): boolean {
		const state = this.readState();
		const filtered = state.projects.filter((p) => p.id !== id);
		if (filtered.length === state.projects.length) return false;
		state.projects = filtered;
		if (state.lastActiveProjectId === id) {
			state.lastActiveProjectId = null;
		}
		this.writeState(state);
		return true;
	}
}
