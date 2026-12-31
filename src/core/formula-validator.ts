import type { Formula } from "./formula";

export interface FormulaValidationIssue {
	severity: "error" | "warning";
	stepId?: string;
	message: string;
}

export interface FormulaValidationResult {
	formula: string;
	valid: boolean;
	issues: FormulaValidationIssue[];
}

export function validateFormula(
	formula: Formula,
	configuredRoles?: Set<string>,
): FormulaValidationResult {
	const issues: FormulaValidationIssue[] = [];
	const stepIds = new Set<string>();

	// 1. Check duplicate step IDs
	for (const step of formula.steps) {
		if (stepIds.has(step.id)) {
			issues.push({
				severity: "error",
				stepId: step.id,
				message: `Duplicate step id '${step.id}'`,
			});
		}
		stepIds.add(step.id);
	}

	// 2. Check missing `needs` targets, `on_failure` targets, and unknown roles
	if (configuredRoles && formula.triage?.agent && !configuredRoles.has(formula.triage.agent)) {
		issues.push({
			severity: "warning",
			message: `Formula '${formula.formula}' targets unconfigured triage role '${formula.triage.agent}'`,
		});
	}
	for (const step of formula.steps) {
		for (const dep of step.needs || []) {
			if (!stepIds.has(dep)) {
				issues.push({
					severity: "error",
					stepId: step.id,
					message: `Step '${step.id}' depends on unknown step '${dep}'`,
				});
			}
		}
		if (step.on_failure && !stepIds.has(step.on_failure)) {
			issues.push({
				severity: "error",
				stepId: step.id,
				message: `Step '${step.id}' has unknown on_failure target '${step.on_failure}'`,
			});
		}
		if (configuredRoles) {
			if (step.agent && !configuredRoles.has(step.agent)) {
				issues.push({
					severity: "warning",
					stepId: step.id,
					message: `Step '${step.id}' targets unconfigured agent role '${step.agent}'`,
				});
			}
			if (step.verifier && !configuredRoles.has(step.verifier)) {
				issues.push({
					severity: "warning",
					stepId: step.id,
					message: `Step '${step.id}' targets unconfigured verifier role '${step.verifier}'`,
				});
			}
			if (typeof step.triage === "string" && !configuredRoles.has(step.triage)) {
				issues.push({
					severity: "warning",
					stepId: step.id,
					message: `Step '${step.id}' targets unconfigured triage role '${step.triage}'`,
				});
			}
		}
	}

	// 3. Cycle detection (DFS 3-color)
	const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
	const stepMap = new Map(formula.steps.map((s) => [s.id, s]));

	const dfs = (id: string, trail: string[]) => {
		state.set(id, 1);
		const step = stepMap.get(id);
		for (const dep of step?.needs || []) {
			if (!stepMap.has(dep)) continue;
			const depState = state.get(dep) ?? 0;
			if (depState === 1) {
				issues.push({
					severity: "error",
					stepId: id,
					message: `Dependency cycle detected: ${[...trail, dep].join(" -> ")}`,
				});
			} else if (depState === 0) {
				dfs(dep, [...trail, dep]);
			}
		}
		state.set(id, 2);
	};

	for (const step of formula.steps) {
		if ((state.get(step.id) ?? 0) === 0) {
			dfs(step.id, [step.id]);
		}
	}

	return {
		formula: formula.formula,
		valid: issues.every((i) => i.severity !== "error"),
		issues,
	};
}
