import { formatErrorWithCauses } from '../triage/failure.ts';
import type { TranscriptSettlement } from './dash-contracts.ts';

/**
 * A plain-words explanation for failures a maintainer can't be expected to
 * decode, or `null` when the error speaks for itself.
 */
export function explainFailure(text: string): string | null {
	if (/cyber safeguards flagged/i.test(text)) {
		return "The model's cyber safeguards stopped this run. Running it again probably won't help.";
	}
	if (/the model refused to complete the request/i.test(text)) {
		return "The model refused this request. Running it again probably won't help.";
	}
	return null;
}

/**
 * The failure of one agent run, for the dash and Discord. Call it inside the
 * Workflow step that read the run: Workflows rebuilds a failed step's error
 * from its name and message, so the cause, which is the actual reason, is
 * gone by the time the workflow catches it.
 */
export function describeRunFailure(
	submissionId: string,
	error: unknown,
): string {
	const details = `Agent run failed (submission ${submissionId}).\n${formatErrorWithCauses(error)}`;
	const explanation = explainFailure(details);
	return explanation ? `${explanation}\n\n${details}` : details;
}

/** Why a run in the conversation didn't complete, or `null` if it did. */
export function settlementFailure(
	settlement: TranscriptSettlement,
): { summary: string; text: string } | null {
	if (settlement.outcome === 'completed') return null;
	// Flue names the internal operation first: "dispatch(sub_…) failed: …".
	const error = settlement.error as { message?: unknown } | null | undefined;
	const message = typeof error?.message === 'string' ? error.message : '';
	const text = message.replace(/^dispatch\([^)]*\) failed: /, '');
	return { summary: explainFailure(text) ?? text, text };
}
