import sharp from 'sharp';
import { describe, expect, test } from 'vitest';
import { albumFormatForKey, albumUploadKind, aspectRatioLabel, prepareUploadedImage, uniqueUploadFilename, uploadFilenameBase } from '../../../server/services/album-upload';

describe('albumUploadKind', () => {
  test('follows the album the project fills', () => {
    expect(albumUploadKind({ type: 'image', format: null })).toBe('image');
    expect(albumUploadKind({ type: 'video', format: null })).toBe('video');
    expect(albumUploadKind({ type: 'audio', format: 'mp3' })).toBe('audio');
    expect(albumUploadKind({ type: 'comfyui', format: 'mp4' })).toBe('video');
    expect(albumUploadKind({ type: 'civitai', format: 'png' })).toBe('image');
  });

  test('a text album takes no files', () => {
    expect(albumUploadKind({ type: 'text', format: null })).toBeNull();
  });
});

test('albumFormatForKey maps extensions to the album format column', () => {
  expect(albumFormatForKey('u/p/a.jpg')).toBe('jpeg');
  expect(albumFormatForKey('u/p/a.JPEG')).toBe('jpeg');
  expect(albumFormatForKey('u/p/a.m4a')).toBe('m4a');
  expect(albumFormatForKey('u/p/a.mov')).toBeNull();
});

describe('aspectRatioLabel', () => {
  test('snaps camera sizes to the common ratio they are', () => {
    expect(aspectRatioLabel(4032, 3024)).toBe('4:3');
    expect(aspectRatioLabel(3024, 4032)).toBe('3:4');
    expect(aspectRatioLabel(6000, 4000)).toBe('3:2');
    expect(aspectRatioLabel(1920, 1080)).toBe('16:9');
    expect(aspectRatioLabel(1080, 1080)).toBe('1:1');
  });

  test('keeps the exact ratio when nothing common is close', () => {
    expect(aspectRatioLabel(1000, 370)).toBe('100:37');
  });

  test('has no label without dimensions', () => {
    expect(aspectRatioLabel(0, 100)).toBeUndefined();
  });
});

describe('prepareUploadedImage', () => {
  test('returns an upright file unchanged', async () => {
    const jpeg = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#c33' } }).jpeg().toBuffer();
    const prepared = await prepareUploadedImage(jpeg, 'image/jpeg');
    expect(prepared.buffer).toBe(jpeg);
    expect(prepared).toMatchObject({ width: 40, height: 20 });
  });

  test('turns a sideways camera JPEG upright and drops the orientation tag', async () => {
    // Stored 40×20, tagged "rotate 90° clockwise to view": a 20×40 portrait.
    const sideways = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#3c3' } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    expect((await sharp(sideways).metadata()).orientation).toBe(6);

    const prepared = await prepareUploadedImage(sideways, 'image/jpeg');
    expect(prepared).toMatchObject({ width: 20, height: 40 });
    const meta = await sharp(prepared.buffer).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', width: 20, height: 40 });
    expect(meta.orientation ?? 1).toBe(1);
  });
});

describe('uploadFilenameBase', () => {
  test('keeps a device file name readable', () => {
    expect(uploadFilenameBase('IMG_1234.JPG')).toBe('IMG_1234');
    expect(uploadFilenameBase('海边 日落 (2).jpeg')).toBe('海边_日落_2');
    expect(uploadFilenameBase('C:\\photos\\trip/day-1.png')).toBe('day-1');
  });

  test('falls back when nothing usable is left', () => {
    expect(uploadFilenameBase('.png')).toBe('upload');
    expect(uploadFilenameBase('???.jpg')).toBe('upload');
  });
});

describe('uniqueUploadFilename', () => {
  const free = async () => true;

  test('uses the name as it is when nothing has it', async () => {
    expect(await uniqueUploadFilename('IMG_1', 'jpg', new Set(), free)).toBe('IMG_1.jpg');
  });

  test('numbers a name the album already has, ignoring case', async () => {
    expect(await uniqueUploadFilename('IMG_1', 'jpg', new Set(['img_1.jpg', 'img_1_2.jpg']), free)).toBe('IMG_1_3.jpg');
  });

  test('skips a name whose file already exists in storage', async () => {
    const isFree = async (name: string) => name !== 'clip.mp4';
    expect(await uniqueUploadFilename('clip', 'mp4', new Set(), isFree)).toBe('clip_2.mp4');
  });
});
