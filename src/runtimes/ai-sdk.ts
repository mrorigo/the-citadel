import { WorkerAgent } from "../agents/worker";
import { AgentStepLimitReachedError } from "../core/agent";
import { getAgentModel } from "../core/llm";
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
		signal?: AbortSignal,
	): Promise<RuntimeExecutionResult> {
		const model = req.model ? getAgentModel(req.role, req.model) : undefined;
		const agent = new WorkerAgent(req.role, model, this.pearls);
		const sessionId = req.resumeSessionId || req.pearl.id;

		try {
			const result = await agent.run(req.prompt, {
				pearlId: req.pearl.id,
				pearl: req.pearl,
				workspacePath: req.workspacePath,
				onUpdate: req.onUpdate,
				abortSignal: signal,
				resumeSessionId: req.resumeSessionId,
			});

			const finalPearl = await this.pearls.get(req.pearl.id);
			if (finalPearl.status === "needs_human" || finalPearl.labels?.includes("needs_human")) {
				return {
					status: "needs_human",
					sessionId,
					output: result,
				};
			}

			return {
				status: "completed",
				sessionId,
				output: result,
			};
		} catch (error: unknown) {
			if (error instanceof AgentStepLimitReachedError) {
				throw error;
			}
			return {
				status: "failed",
				sessionId,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}
}
