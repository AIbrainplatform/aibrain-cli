import { loginCommand, logoutCommand, statusCommand, whoamiCommand } from './auth.ts';
import {
  agentsGetCommand,
  agentsListCommand,
  agentsSteerCommand,
  approvalsStatusCommand,
  assistantAskCommand,
} from './orchestrate.ts';
import {
  calendarProposeCommand,
  crmProposeCommand,
  gapFlagCommand,
  taskCreateCommand,
  taskUpdateCommand,
  wikiProposePatchCommand,
} from './propose.ts';
import { getCommand, listCommand, searchCommand } from './read.ts';
import { skillsExportCommand, skillsInstallCommand } from './skills.ts';
import type { CommandSpec } from './types.ts';

/** Display order is the order of the help overview. */
export const COMMANDS: readonly CommandSpec[] = [
  // Reads (D296 layer 1)
  searchCommand,
  getCommand,
  listCommand,
  approvalsStatusCommand,
  // Proposals (D296 layer 1; may park for approval -> exit 5)
  taskCreateCommand,
  taskUpdateCommand,
  calendarProposeCommand,
  wikiProposePatchCommand,
  crmProposeCommand,
  gapFlagCommand,
  // Delegation (D296 layer 2)
  assistantAskCommand,
  agentsListCommand,
  agentsGetCommand,
  agentsSteerCommand,
  // Local: auth and skills
  loginCommand,
  logoutCommand,
  whoamiCommand,
  statusCommand,
  skillsExportCommand,
  skillsInstallCommand,
];

export const COMMAND_GROUPS: readonly { title: string; paths: string[] }[] = [
  { title: 'Read', paths: ['search', 'get', 'list', 'approvals status'] },
  {
    title: 'Propose changes (may wait for human approval)',
    paths: [
      'task create',
      'task update',
      'calendar propose',
      'wiki propose-patch',
      'crm propose',
      'gap flag',
    ],
  },
  { title: 'Delegate', paths: ['assistant ask', 'agents list', 'agents get', 'agents steer'] },
  {
    title: 'Account',
    paths: ['login', 'logout', 'whoami', 'status'],
  },
  { title: 'Agent skills', paths: ['skills export', 'skills install'] },
];
