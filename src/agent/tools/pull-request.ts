import { env } from 'cloudflare:workers';
import { usePersistentState, useTool } from '@flue/runtime';
import { Octokit } from 'octokit';
import * as v from 'valibot';
import type { WorkerEnv } from '../../env.ts';
import {
	createInstallationClient,
	credentialsFromWorkerEnv,
	type InstallationClient,
} from '../../github/client.ts';
import {
	createPersonaClient,
	createPersonaScopedToken,
	type GitIdentity,
	gitIdentityFor,
} from '../../github/identity.ts';
import {
	commitAndPushFastForward,
	workspaceHasChanges,
} from '../../triage/sandbox.ts';
import type { FactoryAgentInput } from '../contracts.ts';
import {
	disclosingText,
	type FixDestination,
	fixDestination,
	pullRequestBranch,
	withCollaborator,
} from './pull-request-guards.ts';
import type { Workspace } from './workspace.ts';

/**
 * The user account that works in advisories' temporary private forks.
 * GitHub Apps can't access those forks, so this is a regular user, added
 * to each advisory as a collaborator. Its token is `GITHUB_FIX_BOT_TOKEN`.
 */
export const FIX_BOT_LOGIN = 'astro-author';

/** GitHub creates a private fork asynchronously; wait this long for it. */
const FORK_READY_TIMEOUT_MS = 5 * 60 * 1_000;
const FORK_POLL_MS = 10_000;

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
	destination: FixDestination;
}

interface Target {
	owner: string;
	repo: string;
	base: string;
	token: string;
	client: Octokit | InstallationClient;
	committer: GitIdentity;
}

