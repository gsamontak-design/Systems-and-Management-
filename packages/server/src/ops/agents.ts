import {
  addAgentTable,
  agentTables,
  setAgentTableLimit,
  connectApp,
  decideAiRequest,
  deleteAgent,
  deleteSkill,
  getAgent,
  getAgentRun,
  listAgentRuns,
  listAgents,
  listConnectedApps,
  listSkills,
  listToolRules,
  READY_AGENTS,
  refreshApp,
  removeApp,
  saveAgent,
  saveAgentNotes,
  saveSkill,
  setToolRule,
  startAgent,
  type McpDeps,
} from '@sam/core';
import { as, bool, modelOf, num, obj, optStr, str, type Operation } from '../opkit.js';
import type { AppOptions } from '../api.js';

/** How connected apps are reached; tests hand in their own fetch. */
export const mcpDeps = (options: AppOptions): McpDeps =>
  options.fetch === undefined ? {} : { fetch: options.fetch };

/**
 * AI agents, their skills and rules, and the other apps they can use. What agents found is
 * read from every record, so seeing it takes the same permission as making automations.
 */
export const agentOps: Record<string, Operation> = {
  aiAgents: { permission: 'automate', reads: true, run: (c) => listAgents(c) },
  aiAgent: {
    permission: 'automate',
    reads: true,
    run: (c, a) => {
      const agent = getAgent(c, str(a, 'id'));
      return { agent, runs: listAgentRuns(c, agent.id) };
    },
  },
  aiAgentRun: {
    permission: 'automate',
    reads: true,
    run: (c, a) => getAgentRun(c, str(a, 'id')),
  },
  readyAgents: { permission: 'automate', reads: true, run: () => READY_AGENTS },
  saveAiAgent: {
    permission: 'automate',
    run: (c, a) => saveAgent(c, obj(a, 'agent'), optStr(a, 'id')),
  },
  saveAiAgentNotes: {
    permission: 'automate',
    run: (c, a) => saveAgentNotes(c, str(a, 'id'), a.notes),
  },
  deleteAiAgent: {
    permission: 'automate',
    run: (c, a) => {
      deleteAgent(c, str(a, 'id'), { tables: a.tables === true });
    },
  },
  agentTables: { permission: 'automate', reads: true, run: (c, a) => agentTables(c, str(a, 'id')) },
  addAgentTable: {
    permission: 'automate',
    run: (c, a) =>
      addAgentTable(c, str(a, 'id'), {
        name: str(a, 'name'),
        columns: as(a.columns),
        rowLimit: num(a, 'rowLimit'),
      }),
  },
  setAgentTableLimit: {
    permission: 'automate',
    run: (c, a) => {
      setAgentTableLimit(c, str(a, 'id'), num(a, 'rowLimit'));
    },
  },
  /** Starts it and answers at once; the screen looks at the run to see how it goes. */
  runAiAgent: {
    permission: 'automate',
    run: (c, a, { user, options, registry }) =>
      startAgent(
        c,
        { model: modelOf(options), registry, mcp: mcpDeps(options) },
        { agentId: str(a, 'id'), by: 'person', byName: user.name },
      ).run,
  },
  aiSkills: { permission: 'automate', reads: true, run: (c) => listSkills(c) },
  saveAiSkill: {
    permission: 'automate',
    run: (c, a) => saveSkill(c, obj(a, 'skill'), optStr(a, 'id')),
  },
  deleteAiSkill: {
    permission: 'automate',
    run: (c, a) => {
      deleteSkill(c, str(a, 'id'));
    },
  },
  aiToolRules: { permission: 'automate', reads: true, run: (c) => listToolRules(c) },
  setAiToolRule: {
    permission: 'configure',
    run: (c, a) => setToolRule(c, str(a, 'tool'), a.rule),
  },
  connectedApps: { permission: 'manage_team', reads: true, run: (c) => listConnectedApps(c) },
  connectApp: {
    permission: 'manage_team',
    run: (c, a, { user, options }) => connectApp(c, mcpDeps(options), obj(a, 'app'), user),
  },
  refreshConnectedApp: {
    permission: 'manage_team',
    run: (c, a, { user, options }) => refreshApp(c, mcpDeps(options), str(a, 'id'), user),
  },
  removeConnectedApp: {
    permission: 'manage_team',
    run: (c, a, { user }) => {
      removeApp(c, str(a, 'id'), user);
    },
  },
  /** A yes or no to anything an AI asked for. */
  decideChange: {
    permission: 'write',
    run: (c, a, { user, options, registry }) =>
      decideAiRequest(c, registry, mcpDeps(options), str(a, 'id'), {
        approve: bool(a, 'approve'),
        by: user,
      }),
  },
};
