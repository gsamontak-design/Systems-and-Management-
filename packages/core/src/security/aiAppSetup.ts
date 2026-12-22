/** What to paste into an AI app's settings so it can start SAM's connector with its key. */
export function aiAppSetup(o: { node: string; script: string; workspace: string; key: string }): {
  claudeDesktop: string;
  codex: string;
} {
  const args = (app: string) => [o.script, '--workspace', o.workspace, '--client', app];
  return {
    claudeDesktop: JSON.stringify(
      {
        mcpServers: {
          sam: { command: o.node, args: args('Claude Desktop'), env: { SAM_KEY: o.key } },
        },
      },
      null,
      2,
    ),
    codex: [
      '[mcp_servers.sam]',
      `command = ${JSON.stringify(o.node)}`,
      `args = ${JSON.stringify(args('Codex'))}`,
      `env = { SAM_KEY = ${JSON.stringify(o.key)} }`,
    ].join('\n'),
  };
}
