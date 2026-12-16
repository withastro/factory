import { createGitHubChannel } from '@flue/github';
import type { Context } from 'hono';
import * as v from 'valibot';
import {
	adversaryCoordinatorKey,
	adversaryWorkflowParamsSchema,
} from '../adversary/contracts.ts';
import { matchesAdversaryTrigger } from '../adversary/setup.ts';
import {
	assigneeLogins,
	issueTriageRequestedEvent,
} from '../agent/categories.ts';
import { issueSessionId } from '../agent/contracts.ts';
import {
	checkUpdateIntent,
	pullRequestLinkIntent,
} from '../agent/pull-request-ci.ts';
import {
	syncChecks,
	syncPullRequestLink,
} from '../agent/pull-request-ci-sync.ts';
import { SESSION_INDEX_NAME } from '../agent/session-index.ts';
import { startAgentEvent } from '../agent/start.ts';
import { refreshTriageStatus } from '../agent/triage-status.ts';
import {
	type AuthorWorkflowParams,
	authorCoordinatorKey,
	authorWorkflowParamsSchema,
} from '../author/contracts.ts';
import { checkOwnership } from '../author/ownership.ts';
import { loadFactoryConfig } from '../config.ts';
import type { AppHonoEnv } from '../env.ts';
import {
	createInstallationClient,
	credentialsFromWorkerEnv,
	requiredProcessEnv,
} from '../github/client.ts';
import {
	mergeRiskCoordinatorKey,
	mergeRiskWorkflowParamsSchema,
} from '../merge-risk/contracts.ts';
import { resolvePersona } from '../personas/personas.ts';
import {
	prSafetyCoordinatorKey,
	prSafetyWorkflowParamsSchema,
} from '../pr-safety/contracts.ts';
import {
	RELEASE_SECURITY_TARGET,
	type ReleaseSecurityWorkflowParams,
	releaseSecurityCoordinatorKey,
	releaseSecurityWorkflowParamsSchema,
} from '../release-security/contracts.ts';
import {
	loadLiveReleaseSecurityTarget,
	releaseSecurityMode,
} from '../release-security/github.ts';
import {
	reviewCoordinatorKey,
	reviewWorkflowParamsSchema,
} from '../review/contracts.ts';
import { matchesReviewTrigger } from '../review/setup.ts';
import {
	type AuthorActivityIntent,
	type Dispatch,
	type IssueAssigneesIntent,
	type MergeRiskIntent,
	type PersonaAssignmentIntent,
	type PrSafetyIntent,
	type ReleaseSecurityRerequestIntent,
	type ReviewIntentParams,
	routeDelivery,
} from '../router.ts';

/**
 * Keep an issue session's assignees current for the dash's "Assigned to me".
 * A no-op when Factory has no session for the issue. Best effort: it's a
 * display detail, never a reason to fail a delivery.
 */
async function updateIssueAssignees(
	env: AppHonoEnv['Bindings'],
	intent: IssueAssigneesIntent,
): Promise<void> {
	try {
		await env.SESSION_INDEX.getByName(SESSION_INDEX_NAME).setAssignees(
			issueSessionId(intent.repositoryId, intent.issueNumber),
			intent.assignees,
		);
	} catch (error) {
		console.warn(
			JSON.stringify({
				message: 'Could not update issue session assignees',
				...intent,
				error: error instanceof Error ? error.message : String(error),
			}),
		);
	}
}

/**
 * Alongside routing: keep issue sessions' pull requests and CI status
 * current for the dash. Runs after the response, and never affects it.
 */
function trackPullRequestCi(
	c: Context<AppHonoEnv>,
	eventName: string,
	payload: unknown,
): void {
	const body = payload as Parameters<typeof pullRequestLinkIntent>[1];
	const link = pullRequestLinkIntent(eventName, body);
	if (link) {
		c.executionCtx.waitUntil(syncPullRequestLink(c.env, link));
		return;
	}
	const checks = checkUpdateIntent(eventName, body);
	if (checks) c.executionCtx.waitUntil(syncChecks(c.env, checks));
}

