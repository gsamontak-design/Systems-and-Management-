import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isPrivateAddress,
  pinnedFetch,
  publicAddresses,
  publicFetch,
} from '../src/security/publicFetch.js';
import { fetchFeed, openPublic } from '../src/workflows/webRequest.js';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function site(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return (s.address() as AddressInfo).port;
}

describe('web requests only reach the public internet', () => {
  it('knows every way to write a local address', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '192.168.1.1',
      '172.20.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '198.18.0.1',
      '0.0.0.0',
      '255.255.255.255',
      '::1',
      '::',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::7f00:1',
      '64:ff9b::7f00:1',
      '2002:7f00:1::',
      'fd00::1',
      'fe80::1',
      'ff02::1',
      'not an address',
    ])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '::ffff:1.1.1.1'])
      expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('refuses disguised local addresses in the web address itself', async () => {
    for (const url of [
      'http://127.0.0.1/',
      'http://2130706433/',
      'http://0x7f.1/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::1]/',
    ])
      await expect(publicAddresses(new URL(url)), url).rejects.toThrow(
        'not a public internet address',
      );
    // One bad address among good ones is enough to refuse.
    await expect(
      publicAddresses(new URL('http://mixed.example/'), () =>
        Promise.resolve(['1.1.1.1', '10.0.0.1']),
      ),
    ).rejects.toThrow('not a public');
    await expect(
      publicAddresses(new URL('http://none.example/'), () => Promise.resolve([])),
    ).rejects.toThrow('not a public');
    await expect(publicFetch(new URL('ftp://a.example/'), {})).rejects.toThrow('Only http');
  });

  it('connects to the checked address, never asking what the name says again', async () => {
    const seen: { host?: string; body: string; method?: string }[] = [];
    const port = await site((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString()));
      req.on('end', () => {
        seen.push({ host: req.headers.host ?? '', body, method: req.method ?? '' });
        res.writeHead(201, { 'Content-Type': 'text/plain', 'X-Two': 'b' });
        res.end('hello');
      });
    });
    // "rebind.invalid" can never resolve, so an answer proves the given address was used.
    const res = await pinnedFetch(
      new URL(`http://rebind.invalid:${String(port)}/x`),
      ['127.0.0.1'],
      { method: 'POST', headers: { 'X-One': 'a' }, body: 'né', signal: AbortSignal.timeout(5000) },
    );
    expect(res.status).toBe(201);
    expect(res.headers.get('x-two')).toBe('b');
    expect(await res.text()).toBe('hello');
    expect(seen).toEqual([{ host: `rebind.invalid:${String(port)}`, body: 'né', method: 'POST' }]);
  });

  it('looks a name up once per request', async () => {
    let lookups = 0;
    // First answer public (nothing listens there in this test: the signal is already over).
    const lookup = () => {
      lookups += 1;
      return Promise.resolve(lookups === 1 ? ['192.88.99.1'] : ['127.0.0.1']);
    };
    await expect(
      publicFetch(new URL('http://flip.example/'), { signal: AbortSignal.abort() }, { lookup }),
    ).rejects.toThrow();
    expect(lookups).toBe(1);
  });

  it('handles empty, broken and refused answers', async () => {
    const port = await site((req, res) => {
      res.writeHead(req.url === '/odd' ? 999 : 204);
      res.end();
    });
    const at = (path: string) =>
      pinnedFetch(new URL(`http://x.invalid:${String(port)}${path}`), ['127.0.0.1'], {});
    expect((await at('/')).status).toBe(204);
    await expect(at('/odd')).rejects.toThrow();
    await expect(pinnedFetch(new URL('http://x.invalid:1/'), ['127.0.0.1'], {})).rejects.toThrow();
  });

  it('checks where a redirect goes', async () => {
    const asked: string[] = [];
    const deps = {
      lookup: (host: string) =>
        Promise.resolve(host === 'inside.example' ? ['192.168.1.1'] : ['93.184.216.34']),
      fetch: ((url: URL) => {
        asked.push(url.href);
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: 'http://inside.example/' } }),
        );
      }) as unknown as typeof fetch,
    };
    await expect(fetchFeed('https://feed.example/', deps)).rejects.toThrow(
      'inside.example is not a public internet address',
    );
    expect(asked).toEqual(['https://feed.example/']);
    const toFile = {
      ...deps,
      fetch: (() =>
        Promise.resolve(
          new Response(null, { status: 302, headers: { location: 'file:///etc/passwd' } }),
        )) as unknown as typeof fetch,
    };
    await expect(openPublic(new URL('https://a.example/'), '*/*', toFile)).rejects.toThrow(
      'Only http',
    );
  });
});
