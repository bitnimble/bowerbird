import { describe, expect, it } from 'bun:test';
import { UpgradeScreen } from '../upgrade_screen';

const HOST = '127.0.0.1';

function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: HOST, fetch: () => new Response() });
  const { port } = probe;
  void probe.stop(true);
  if (port == null) throw new Error('no port');
  return port;
}

const upgradeScreen = (port: number): UpgradeScreen =>
  new UpgradeScreen(port, HOST, '/data/<server>.log');

type Answer = { status: number; body: string };

/** Asks from another process, holding this thread the whole time as a migration does. */
function askWhileBlocked(port: number): { page: Answer; events: Answer } {
  const script = `
    const ask = async (path, headers) => {
      const answer = await fetch('http://${HOST}:${port}' + path, { headers }).catch(() => null);
      return answer && { status: answer.status, body: await answer.text() };
    };
    for (let tries = 0; tries < 100; tries++) {
      const page = await ask('/', {});
      if (page != null) {
        const events = await ask('/api/events', { Accept: 'text/event-stream' });
        console.log(JSON.stringify({ page, events }));
        process.exit(0);
      }
      await Bun.sleep(100);
    }
    process.exit(1);`;
  const { stdout, exitCode } = Bun.spawnSync([process.execPath, '-e', script]);
  expect(exitCode).toBe(0);
  return JSON.parse(stdout.toString()) as { page: Answer; events: Answer };
}

describe('UpgradeScreen', () => {
  it('answers while the main thread is held, then leaves the port to the server', async () => {
    const port = freePort();
    const screen = upgradeScreen(port);
    screen.show();

    const { page, events } = askWhileBlocked(port);
    expect(page.status).toBe(503);
    expect(page.body).toContain('Upgrading database...');
    expect(page.body).toContain('/data/&lt;server&gt;.log');
    expect(events.status).toBe(200);

    await screen.close();
    const server = Bun.serve({ port, hostname: HOST, fetch: () => new Response('app') });
    expect(await (await fetch(`http://${HOST}:${port}/`)).text()).toBe('app');
    await server.stop(true);
  }, 20_000);

  it('leaves the port alone for an upgrade over in a moment', async () => {
    const port = freePort();
    const screen = upgradeScreen(port);
    screen.show();
    const server = Bun.serve({ port, hostname: HOST, fetch: () => new Response('app') });
    await screen.close();
    expect(await (await fetch(`http://${HOST}:${port}/`)).text()).toBe('app');
    await server.stop(true);
  });

  it('closes when no upgrade was shown', async () => {
    await upgradeScreen(freePort()).close();
  });
});