export const githubChannel = createGitHubChannel<AppHonoEnv>({
	webhookSecret: requiredProcessEnv('GITHUB_WEBHOOK_SECRET'),
	async webhook({ c, delivery }) {
		trackPullRequestCi(c, delivery.name, delivery.payload);
		const dispatch = routeDelivery(
			delivery.name,
			delivery.payload as Parameters<typeof routeDelivery>[1],
			delivery.deliveryId,
		);
		logRouted(delivery, dispatch);

		switch (dispatch.kind) {
			case 'none':
				return Response.json({ accepted: false, reason: dispatch.reason });
			case 'review':
				return dispatchReview(c.env, dispatch.params, delivery);
			case 'persona-assignment':
				return dispatchPersonaAssignment(c.env, dispatch.params, delivery);
			case 'author-activity':
				return dispatchAuthorActivity(c.env, dispatch.params, delivery);
			case 'issue-labels':
				await refreshTriageStatus(c.env, dispatch.params, {
					labels: dispatch.params.labels,
				});
				logAdmitted(delivery, 'issue-labels', 'updated');
				return Response.json({ accepted: true, capability: 'issue-labels' });
			case 'issue-assignees':
				await updateIssueAssignees(c.env, dispatch.params);
				logAdmitted(delivery, 'issue-assignees', 'updated');
				return Response.json({ accepted: true, capability: 'issue-assignees' });
			case 'agent': {
				const admission = await startAgentEvent(c.env, dispatch.event);
				logAdmitted(delivery, 'agent', admission.disposition);
				return Response.json({
					accepted: true,
					capability: 'agent',
					category: dispatch.event.category,
					sessionId: dispatch.event.sessionId,
					...admission,
				});
			}
			case 'pr-safety':
				return dispatchPrSafety(c.env, dispatch.params, delivery);
			case 'release-security':
				return dispatchReleaseSecurity(c.env, dispatch.params, delivery);
			case 'release-security-rerequest':
				return dispatchReleaseSecurityRerequest(
					c.env,
					dispatch.params,
					delivery,
				);
			case 'merge-risk':
				return dispatchMergeRisk(c.env, dispatch.params, delivery);
		}
	},
});

/**
 * Start a merge-risk assessment once Factory's own review check completes.
 * The check name alone is not proof it is Factory's: the app id on the
 * check run is compared against this installation's app before anything
 * runs.
 */
async function dispatchMergeRisk(
	env: AppHonoEnv['Bindings'],
	intent: MergeRiskIntent,
	delivery: DeliveryContext,
): Promise<Response> {
	const decline = (reason: string) => {
		logAdmitted(delivery, 'merge-risk', 'rejected', reason);
		return Response.json({ accepted: false, reason });
	};
	if (intent.appId !== Number(env.GITHUB_APP_ID)) {
		return decline('Check run belongs to a different GitHub App.');
	}
	const params = v.parse(mergeRiskWorkflowParamsSchema, {
		deliveryId: intent.deliveryId,
		installationId: intent.installationId,
		repositoryId: intent.repositoryId,
		owner: intent.owner,
		repo: intent.repo,
		pullNumber: intent.pullNumber,
		headSha: intent.headSha,
	});
	const coordinator = env.MERGE_RISK_COORDINATOR.getByName(
		mergeRiskCoordinatorKey(params),
	);
	const admission = await coordinator.enqueue(params);
	logAdmitted(delivery, 'merge-risk', admission.disposition);
	return Response.json({
		accepted: true,
		capability: 'merge-risk',
		...admission,
	});
}

