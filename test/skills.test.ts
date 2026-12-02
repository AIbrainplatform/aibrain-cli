import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GLOBAL_OPTIONS } from '../src/args.ts';
import { COMMANDS } from '../src/commands/index.ts';
import { SKILL_COMMAND_REFERENCES, SKILLS } from '../src/skills/content.ts';
import { renderSkill } from '../src/skills/render.ts';
import { createHarness, type Harness, type TestJson } from './harness.ts';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.cleanup();
});

function frontmatter(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  expect(match, 'SKILL.md must start with YAML frontmatter').toBeTruthy();
  const fields: Record<string, string> = {};
  for (const line of (match?.[1] ?? '').split('\n')) {
    const kv = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (kv) {
      fields[kv[1] as string] = kv[2] as string;
    }
  }
  return { fields, body: match?.[2] ?? '' };
}

describe('skills export', () => {
  it('writes agentskills-style SKILL.md files with valid frontmatter', async () => {
    const result = await h.run(['skills', 'export', '--dir', 'out', '--json']);
    expect(result.code).toBe(0);
    const dir = path.join(h.cwd, 'out');
    expect(result.envelope.data).toMatchObject({ format: 'agentskills', dir, dryRun: false });
    expect((await readdir(dir)).sort()).toEqual(SKILLS.map((s) => s.name).sort());
    for (const skill of SKILLS) {
      const text = await readFile(path.join(dir, skill.name, 'SKILL.md'), 'utf8');
      const { fields, body } = frontmatter(text);
      expect(fields.name).toBe(skill.name);
      expect(fields.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      const description = JSON.parse(fields.description as string) as string;
      expect(description.length).toBeGreaterThan(40);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(fields['allowed-tools']).toBeUndefined();
      expect(body.trim().length).toBeGreaterThan(200);
      expect(text).toContain('generator: aibrain-cli');
      expect(text).toContain('generator-version: "9.9.9-test"');
    }
  });

  it('claude format adds read-only allowed-tools; cursor format stays plain', async () => {
    const claude = await h.run(['skills', 'export', '--format', 'claude', '--dir', 'c']);
    expect(claude.code).toBe(0);
    const text = await readFile(path.join(h.cwd, 'c', 'aibrain', 'SKILL.md'), 'utf8');
    const tools = frontmatter(text).fields['allowed-tools'] as string;
    expect(tools).toContain('Bash(aibrain search:*)');
    expect(tools).toContain('Bash(aibrain approvals status:*)');
    for (const write of [
      'task',
      'calendar',
      'wiki',
      'crm',
      'gap',
      'agents steer',
      'login',
      'logout',
      'skills',
    ]) {
      expect(tools).not.toContain(`aibrain ${write}`);
    }
    await h.run(['skills', 'export', '--format', 'cursor', '--dir', 'cur']);
    const cursor = await readFile(path.join(h.cwd, 'cur', 'aibrain', 'SKILL.md'), 'utf8');
    expect(frontmatter(cursor).fields['allowed-tools']).toBeUndefined();
  });

  it('defaults the output directory from the format', async () => {
    await h.run(['skills', 'export', '--format', 'cursor']);
    expect(
      (await stat(path.join(h.cwd, '.cursor', 'skills', 'aibrain', 'SKILL.md'))).isFile(),
    ).toBe(true);
    await h.run(['skills', 'export']);
    expect((await stat(path.join(h.cwd, 'aibrain-skills', 'aibrain', 'SKILL.md'))).isFile()).toBe(
      true,
    );
  });

  it('rejects an unknown format with exit 2', async () => {
    expect((await h.run(['skills', 'export', '--format', 'vscode'])).code).toBe(2);
  });

  it('is idempotent, supports --dry-run, and never clobbers hand-written skills without --force', async () => {
    const dry = await h.run(['skills', 'export', '--dir', 'out', '--dry-run', '--json']);
    expect(dry.envelope.data.files.every((f: TestJson) => f.action === 'would_create')).toBe(true);
    await expect(readdir(path.join(h.cwd, 'out'))).rejects.toThrow();

    await h.run(['skills', 'export', '--dir', 'out']);
    const again = await h.run(['skills', 'export', '--dir', 'out', '--json']);
    expect(again.envelope.data.files.every((f: TestJson) => f.action === 'unchanged')).toBe(true);

    const mine = path.join(h.cwd, 'out', 'aibrain', 'SKILL.md');
    await writeFile(mine, '---\nname: aibrain\ndescription: "mine"\n---\nhand written\n');
    const skipped = await h.run(['skills', 'export', '--dir', 'out', '--json']);
    expect(skipped.envelope.data.files.find((f: TestJson) => f.skill === 'aibrain').action).toBe(
      'skipped_foreign',
    );
    expect(await readFile(mine, 'utf8')).toContain('hand written');
    const forced = await h.run(['skills', 'export', '--dir', 'out', '--force', '--json']);
    expect(forced.envelope.data.files.find((f: TestJson) => f.skill === 'aibrain').action).toBe(
      'updated',
    );
    expect(await readFile(mine, 'utf8')).toContain('generator: aibrain-cli');
  });

  it('updates its own older files in place', async () => {
    await h.run(['skills', 'export', '--dir', 'out']);
    const file = path.join(h.cwd, 'out', 'aibrain-delegate', 'SKILL.md');
    const text = await readFile(file, 'utf8');
    await writeFile(
      file,
      text.replace('generator-version: "9.9.9-test"', 'generator-version: "0.0.1"'),
    );
    const result = await h.run(['skills', 'export', '--dir', 'out', '--json']);
    expect(
      result.envelope.data.files.find((f: TestJson) => f.skill === 'aibrain-delegate').action,
    ).toBe('updated');
  });
});

describe('skills install', () => {
  it('requires an explicit target', async () => {
    const result = await h.run(['skills', 'install', '--json']);
    expect(result.code).toBe(2);
    expect(result.envelope.error.message).toContain('--target');
  });

  it('dry-run reports Claude (home) and Cursor (project) destinations and writes nothing', async () => {
    const result = await h.run(['skills', 'install', '--target', 'all', '--dry-run', '--json']);
    expect(result.code).toBe(0);
    const dirs = result.envelope.data.installs.map((i: TestJson) => i.dir);
    expect(dirs).toEqual([
      path.join(h.home, '.claude', 'skills'),
      path.join(h.cwd, '.cursor', 'skills'),
    ]);
    await expect(readdir(path.join(h.home, '.claude'))).rejects.toThrow();
    await expect(readdir(path.join(h.cwd, '.cursor'))).rejects.toThrow();
  });

  it('installs for Claude Code into ~/.claude/skills', async () => {
    const result = await h.run(['skills', 'install', '--target', 'claude', '--json']);
    expect(result.code).toBe(0);
    const text = await readFile(
      path.join(h.home, '.claude', 'skills', 'aibrain-propose-changes', 'SKILL.md'),
      'utf8',
    );
    expect(frontmatter(text).fields['allowed-tools']).toContain('Bash(aibrain get:*)');
  });

  it('installs for Cursor into ./.cursor/skills and honours --project for Claude', async () => {
    await h.run(['skills', 'install', '--target', 'cursor']);
    expect(
      (await stat(path.join(h.cwd, '.cursor', 'skills', 'aibrain', 'SKILL.md'))).isFile(),
    ).toBe(true);
    await h.run(['skills', 'install', '--target', 'claude', '--project']);
    expect(
      (await stat(path.join(h.cwd, '.claude', 'skills', 'aibrain', 'SKILL.md'))).isFile(),
    ).toBe(true);
    await expect(readdir(path.join(h.home, '.claude'))).rejects.toThrow();
  });

  it('leaves a user-authored skill of the same name alone', async () => {
    const dir = path.join(h.home, '.claude', 'skills', 'aibrain');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), 'custom');
    const result = await h.run(['skills', 'install', '--target', 'claude', '--json']);
    expect(
      result.envelope.data.installs[0].files.find((f: TestJson) => f.skill === 'aibrain').action,
    ).toBe('skipped_foreign');
    expect(await readFile(path.join(dir, 'SKILL.md'), 'utf8')).toBe('custom');
  });
});

