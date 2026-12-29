import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
  ListMultipartUploadsCommand,
  AbortMultipartUploadCommand,
  paginateListObjectsV2,
  ListPartsCommand,
} from '@aws-sdk/client-s3';
import type { _Object } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Upload } from '@aws-sdk/lib-storage';
import type { Readable } from 'node:stream';
import { IStorage } from './storage';

/**
 * Whether a storage error means the object is not there, as opposed to the
 * request being refused or failing in transit. `S3Storage.exists` cannot tell
 * the two apart — it answers false for any error — and treating a throttled
 * HeadObject as "missing" would strand a file in the source folder.
 */
export function isMissingObjectError(error: unknown): boolean {
  const err = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  const name = err?.name || err?.Code;
  return name === 'NoSuchKey' || name === 'NotFound' || err?.$metadata?.httpStatusCode === 404;
}

export class S3Storage implements IStorage {
  private client: S3Client;
  private publicClient: S3Client;
  private bucket: string;
  private publicCustomDomain?: boolean;
  private publicEndpoint?: string;

  constructor(opts: {
    endpoint?: string;
    region: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    bucket: string;
    publicEndpoint?: string;
    publicCustomDomain?: boolean;
  }) {
    this.bucket = opts.bucket;
    const credentials = opts.accessKeyId && opts.secretAccessKey
      ? {
          accessKeyId: opts.accessKeyId,
          secretAccessKey: opts.secretAccessKey,
        }
      : undefined;
    const endpoint = opts.endpoint?.trim() || undefined;
    const publicEndpoint = opts.publicEndpoint?.trim() || endpoint;
    const usePathStyle = Boolean(endpoint);

    this.publicCustomDomain = opts.publicCustomDomain;
    this.publicEndpoint = publicEndpoint;

    this.client = new S3Client({
      endpoint,
      region: opts.region,
      credentials,
      forcePathStyle: usePathStyle, // true for MinIO/custom S3 endpoints, false for AWS S3
    });
    this.publicClient = new S3Client({
      endpoint: publicEndpoint,
      region: opts.region,
      credentials,
      forcePathStyle: usePathStyle,
    });
  }

  getClient(): S3Client {
    return this.client;
  }

  getBucketName(): string {
    return this.bucket;
  }

  async ensureBucket(autoCreate = true): Promise<void> {
    const { CreateBucketCommand, HeadBucketCommand } = await import('@aws-sdk/client-s3');
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      if (!autoCreate) {
        throw new Error(`S3 bucket "${this.bucket}" does not exist or is not accessible`);
      }
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }

