import fs from 'node:fs/promises';
import { DriveAuthError, DriveNotFoundError, type DriveFileHandle } from './index';

/** Drop a read that delivers nothing for this long. */
const IDLE_TIMEOUT_MS = 60_000;
/** Give up after this many attempts in a row that deliver nothing. */
const MAX_FAILED_ATTEMPTS = 5;
const RETRY_DELAY_MS = 2_000;

/** A failure another attempt cannot fix. */
class DownloadStoppedError extends Error {}

export interface DriveDownloadOptions {
  /** Opens the file; called again for every attempt, since links and tokens expire during long transfers. */
  open: () => Promise<DriveFileHandle>;
  destination: string;
  onProgress?: (received: number, total: number) => Promise<void> | void;
  idleTimeoutMs?: number;
  retryDelayMs?: number;
}

/**
 * Save a drive file to disk. Bundles run to many gigabytes, so a dropped or
 * stalled connection picks up from the last byte written instead of failing.
 */
export async function downloadDriveFile(options: DriveDownloadOptions): Promise<void> {
  const { open, destination, onProgress, idleTimeoutMs = IDLE_TIMEOUT_MS, retryDelayMs = RETRY_DELAY_MS } = options;
  const output = await fs.open(destination, 'w');
  let received = 0;
  let total: number | null = null;
  let failures = 0;

  const attempt = async () => {
    const file = await open();
    if (!Number.isFinite(file.size) || file.size <= 0) throw new DownloadStoppedError(`"${file.name}" is empty`);
    if (total !== null && total !== file.size) {
      throw new DownloadStoppedError(`"${file.name}" changed on the drive while it was downloading`);
    }
    total = file.size;

    const controller = new AbortController();
    let idle: ReturnType<typeof setTimeout> | undefined;
    const waitForData = () => {
      clearTimeout(idle);
      idle = setTimeout(
        () => controller.abort(new Error(`no data for ${Math.round(idleTimeoutMs / 1000)} seconds`)),
        idleTimeoutMs,
      );
    };

    try {
      waitForData();
      const response = await file.read(received, controller.signal);
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`the drive answered ${response.status}`);
      }
      // A full answer to a partial request would be written at the wrong offset.
      if (received > 0 && response.status !== 206) {
        await response.body.cancel().catch(() => {});
        throw new DownloadStoppedError('the drive could not resume the download');
      }
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(idle);
        if (received + chunk.length > file.size) {
          throw new DownloadStoppedError(`"${file.name}" is larger than the drive reported`);
        }
        try {
          await output.appendFile(chunk);
        } catch (error: any) {
          throw new DownloadStoppedError(`could not save the file: ${error?.message ?? error}`);
        }
        received += chunk.length;
        await onProgress?.(received, file.size);
        waitForData();
      }
      if (received < file.size) throw new Error('the connection closed early');
    } finally {
      clearTimeout(idle);
    }
  };

  try {
    while (total === null || received < total) {
      const before = received;
      try {
        await attempt();
      } catch (error: any) {
        if (error instanceof DriveAuthError || error instanceof DriveNotFoundError) throw error;
        failures = received > before ? 1 : failures + 1;
        if (error instanceof DownloadStoppedError || failures >= MAX_FAILED_ATTEMPTS) {
          throw new Error(`Download from the drive failed: ${error?.message ?? error}`);
        }
        console.warn(`[DriveDownload] Attempt stopped at ${received} of ${total ?? '?'} bytes, retrying:`, error?.message ?? error);
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * failures));
      }
    }
  } finally {
    await output.close();
  }
}
