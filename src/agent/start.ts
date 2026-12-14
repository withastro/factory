import type { WorkerEnv } from '../env.ts';
import { type AgentEvent, agentEventWorkflowId } from './contracts.ts';

/**
 * Hand one event to the agent path: start its `AgentEventWorkflow`. The
 * instance id comes from the session and event id, so a redelivered webhook
 * (or a retried poll) finds the existing instance instead of running twice.
 */
export async function startAgentEvent(
	env: Pick<WorkerEnv, 'AGENT_EVENT_WORKFLOW'>,
	event: AgentEvent,
): Promise<{ disposition: 'started' | 'duplicate'; workflowId: string }> {
	const id = await agentEventWorkflowId(event);
	try {
		await env.AGENT_EVENT_WORKFLOW.create({ id, params: event });
		return { disposition: 'started', workflowId: id };
	} catch (error) {
		if (isDuplicateInstanceError(error)) {
			return { disposition: 'duplicate', workflowId: id };
		}
		throw error;
	}
}

function isDuplicateInstanceError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /already exists|already_exists|duplicate/i.test(message);
}