async function dispatchReview(
	env: AppHonoEnv['Bindings'],
	intent: ReviewIntentParams,
	delivery: DeliveryContext,
): Promise<Response> {
	const client = await createInstallationClient(
		credentialsFromWorkerEnv(env),
		intent.installationId,
	);

	// Pin configuration reads to the target branch's tip at webhook time so
	// the whole review uses one immutable, maintainer-controlled snapshot.
	const baseBranch = await client.rest.repos.getBranch({
		owner: intent.owner,
		repo: intent.repo,
		branch: intent.baseRef,
	});

	const params = v.parse(reviewWorkflowParamsSchema, {
		deliveryId: intent.deliveryId,
		installationId: intent.installationId,
		repositoryId: intent.repositoryId,
		owner: intent.owner,
		repo: intent.repo,
		pullNumber: intent.pullNumber,
		label: intent.label,
		baseSha: intent.baseSha,
		configurationSha: baseBranch.data.commit.sha,
		headSha: intent.headSha,
	});
	if (!(await matchesReviewTrigger(client, params))) {
		const adversaryParams = v.parse(adversaryWorkflowParamsSchema, {
			...intent,
			configurationSha: baseBranch.data.commit.sha,
		});
		if (await matchesAdversaryTrigger(client, adversaryParams)) {
			const coordinator = env.ADVERSARY_COORDINATOR.getByName(
				adversaryCoordinatorKey(adversaryParams),
			);
			const admission = await coordinator.enqueue(adversaryParams);
			logAdmitted(delivery, 'adversary', admission.disposition);
			return Response.json({
				accepted: true,
				capability: 'adversary',
				...admission,
			});
		}
		const reason = `Label "${params.label}" is not a configured pull request trigger.`;
		logAdmitted(delivery, 'review', 'rejected', reason);
		return Response.json({ accepted: false, reason });
	}

	const coordinator = env.REVIEW_COORDINATOR.getByName(
		reviewCoordinatorKey(params),
	);
	const admission = await coordinator.enqueue(params);
	logAdmitted(delivery, 'review', admission.disposition);
	return Response.json({ accepted: true, capability: 'review', ...admission });
}

/**
 * Resolve an assignment or review request against the repository's personas
 * and start the capability behind the persona. Assignments to anyone who
 * isn't a persona are the overwhelming majority, and are simply declined.
 */
async function dispatchPersonaAssignment(
	env: AppHonoEnv['Bindings'],
	intent: PersonaAssignmentIntent,
	delivery: DeliveryContext,
): Promise<Response> {
	const client = await createInstallationClient(
		credentialsFromWorkerEnv(env),
		intent.installationId,
	);
	const subject = intent.subject;
	// Pull request configuration is pinned to the target branch tip, like a
	// label-triggered review; issue configuration comes from the default
	// branch, like triage. Both are maintainer-controlled.
	const configurationSha =
		subject.type === 'pull_request'
			? (
					await client.rest.repos.getBranch({
						owner: intent.owner,
						repo: intent.repo,
						branch: subject.baseRef,
					})
				).data.commit.sha
			: undefined;
	const { config } = await loadFactoryConfig(
		client,
		intent.owner,
		intent.repo,
		configurationSha ?? intent.defaultBranch,
	);
	if (subject.type === 'issue') {
		// Whoever was assigned, the dash shows the issue's assignees.
		await updateIssueAssignees(env, {
			repositoryId: intent.repositoryId,
			issueNumber: subject.issueNumber,
			assignees: assigneeLogins(subject.issue.assignees),
		});
	}
	const persona = resolvePersona(config.personas, intent.login);
	const decline = (reason: string) => {
		logAdmitted(delivery, 'persona', 'rejected', reason);
		return Response.json({ accepted: false, reason });
	};
	if (!persona) return decline(`${intent.login} is not a persona.`);

	if (subject.type === 'issue') {
		if (persona !== 'triage' || intent.signal !== 'assigned') {
			return decline(`The ${persona} persona does not act on issues.`);
		}
		if (!config.triage.enabled) {
			return decline('Triage is disabled for this repository.');
		}
		const event = issueTriageRequestedEvent(
			{
				deliveryId: intent.deliveryId,
				installationId: intent.installationId,
				repositoryId: intent.repositoryId,
				owner: intent.owner,
				repo: intent.repo,
				defaultBranch: intent.defaultBranch,
				repoIsPrivate: intent.repoIsPrivate,
			},
			{
				issue: subject.issue,
				sender: intent.sender ?? null,
				persona: intent.login,
			},
		);
		const admission = await startAgentEvent(env, event);
		logAdmitted(delivery, 'agent', admission.disposition);
		return Response.json({
			accepted: true,
			capability: 'agent',
			category: event.category,
			sessionId: event.sessionId,
			persona,
			...admission,
		});
	}

	if (persona === 'reviewer') {
		const params = v.parse(reviewWorkflowParamsSchema, {
			deliveryId: intent.deliveryId,
			installationId: intent.installationId,
			repositoryId: intent.repositoryId,
			owner: intent.owner,
			repo: intent.repo,
			pullNumber: subject.pullNumber,
			persona: { login: intent.login, signal: intent.signal },
			baseSha: subject.baseSha,
			configurationSha,
			headSha: subject.headSha,
		});
		const coordinator = env.REVIEW_COORDINATOR.getByName(
			reviewCoordinatorKey(params),
		);
		const admission = await coordinator.enqueue(params);
		logAdmitted(delivery, 'review', admission.disposition);
		return Response.json({
			accepted: true,
			capability: 'review',
			persona,
			...admission,
		});
	}

	if (persona === 'author') {
		if (intent.signal !== 'assigned') {
			return decline('The author persona is assigned, not asked to review.');
		}
		return enqueueAuthor(
			env,
			{
				deliveryId: intent.deliveryId,
				installationId: intent.installationId,
				repositoryId: intent.repositoryId,
				owner: intent.owner,
				repo: intent.repo,
				pullNumber: subject.pullNumber,
				defaultBranch: intent.defaultBranch,
				repoIsPrivate: intent.repoIsPrivate,
				trigger: 'adopted',
			},
			delivery,
		);
	}

	return decline(`The ${persona} persona does not act on pull requests.`);
}

