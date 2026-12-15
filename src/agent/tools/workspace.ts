import { env } from 'cloudflare:workers';
import {
	defineTool,
	usePersistentState,
	useSandbox,
	useTool,
} from '@flue/runtime';
import type { WorkerEnv } from '../../env.ts';
import {
	createScopedInstallationToken,
	credentialsFromWorkerEnv,
} from '../../github/client.ts';
import type { SkillSnapshot } from '../../github/skill.ts';
import {
	destroyTriageSandbox,
	ensureTriageWorkspace,
	getTriageSandbox,
	REPO_DIR,
	runCheckoutCommands,
	setupTriageWorkspace,
	triageAgentSandbox,
} from '../../triage/sandbox.ts';
import {
	BUILD_TIMEOUT_SECONDS,
	INSTALL_TIMEOUT_SECONDS,
} from '../../triage/sandbox-utils.ts';
import { type FactoryAgentInput, sessionSandboxId } from '../contracts.ts';

/** The local branch the checkout sits on, so it isn't detached. Never pushed. */
function workBranch(sessionId: string): string {
	return `factory/${sessionId.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-')}`.slice(
		0,
		100,
	);
}

export interface WorkspaceOptions {
	/** The local branch the checkout sits on; pushed as-is by issue sessions. */
	branch?: string;
	/**
	 * Repository skills to mount in the checkout (read fresh each time), so
	 * they're discovered as workspace skills. Kept out of git.
	 */
	skills?: () => Promise<SkillSnapshot[]>;
	/** Runs when the agent starts preparing a workspace. */
	onPrepare?: () => Promise<void>;
}

export interface Workspace {
	ready: boolean;
	/** The session's sandbox, for Worker code that acts on the checkout. */
	sandbox(): ReturnType<typeof getTriageSandbox>;
	/** Whether the checkout is still there (the container can be replaced). */
	hasCheckout(): Promise<boolean>;
	/** Tear the sandbox down; the next `prepare_workspace` starts fresh. */
	release(): Promise<void>;
}

/**
 * The agent's repository checkout. The sandbox is attached only after the
 * agent calls `prepare_workspace`, so events that don't need code (a
 * question in the dash, a reporter's thank-you) never start a container.
 *
 * Like the old advisory pipeline, the sandbox holds no credentials: public
 * repositories clone anonymously, and private ones clone once with a
 * short-lived read token that isn't persisted.
 */
export function useWorkspace(
	input: FactoryAgentInput,
	options: WorkspaceOptions = {},
): Workspace {
	const workerEnv = env as unknown as WorkerEnv;
	const [ready, setReady] = usePersistentState('workspaceReady', false);
	const sandbox = () =>
		getTriageSandbox(workerEnv, sessionSandboxId(input.sessionId));

	if (ready) {
		useSandbox(triageAgentSandbox(sandbox()), { cwd: REPO_DIR });
	}

	useTool(
		defineTool({
			name: 'prepare_workspace',
			description: `Clone ${input.owner}/${input.repo} at its default branch (${input.defaultBranch}) into your sandbox at ${REPO_DIR}, install dependencies, and build it. Gives you a shell in the checkout. Takes a few minutes; call it once, before you read code or reproduce anything.`,
			durable: true,
			timeoutMs: 60 * 60 * 1_000,
			async run({ step }) {
				const onPrepare = options.onPrepare;
				if (onPrepare) {
					await step.do('mark in progress', async () => {
						await onPrepare();
						return true;
					});
				}
				const skills = options.skills;
				const mounted = skills
					? await step.do('read repository skills', skills)
					: [];
				const setup = async () => {
					const cloneToken = input.repoIsPrivate
						? await createScopedInstallationToken(
								credentialsFromWorkerEnv(workerEnv),
								input.installationId,
								{ contents: 'read' },
							)
						: undefined;
					await setupTriageWorkspace(sandbox(), {
						owner: input.owner,
						repo: input.repo,
						defaultBranch: input.defaultBranch,
						fixBranch: options.branch ?? workBranch(input.sessionId),
						skills: mounted,
						cloneToken,
					});
				};
				await step.do('clone', async () => {
					await ensureTriageWorkspace(sandbox(), setup);
					return true;
				});
				if (input.installCommand.length > 0) {
					await step.do('install', async () => {
						await ensureTriageWorkspace(sandbox(), setup);
						await runCheckoutCommands(
							sandbox(),
							'install',
							input.installCommand,
							INSTALL_TIMEOUT_SECONDS,
						);
						return true;
					});
				}
				if (input.buildCommand.length > 0) {
					await step.do('build', async () => {
						const recovered = await ensureTriageWorkspace(sandbox(), setup);
						if (recovered && input.installCommand.length > 0) {
							await runCheckoutCommands(
								sandbox(),
								'install',
								input.installCommand,
								INSTALL_TIMEOUT_SECONDS,
							);
						}
						await runCheckoutCommands(
							sandbox(),
							'build',
							input.buildCommand,
							BUILD_TIMEOUT_SECONDS,
						);
						return true;
					});
				}
				setReady(true);
				return {
					output: {
						ready: true,
						checkout: REPO_DIR,
						branch: input.defaultBranch,
						installed: input.installCommand.length > 0,
						built: input.buildCommand.length > 0,
						skills: mounted.map((skill) => skill.directory),
						note: 'Your shell tools now run in the checkout. Put scratch projects under /tmp, never inside the checkout.',
					},
				};
			},
		}),
	);

	return {
		ready,
		sandbox,
		async hasCheckout() {
			const result = await sandbox().exec(`test -d ${REPO_DIR}/.git`);
			return result.exitCode === 0;
		},
		async release() {
			if (!ready) return;
			await destroyTriageSandbox(sandbox());
			setReady(false);
		},
	};
}
