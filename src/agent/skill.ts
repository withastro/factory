import issueSkillMd from '../../skills/github-issue/skill.md';
import skillMd from '../../skills/security-advisory/skill.md';
import { createSkillSnapshot, type SkillSnapshot } from '../github/skill.ts';

/**
 * The bundled advisory skill. Stored as `skill.md` rather than `SKILL.md` so
 * the Flue Vite plugin imports it as plain text; it's turned into a skill
 * definition here instead, which lets a repository override (read from
 * GitHub as a snapshot) take the same path.
 */
export function bundledAdvisorySkill(): SkillSnapshot {
	return createSkillSnapshot('.agents/skills/security-advisory', {
		'SKILL.md': skillMd,
	});
}

/**
 * The bundled issue skill: how Factory handles activity on an issue —
 * statuses, comments, the fix loop. The investigation itself follows the
 * repository's triage skill, mounted in the checkout.
 */
export function bundledIssueSkill(): SkillSnapshot {
	return createSkillSnapshot('.agents/skills/github-issue', {
		'SKILL.md': issueSkillMd,
	});
}
