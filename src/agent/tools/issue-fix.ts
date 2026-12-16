import { env } from 'cloudflare:workers';
import { defineTool, useTool } from '@flue/runtime';
import * as v from 'valibot';
import type { WorkerEnv } from '../../env.ts';
import {
	createScopedInstallationToken,
	credentialsFromWorkerEnv,
} from '../../github/client.ts';
import {
	gitIdentityFor,
	resolveFactoryIdentities,
} from '../../github/identity.ts';
import {
	addIssueLabels,
	createPullRequest,
	ensureLabelExists,
	findOpenPullRequest,
	getBranchHeadSha,
} from '../../github/issues.ts';
import { readSkillSnapshot } from '../../github/skill.ts';
import { handOffNewPullRequest } from '../../personas/handoff.ts';
import { fixBranchName } from '../../triage/contracts.ts';
import { labelAppearance } from '../../triage/labels.ts';
import {
	dispatchPreviewRelease,
	findPreviewReleaseCheck,
	formatPreviewReleaseSection,
	parsePreviewReleasePayload,
} from '../../triage/preview-release.ts';
import { prWritingInstructions } from '../../triage/prompts.ts';
import { commitAndPush, workspaceHasChanges } from '../../triage/sandbox.ts';
import type { IssueInput } from '../contracts.ts';
import type { IssueTools } from './issue.ts';
import { PREVIEW_PLACEHOLDER, withClosesLine } from './issue-guards.ts';
import type { Workspace } from './workspace.ts';

/**
 * Preview releases are built by the repository's own CI; poll its check run
 * for up to half an hour, as triage always has.
 */
const PREVIEW_POLL_ATTEMPTS = 30;
const PREVIEW_POLL_MS = 60_000;

/**
 * The fix loop for an issue: push the fix branch, publish a preview release
 * for the reporter to try, and open the pull request. When each happens is
 * the agent's call, following the repository's fix policy (see
 * `fixPolicy`); how is fixed here. The branch is always `factory/fix-<n>`,
 * pushed and opened as the Factory App, and a new pull request is handed to
 * the author and reviewer personas like any other Factory pull request.
 */
