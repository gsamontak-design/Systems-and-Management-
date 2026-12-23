import { describe, expect, it } from 'vitest';
import { aiAppSetup } from '../src/security/aiAppSetup.js';

describe('655: what to paste into the AI app', () => {
  it('writes the settings for each app, with the key and never a login', () => {
    const o = { node: '/A pp/node', script: '/A pp/mcp.mjs', workspace: '/Da "ta"/SAM', key: 'k1' };
    const s = aiAppSetup(o);
    expect(JSON.parse(s.claudeDesktop)).toEqual({
      mcpServers: {
        sam: {
          command: '/A pp/node',
          args: ['/A pp/mcp.mjs', '--workspace', '/Da "ta"/SAM', '--client', 'Claude Desktop'],
          env: { SAM_KEY: 'k1' },
        },
      },
    });
    expect(s.claudeDesktop).toContain('\n  "mcpServers"');
    expect(s.codex).toBe(
      [
        '[mcp_servers.sam]',
        'command = "/A pp/node"',
        'args = ["/A pp/mcp.mjs","--workspace","/Da \\"ta\\"/SAM","--client","Codex"]',
        'env = { SAM_KEY = "k1" }',
      ].join('\n'),
    );
  });
});