/**
 * Activity on a pull request the author persona may own. Ownership is checked
 * here against live state so ordinary pull request traffic never starts a
 * workflow; the workflow checks it again when it runs.
 */
async function dispatchAuthorActivity(
	env: AppHonoEnv['Bindings'],
	intent: AuthorActivityIntent,
	delivery: DeliveryContext,
): Promise<Response> {
	const client = await createInstallationClient(
		credentialsFromWorkerEnv(env),
		intent.installationId,
	);
	const decline = (reason: string) => {
		logAdmitted(delivery, 'author', 'rejected', reason);
		return Response.json({ accepted: false, reason });
	};
	// Failed checks arrive for every pull request in the repository, so the
	// cheap "is anyone assigned" test runs before configuration is read.
	const pull = await client.rest.pulls.get({
		owner: intent.owner,
		repo: intent.repo,
		pull_number: intent.pullNumber,
	});
	const assignees = (pull.data.assignees ?? []).map((user) => user.login);
	if (assignees.length === 0) {
		return decline('The pull request is not assigned.');
	}
	const { config } = await loadFactoryConfig(
		client,
		intent.owner,
		intent.repo,
		intent.defaultBranch,
	);
	const author = config.personas.author;
	if (!author) return decline('No author persona is configured.');

	const ownership = checkOwnership(
		{
			state: pull.data.state,
			isCrossRepository:
				pull.data.head.repo?.full_name !== pull.data.base.repo.full_name,
			assignees,
		},
		author.login,
	);
	if (ownership) return decline(ownership);

	return enqueueAuthor(
		env,
		{
			deliveryId: intent.deliveryId,
			installationId: intent.installationId,
			repositoryId: intent.repositoryId,
			owner: intent.owner,
			repo: intent.repo,
			pullNumber: intent.pullNumber,
			defaultBranch: intent.defaultBranch,
			repoIsPrivate: intent.repoIsPrivate,
			trigger: intent.activity,
			...(intent.actor ? { actor: intent.actor } : {}),
		},
		delivery,
	);
}

async function enqueueAuthor(
	env: AppHonoEnv['Bindings'],
	input: AuthorWorkflowParams,
	delivery: DeliveryContext,
): Promise<Response> {
	const params = v.parse(authorWorkflowParamsSchema, input);
	const coordinator = env.AUTHOR_COORDINATOR.getByName(
		authorCoordinatorKey(params),
	);
	const admission = await coordinator.enqueue(params);
	logAdmitted(delivery, 'author', admission.disposition);
	return Response.json({
		accepted: true,
		capability: 'author',
		persona: 'author',
		...admission,
	});
}

/**
 * Start a PR safety review when the repository enabled it. Configuration is
 * pinned to the base branch tip, so a pull request cannot switch the check
 * off for itself.
 */
