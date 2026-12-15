import { loadFactoryConfig } from '../config.ts';
import type { WorkerEnv } from '../env.ts';
import {
	createInstallationClient,
	credentialsFromWorkerEnv,
	type InstallationClient,
} from '../github/client.ts';
import { issueSessionId } from './contracts.ts';
import { SESSION_INDEX_NAME } from './session-index.ts';
import { issueStatusFromLabels } from './tools/issue-guards.ts';

export interface IssueRef {
	installationId: number;
	repositoryId: number;
	owner: string;
	repo: string;
	defaultBranch: string;
	issueNumber: number;
}

/**
 * Index an issue session's triage status for the dash, from the issue's
 * labels and the repository's label names. Reads the labels when they
 * aren't given. A no-op when Factory has no session for the issue. Best
 * effort: it's a display detail, never a reason to fail anything.
 */
export async function refreshTriageStatus(
	env: WorkerEnv,
	issue: IssueRef,
	options: { labels?: readonly string[]; client?: InstallationClient } = {},
): Promise<string | null | undefined> {
	try {
		const client =
			options.client ??
			(await createInstallationClient(
				credentialsFromWorkerEnv(env),
				issue.installationId,
			));
		const labels =
			options.labels ??
			(
				await client.rest.issues.get({
					owner: issue.owner,
					repo: issue.repo,
					issue_number: issue.issueNumber,
				})
			).data.labels.map((label) =>
				typeof label === 'string' ? label : (label.name ?? ''),
			);
		const { config } = await loadFactoryConfig(
			client,
			issue.owner,
			issue.repo,
			issue.defaultBranch,
		);
		const status = issueStatusFromLabels(labels, config.triage.labels);
		await env.SESSION_INDEX.getByName(SESSION_INDEX_NAME).setTriageStatus(
			issueSessionId(issue.repositoryId, issue.issueNumber),
			status,
		);
		return status;
	} catch (error) {
		console.warn(
			JSON.stringify({
				message: 'Could not index the issue triage status',
				...issue,
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		return undefined;
	}
}
