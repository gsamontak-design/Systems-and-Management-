import type { Server } from 'node:http';

function once(server: Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const fail = (error: Error) => {
      reject(error);
    };
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', fail);
      resolve();
    });
  });
}

/** Listens on this computer only. If the port is busy, tries up to `tries` next ones. */
export async function listen(server: Server, port: number, tries = 0): Promise<void> {
  for (let i = 0; ; i += 1) {
    try {
      await once(server, port === 0 ? 0 : port + i);
      return;
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'EADDRINUSE' || i >= tries) throw error;
    }
  }
}
