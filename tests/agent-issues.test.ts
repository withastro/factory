import { readFileSync } from 'node:fs';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import {
	categorizeIssueEvent,
	issueTriageRequestedEvent,
} from '../src/agent/categories.ts';
import {
	agentEventSchema,
	isIssueCategory,
	issueSessionId,
	subjectLabel,
} from '../src/agent/contracts.ts';
import { sessionKind } from '../src/agent/dash-contracts.ts';
import {
	decideIssueEvent,
	type IssueEventFacts,
} from '../src/agent/issue-events.ts';
import { skillDefinitionFromSnapshot } from '../src/agent/skill-definition.ts';
import {
	checkClassification,
	fixPolicy,
	ISSUE_STATUSES,
	issueStatusFromLabels,
	PREVIEW_PLACEHOLDER,
	renderIssueComment,
	withClosesLine,
} from '../src/agent/tools/issue-guards.ts';
import { createSkillSnapshot } from '../src/github/skill.ts';
import { DEFAULT_TRIAGE_LABELS } from '../src/triage/labels.ts';

const context = {
	deliveryId: 'delivery-7',
	installationId: 123,
	repositoryId: 456,
	owner: 'withastro',
	repo: 'astro',
	defaultBranch: 'main',
	repoIsPrivate: false,
};

const issue = {
	number: 42,
	title: 'Dev server crashes',
	html_url: 'https://github.com/withastro/astro/issues/42',
	state: 'open',
	body: 'Steps to reproduce',
	user: { login: 'reporter' },
	labels: [{ name: 'triage: fix pending' }, 'pkg: astro'],
	assignees: [{ login: 'matthewp' }, null],
};

describe('issue events', () => {
	it('categorizes issue activity into agent events for one session', () => {
		const opened = categorizeIssueEvent(
			'issues',
			{ action: 'opened', issue, sender: { login: 'reporter' } },
			context,
		);
		const comment = categorizeIssueEvent(
			'issue_comment',
			{
				action: 'created',
				issue,
				comment: { body: 'Still broken', user: { login: 'reporter' } },
			},
			{ ...context, deliveryId: 'delivery-8' },
		);
		if (opened.kind !== 'agent' || comment.kind !== 'agent') {
			throw new Error('expected agent events');
		}
		expect(opened.event.sessionId).toBe(issueSessionId(456, 42));
		expect(comment.event.sessionId).toBe(opened.event.sessionId);
		expect(opened.event.category).toBe('issue_opened');
		expect(comment.event.category).toBe('issue_comment');
		expect(v.safeParse(agentEventSchema, opened.event).success).toBe(true);
		expect(v.safeParse(agentEventSchema, comment.event).success).toBe(true);
		expect(opened.event.body).toContain('"pkg: astro"');
		expect(comment.event.body).toContain('Still broken');
	});

	it('ignores pull requests and other actions', () => {
		expect(
			categorizeIssueEvent(
				'issues',
				{ action: 'opened', issue: { ...issue, pull_request: {} } },
				context,
			).kind,
		).toBe('none');
		expect(
			categorizeIssueEvent('issues', { action: 'labeled', issue }, context)
				.kind,
		).toBe('none');
		expect(
			categorizeIssueEvent(
				'issue_comment',
				{ action: 'edited', issue },
				context,
			).kind,
		).toBe('none');
	});

	it('turns a triage persona assignment into a triage request', () => {
		const event = issueTriageRequestedEvent(context, {
			issue,
			sender: 'matthewp',
			persona: 'astro-triage',
		});
		expect(event.category).toBe('issue_triage_requested');
		expect(event.attributes).toMatchObject({
			assignee: 'astro-triage',
			sender: 'matthewp',
		});
		expect(event.body).toContain('Steps to reproduce');
		expect(v.safeParse(agentEventSchema, event).success).toBe(true);
	});

	it('labels issue subjects and kinds', () => {
		expect(subjectLabel({ type: 'issue', number: 42 })).toBe('issue #42');
		expect(isIssueCategory('issue_comment')).toBe(true);
		expect(isIssueCategory('dash_message')).toBe(false);
		for (const category of [
			'issue_opened',
			'issue_comment',
			'issue_triage_requested',
		]) {
			expect(sessionKind(category)).toBe('issue');
		}
	});
});

