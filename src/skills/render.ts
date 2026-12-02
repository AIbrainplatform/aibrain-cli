import { SKILLS, type SkillDefinition } from './content.ts';

export const SKILL_FORMATS = ['agentskills', 'claude', 'cursor'] as const;
export type SkillFormat = (typeof SKILL_FORMATS)[number];

export const GENERATOR_MARKER = 'aibrain-cli';

/**
 * Claude Code `allowed-tools` pre-approves local shell commands in the user's harness only. It is
 * restricted to read-only commands so every write still prompts, and it never widens what the
 * AI Brain server allows.
 */
const CLAUDE_ALLOWED_TOOLS = [
  'Bash(aibrain status:*)',
  'Bash(aibrain whoami:*)',
  'Bash(aibrain search:*)',
  'Bash(aibrain get:*)',
  'Bash(aibrain list:*)',
  'Bash(aibrain approvals status:*)',
].join(' ');

export function renderSkill(skill: SkillDefinition, format: SkillFormat, version: string): string {
  const lines = [
    '---',
    `name: ${skill.name}`,
    `description: ${JSON.stringify(skill.description)}`,
    'compatibility: Requires the aibrain CLI (Node.js 22+) and network access to an AI Brain API.',
    'metadata:',
    `  generator: ${GENERATOR_MARKER}`,
    `  generator-version: ${JSON.stringify(version)}`,
    '  grants: none (workflow guidance only; server policy always wins)',
  ];
  if (format === 'claude') {
    lines.push(`allowed-tools: ${CLAUDE_ALLOWED_TOOLS}`);
  }
  lines.push('---', '', skill.body.trimEnd(), '');
  return lines.join('\n');
}

export function renderPack(
  format: SkillFormat,
  version: string,
): { name: string; relativePath: string; content: string }[] {
  return SKILLS.map((skill) => ({
    name: skill.name,
    relativePath: `${skill.name}/SKILL.md`,
    content: renderSkill(skill, format, version),
  }));
}

export function isGeneratedByUs(content: string): boolean {
  return new RegExp(`^\\s{2}generator: ${GENERATOR_MARKER}\\s*$`, 'm').test(content);
}
