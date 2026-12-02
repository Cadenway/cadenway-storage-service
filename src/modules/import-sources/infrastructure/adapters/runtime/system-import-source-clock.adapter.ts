import { setTimeout as delay } from 'node:timers/promises';

import type { ImportSourceClock } from '../../../application/ports/outbound/runtime/source/import-source-clock.port.js';

/**
 * Reads the process clock, the one the object storage signer and the transfer tickets use for the
 * same expiry, so that a signed transfer and its recorded expiry agree.
 */
export class SystemImportSourceClock implements ImportSourceClock {
  // #region Methods
  /** Returns the current instant. */
  public now(): Date {
    return new Date();
  }

  /** Waits on a timer that the signal cancels. */
  public async sleep(ms: number, signal: AbortSignal): Promise<void> {
    await delay(ms, undefined, { signal });
  }
  // #endregion
}
