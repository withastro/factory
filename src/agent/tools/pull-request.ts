import { env } from 'cloudflare:workers';
import { usePersistentState, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { loadAdvisory } from '../../advisory/github.ts';
import type { WorkerEnv } from '../../env.ts';
import {
	createInstallationClient,
	credentialsFromWorkerEnv,
} from '../../github/client.ts';
import {
	createPersonaClient,
	createPersonaScopedToken,
	gitIdentityFor,
} from '../../github/identity.ts';
import {
	commitAndPushFastForward,
	workspaceHasChanges,
} from '../../triage/sandbox.ts';
import type { FactoryAgentInput } from '../contracts.ts';
import {
	disclosingText,
	PUBLIC_FIX_STATES,
	pullRequestBranch,
} from './pull-request-guards.ts';
import type { Workspace } from './workspace.ts';

const slug = v.pipe(
	v.string(),
	v.trim(),
	v.regex(
		/^[a-z0-9][a-z0-9-]{2,60}$/,
		'Use 3-61 lowercase letters, digits, and dashes, starting with a letter or digit.',
	),
);

interface OpenedPullRequest {
	number: number;
	url: string;
	branch: string;
}

/**
 * Open a pull request with the fix in the agent's checkout. Worker code
 * commits and pushes it as the author persona with a short-lived token that
 * is never stored in the sandbox's git config; the agent's shell never
 * commits or pushes itself.
 *
 * Only for an advisory that is closed or published. While it's in triage or
 * draft it may be a vulnerability, and its fix belongs on the private fork.
 */
export function usePullRequestTools(
	input: FactoryAgentInput,
	workspace: Workspace,
): void {
	const workerEnv = env as unknown as WorkerEnv;
	const { owner, repo, defaultBranch } = input;
	const ghsaId = input.subject.ghsaId;
	const repository = { owner, repo, installationId: input.installationId };
	const [opened, setOpened] = usePersistentState<OpenedPullRequest[]>(
		'pullRequests',
		[],
	);

	useTool({
		name: 'open_pull_request',
		description: `Commit the changes in your checkout and open a pull request on ${owner}/${repo} against ${defaultBranch}. Use only when a maintainer asks you for a pull request. The advisory must be closed or published; while it's in triage or draft, a fix can't go public. Calling again with the same branch pushes your new changes to the same pull request. Write the title, body, and commit message as an ordinary bug fix, with no mention of security, vulnerabilities, or the advisory.`,
		input: v.object({
			branch: slug,
			title: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200)),
			body: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(20_000)),
			commitMessage: v.pipe(
				v.string(),
				v.trim(),
				v.minLength(1),
				v.maxLength(5_000),
			),
		}),
		async run({ data }) {
			const branch = pullRequestBranch(data.branch);
			if (
				disclosingText(data.branch, data.title, data.body, data.commitMessage)
			) {
				throw new Error(
					'The branch, title, body, or commit message mentions security, a vulnerability, or an advisory. Public changes must read as ordinary bug fixes. Rewrite them and try again.',
				);
			}

			const main = await createInstallationClient(
				credentialsFromWorkerEnv(workerEnv),
				input.installationId,
			);
			const advisory = await loadAdvisory(main, owner, repo, ghsaId);
			if (!PUBLIC_FIX_STATES.has(advisory.state)) {
				throw new Error(
					`${ghsaId} is ${advisory.state}. While an advisory is in triage or draft it may be a vulnerability, so its fix can't go in a public pull request. Tell the maintainer; the fix belongs on the advisory's private fork.`,
				);
			}

			if (!workspace.ready || !(await workspace.hasCheckout())) {
				throw new Error(
					'You have no checkout. Call prepare_workspace, make the change, run the relevant tests, then call open_pull_request again.',
				);
			}
			const sandbox = workspace.sandbox();
			const changes = await workspaceHasChanges(sandbox, defaultBranch);
			if (!changes.dirty && !changes.diff) {
				throw new Error(
					`Your checkout has no changes from ${defaultBranch}. Make the fix first.`,
				);
			}

			const persona = await createPersonaClient(
				workerEnv,
				'author',
				repository,
			);
			const token = await createPersonaScopedToken(
				workerEnv,
				'author',
				repository,
				{ contents: 'write' },
			);
			const pushed = await commitAndPushFastForward(sandbox, {
				owner,
				repo,
				branch,
				message: data.commitMessage,
				token,
				dirty: changes.dirty,
				committer: await gitIdentityFor(persona),
			});
			if (!pushed.pushed)
				throw new Error(`Couldn't push ${branch}: ${pushed.detail}`);

			const existing = await persona.client.rest.pulls.list({
				owner,
				repo,
				head: `${owner}:${branch}`,
				state: 'open',
			});
			const pull =
				existing.data[0] ??
				(
					await persona.client.rest.pulls.create({
						owner,
						repo,
						head: branch,
						base: defaultBranch,
						title: data.title,
						body: data.body,
						maintainer_can_modify: true,
					})
				).data;

			const record = { number: pull.number, url: pull.html_url, branch };
			if (!opened.some((entry) => entry.number === record.number)) {
				setOpened((previous) => [...previous, record]);
			}
			return {
				output: {
					...record,
					created: !existing.data[0],
					commit: pushed.sha,
				},
			};
		},
	});
}
