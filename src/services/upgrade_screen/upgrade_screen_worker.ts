// Answers the server's port while the main thread is inside a migration, which holds its event loop
// from start to finish.
import { upgradePage } from './upgrade_page';

type Listen = { port: number; hostname: string; logFile: string };
export type UpgradeScreenMessage = { listen: Listen } | 'close';

declare const self: {
  onmessage: ((event: MessageEvent<UpgradeScreenMessage>) => void) | null;
  postMessage: (message: 'closed') => void;
};

const SHOWN_AFTER_MS = 500;
const LONGEST_WAIT_FOR_A_PAGE_MS = 5000;
const RESPONSE_SENT_MS = 100;

let server: ReturnType<typeof Bun.serve> | null = null;
const opening = Promise.withResolvers<void>();
let delay: ReturnType<typeof setTimeout> | undefined;

function listen({ port, hostname, logFile }: Listen): void {
  const page = upgradePage(logFile);
  server = Bun.serve({
    port,
    hostname,
    fetch: (request) => {
      // An `EventSource` in a tab left open never reconnects after any status but 200.
      if (request.headers.get('Accept') === 'text/event-stream')
        return new Response('retry: 1000\n\n', {
          headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' },
        });
      opening.resolve();
      return new Response(page, {
        status: 503,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Retry-After': '1',
        },
      });
    },
  });
}

async function close(): Promise<void> {
  clearTimeout(delay);
  if (server != null) {
    // The shell opens its window as soon as the port accepts: closing before that window has a
    // page to retry from leaves it on the webview's own error page.
    await Promise.race([opening.promise, Bun.sleep(LONGEST_WAIT_FOR_A_PAGE_MS)]);
    await Bun.sleep(RESPONSE_SENT_MS);
    await server.stop(true);
  }
  self.postMessage('closed');
}

self.onmessage = ({ data }) => {
  if (data === 'close') void close();
  else delay = setTimeout(() => listen(data.listen), SHOWN_AFTER_MS);
};