  async save(key: string, data: Buffer, contentType = 'application/octet-stream'): Promise<string> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: data,
        ContentType: contentType,
      })
    );
    return key;
  }

  async read(key: string): Promise<Buffer> {
    const result = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key })
    );
    const bytes = await result.Body!.transformToByteArray();
    return Buffer.from(bytes);
  }

  /**
   * Return the S3 object body as a Node.js Readable stream (no buffering).
   * `start` skips that many bytes, to pick up a read that broke off.
   */
  async readStream(key: string, opts: { start?: number; signal?: AbortSignal } = {}): Promise<Readable> {
    const result = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(opts.start ? { Range: `bytes=${opts.start}-` } : {}) }),
      { abortSignal: opts.signal },
    );
    if (opts.start && !result.ContentRange) {
      (result.Body as unknown as Readable).destroy();
      throw new Error('Storage ignored the requested byte range');
    }
    // AWS SDK v3 body is a web ReadableStream; cast to Node Readable
    return result.Body as unknown as Readable;
  }

  /**
   * Upload a stream to S3 using multipart upload (no Content-Length needed).
   * Uses 5 MB parts, 2-part concurrency, and auto-aborts on error.
   */
  async uploadStream(
    key: string,
    stream: Readable,
    contentType = 'application/octet-stream',
    onProgress?: (loaded: number) => void,
    /** Aborting it stops the upload, even one stuck mid-request. */
    signal?: AbortSignal,
  ): Promise<void> {
    const upload = new Upload({
      client: this.client,
      params: {
        Bucket: this.bucket,
        Key: key,
        Body: stream,
        ContentType: contentType,
      },
      partSize: 5 * 1024 * 1024,
      queueSize: 2,
      leavePartsOnError: false,
    });
    if (onProgress) {
      upload.on('httpUploadProgress', (progress) => {
        onProgress(progress.loaded ?? 0);
      });
    }
    if (signal) {
      const abort = () => { upload.abort().catch(() => {}); };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }
    await upload.done();
  }

  async getSize(key: string): Promise<number | undefined> {
    try {
      const result = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key })
      );
      return result.ContentLength;
    } catch {
      return undefined;
    }
  }

  /** Size and version of an object. Throws when it is missing. */
  async stat(key: string): Promise<{ size: number; etag: string }> {
    const result = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    return { size: result.ContentLength ?? 0, etag: result.ETag ?? '' };
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key })
      );
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key })
    );
  }

  /**
   * Yield every object under a prefix, following continuation tokens.
   * A single S3/MinIO list response is capped at 1000 keys, so callers that
   * need the whole prefix must page through it.
   */
  private async *iterateObjects(prefix: string): AsyncGenerator<_Object> {
    const pages = paginateListObjectsV2(
      { client: this.client },
      { Bucket: this.bucket, Prefix: prefix }
    );
    for await (const page of pages) {
      for (const obj of page.Contents || []) {
        yield obj;
      }
    }
  }

  async listObjects(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    for await (const obj of this.iterateObjects(prefix)) {
      if (obj.Key) keys.push(obj.Key);
    }
    return keys;
  }

  async listObjectsWithMetadata(prefix: string): Promise<{ key: string; size: number | undefined; lastModified?: Date }[]> {
    const objects: { key: string; size: number | undefined; lastModified?: Date }[] = [];
    for await (const obj of this.iterateObjects(prefix)) {
      if (obj.Key) objects.push({ key: obj.Key, size: obj.Size, lastModified: obj.LastModified });
    }
    return objects;
  }

  /**
   * Multipart uploads under a prefix that were started but never completed
   * or aborted — e.g. cut off by a restart. They are not objects, so object
   * listings never show them, yet their uploaded parts stay in the bucket.
   */
  async listMultipartUploads(prefix: string): Promise<{ key: string; uploadId: string; initiated?: Date }[]> {
    const uploads: { key: string; uploadId: string; initiated?: Date }[] = [];
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;
    for (;;) {
      const page = await this.client.send(
        new ListMultipartUploadsCommand({ Bucket: this.bucket, Prefix: prefix, KeyMarker: keyMarker, UploadIdMarker: uploadIdMarker })
      );
      for (const upload of page.Uploads || []) {
        if (upload.Key && upload.UploadId) uploads.push({ key: upload.Key, uploadId: upload.UploadId, initiated: upload.Initiated });
      }
      if (!page.IsTruncated) break;
      // Stop unless the markers move: some S3-compatible stores never clear IsTruncated.
      if ((!page.NextKeyMarker && !page.NextUploadIdMarker) || (page.NextKeyMarker === keyMarker && page.NextUploadIdMarker === uploadIdMarker)) break;
      keyMarker = page.NextKeyMarker;
      uploadIdMarker = page.NextUploadIdMarker;
    }
    return uploads;
  }

  /** Bytes already uploaded to an unfinished multipart upload. */
  async multipartUploadSize(key: string, uploadId: string): Promise<number> {
    // Paged by hand: the SDK paginator never ends on stores (MinIO) that do not
    // advance the part marker on the last page.
    let total = 0;
    let marker: string | undefined;
    for (;;) {
      const page = await this.client.send(new ListPartsCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker }));
      for (const part of page.Parts || []) total += part.Size ?? 0;
      const next = page.NextPartNumberMarker;
      if (!page.IsTruncated || !next || next === marker) break;
      marker = next;
    }
    return total;
  }

  /** Abort an unfinished multipart upload, freeing its uploaded parts. */
  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
  }

  /** Whether getPresignedUrl returns plain public URLs, which do not expire, instead of signed ones. */
  get servesPublicUrls(): boolean {
    return !!(this.publicCustomDomain && this.publicEndpoint);
  }

  async getPresignedUrl(
    key: string,
    expiresIn = 3600,
    opts?: {
      responseContentDisposition?: string;
      responseContentType?: string;
    },
  ): Promise<string> {
    if (this.publicCustomDomain && this.publicEndpoint) {
      // For Cloudflare R2 custom domains (or similar), the domain acts as the root of the bucket
      // and doesn't support SigV4 authentication. We just return the direct URL.
      const baseUrl = this.publicEndpoint.endsWith('/') ? this.publicEndpoint.slice(0, -1) : this.publicEndpoint;
      return `${baseUrl}/${key}`;
    }

    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ...(opts?.responseContentDisposition ? { ResponseContentDisposition: opts.responseContentDisposition } : {}),
      ...(opts?.responseContentType ? { ResponseContentType: opts.responseContentType } : {}),
    });
    return getSignedUrl(this.publicClient, command, { expiresIn });
  }

  /**
   * The x-amz-copy-source header for one object. S3 expects it URL-encoded and
   * the SDK sends it as given, so a key with spaces or non-ASCII characters
   * (a file renamed to a Chinese name) would otherwise fail to copy.
   */
  private copySource(key: string): string {
    return `${this.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
  }

  async rename(oldPrefix: string, newPrefix: string): Promise<void> {
    // Collect the full listing before mutating, so copies and deletes never
    // interleave with the pagination that produced the keys.
    const keys = await this.listObjects(oldPrefix);

    for (const key of keys) {
      const newKey = newPrefix + key.slice(oldPrefix.length);
      await this.client.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          CopySource: this.copySource(key),
          Key: newKey,
        })
      );
      await this.client.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: key })
      );
    }
  }

  async copy(sourceKey: string, destinationKey: string): Promise<void> {
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        CopySource: this.copySource(sourceKey),
        Key: destinationKey,
      })
    );
  }

  /**
   * Reads an object for serving over HTTP, honouring a single byte range.
   * `head` fetches only the metadata. Throws the SDK error unchanged so
   * callers can map NoSuchKey / InvalidRange to HTTP statuses.
   */
  async getObjectForServe(
    key: string,
    opts: { range?: string; head?: boolean } = {},
  ): Promise<{
    body?: ReadableStream;
    contentLength?: number;
    contentRange?: string;
    contentType?: string;
    etag?: string;
    lastModified?: Date;
  }> {
    if (opts.head) {
      const result = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return {
        contentLength: result.ContentLength,
        contentType: result.ContentType,
        etag: result.ETag,
        lastModified: result.LastModified,
      };
    }
    const result = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(opts.range ? { Range: opts.range } : {}) })
    );
    return {
      body: result.Body?.transformToWebStream() as ReadableStream | undefined,
      contentLength: result.ContentLength,
      contentRange: result.ContentRange,
      contentType: result.ContentType,
      etag: result.ETag,
      lastModified: result.LastModified,
    };
  }

  async getReadStream(key: string): Promise<any> {
    const result = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key })
    );
    return result.Body;
  }
}
