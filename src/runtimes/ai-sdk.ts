import { WorkerAgent } from "../agents/worker";
import { AgentStepLimitReachedError } from "../core/agent";
import type { PearlsClient } from "../core/pearls";
import type {
	RuntimeExecutionRequest,
	RuntimeExecutionResult,
	WorkerRuntime,
} from "./types";

export class AISDKRuntime implements WorkerRuntime {
	public readonly name = "ai-sdk";
	private pearls: PearlsClient;

	constructor(pearls: PearlsClient) {
		this.pearls = pearls;
	}

	async execute(
		req: RuntimeExecutionRequest,
		_signal?: AbortSignal,
	): Promise<RuntimeExecutionResult> {
		const agent = new WorkerAgent(req.role, undefined, this.pearls);

		try {
			const result = await agent.run(req.prompt, {
				pearlId: req.pearl.id,
				pearl: req.pearl,
				workspacePath: req.workspacePath,
			});

			const finalPearl = await this.pearls.get(req.pearl.id);
			if (finalPearl.status === "needs_human" || finalPearl.labels?.includes("needs_human")) {
				return {
					status: "needs_human",
					output: result,
				};
			}

			return {
				status: "completed",
				output: result,
			};
		} catch (error: unknown) {
			if (error instanceof AgentStepLimitReachedError) {
				throw error;
			}
			return {
				status: "failed",
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}
}
