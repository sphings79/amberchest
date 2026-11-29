import net, { type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createClient, withConnection, type ImapConnectionOptions } from '../src/imap/client.js';

const servers: net.Server[] = [];
const sockets = new Set<Socket>();

/** Just enough of an IMAP server to log in, or to refuse it. */
async function fakeServer(login: 'OK' | 'NO'): Promise<ImapConnectionOptions> {
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n');
    socket.on('data', (data) => {
      for (const line of data.toString().split('\r\n').filter(Boolean)) {
        const [tag, command = ''] = line.split(' ');
        if (/^(LOGIN|AUTHENTICATE)$/i.test(command)) {
          socket.write(`${tag} ${login} User is authenticated but not connected.\r\n`);
        } else if (/^CAPABILITY$/i.test(command)) {
          socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
        } else if (!/^EXAMINE$/i.test(command)) {
          socket.write(`${tag} OK done\r\n`);
        }
        // EXAMINE is never answered, so a test has a command in flight.
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    security: 'none',
    rejectUnauthorized: true,
    username: 'user',
    password: 'test-password',
  };
}

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

describe('IMAP connection failures', () => {
  it('closes the connection when the login is refused', async () => {
    const options = await fakeServer('NO');
    await expect(withConnection(options, async () => undefined)).rejects.toMatchObject({
      authenticationFailed: true,
    });
    // The server never hangs up by itself, so an empty set means the client did.
    await expect.poll(() => sockets.size).toBe(0);
  });

  it('survives a reset in the middle of a session', async () => {
    const options = await fakeServer('OK');
    await expect(
      withConnection(options, async (client) => {
        const pending = client.mailboxOpen('INBOX', { readOnly: true });
        setTimeout(() => sockets.forEach((socket) => socket.resetAndDestroy()), 50);
        await pending;
      }),
    ).rejects.toMatchObject({ code: 'NoConnection' });
  });

  it('listens for errors on every client', () => {
    const client = createClient({
      host: 'imap.example.com',
      port: 993,
      security: 'tls',
      rejectUnauthorized: true,
      username: 'user',
      password: 'test-password',
    });
    expect(() => client.emit('error', new Error('read ECONNRESET'))).not.toThrow();
    client.close();
  });
});
