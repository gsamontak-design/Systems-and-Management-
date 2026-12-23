import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { unlockWithCode, unlockWithStore, type KeyStore } from '@sam/core';
import { listen } from './listen.js';

const page = (body: string) => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>SAM is locked</title>
<style>:root{color-scheme:light dark}body{font:16px system-ui,sans-serif;max-width:32rem;margin:12vh auto;padding:0 1.5rem}
textarea,button{font:inherit;padding:.6rem;margin:.4rem 0}textarea{width:100%;box-sizing:border-box}</style>
<body>${body}</body></html>`;

const form = (problem: string) =>
  page(`<h1>SAM&#39;s data is locked</h1>
<p>SAM couldn&#39;t get the key from this Mac&#39;s Keychain. Your data is safe, and nothing was changed.</p>
${problem === '' ? '' : `<p role="alert"><strong>${problem}</strong></p>`}
<form method="post"><button name="again" value="1">Try the Keychain again</button></form>
<p>Is this a new Mac, or was the Keychain reset? Type the recovery code you wrote down.</p>
<form method="post"><label for="code">Recovery code</label>
<textarea id="code" name="code" rows="3" autocomplete="off" spellcheck="false" required></textarea>
<button>Open SAM</button></form>`);

const opening = page(`<h1>Opening SAM&hellip;</h1><script>
setInterval(() => { fetch('/').then(() => location.replace('/'), () => {}); }, 500)</script>`);

/**
 * The key for the data file. When the data is locked and the Keychain doesn't give a key that
 * fits, a page at SAM's own address asks for the recovery code. Waits until it is open.
 */
export async function askForKey(options: {
  file: string;
  store: KeyStore;
  port: number;
  portTries: number;
  waiting?: ((url: string) => void) | undefined;
}): Promise<{ key: string; port: number }> {
  const { file, store } = options;
  let open: (key: string) => void = () => undefined;
  const opened = new Promise<string>((resolve) => {
    open = resolve;
  });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (part: Buffer) => {
      body = (body + part.toString('utf8')).slice(0, 2000);
    });
    req.on('end', () => {
      let key: string | null = null;
      let problem = '';
      if (req.method === 'POST') {
        const code = new URLSearchParams(body).get('code');
        key = code === null ? unlockWithStore(file, store) : unlockWithCode(file, store, code);
        problem =
          code === null
            ? 'The Keychain still has no key that fits. Restarting the Mac can help.'
            : 'That code does not open this data. Check it for typing mistakes.';
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        Connection: 'close',
      });
      res.end(key === null ? form(problem) : opening, () => {
        if (key !== null) open(key);
      });
    });
  });
  await listen(server, options.port, options.portTries);
  const { port } = server.address() as AddressInfo;
  options.waiting?.(`http://127.0.0.1:${String(port)}`);
  const key = await opened;
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
  return { key, port };
}
