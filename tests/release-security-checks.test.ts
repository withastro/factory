import { describe, expect, it, vi } from 'vitest';
import type { InstallationClient } from '../src/github/client.ts';
import {
	behindBaseCheckOutput,
	completeReleaseSecurityChecks,
	startReleaseSecurityCheck,
} from '../src/release-security/checks.ts';
import { compareContainsBase } from '../src/release-security/github.ts';

const input = {
	owner: 'withastro',
	repo: 'astro',
	pullNumber: 123,
	pullUrl: 'https://github.com/withastro/astro/pull/123',
	headSha: 'a'.repeat(40),
	deliveryId: 'delivery-id',
	mode: 'release' as const,
	trigger: 'pull-request' as const,
};

function createClient(
	checks: Array<{ id: number; external_id: string; status: string }> = [],
) {
	const listForRef = vi.fn(async () => ({ data: { check_runs: checks } }));
	const create = vi.fn(async () => ({ data: { id: 42 } }));
	const update = vi.fn(async () => ({ data: { id: 42 } }));
	return {
		client: {
			rest: { checks: { listForRef, create, update } },
		} as unknown as InstallationClient,
		create,
		update,
	};
}

describe('release security checks', () => {
	it('creates a delivery-correlated check', async () => {
		const { client, create } = createClient();
		await expect(startReleaseSecurityCheck(client, input)).resolves.toBe(42);
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({
				name: 'Astro release security review',
				head_sha: input.headSha,
				external_id: input.deliveryId,
			}),
		);
	});

	it.each([
		['PASS', 'success'],
		['BLOCK', 'failure'],
		['INCOMPLETE', 'failure'],
	] as const)('completes %s fail-closed as %s', async (verdict, conclusion) => {
		const { client, update } = createClient();
		await completeReleaseSecurityChecks(
			client,
			input,
			{ verdict, reviewedSha: input.headSha },
			[42],
		);
		expect(update).toHaveBeenCalledWith(
			expect.objectContaining({ conclusion, check_run_id: 42 }),
		);
	});

	it('reports a release branch behind its base plainly, still failing', async () => {
		const { client, update } = createClient();
		const target = {
			headRef: 'changeset-release/main',
			headSha: 'c8d2040ab19dec10ce782554552c12dd7a53b080',
			baseRef: 'main',
			baseSha: 'a41bed2d5dc202a17f3b8766083438bf0ee01e44',
		};
		await completeReleaseSecurityChecks(
			client,
			input,
			{ verdict: 'INCOMPLETE', reviewedSha: input.headSha },
			[42],
			behindBaseCheckOutput(target),
		);
		const call = (
			update.mock.calls[0] as unknown as [Record<string, unknown>]
		)[0];
		expect(call).toMatchObject({ conclusion: 'failure', check_run_id: 42 });
		const output = call.output as { title: string; summary: string };
		expect(output.title).toBe('Release branch is behind main');
		expect(output.summary).toContain(target.baseSha);
		expect(output.summary).not.toContain('withheld');
	});

	it('treats only ahead or identical heads as containing the base', () => {
		expect(compareContainsBase('ahead')).toBe(true);
		expect(compareContainsBase('identical')).toBe(true);
		expect(compareContainsBase('behind')).toBe(false);
		expect(compareContainsBase('diverged')).toBe(false);
	});
});