describe('skill content', () => {
  const all = SKILLS.map((s) => renderSkill(s, 'agentskills', '1.0.0')).join('\n');

  it('teaches the safety rules: search first, approvals, idempotency, binding, privacy', () => {
    const lower = all.toLowerCase();
    expect(lower).toContain('search before you act');
    expect(lower).toContain('never bypass approvals');
    expect(lower).toContain('--operation-id');
    expect(lower).toContain('one workspace');
    expect(lower).toContain('privacy');
    expect(lower).toContain('exit 5');
    expect(lower).toContain('never claim a change is done');
    expect(lower).toContain('no last-write-wins');
  });

  it('never instructs agents to approve, decide or use other credentials', () => {
    expect(all).not.toMatch(/aibrain approvals (approve|decide|reject)/);
    expect(all).not.toMatch(/aib_(pat|oat|ort)_[A-Za-z0-9]/);
  });

  it('only mentions commands and flags that exist', () => {
    const specs = COMMANDS.map((spec) => spec);
    const lines = all
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('aibrain '));
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) {
      const tokens = line.replace(/#.*$/, '').trim().split(/\s+/).slice(1);
      const words: string[] = [];
      let spec: (typeof COMMANDS)[number] | undefined;
      for (const token of tokens) {
        if (token.startsWith('-') || token.startsWith('"') || token.startsWith('<')) break;
        words.push(token);
        spec = specs.find((s) => s.path.join(' ') === words.join(' ')) ?? spec;
        if (spec && spec.path.length === words.length) break;
      }
      expect(spec, `unknown command in skill line: ${line}`).toBeDefined();
      for (const flag of line.match(/--[a-z-]+/g) ?? []) {
        const name = flag.slice(2);
        expect(
          name in (spec?.options ?? {}) || name in GLOBAL_OPTIONS,
          `${flag} is not an option of "${spec?.path.join(' ')}" (line: ${line})`,
        ).toBe(true);
      }
    }
  });

  it('keeps the documented command list in sync with the registry', () => {
    const registry = COMMANDS.map((s) => s.path.join(' '));
    for (const reference of SKILL_COMMAND_REFERENCES) {
      expect(registry).toContain(reference);
    }
  });
});
