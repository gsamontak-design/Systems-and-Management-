import { expect, it } from 'vitest';
import { n8nWorkflow } from '../src/n8nFile.js';

it('makes a workflow n8n can open, with no key in it', () => {
  const made = JSON.parse(n8nWorkflow(null)) as {
    nodes: { name: string; type: string; parameters: Record<string, unknown> }[];
    connections: Record<string, { main: { node: string }[][] }>;
  };
  const names = made.nodes.map((n) => n.name);
  // Every line goes from one box to another that is there.
  for (const [from, to] of Object.entries(made.connections)) {
    expect(names).toContain(from);
    for (const t of to.main.flat()) expect(names).toContain(t.node);
  }
  const send = made.nodes.find((n) => n.type.endsWith('.httpRequest'))?.parameters;
  expect(send).toMatchObject({
    method: 'POST',
    url: 'PASTE THE ADDRESS FROM SAM',
    headerParameters: {
      parameters: [{ name: 'X-SAM-Signature', value: 'PASTE THE KEY FROM SAM' }],
    },
  });
  expect(JSON.parse(send?.jsonBody as string)).toHaveProperty('email');
  expect(n8nWorkflow('https://x.example/hooks/1')).toContain('"url": "https://x.example/hooks/1"');
});
