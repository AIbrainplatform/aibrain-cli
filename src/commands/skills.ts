import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { usageError } from '../errors.ts';
import { isGeneratedByUs, renderPack, SKILL_FORMATS, type SkillFormat } from '../skills/render.ts';
import { boolOpt, type CommandSpec, type RunEnv, stringOpt } from './types.ts';

export type SkillFileResult = {
  path: string;
  skill: string;
  action: 'created' | 'updated' | 'unchanged' | 'skipped_foreign' | 'would_create' | 'would_update';
};

async function writePack(
  env: RunEnv,
  dir: string,
  format: SkillFormat,
  opts: { dryRun: boolean; force: boolean },
): Promise<SkillFileResult[]> {
  const results: SkillFileResult[] = [];
  for (const file of renderPack(format, env.ctx.version)) {
    const target = path.join(dir, file.relativePath);
    const existing = await readFile(target, 'utf8').catch(() => undefined);
    let action: SkillFileResult['action'];
    if (existing === undefined) {
      action = opts.dryRun ? 'would_create' : 'created';
    } else if (existing === file.content) {
      action = 'unchanged';
    } else if (!opts.force && !isGeneratedByUs(existing)) {
      // Never clobber a skill the user wrote themselves.
      action = 'skipped_foreign';
    } else {
      action = opts.dryRun ? 'would_update' : 'updated';
    }
    if (!opts.dryRun && (action === 'created' || action === 'updated')) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.content, 'utf8');
    }
    results.push({ path: target, skill: file.name, action });
  }
  return results;
}

function parseFormat(raw: string | undefined): SkillFormat {
  const value = raw ?? 'agentskills';
  if (!(SKILL_FORMATS as readonly string[]).includes(value)) {
    throw usageError(`--format must be one of: ${SKILL_FORMATS.join(', ')}.`);
  }
  return value as SkillFormat;
}

function summarize(results: SkillFileResult[]): string {
  return results.map((r) => `${r.action.padEnd(16)} ${r.path}`).join('\n');
}

const DEFAULT_EXPORT_DIR: Record<SkillFormat, string> = {
  agentskills: 'aibrain-skills',
  claude: path.join('.claude', 'skills'),
  cursor: path.join('.cursor', 'skills'),
};

export const skillsExportCommand: CommandSpec = {
  path: ['skills', 'export'],
  summary: 'Write the portable aibrain skill pack (SKILL.md files) to a directory.',
  usage: 'skills export [--dir path] [--format agentskills|claude|cursor] [--force]',
  layer: 0,
  auth: 'none',
  options: {
    dir: {
      type: 'string',
      valueName: 'path',
      description: 'Output directory (default depends on --format).',
    },
    format: {
      type: 'string',
      valueName: 'fmt',
      description: 'agentskills (generic, default), claude (adds read-only allowed-tools), cursor.',
    },
    force: { type: 'boolean', description: 'Overwrite SKILL.md files this tool did not generate.' },
    'dry-run': { type: 'boolean', description: 'Show what would be written without writing.' },
  },
  examples: [
    'aibrain skills export --format cursor',
    'aibrain skills export --dir ./vendor/skills',
  ],
  details:
    'Skills are workflow guidance only. They teach an agent how to use aibrain safely and never grant access: the server enforces policy, ACLs and approvals regardless of what a skill says.',
  run: async (env) => {
    const format = parseFormat(stringOpt(env.args, 'format'));
    const dir = path.resolve(env.ctx.cwd, stringOpt(env.args, 'dir') ?? DEFAULT_EXPORT_DIR[format]);
    const dryRun = boolOpt(env.args, 'dry-run');
    const files = await writePack(env, dir, format, { dryRun, force: boolOpt(env.args, 'force') });
    return { data: { format, dir, dryRun, files }, text: summarize(files) };
  },
};

const INSTALL_TARGETS = ['claude', 'cursor', 'all'] as const;

export const skillsInstallCommand: CommandSpec = {
  path: ['skills', 'install'],
  summary:
    'Install the skill pack for Claude Code (~/.claude/skills) and/or Cursor (.cursor/skills).',
  usage: 'skills install --target claude|cursor|all [--project] [--dry-run] [--force]',
  layer: 0,
  auth: 'none',
  options: {
    target: {
      type: 'string',
      valueName: 'claude|cursor|all',
      description: 'Which harness to install for (required).',
    },
    project: {
      type: 'boolean',
      description: 'Install Claude skills into ./.claude/skills instead of ~/.claude/skills.',
    },
    'dry-run': { type: 'boolean', description: 'Show what would be written without writing.' },
    force: { type: 'boolean', description: 'Overwrite SKILL.md files this tool did not generate.' },
  },
  examples: [
    'aibrain skills install --target claude --dry-run',
    'aibrain skills install --target cursor',
  ],
  details:
    'Claude Code reads user skills from ~/.claude/skills (or ./.claude/skills with --project). Cursor reads project skills from ./.cursor/skills, so run the Cursor install from your project root. Existing hand-written skills are never overwritten without --force.',
  run: async (env) => {
    const target = stringOpt(env.args, 'target');
    if (!target || !(INSTALL_TARGETS as readonly string[]).includes(target)) {
      throw usageError(
        `--target is required: ${INSTALL_TARGETS.join(' | ')}.`,
        'Use --dry-run first to see where files would go.',
      );
    }
    const dryRun = boolOpt(env.args, 'dry-run');
    const force = boolOpt(env.args, 'force');
    const installs: { harness: 'claude' | 'cursor'; dir: string }[] = [];
    if (target === 'claude' || target === 'all') {
      installs.push({
        harness: 'claude',
        dir: boolOpt(env.args, 'project')
          ? path.join(env.ctx.cwd, '.claude', 'skills')
          : path.join(env.ctx.homedir, '.claude', 'skills'),
      });
    }
    if (target === 'cursor' || target === 'all') {
      installs.push({ harness: 'cursor', dir: path.join(env.ctx.cwd, '.cursor', 'skills') });
    }
    const results: { harness: string; dir: string; files: SkillFileResult[] }[] = [];
    for (const install of installs) {
      results.push({
        harness: install.harness,
        dir: install.dir,
        files: await writePack(env, install.dir, install.harness, { dryRun, force }),
      });
    }
    const text = results.map((r) => `${r.harness} -> ${r.dir}\n${summarize(r.files)}`).join('\n\n');
    return { data: { dryRun, installs: results }, text };
  },
};
