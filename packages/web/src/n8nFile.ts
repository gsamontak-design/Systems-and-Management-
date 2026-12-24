/**
 * A ready-made n8n workflow with both directions in it: news from SAM comes in at a webhook,
 * and a request sends a person to SAM. It never holds a key: the person pastes that in n8n.
 */
export function n8nWorkflow(address: string | null): string {
  const example = { email: 'ann@example.com', first_name: 'Ann', last_name: 'Lee' };
  const next = (node: string) => ({ main: [[{ node, type: 'main', index: 0 }]] });
  const node = (
    id: string,
    name: string,
    type: string,
    typeVersion: number,
    position: [number, number],
    parameters: object,
  ) => ({ parameters, id, name, type: `n8n-nodes-base.${type}`, typeVersion, position });
  return JSON.stringify(
    {
      name: 'SAM and n8n',
      nodes: [
        node('news', 'News from SAM', 'webhook', 2, [0, 0], {
          httpMethod: 'POST',
          path: 'news-from-sam',
          options: {},
        }),
        node('then', 'Put your own step here', 'noOp', 1, [260, 0], {}),
        node('start', 'Try it', 'manualTrigger', 1, [0, 260], {}),
        node('send', 'Send a person to SAM', 'httpRequest', 4.2, [260, 260], {
          method: 'POST',
          url: address ?? 'PASTE THE ADDRESS FROM SAM',
          sendHeaders: true,
          headerParameters: {
            parameters: [{ name: 'X-SAM-Signature', value: 'PASTE THE KEY FROM SAM' }],
          },
          sendBody: true,
          specifyBody: 'json',
          jsonBody: JSON.stringify(example, null, 2),
          options: {},
        }),
      ],
      connections: {
        'News from SAM': next('Put your own step here'),
        'Try it': next('Send a person to SAM'),
      },
      settings: {},
    },
    null,
    2,
  );
}
