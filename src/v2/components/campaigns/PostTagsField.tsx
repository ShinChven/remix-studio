import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, ChipSet, InputChip, Text, TextField } from '../../../m3';

/** Tags one post keeps; see server/utils/post-tags.ts. */
export const POST_TAGS_MAX = 30;
const POST_TAG_MAX_LENGTH = 50;

/** Mirrors the server's normalizePostTags: no "#", single spaces, no duplicates, 50 characters, 30 tags. */
export function normalizePostTags(values: readonly string[]): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const tag = Array.from(value.replace(/^[\s#＃]+/u, '').replace(/\s+/g, ' ').trim())
      .slice(0, POST_TAG_MAX_LENGTH)
      .join('')
      .trim();
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length === POST_TAGS_MAX) break;
  }
  return tags;
}

/** Splits typed text into tags at commas and before each "#". */
function splitTyped(value: string): string[] {
  return value.split(/[,，]|(?=[#＃])/u);
}

interface PostTagsFieldProps {
  tags: string[];
  onChange: (tags: string[]) => void;
}

/** Edits a post's tags inline: type one or several (comma or "#" separated), remove with a chip's ×. */
export function PostTagsField({ tags, onChange }: PostTagsFieldProps) {
  const { t } = useTranslation();
  const [input, setInput] = useState('');
  const full = tags.length >= POST_TAGS_MAX;

  const add = () => {
    const next = normalizePostTags([...tags, ...splitTyped(input)]);
    setInput('');
    if (next.length !== tags.length) onChange(next);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start gap-2">
        <TextField
          variant="outlined"
          label={t('v2.campaigns.postForm.tags')}
          value={input}
          onValueChange={setInput}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
          // Leaving the field keeps what was typed, so Save does not drop it.
          onBlur={() => input.trim() && add()}
          disabled={full}
          className="min-w-0 flex-1"
          fullWidth
        />
        <Button variant="tonal" size="md" icon="add" onClick={add} disabled={full || !input.trim()}>
          {t('tagModal.add')}
        </Button>
      </div>
      <Text variant="body-small" className="text-on-surface-variant">
        {full ? t('v2.campaigns.postForm.tagsFull', { max: POST_TAGS_MAX }) : t('v2.campaigns.postForm.tagsHint')}
      </Text>
      {tags.length > 0 ? (
        <ChipSet aria-label={t('v2.campaigns.postForm.tags')}>
          {tags.map((tag) => (
            <InputChip key={tag} label={tag} icon="tag" onRemove={() => onChange(tags.filter((x) => x !== tag))} />
          ))}
        </ChipSet>
      ) : (
        <Text variant="body-small" className="v2-dashed-note">
          {t('v2.campaigns.postForm.noTags')}
        </Text>
      )}
    </div>
  );
}