async function dispatchPrSafety(
	env: AppHonoEnv['Bindings'],
	intent: PrSafetyIntent,
	delivery: DeliveryContext,
): Promise<Response> {
	const decline = (reason: string) => {
		logAdmitted(delivery, 'pr-safety', 'rejected', reason);
		return Response.json({ accepted: false, reason });
	};
	// The workspace clones without credentials.
	if (intent.repoIsPrivate) {
		return decline('PR safety supports public repositories only.');
	}
	const client = await createInstallationClient(
		credentialsFromWorkerEnv(env),
		intent.installationId,
	);
	const baseBranch = await client.rest.repos.getBranch({
		owner: intent.owner,
		repo: intent.repo,
		branch: intent.baseRef,
	});
	const configurationSha = baseBranch.data.commit.sha.toLowerCase();
	const { config } = await loadFactoryConfig(
		client,
		intent.owner,
		intent.repo,
		configurationSha,
	);
	if (!config.prSafety.enabled) {
		return decline('PR safety is not enabled for this repository.');
	}
	const { repoIsPrivate: _private, ...rest } = intent;
	const params = v.parse(prSafetyWorkflowParamsSchema, {
		...rest,
		configurationSha,
	});
	const coordinator = env.PR_SAFETY_COORDINATOR.getByName(
		prSafetyCoordinatorKey(params),
	);
	const admission = await coordinator.enqueue(params);
	logAdmitted(delivery, 'pr-safety', admission.disposition);
	return Response.json({
		accepted: true,
		capability: 'pr-safety',
		...admission,
	});
}

async function dispatchReleaseSecurity(
	env: AppHonoEnv['Bindings'],
	params: ReleaseSecurityWorkflowParams,
	delivery: DeliveryContext,
): Promise<Response> {
	const parsed = v.parse(releaseSecurityWorkflowParamsSchema, params);
	const coordinator = env.RELEASE_SECURITY_COORDINATOR.getByName(
		releaseSecurityCoordinatorKey(parsed),
	);
	const admission = await coordinator.enqueue(parsed);
	if (admission.disposition === 'rejected') {
		logAdmitted(delivery, 'release-security', 'rejected', admission.reason);
		return Response.json({ accepted: false, ...admission });
	}
	logAdmitted(delivery, 'release-security', admission.disposition);
	return Response.json({
		accepted: true,
		capability: 'release-security',
		...admission,
	});
}

async function dispatchReleaseSecurityRerequest(
	env: AppHonoEnv['Bindings'],
	intent: ReleaseSecurityRerequestIntent,
	delivery: DeliveryContext,
): Promise<Response> {
	if (intent.appId !== Number(env.GITHUB_APP_ID)) {
		const reason = 'Check Run belongs to a different GitHub App.';
		logAdmitted(delivery, 'release-security', 'rejected', reason);
		return Response.json({ accepted: false, reason });
	}
	const client = await createInstallationClient(
		credentialsFromWorkerEnv(env),
		intent.installationId,
	);
	const live = await loadLiveReleaseSecurityTarget(
		client,
		intent.owner,
		intent.repo,
		intent.pullNumber,
	);
	if (
		live.state !== 'open' ||
		`${live.owner}/${live.repo}` !== RELEASE_SECURITY_TARGET ||
		live.headRepository !== RELEASE_SECURITY_TARGET ||
		live.baseRepository !== RELEASE_SECURITY_TARGET ||
		live.headSha !== intent.headSha ||
		releaseSecurityMode(live) !== intent.mode
	) {
		const reason = 'Pull request no longer matches the rerequested check.';
		logAdmitted(delivery, 'release-security', 'rejected', reason);
		return Response.json({ accepted: false, reason });
	}
	return dispatchReleaseSecurity(
		env,
		v.parse(releaseSecurityWorkflowParamsSchema, {
			deliveryId: intent.deliveryId,
			installationId: intent.installationId,
			repositoryId: intent.repositoryId,
			owner: live.owner,
			repo: live.repo,
			pullNumber: live.pullNumber,
			pullUrl: live.pullUrl,
			pullTitle: live.pullTitle,
			pullBody: live.pullBody,
			headRef: live.headRef,
			headSha: live.headSha,
			baseRef: live.baseRef,
			baseSha: live.baseSha,
			mode: intent.mode,
			trigger: 'rerequest',
		}),
		delivery,
	);
}

