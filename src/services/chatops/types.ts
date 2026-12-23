export interface DecisionOptionSummary {
	id: string;
	label: string;
	rationale?: string;
	recommended?: boolean;
}

export interface DecisionNotification {
	pearlId: string;
	title: string;
	question: string;
	options: DecisionOptionSummary[];
	deepLink?: string;
}

export interface StatusNotification {
	pearlId: string;
	title: string;
	event: "completed" | "failed" | "test";
	summary?: string;
	deepLink?: string;
}

export interface InboundDecisionReply {
	pearlId: string;
	optionId?: string;
	freeText?: string;
	resolvedBy: string;
	channel: string;
}

export type DecisionReplyHandler = (
	reply: InboundDecisionReply,
) => Promise<{ ok: boolean; message?: string }>;

export interface ChatOpsAdapter {
	readonly name: string;
	notifyDecision(payload: DecisionNotification): Promise<void>;
	notifyStatus(payload: StatusNotification): Promise<void>;
	start?(onReply: DecisionReplyHandler): Promise<void> | void;
	stop?(): Promise<void> | void;
}