/**
 * Open a pull request with the fix in the agent's checkout. Worker code
 * decides where it goes from the advisory's state:
 *
 * - closed or published: a public pull request on the repository, pushed
 *   and opened as the author persona App;
 * - triage or draft (possibly a real vulnerability): a pull request on the
 *   advisory's temporary private fork, pushed and opened as the fix bot
 *   user, whom the App adds to the advisory as a collaborator.
 *
 * Tokens appear only in single git commands, never in the sandbox's git
 * config, and the agent's shell never commits or pushes itself.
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

	const publicTarget = async (): Promise<Target> => {
		const persona = await createPersonaClient(workerEnv, 'author', repository);
		return {
			owner,
			repo,
			base: defaultBranch,
			token: await createPersonaScopedToken(workerEnv, 'author', repository, {
				contents: 'write',
			}),
			client: persona.client,
			committer: await gitIdentityFor(persona),
		};
	};

	const privateForkTarget = async (
		main: InstallationClient,
		signal: AbortSignal | undefined,
	): Promise<Target> => {
		// A classic token with the `repo` scope: GitHub refuses fine-grained
		// tokens (like GitHub Apps) on temporary private forks.
		const token = workerEnv.GITHUB_FIX_BOT_TOKEN;
		if (!token) {
			throw new Error(
				'Factory has no account for private forks (GITHUB_FIX_BOT_TOKEN is not set). Tell the maintainer.',
			);
		}
		const advisoryPath = {
			owner,
			repo,
			ghsa_id: ghsaId,
		};
		const { data: advisory } = await main.request(
			'GET /repos/{owner}/{repo}/security-advisories/{ghsa_id}',
			advisoryPath,
		);

		let forkName = advisory.private_fork?.full_name ?? null;
		if (!forkName) {
			try {
				const { data: fork } = await main.request(
					'POST /repos/{owner}/{repo}/security-advisories/{ghsa_id}/forks',
					advisoryPath,
				);
				forkName = fork.full_name;
			} catch (error) {
				throw new Error(
					`Couldn't start a temporary private fork for ${ghsaId} (${errorMessage(error)}). Ask a maintainer to start one from the advisory page, then try again.`,
				);
			}
		}

		const collaborators = withCollaborator(
			(advisory.collaborating_users ?? []).map((user) => user.login),
			FIX_BOT_LOGIN,
		);
		if (collaborators) {
			await main.request(
				'PATCH /repos/{owner}/{repo}/security-advisories/{ghsa_id}',
				{ ...advisoryPath, collaborating_users: collaborators },
			);
		}

		const [forkOwner, forkRepo] = forkName.split('/') as [string, string];
		const bot = new Octokit({ auth: token });
		const deadline = Date.now() + FORK_READY_TIMEOUT_MS;
		let base: string | null = null;
		while (base === null) {
			try {
				const { data } = await bot.rest.repos.get({
					owner: forkOwner,
					repo: forkRepo,
				});
				base = data.default_branch;
			} catch (error) {
				if (Date.now() > deadline || signal?.aborted) {
					throw new Error(
						`${FIX_BOT_LOGIN} can't reach the private fork ${forkName} (${errorMessage(error)}), although Factory added it as a collaborator on the advisory. ${FIX_BOT_LOGIN} is a user account, not a GitHub App, so the App installation isn't involved. The likely cause is GITHUB_FIX_BOT_TOKEN: it must be a classic token with the \`repo\` scope, because GitHub refuses fine-grained tokens on temporary private forks. Tell the maintainer exactly this, without guessing at other causes.`,
					);
				}
				await new Promise((resolve) => setTimeout(resolve, FORK_POLL_MS));
			}
		}
		const { data: user } = await bot.rest.users.getAuthenticated();
		return {
			owner: forkOwner,
			repo: forkRepo,
			base,
			token,
			client: bot,
			committer: {
				name: user.login,
				email: `${user.id}+${user.login}@users.noreply.github.com`,
			},
		};
	};

	useTool({
		name: 'open_pull_request',
		description: `Commit the changes in your checkout and open a pull request with them. Use only when a maintainer asks you for a fix or a pull request. Where it goes is decided for you from ${ghsaId}'s state: while the advisory is in triage or draft, on the advisory's temporary private fork (created if needed); once it's closed or published, a public pull request on ${owner}/${repo}. Calling again with the same branch pushes your new changes to the same pull request. Write the branch and commit message as an ordinary bug fix, with no mention of security, vulnerabilities, or the advisory (they become public when the fix merges); for a public pull request, the title and body too.`,
		timeoutMs: 15 * 60 * 1_000,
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
		async run({ data, signal }) {
			const branch = pullRequestBranch(data.branch);
			const main = await createInstallationClient(
				credentialsFromWorkerEnv(workerEnv),
				input.installationId,
			);
			const { data: advisory } = await main.request(
				'GET /repos/{owner}/{repo}/security-advisories/{ghsa_id}',
				{ owner, repo, ghsa_id: ghsaId },
			);
			const destination = fixDestination(advisory.state);

			const checked =
				destination === 'public'
					? [data.branch, data.commitMessage, data.title, data.body]
					: [data.branch, data.commitMessage];
			if (disclosingText(...checked)) {
				throw new Error(
					destination === 'public'
						? 'The branch, title, body, or commit message mentions security, a vulnerability, or an advisory. Public changes must read as ordinary bug fixes. Rewrite them and try again.'
						: 'The branch or commit message mentions security, a vulnerability, or an advisory. They become public when the fix merges, so they must read as an ordinary bug fix. Rewrite them and try again.',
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

			const target =
				destination === 'public'
					? await publicTarget()
					: await privateForkTarget(main, signal);

			const pushed = await commitAndPushFastForward(sandbox, {
				owner: target.owner,
				repo: target.repo,
				branch,
				message: data.commitMessage,
				token: target.token,
				dirty: changes.dirty,
				committer: target.committer,
			});
			if (!pushed.pushed) {
				throw new Error(
					`Couldn't push ${branch} to ${target.owner}/${target.repo}: ${pushed.detail}`,
				);
			}

			const existing = await target.client.rest.pulls.list({
				owner: target.owner,
				repo: target.repo,
				head: `${target.owner}:${branch}`,
				state: 'open',
			});
			const pull =
				existing.data[0] ??
				(
					await target.client.rest.pulls.create({
						owner: target.owner,
						repo: target.repo,
						head: branch,
						base: target.base,
						title: data.title,
						body: data.body,
					})
				).data;

			const record = {
				number: pull.number,
				url: pull.html_url,
				branch,
				destination,
			};
			if (!opened.some((entry) => entry.url === record.url)) {
				setOpened((previous) => [...previous, record]);
			}
			return {
				output: {
					...record,
					repository: `${target.owner}/${target.repo}`,
					created: !existing.data[0],
					commit: pushed.sha,
				},
			};
		},
	});
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