export function useIssueFixTools(
	input: IssueInput,
	workspace: Workspace,
	issue: IssueTools,
): void {
	const workerEnv = env as unknown as WorkerEnv;
	const { owner, repo, defaultBranch } = input;
	const issueNumber = input.subject.number;
	const branch = fixBranchName(issueNumber);

	useTool({
		name: 'push_fix_branch',
		description: `Commit the changes in your checkout and push them to the fix branch \`${branch}\` on ${owner}/${repo}, replacing what it had. Only after the fix (and its test) pass. The branch is public: anyone can see it once pushed.`,
		timeoutMs: 15 * 60 * 1_000,
		input: v.object({
			commitMessage: v.pipe(
				v.string(),
				v.trim(),
				v.minLength(1),
				v.maxLength(5_000),
			),
		}),
		async run({ data }) {
			if (!workspace.ready || !(await workspace.hasCheckout())) {
				throw new Error(
					'You have no checkout. Call prepare_workspace and make the fix first.',
				);
			}
			const sandbox = workspace.sandbox();
			const changes = await workspaceHasChanges(sandbox, defaultBranch);
			if (!changes.dirty && !changes.diff) {
				throw new Error(
					`Your checkout has no changes from ${defaultBranch}. Make the fix first.`,
				);
			}
			const client = await issue.github();
			const token = await createScopedInstallationToken(
				credentialsFromWorkerEnv(workerEnv),
				input.installationId,
				{ contents: 'write' },
			);
			const pushed = await commitAndPush(sandbox, {
				owner,
				repo,
				branch,
				message: data.commitMessage,
				token,
				dirty: changes.dirty,
				// Attributed to the main App, which pushes it.
				committer: await gitIdentityFor({
					client,
					identity: (await resolveFactoryIdentities(workerEnv)).main,
				}),
			});
			if (!pushed.pushed) {
				throw new Error(`Couldn't push ${branch}: ${pushed.detail}`);
			}
			const sha = await getBranchHeadSha(client, owner, repo, branch);
			return {
				output: {
					branch,
					sha,
					compare_url: `https://github.com/${owner}/${repo}/compare/${branch}?expand=1`,
				},
			};
		},
	});

	useTool(
		defineTool({
			name: 'publish_preview_release',
			description: `Ask ${owner}/${repo}'s CI to publish a preview build of \`${branch}\` that the reporter can install, and wait for it (up to 30 minutes). Push the fix branch first. When it's available, write ${PREVIEW_PLACEHOLDER} in your comment where the install instructions go. Unavailable (not configured, a failed build, a timeout) is a normal outcome, not an error.`,
			durable: true,
			timeoutMs: 45 * 60 * 1_000,
			async run({ step }) {
				const unavailable = (detail: string) => ({
					output: { available: false, detail },
				});
				const triage = await issue.triageConfig();
				const preview = triage.previewRelease;
				if (!preview) {
					return unavailable(
						'This repository has no preview release workflow configured.',
					);
				}
				// Results are read against the exact commit pushed, so a later
				// push can never be mistaken for this preview.
				const sha = await step.do('resolve fix branch head', async () =>
					getBranchHeadSha(await issue.github(), owner, repo, branch),
				);
				if (!sha) return unavailable(`${branch} hasn't been pushed.`);
				const dispatch = await step.do('dispatch preview release', async () =>
					dispatchPreviewRelease(await issue.github(), {
						owner,
						repo,
						workflow: preview.workflow,
						// The workflow definition comes from the maintainer-controlled
						// default branch; only the branch to build is agent-authored.
						ref: defaultBranch,
						branch,
						issueNumber,
					}),
				);
				if (!dispatch.dispatched) return unavailable(dispatch.detail);

				for (let attempt = 1; attempt <= PREVIEW_POLL_ATTEMPTS; attempt += 1) {
					await new Promise((resolve) => setTimeout(resolve, PREVIEW_POLL_MS));
					const check = await step.do(
						`read preview release check ${attempt}`,
						async () =>
							findPreviewReleaseCheck(await issue.github(), owner, repo, sha, {
								checkName: preview.checkName,
								appSlug: preview.checkApp,
							}),
					);
					if (check?.status !== 'completed') continue;
					if (check.conclusion !== 'success') {
						return unavailable(
							`The preview release ${check.conclusion ?? 'did not succeed'}.`,
						);
					}
					// The check summary is built from agent-authored code, so it's
					// untrusted: only allowlisted package URLs survive, and they go
					// into the comment through Worker code, never through the model.
					const packages = parsePreviewReleasePayload(
						check.summary,
						preview.allowedHosts,
					);
					if (packages.length === 0) {
						return unavailable(
							'The preview release reported no usable packages.',
						);
					}
					const section = formatPreviewReleaseSection(packages);
					issue.setState((previous) => ({
						...previous,
						preview: { sha, section },
					}));
					return {
						output: {
							available: true,
							packages: packages.map((entry) => entry.name),
							note: `Write ${PREVIEW_PLACEHOLDER} in your comment where the install instructions go.`,
						},
					};
				}
				return unavailable('The preview release timed out.');
			},
		}),
	);

	useTool({
		name: 'get_pr_writing_guide',
		description: `How to write the title and body of a pull request on ${owner}/${repo}: Factory's requirements plus the repository's own pull request writing skill, if it has one. Read it before open_pull_request.`,
		async run() {
			const triage = await issue.triageConfig();
			const skill = triage.prWriterSkill
				? await readSkillSnapshot(
						await issue.github(),
						owner,
						repo,
						triage.prWriterSkill,
						defaultBranch,
					)
				: null;
			return {
				output: {
					requirements: prWritingInstructions(issueNumber),
					repository_skill: skill
						? { directory: skill.directory, files: skill.files }
						: null,
				},
			};
		},
	});

	useTool({
		name: 'open_pull_request',
		description: `Open a pull request from the pushed fix branch \`${branch}\` into ${defaultBranch} (or return the one already open). Follow get_pr_writing_guide for the title and body; the body always ends by closing #${issueNumber}. The pull request is labelled as a verified fix and handed to the author and reviewer personas.`,
		input: v.object({
			title: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200)),
			body: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(20_000)),
		}),
		async run({ data }) {
			const client = await issue.github();
			const head = await getBranchHeadSha(client, owner, repo, branch);
			if (!head) {
				throw new Error(
					`${branch} hasn't been pushed. Call push_fix_branch first.`,
				);
			}
			const existing = await findOpenPullRequest(client, owner, repo, branch);
			if (existing) {
				return { output: { ...existing, created: false } };
			}
			const triage = await issue.triageConfig();
			const pull = await createPullRequest(client, owner, repo, {
				head: branch,
				base: defaultBranch,
				title: data.title,
				body: withClosesLine(data.body, issueNumber),
			});
			const label = triage.labels.prFixVerified;
			await ensureLabelExists(
				client,
				owner,
				repo,
				label,
				labelAppearance(label, triage.labels),
			);
			await addIssueLabels(client, owner, repo, pull.number, [label]);
			if (triage.personas.authorLogin || triage.personas.reviewerLogin) {
				await handOffNewPullRequest(
					client,
					{ owner, repo, pullNumber: pull.number },
					triage.personas,
				);
			}
			return { output: { ...pull, created: true } };
		},
	});

	useTool({
		name: 'update_pull_request',
		description: `Edit the title or body of the fix's open pull request (from \`${branch}\`), for example to close another issue the fix also resolves (add \`Closes #<n>\`) or to describe new commits. Follow get_pr_writing_guide. The body always keeps closing #${issueNumber}. Acts only on this issue's own fix pull request.`,
		input: v.pipe(
			v.object({
				title: v.optional(
					v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200)),
				),
				body: v.optional(
					v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(20_000)),
				),
			}),
			v.check(
				(edit) => edit.title !== undefined || edit.body !== undefined,
				'Pass a new title, body, or both.',
			),
		),
		async run({ data }) {
			const client = await issue.github();
			const open = await findOpenPullRequest(client, owner, repo, branch);
			if (!open) {
				throw new Error(
					`No open pull request from ${branch}. Open one with open_pull_request.`,
				);
			}
			await client.rest.pulls.update({
				owner,
				repo,
				pull_number: open.number,
				...(data.title !== undefined ? { title: data.title } : {}),
				...(data.body !== undefined
					? { body: withClosesLine(data.body, issueNumber) }
					: {}),
			});
			return { output: { updated: true, number: open.number, url: open.url } };
		},
	});

	useTool({
		name: 'close_pull_request',
		description: `Close the fix's pull request (from \`${branch}\`) without merging, after commenting on it why. Only when a maintainer asks, or the fix turned out wrong or was superseded. The branch stays, so a new fix can be pushed and a new pull request opened later. Acts only on this issue's own fix pull request.`,
		input: v.object({
			comment: v.pipe(
				v.string(),
				v.trim(),
				v.minLength(1),
				v.maxLength(10_000),
			),
		}),
		async run({ data }) {
			const client = await issue.github();
			const open = await findOpenPullRequest(client, owner, repo, branch);
			if (!open) {
				return {
					output: {
						closed: false,
						reason: `No open pull request from ${branch}.`,
					},
				};
			}
			await client.rest.issues.createComment({
				owner,
				repo,
				issue_number: open.number,
				body: data.comment,
			});
			await client.rest.pulls.update({
				owner,
				repo,
				pull_number: open.number,
				state: 'closed',
			});
			return { output: { closed: true, number: open.number, url: open.url } };
		},
	});
}
