import type { Sandbox } from '@cloudflare/sandbox';
import type { AdversaryWorkflowParams } from './adversary/contracts.ts';
import type { AdversaryCoordinator } from './adversary/coordinator.ts';
import type { AdvisoryWatcher } from './agent/advisory-watcher.ts';
import type { AgentEvent } from './agent/contracts.ts';
import type { SessionIndex } from './agent/session-index.ts';
import type { AuthorWorkflowParams } from './author/contracts.ts';
import type { AuthorCoordinator } from './author/coordinator.ts';
import type { MergeRiskWorkflowParams } from './merge-risk/contracts.ts';
import type { MergeRiskCoordinator } from './merge-risk/coordinator.ts';
import type { PrSafetyWorkflowParams } from './pr-safety/contracts.ts';
import type { PrSafetyCoordinator } from './pr-safety/coordinator.ts';
import type { ReleaseSecurityWorkflowParams } from './release-security/contracts.ts';
import type { ReleaseSecurityCoordinator } from './release-security/coordinator.ts';
import type { ReviewWorkflowParams } from './review/contracts.ts';
import type { ReviewCoordinator } from './review/coordinator.ts';
import type { TriageWorkflowParams } from './triage/contracts.ts';
import type { TriageCoordinator } from './triage/coordinator.ts';

export interface WorkerEnv
	extends Omit<
		Env,
		'TRIAGE_SANDBOX' | 'ADVERSARY_SANDBOX' | 'PR_SAFETY_SANDBOX'
	> {
	GITHUB_APP_ID: string;
	GITHUB_APP_PRIVATE_KEY: string;
	GITHUB_WEBHOOK_SECRET: string;
	/**
	 * Optional GitHub Apps the reviewer and author personas write as. Without
	 * them, a persona writes as the main App. See `github/identity.ts`.
	 */
	GITHUB_REVIEWER_APP_ID?: string;
	GITHUB_REVIEWER_APP_PRIVATE_KEY?: string;
	GITHUB_AUTHOR_APP_ID?: string;
	GITHUB_AUTHOR_APP_PRIVATE_KEY?: string;
	/**
	 * Token for the user account (`astro-author`) that works in advisories'
	 * temporary private forks, which GitHub Apps can't access. A classic
	 * token with the `repo` scope: fine-grained tokens are refused there too.
	 */
	GITHUB_FIX_BOT_TOKEN?: string;
	/** Bot token for Factory's Discord application. */
	DISCORD_BOT_TOKEN?: string;
	AGENT_EVENT_WORKFLOW: Workflow<AgentEvent>;
	ADVISORY_WATCHER: DurableObjectNamespace<AdvisoryWatcher>;
	SESSION_INDEX: DurableObjectNamespace<SessionIndex>;
	ADVERSARY_COORDINATOR: DurableObjectNamespace<AdversaryCoordinator>;
	ADVERSARY_SANDBOX: DurableObjectNamespace<Sandbox>;
	ADVERSARY_WORKFLOW: Workflow<AdversaryWorkflowParams>;
	ADVERSARY_ARTIFACTS: R2Bucket;
	AUTHOR_COORDINATOR: DurableObjectNamespace<AuthorCoordinator>;
	AUTHOR_WORKFLOW: Workflow<AuthorWorkflowParams>;
	MERGE_RISK_COORDINATOR: DurableObjectNamespace<MergeRiskCoordinator>;
	MERGE_RISK_WORKFLOW: Workflow<MergeRiskWorkflowParams>;
	PR_SAFETY_COORDINATOR: DurableObjectNamespace<PrSafetyCoordinator>;
	PR_SAFETY_SANDBOX: DurableObjectNamespace<Sandbox>;
	PR_SAFETY_WORKFLOW: Workflow<PrSafetyWorkflowParams>;
	REVIEW_COORDINATOR: DurableObjectNamespace<ReviewCoordinator>;
	TRIAGE_COORDINATOR: DurableObjectNamespace<TriageCoordinator>;
	TRIAGE_SANDBOX: DurableObjectNamespace<Sandbox>;
	RELEASE_SECURITY_COORDINATOR: DurableObjectNamespace<ReleaseSecurityCoordinator>;
	RELEASE_SECURITY_SANDBOX: DurableObjectNamespace<Sandbox>;
	RELEASE_SECURITY_WORKFLOW: Workflow<ReleaseSecurityWorkflowParams>;
	PRIVATE_REPORTS: R2Bucket;
	LOADER: WorkerLoader;
	REVIEW_WORKFLOW: Workflow<ReviewWorkflowParams>;
	TRIAGE_WORKFLOW: Workflow<TriageWorkflowParams>;
}

export interface AppHonoEnv {
	Bindings: WorkerEnv;
}