/** The fields of a delivery that identify it in a log line. */
interface DeliveryContext {
	name: string;
	deliveryId: string;
	payload: unknown;
}

/**
 * Record the router's verdict for every delivery.
 *
 * A webhook that arrives and produces no work is, in the Workers logs,
 * indistinguishable from one GitHub never sent: request metadata is captured
 * but response bodies are not, and `reason` lived only in the response. That
 * turns "why didn't this trigger?" into an exercise in inferring dispatch from
 * wall-clock time. One line at the door makes the decision self-evident.
 */
function logRouted(delivery: DeliveryContext, dispatch: Dispatch): void {
	console.log(
		JSON.stringify({
			event: 'webhook_routed',
			deliveryId: delivery.deliveryId,
			webhookEvent: delivery.name,
			action: (delivery.payload as { action?: string } | null)?.action ?? null,
			kind: dispatch.kind,
			...routedTarget(dispatch),
		}),
	);
}

function routedTarget(dispatch: Dispatch): Record<string, unknown> {
	switch (dispatch.kind) {
		case 'none':
			return { reason: dispatch.reason };
		case 'review':
			return {
				repo: `${dispatch.params.owner}/${dispatch.params.repo}`,
				pullNumber: dispatch.params.pullNumber,
				label: dispatch.params.label,
			};
		case 'persona-assignment':
			return {
				repo: `${dispatch.params.owner}/${dispatch.params.repo}`,
				login: dispatch.params.login,
				signal: dispatch.params.signal,
				...(dispatch.params.subject.type === 'issue'
					? { issueNumber: dispatch.params.subject.issueNumber }
					: { pullNumber: dispatch.params.subject.pullNumber }),
			};
		case 'author-activity':
			return {
				repo: `${dispatch.params.owner}/${dispatch.params.repo}`,
				pullNumber: dispatch.params.pullNumber,
				activity: dispatch.params.activity,
			};
		case 'issue-labels':
			return {
				repo: `${dispatch.params.owner}/${dispatch.params.repo}`,
				issueNumber: dispatch.params.issueNumber,
				labels: dispatch.params.labels,
			};
		case 'issue-assignees':
			return {
				repositoryId: dispatch.params.repositoryId,
				issueNumber: dispatch.params.issueNumber,
				assignees: dispatch.params.assignees,
			};
		case 'agent':
			return {
				repo: `${dispatch.event.owner}/${dispatch.event.repo}`,
				category: dispatch.event.category,
				sessionId: dispatch.event.sessionId,
			};
		case 'pr-safety':
			return {
				repo: `${dispatch.params.owner}/${dispatch.params.repo}`,
				pullNumber: dispatch.params.pullNumber,
				authorAssociation: dispatch.params.authorAssociation,
			};
		case 'release-security':
			return {
				repo: `${dispatch.params.owner}/${dispatch.params.repo}`,
				pullNumber: dispatch.params.pullNumber,
				mode: dispatch.params.mode,
			};
		case 'release-security-rerequest':
			return {
				repo: `${dispatch.params.owner}/${dispatch.params.repo}`,
				pullNumber: dispatch.params.pullNumber,
				mode: dispatch.params.mode,
			};
		case 'merge-risk':
			return {
				repo: `${dispatch.params.owner}/${dispatch.params.repo}`,
				pullNumber: dispatch.params.pullNumber,
			};
	}
}

/**
 * Record what the capability did with a delivery the router accepted. The
 * coordinator can still deduplicate it, queue it behind a running workflow, or
 * — for a review — reject it as the wrong label, none of which are visible
 * from the routing decision alone.
 */
function logAdmitted(
	delivery: DeliveryContext,
	capability:
		| 'review'
		| 'issue-assignees'
		| 'issue-labels'
		| 'agent'
		| 'release-security'
		| 'pr-safety'
		| 'adversary'
		| 'author'
		| 'persona'
		| 'merge-risk',
	disposition: string,
	reason?: string,
): void {
	console.log(
		JSON.stringify({
			event: 'webhook_admitted',
			deliveryId: delivery.deliveryId,
			webhookEvent: delivery.name,
			capability,
			disposition,
			...(reason ? { reason } : {}),
		}),
	);
}
