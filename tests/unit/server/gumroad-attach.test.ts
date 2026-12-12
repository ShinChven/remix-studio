import { describe, expect, it } from 'vitest';
import { buildAttachFilePayload } from '../../../server/services/store/gumroad-store';

const ids = { fileId: 'cli-upload-new', embedUid: 'embed-uid' };
const embed = { type: 'fileEmbed', attrs: { id: 'cli-upload-new', uid: 'embed-uid', collapsed: false } };

describe('buildAttachFilePayload', () => {
  it('keeps every existing file by id and adds the new one with its url', () => {
    const payload = buildAttachFilePayload(
      { files: [{ id: 'f1' }, { id: 'f2' }], rich_content: [] },
      'https://files.example/new.zip',
      ids,
    );
    expect(payload.files).toEqual([{ id: 'f1' }, { id: 'f2' }, { id: 'cli-upload-new', url: 'https://files.example/new.zip' }]);
  });

  it('sends only the id for existing files, never their signed urls', () => {
    const payload = buildAttachFilePayload(
      { files: [{ id: 'f1', url: 'https://signed.example/f1', name: 'old.zip' } as any] },
      'u',
      ids,
    );
    expect(payload.files[0]).toEqual({ id: 'f1' });
  });

  it('appends the embed to the last page and keeps the other pages as they are', () => {
    const payload = buildAttachFilePayload(
      {
        files: [{ id: 'f1' }],
        rich_content: [
          { id: 'p1', title: 'Intro', description: { type: 'doc', content: [{ type: 'paragraph' }] } },
          { id: 'p2', title: 'Downloads', description: { type: 'doc', content: [{ type: 'fileEmbed', attrs: { id: 'f1' } }] }, layout: 'grid' },
        ],
      },
      'u',
      ids,
    );
    expect(payload.rich_content).toEqual([
      { id: 'p1', title: 'Intro', description: { type: 'doc', content: [{ type: 'paragraph' }] } },
      {
        id: 'p2',
        title: 'Downloads',
        description: { type: 'doc', content: [{ type: 'fileEmbed', attrs: { id: 'f1' } }, embed] },
        layout: 'grid',
      },
    ]);
  });

  it('creates a page when the product has none', () => {
    const payload = buildAttachFilePayload({ files: [] }, 'u', ids);
    expect(payload.rich_content).toEqual([{ title: 'Page 1', description: { type: 'doc', content: [embed, { type: 'paragraph' }] } }]);
  });

  it('does not change the pages it was given', () => {
    const content = [{ type: 'paragraph' }];
    const product = { rich_content: [{ id: 'p1', title: 'A', description: { type: 'doc', content } }] };
    buildAttachFilePayload(product, 'u', ids);
    expect(content).toEqual([{ type: 'paragraph' }]);
  });

  it('only attaches the file when each version has its own pages', () => {
    const payload = buildAttachFilePayload(
      {
        files: [{ id: 'f1' }],
        has_same_rich_content_for_all_variants: false,
        variants: [{ options: [{ name: 'Basic' }, { name: 'Pro' }] }],
        rich_content: [],
      },
      'u',
      ids,
    );
    expect(payload.rich_content).toBeUndefined();
    expect(payload.files).toHaveLength(2);
  });

  it('still writes product pages when per-version mode is set but there are no versions', () => {
    const payload = buildAttachFilePayload({ has_same_rich_content_for_all_variants: false, variants: [] }, 'u', ids);
    expect(payload.rich_content).toHaveLength(1);
  });
});
