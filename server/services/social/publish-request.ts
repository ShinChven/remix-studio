/**
 * The publish request failed in a way that leaves it unknown whether the post
 * went live. Sending it again could publish a second copy.
 */
export class UncertainPublishError extends Error {
  constructor(platform: string, detail: string) {
    super(`${platform} did not confirm the post, and it may already be live. Check ${platform} before sending it again. (${detail})`);
    this.name = 'UncertainPublishError';
  }
}

// The connection was never made, so the platform cannot have received the post.
const NOT_SENT_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']);

/**
 * Makes the one request that puts a post live and returns its JSON answer.
 * A refusal (3xx or 4xx) throws a plain error, which is safe to retry. A lost
 * connection, a 5xx or an unreadable answer throws UncertainPublishError.
 */
export async function sendPublishRequest(
  platform: string,
  url: string,
  init: RequestInit,
  describeRefusal: (response: Response) => Promise<string>,
): Promise<any> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error: any) {
    if (NOT_SENT_CODES.has(error?.cause?.code)) throw error;
    throw new UncertainPublishError(platform, error?.cause?.code || error?.message || 'connection lost');
  }
  if (response.status >= 500) throw new UncertainPublishError(platform, `HTTP ${response.status}`);
  if (!response.ok) throw new Error(await describeRefusal(response));
  try {
    return await response.json();
  } catch {
    throw new UncertainPublishError(platform, 'unreadable response');
  }
}
