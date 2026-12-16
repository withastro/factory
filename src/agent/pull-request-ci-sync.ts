import type { WorkerEnv } from '../env.ts';
import {
	createInstallationClient,
	credentialsFromWorkerEnv,
	type InstallationClient,
} from '../github/client.ts';
import { isGitHubStatus } from '../github/content.ts';
import { fixBranchName } from '../triage/contracts.ts';
import { issueSessionId, type SessionTarget } from './contracts.ts';
import {
	aggregateCiStatus,
	type CheckUpdateIntent,
	type CiStatus,
	type PullRequestLinkIntent,
} from './pull-request-ci.ts';
import { SESSION_INDEX_NAME } from './session-index.ts';

const MAX_CHECK_PAGES = 5;

function index(env: WorkerEnv) {
	return env.SESSION_INDEX.getByName(SESSION_INDEX_NAME);
}

function client(env: WorkerEnv, installationId: number) {
	return createInstallationClient(
		credentialsFromWorkerEnv(env),
		installationId,
	);
}

function warn(message: string, details: object, error: unknown) {
	console.warn(
		JSON.stringify({
			message,
			...details,
			error: error instanceof Error ? error.message : String(error),
		}),
	);
}

/** The CI status of a commit, from its latest check runs and statuses. */
export async function readCiStatus(
	github: InstallationClient,
	owner: string,
	repo: string,
	sha: string,
): Promise<CiStatus | null> {
	const runs: Array<{ status: string; conclusion: string | null }> = [];
	for (let page = 1; page <= MAX_CHECK_PAGES; page += 1) {
		const { data } = await github.rest.checks.listForRef({
			owner,
			repo,
			ref: sha,
			filter: 'latest',
			per_page: 100,
			page,
		});
		runs.push(
			...data.check_runs.map((run) => ({
				status: run.status,
				conclusion: run.conclusion ?? null,
			})),
		);
		if (data.check_runs.length < 100) break;
	}
	// Commit statuses (older integrations) need their own permission; without
	// it, check runs alone decide.
	let statuses: Array<{ state: string }> = [];
	try {
		const { data } = await github.rest.repos.getCombinedStatusForRef({
			owner,
			repo,
			ref: sha,
		});
		statuses = data.statuses;
	} catch (error) {
		if (!isGitHubStatus(error, 403) && !isGitHubStatus(error, 404)) throw error;
	}
	return aggregateCiStatus(runs, statuses);
}

/** A pull request opened, changed, or closed: link it to its issues' sessions. */
export async function syncPullRequestLink(
	env: WorkerEnv,
	intent: PullRequestLinkIntent,
): Promise<void> {
	try {
		const ci = intent.ciRestarted ? 'pending' : undefined;
		const linked: string[] = [];
		for (const issueNumber of intent.issueNumbers) {
			const id = issueSessionId(intent.repositoryId, issueNumber);
			if (
				await index(env).linkPullRequest(
					id,
					intent.pullRequest,
					intent.headSha,
					ci,
				)
			) {
				linked.push(id);
			}
		}
		// Newly linked without new commits (an edited body, say): read CI now.
		if (linked.length > 0 && !ci && intent.pullRequest.state === 'open') {
			const sessions = await index(env).sessionsAtHead(
				`${intent.owner}/${intent.repo}`,
				intent.headSha,
			);
			if (sessions.some((session) => session.ciStatus === null)) {
				await syncChecks(env, { ...intent, started: false });
			}
		}
	} catch (error) {
		warn(
			'Could not link the pull request to issue sessions',
			{
				repo: `${intent.owner}/${intent.repo}`,
				pullNumber: intent.pullRequest.number,
			},
			error,
		);
	}
}

/** Checks moved on a commit: update CI for sessions whose PR is at it. */
export async function syncChecks(
	env: WorkerEnv,
	intent: CheckUpdateIntent,
): Promise<void> {
	try {
		const sessions = await index(env).sessionsAtHead(
			`${intent.owner}/${intent.repo}`,
			intent.headSha,
		);
		if (sessions.length === 0) return;
		// A check starting only matters if CI isn't already pending.
		if (
			intent.started &&
			sessions.every((session) => session.ciStatus === 'pending')
		) {
			return;
		}
		const status = await readCiStatus(
			await client(env, intent.installationId),
			intent.owner,
			intent.repo,
			intent.headSha,
		);
		for (const session of sessions) {
			await index(env).setCiStatus(session.id, intent.headSha, status);
		}
	} catch (error) {
		warn(
			'Could not update CI status',
			{ repo: `${intent.owner}/${intent.repo}`, headSha: intent.headSha },
			error,
		);
	}
}

/**
 * Issue sessions from before pull requests were linked: look for an open
 * pull request from the Factory fix branch, once per session.
 */
export async function backfillPullRequests(env: WorkerEnv): Promise<void> {
	let targets: SessionTarget[];
	try {
		targets = await index(env).sessionsWithoutPullRequest();
	} catch (error) {
		warn('Could not list sessions to backfill pull requests', {}, error);
		return;
	}
	await Promise.all(
		targets.map(async (target) => {
			if (target.subject.type !== 'issue') return;
			const id = issueSessionId(target.repositoryId, target.subject.number);
			try {
				const github = await client(env, target.installationId);
				const { data } = await github.rest.pulls.list({
					owner: target.owner,
					repo: target.repo,
					head: `${target.owner}:${fixBranchName(target.subject.number)}`,
					state: 'all',
					per_page: 1,
				});
				const pull = data[0];
				if (!pull) {
					await index(env).markNoPullRequest(id);
					return;
				}
				const state = pull.merged_at
					? 'merged'
					: pull.state === 'closed'
						? 'closed'
						: 'open';
				const ci = await readCiStatus(
					github,
					target.owner,
					target.repo,
					pull.head.sha,
				);
				await index(env).linkPullRequest(
					id,
					{ number: pull.number, url: pull.html_url, state },
					pull.head.sha,
					ci,
				);
			} catch (error) {
				warn('Could not backfill the pull request', { sessionId: id }, error);
			}
		}),
	);
}
