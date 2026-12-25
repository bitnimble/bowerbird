import { Logger } from '../../logger';
import { workerEntry } from '../worker_entry';
import type { UpgradeScreenMessage } from './upgrade_screen_worker';

const log = new Logger('upgrade');

/** Answers the server's address with a page saying so while the catalogue is upgraded. */
export class UpgradeScreen {
  private worker: Worker | null = null;
  private readonly closed = Promise.withResolvers<void>();

  constructor(
    private readonly port: number,
    private readonly hostname: string,
    private readonly logFile: string,
  ) {}

  show(): void {
    // Port 0 is one nobody has been told.
    if (this.port === 0) return;
    this.worker = new Worker(
      workerEntry('upgrade_screen_worker', new URL('./upgrade_screen_worker.ts', import.meta.url)),
    );
    this.worker.onmessage = () => this.closed.resolve();
    this.worker.onerror = (event) => {
      event.preventDefault();
      log.warn('could not show the upgrade page', { err: event.message });
      this.closed.resolve();
    };
    this.worker.addEventListener('close', () => this.closed.resolve());
    const { port, hostname, logFile } = this;
    this.send({ listen: { port, hostname, logFile } });
  }

  /** Resolves once the port is free for the server. */
  async close(): Promise<void> {
    if (this.worker == null) return;
    this.send('close');
    await this.closed.promise;
    this.worker.terminate();
    this.worker = null;
  }

  private send(message: UpgradeScreenMessage): void {
    this.worker?.postMessage(message);
  }
}
