import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  newestReadableBackup,
  stageRestore,
  unlockWithCode,
  unlockWithStore,
  type KeyStore,
  type Workspace,
} from '@sam/core';
import { listen } from './listen.js';

const page = (
  body: string,
  title = 'SAM is locked',
) => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>${title}</title>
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

interface Asking {
  port: number;
  portTries: number;
  waiting?: ((url: string) => void) | undefined;
}

/**
 * A page at SAM's own address while SAM itself can't open yet. `answer` gets what was sent (null
 * when the page is only looked at) and gives the page to show, or the value that ends the wait.
 */
async function askOnPage<T>(
  { port: first, portTries, waiting }: Asking,
  answer: (sent: URLSearchParams | null, host: string) => { page: string } | { value: T },
): Promise<{ value: T; port: number }> {
  let open: (value: T) => void = () => undefined;
  const opened = new Promise<T>((resolve) => {
    open = resolve;
  });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (part: Buffer) => {
      body = (body + part.toString('utf8')).slice(0, 2000);
    });
    req.on('end', () => {
      const got = answer(
        req.method === 'POST' ? new URLSearchParams(body) : null,
        req.headers.host ?? '',
      );
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        Connection: 'close',
      });
      res.end('page' in got ? got.page : opening, () => {
        if ('value' in got) open(got.value);
      });
    });
  });
  await listen(server, first, portTries);
  const { port } = server.address() as AddressInfo;
  waiting?.(`http://127.0.0.1:${String(port)}`);
  const value = await opened;
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
  return { value, port };
}

/**
 * The key for the data file. When the data is locked and the Keychain doesn't give a key that
 * fits, a page at SAM's own address asks for the recovery code. Waits until it is open.
 */
export async function askForKey(
  options: Asking & { file: string; store: KeyStore },
): Promise<{ key: string; port: number }> {
  const { file, store } = options;
  const { value, port } = await askOnPage<string>(options, (sent) => {
    if (sent === null) return { page: form('') };
    const code = sent.get('code');
    const key = code === null ? unlockWithStore(file, store) : unlockWithCode(file, store, code);
    if (key !== null) return { value: key };
    return {
      page: form(
        code === null
          ? 'The Keychain still has no key that fits. Restarting the Mac can help.'
          : 'That code does not open this data. Check it for typing mistakes.',
      ),
    };
  });
  return { key: value, port };
}

/**
 * The data was last used by a newer SAM (an update that was put back, or an older SAM opened by
 * mistake). This SAM leaves it alone. A person may choose the newest backup it can read; what is
 * there now is backed up first, as with every restore.
 */
export async function askAboutNewerData(
  options: Asking & { workspace: Workspace },
): Promise<{ port: number }> {
  const { workspace } = options;
  const backup = newestReadableBackup(workspace);
  // Only the page itself knows this, so another website can't press the button.
  const ticket = randomBytes(16).toString('hex');
  const show = (problem = '') =>
    page(
      `<h1>Your data is from a newer SAM</h1>
<p>This is an older SAM, so it leaves your data alone. Nothing was lost or changed.</p>
${problem === '' ? '' : `<p role="alert"><strong>${problem}</strong></p>`}
<p><strong>Best:</strong> quit SAM, and put the newer SAM back in Applications.</p>
${
  backup === null
    ? '<p>There is no backup that this older SAM can read.</p>'
    : `<p>Or go on with this SAM and the backup from <strong>${backup.createdAt.slice(0, 16).replace('T', ' at ')} (UTC)</strong>. Anything added after that will not be in it. The data that is there now is kept as a backup first.</p>
<form method="post"><input type="hidden" name="ticket" value="${ticket}"><button>Go on with that backup</button></form>`
}`,
      'Newer data',
    );
  const { port } = await askOnPage<true>(options, (sent, host) => {
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return { page: page('', 'SAM') };
    if (sent === null || backup === null) return { page: show() };
    if (sent.get('ticket') !== ticket) return { page: show('Press the button once more.') };
    try {
      stageRestore(workspace, backup.name);
      return { value: true };
    } catch {
      return { page: show('That backup is damaged. Put the newer SAM back instead.') };
    }
  });
  return { port };
}
