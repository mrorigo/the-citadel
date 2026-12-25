import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityStore } from "../../src/core/activity-store";
import { evaluateBudgetFence } from "../../src/core/autonomy";
import { estimateUsageCostUsd } from "../../src/core/cost-estimator";

describe("Cost Estimator, Durable Usage Rollups & Budget Fences", () => {
	let tempRoot: string;
	let store: ActivityStore;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "citadel-cost-test-"));
		store = new ActivityStore(join(tempRoot, "activity.sqlite"));
	});

	afterEach(() => {
		store.close();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	test("estimateUsageCostUsd respects reported cost, model pricing, and local zero-cost", () => {
		expect(estimateUsageCostUsd({ costUsd: 0.42 }, "gpt-6-luna")).toEqual({
			costUsd: 0.42,
			estimated: false,
		});

		const luna = estimateUsageCostUsd(
			{ inputTokens: 1_000_000, outputTokens: 1_000_000 },
			"gpt-6-luna",
		);
		expect(luna.estimated).toBe(true);
		expect(luna.costUsd).toBeCloseTo(0.6, 4);

		const usedFallback = estimateUsageCostUsd({ usedTokens: 100_000 }, "gpt-6-luna");
		expect(usedFallback.estimated).toBe(true);
		expect(usedFallback.costUsd).toBeGreaterThan(0);

		const local = estimateUsageCostUsd({ usedTokens: 500_000 }, "llama3:8b", "ollama");
		expect(local.costUsd).toBe(0);
	});

	test("ActivityStore aggregates run_usage durably across pearls, molecules, and workspace", () => {
		// Same ticket updated twice: MAX should win, not double-count
		store.recordRunUsage({
			ticketId: "t-1",
			pearlId: "prl-step1",
			moleculeId: "mol-1",
			role: "worker",
			model: "gpt-6-luna",
			usedTokens: 10_000,
			costUsd: 0.01,
			costEstimated: true,
		});
		store.recordRunUsage({
			ticketId: "t-1",
			pearlId: "prl-step1",
			moleculeId: "mol-1",
			role: "worker",
			model: "gpt-6-luna",
			usedTokens: 25_000,
			costUsd: 0.025,
			costEstimated: true,
		});

		// Second ticket (gatekeeper) on same pearl
		store.recordRunUsage({
			ticketId: "t-2",
			pearlId: "prl-step1",
			moleculeId: "mol-1",
			role: "gatekeeper",
			model: "gpt-6-luna",
			usedTokens: 15_000,
			costUsd: 0.015,
			costEstimated: true,
		});

		// Third ticket on sibling pearl in same molecule
		store.recordRunUsage({
			ticketId: "t-3",
			pearlId: "prl-step2",
			moleculeId: "mol-1",
			role: "worker",
			model: "claude-sonnet-5-5",
			usedTokens: 20_000,
			costUsd: 0.08,
			costEstimated: false,
		});

		const step1 = store.getUsageRollup({ pearlId: "prl-step1" });
		expect(step1.runs).toBe(2);
		expect(step1.usedTokens).toBe(40_000);
		expect(step1.costUsd).toBeCloseTo(0.04, 5);

		const mol = store.getUsageRollup({ moleculeId: "mol-1" });
		expect(mol.runs).toBe(3);
		expect(mol.usedTokens).toBe(60_000);
		expect(mol.costUsd).toBeCloseTo(0.12, 5);
		expect(mol.byRole?.worker?.runs).toBe(2);
		expect(mol.byRole?.gatekeeper?.runs).toBe(1);
		expect(mol.byModel?.["gpt-6-luna"]?.runs).toBe(2);
		expect(mol.byModel?.["claude-sonnet-5-5"]?.runs).toBe(1);

		const grouped = store.getUsageGrouped();
		expect(grouped.workspace.runs).toBe(3);
		expect(grouped.byPearl["prl-step2"]?.costUsd).toBeCloseTo(0.08, 5);
		expect(grouped.byMolecule["mol-1"]?.costUsd).toBeCloseTo(0.12, 5);
	});

	test("evaluateBudgetFence flags ticket cost, molecule cost, and molecule token caps", () => {
		expect(
			evaluateBudgetFence(
				{ ticketCostUsd: 0.5, moleculeCostUsd: 1.0, moleculeUsedTokens: 50_000 },
				{ maxCostUsdPerTicket: 1.0, maxCostUsdPerMolecule: 5.0, maxTokensPerMolecule: 200_000 },
			).exceeded,
		).toBe(false);

		const ticketHit = evaluateBudgetFence(
			{ ticketCostUsd: 1.2, moleculeCostUsd: 1.2, moleculeUsedTokens: 50_000 },
			{ maxCostUsdPerTicket: 1.0 },
		);
		expect(ticketHit.exceeded).toBe(true);
		expect(ticketHit.metric).toBe("ticket_cost");

		const molHit = evaluateBudgetFence(
			{ ticketCostUsd: 0.2, moleculeCostUsd: 5.5, moleculeUsedTokens: 50_000 },
			{ maxCostUsdPerMolecule: 5.0 },
		);
		expect(molHit.exceeded).toBe(true);
		expect(molHit.metric).toBe("molecule_cost");

		const tokHit = evaluateBudgetFence(
			{ ticketCostUsd: 0.2, moleculeCostUsd: 0.5, moleculeUsedTokens: 250_000 },
			{ maxTokensPerMolecule: 200_000 },
		);
		expect(tokHit.exceeded).toBe(true);
		expect(tokHit.metric).toBe("molecule_tokens");
	});
});
