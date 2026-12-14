import type { SkillDefinition } from '@flue/runtime';
import { parseSkillMetadata, type SkillSnapshot } from '../github/skill.ts';

/** A skill snapshot as a Flue skill definition, for `useSkill`. */
export function skillDefinitionFromSnapshot(
	snapshot: SkillSnapshot,
): SkillDefinition {
	const source = snapshot.files['SKILL.md'];
	if (!source) throw new Error(`${snapshot.directory}/SKILL.md is required.`);
	const metadata = parseSkillMetadata(source);
	const files: Record<string, string> = {};
	for (const [path, content] of Object.entries(snapshot.files)) {
		if (path !== 'SKILL.md') files[path] = content;
	}
	return {
		name: metadata.name,
		description: metadata.description,
		instructions: stripFrontmatter(source),
		...(Object.keys(files).length > 0 ? { files } : {}),
	};
}

export function stripFrontmatter(source: string): string {
	return source.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim();
}
