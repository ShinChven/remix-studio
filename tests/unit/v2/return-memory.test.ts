import { describe, expect, it } from 'vitest';
import { rememberAddress, returnAddress } from '../../../src/v2/lib/returnAddress';
import { scrollStep } from '../../../src/v2/lib/useScrollMemory';

describe('returnAddress', () => {
  it('goes back to a list with the page and filters it was left with', () => {
    rememberAddress('/libraries', '?page=3&sort=name');
    expect(returnAddress('/libraries')).toBe('/libraries?page=3&sort=name');
  });

  it('uses the address as given for a page that was never opened', () => {
    expect(returnAddress('/providers')).toBe('/providers');
    expect(returnAddress('/project/never?tab=album')).toBe('/project/never?tab=album');
  });

  it('forgets the old page once the list is opened anew', () => {
    rememberAddress('/campaigns', '?page=2');
    rememberAddress('/campaigns', '');
    expect(returnAddress('/campaigns')).toBe('/campaigns');
  });

  it('keeps to the tab it is asked for', () => {
    rememberAddress('/project/a', '?tab=album&albumPage=2&albumSort=oldest');
    expect(returnAddress('/project/a?tab=album')).toBe('/project/a?tab=album&albumPage=2&albumSort=oldest');
    expect(returnAddress('/project/a?tab=completed')).toBe('/project/a?tab=completed');
  });
});

describe('scrollStep', () => {
  const album = { pathname: '/project/a', search: '?tab=album' };

  it('restores the position when returning to a page', () => {
    expect(scrollStep(null, album, true)).toBe('restore');
    expect(scrollStep({ pathname: '/project/a/notes', search: '' }, album, true)).toBe('restore');
    expect(scrollStep({ pathname: '/project/a', search: '?tab=album&albumPage=2' }, album, true)).toBe('restore');
  });

  it('starts a page opened anew at the top', () => {
    expect(scrollStep(null, album, false)).toBe('top');
    expect(scrollStep({ pathname: '/projects', search: '' }, album, false)).toBe('top');
  });

  it('restores a tab that is switched back to', () => {
    expect(scrollStep({ pathname: '/project/a', search: '?tab=completed' }, album, false)).toBe('restore-tab');
    expect(scrollStep({ pathname: '/project/a', search: '' }, album, false)).toBe('restore-tab');
  });

  it('leaves paging and filtering to the list', () => {
    expect(scrollStep(album, { pathname: '/project/a', search: '?tab=album&albumPage=2' }, false)).toBe('keep');
  });
});