describe('which issue events reach the agent', () => {
	const facts = (overrides: Partial<IssueEventFacts>): IssueEventFacts => ({
		category: 'issue_comment',
		sessionExists: true,
		triageEnabled: true,
		triageLabel: null,
		failedLabel: DEFAULT_TRIAGE_LABELS.failed,
		failureCount: 0,
		...overrides,
	});

	it('delivers every event on an existing session, whatever the label', () => {
		for (const triageLabel of [
			null,
			DEFAULT_TRIAGE_LABELS.notActionable,
			DEFAULT_TRIAGE_LABELS.fixVerified,
			DEFAULT_TRIAGE_LABELS.skipped,
		]) {
			expect(decideIssueEvent(facts({ triageLabel }))).toEqual({
				deliver: true,
				startsSession: false,
			});
		}
		expect(decideIssueEvent(facts({ category: 'issue_closed' }))).toEqual({
			deliver: true,
			startsSession: false,
		});
	});

	it('starts sessions for new issues, reopens, and triage requests', () => {
		for (const category of [
			'issue_opened',
			'issue_reopened',
			'issue_triage_requested',
		] as const) {
			expect(
				decideIssueEvent(facts({ category, sessionExists: false })),
			).toEqual({ deliver: true, startsSession: true });
		}
	});

	it('starts a session from a comment only on an issue Factory worked on', () => {
		expect(decideIssueEvent(facts({ sessionExists: false }))).toMatchObject({
			deliver: false,
		});
		expect(
			decideIssueEvent(
				facts({
					sessionExists: false,
					triageLabel: DEFAULT_TRIAGE_LABELS.fixPending,
				}),
			),
		).toEqual({ deliver: true, startsSession: true });
		expect(
			decideIssueEvent(
				facts({ category: 'issue_closed', sessionExists: false }),
			),
		).toMatchObject({ deliver: false });
	});

	it('stops when triage is off or after three crashes', () => {
		expect(decideIssueEvent(facts({ triageEnabled: false }))).toMatchObject({
			deliver: false,
		});
		expect(
			decideIssueEvent(
				facts({
					triageLabel: DEFAULT_TRIAGE_LABELS.failed,
					failureCount: 3,
				}),
			),
		).toMatchObject({ deliver: false });
		// A maintainer clearing the label lets it run again.
		expect(
			decideIssueEvent(facts({ triageLabel: null, failureCount: 3 })),
		).toMatchObject({ deliver: true });
	});
});

describe('issue tool guards', () => {
	it('maps statuses to the configured triage labels', () => {
		for (const key of Object.values(ISSUE_STATUSES)) {
			expect(DEFAULT_TRIAGE_LABELS[key]).toMatch(/^triage: /);
		}
		expect(
			issueStatusFromLabels(
				['bug', 'triage: fix pending'],
				DEFAULT_TRIAGE_LABELS,
			),
		).toBe('fix_pending');
		expect(
			issueStatusFromLabels(['triage: in progress'], DEFAULT_TRIAGE_LABELS),
		).toBe('in_progress');
		expect(issueStatusFromLabels(['bug'], DEFAULT_TRIAGE_LABELS)).toBeNull();
	});

	it('derives the fix policy from the triage settings', () => {
		expect(fixPolicy({ autoPrOnFix: true, previewRelease: {} })).toBe(
			'open-pull-request',
		);
		expect(fixPolicy({ autoPrOnFix: false, previewRelease: {} })).toBe(
			'preview-release',
		);
		expect(fixPolicy({ autoPrOnFix: false })).toBe('push-branch');
	});

	it('fills in preview instructions only when a preview exists', () => {
		const body = `Found a fix.\n\n${PREVIEW_PLACEHOLDER}\n\n<details>…</details>`;
		expect(renderIssueComment(body, '### Try this fix')).toBe(
			'Found a fix.\n\n### Try this fix\n\n<details>…</details>',
		);
		expect(() => renderIssueComment(body, null)).toThrow(/no preview/);
		expect(renderIssueComment('Plain', null)).toBe('Plain');
	});

	it('makes sure a fix pull request closes its issue', () => {
		expect(withClosesLine('Fixes the crash.', 42)).toBe(
			'Fixes the crash.\n\nCloses #42',
		);
		expect(withClosesLine('Body\n\nCloses #42', 42)).toBe('Body\n\nCloses #42');
		expect(withClosesLine('Fixes #42', 42)).toBe('Fixes #42');
		expect(withClosesLine('Closes #420', 42)).toContain('\n\nCloses #42');
	});

	it('checks classification against the repository labels', () => {
		const available = {
			priority: ['- P2: has workaround', '- P3: minor'],
			packages: ['pkg: astro', 'pkg: svelte'],
		};
		expect(
			checkClassification(
				{ priority: '- P3: minor', packages: ['pkg: astro'] },
				available,
			),
		).toBeUndefined();
		expect(
			checkClassification({ priority: 'P0', packages: [] }, available),
		).toMatch(/not a priority label/);
		expect(
			checkClassification(
				{ priority: null, packages: ['pkg: vue'] },
				available,
			),
		).toMatch(/pkg: vue/);
	});
});

describe('bundled issue skill', () => {
	// Read from disk: the `.md` import in src/agent/skill.ts is resolved by
	// the Worker build's vite plugin and isn't available here.
	const skill = readFileSync('skills/github-issue/skill.md', 'utf8');
	const snapshot = createSkillSnapshot('.agents/skills/github-issue', {
		'SKILL.md': skill,
	});

	it('is a valid skill named after its directory', () => {
		expect(snapshot.name).toBe('github-issue');
		const definition = skillDefinitionFromSnapshot(snapshot);
		expect(definition.instructions.startsWith('# GitHub Issue')).toBe(true);
	});

	it('names every tool and status the agent has', () => {
		for (const name of [
			'get_issue',
			'prepare_workspace',
			'comment_on_issue',
			'set_issue_status',
			'label_issue',
			'push_fix_branch',
			'publish_preview_release',
			'get_pr_writing_guide',
			'open_pull_request',
			'close_issue',
			'reopen_issue',
			PREVIEW_PLACEHOLDER,
			...Object.keys(ISSUE_STATUSES),
		]) {
			expect(skill).toContain(name);
		}
	});
});
