import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  PROVIDER_MODELS_MAP,
  resolveCustomModels,
} from '../../src/types';
import { MODEL_DOCS_MAP } from '../../src/lib/model-docs';

test('every bundled model has a valid official docsUrl and no orphaned entries exist', () => {
  const catalogIds = new Set<string>();
  for (const [provider, models] of Object.entries(PROVIDER_MODELS_MAP)) {
    for (const model of models) {
      catalogIds.add(model.id);
      assert.ok(
        model.docsUrl && model.docsUrl.startsWith('https://'),
        `${provider}/${model.id} is missing a valid https:// docsUrl`,
      );
      if (model.modelPageUrl !== undefined) {
        assert.ok(
          model.modelPageUrl.startsWith('https://'),
          `${provider}/${model.id} has an invalid modelPageUrl: ${model.modelPageUrl}`,
        );
      }
    }
  }

  for (const id of Object.keys(MODEL_DOCS_MAP)) {
    assert.ok(catalogIds.has(id), `Orphaned MODEL_DOCS_MAP entry: ${id}`);
  }
});

test('custom model aliases inherit docsUrl and modelPageUrl from their base model', () => {
  const [alias] = resolveCustomModels('APIMart', [
    {
      customName: 'Custom Seedance 2.6',
      customModelId: 'seedance-2-6-custom',
      baseModelId: 'apimart-seedance-2-6-video',
    },
  ]);
  assert.ok(alias);
  assert.equal(alias.docsUrl, 'https://docs.apimart.ai/en/api-reference/videos/seedance-2-6/generation.md');
  assert.equal(alias.modelPageUrl, 'https://apimart.ai/model/doubao-seedance-2-6');
});

test('APIMart Ext and Official channel models keep distinct doc routes and parent model pages', () => {
  const byId = new Map(PROVIDER_MODELS_MAP.APIMart.map((m) => [m.id, m]));

  // Grok 2.0 Ext vs Official
  assert.equal(
    byId.get('apimart-grok-imagine-2-0-ext')?.docsUrl,
    'https://docs.apimart.ai/en/api-reference/images/grok-imagine-2.0-ext/generation.md',
  );
  assert.equal(
    byId.get('apimart-grok-imagine-image-2-0')?.docsUrl,
    'https://docs.apimart.ai/en/api-reference/images/grok-imagine-2.0-ext/official.md',
  );

  // Veo 3.1 Ext vs Official
  for (const extId of ['apimart-veo3.1-fast-video', 'apimart-veo3.1-quality-video', 'apimart-veo3.1-lite-video']) {
    const model = byId.get(extId);
    assert.equal(model?.docsUrl, 'https://docs.apimart.ai/en/api-reference/videos/veo3/generation.md');
    assert.equal(model?.modelPageUrl, 'https://apimart.ai/model/veo-3-1');
  }
  for (const officialId of ['apimart-veo3.1-fast-official-video', 'apimart-veo3.1-quality-official-video']) {
    const model = byId.get(officialId);
    assert.equal(model?.docsUrl, 'https://docs.apimart.ai/en/api-reference/videos/veo3/generation-official.md');
    assert.equal(model?.modelPageUrl, 'https://apimart.ai/model/veo-3-1');
  }

  // Nested Ext sub-models point back to their parent marketplace page
  assert.equal(byId.get('apimart-nano-banana-3-ext')?.modelPageUrl, 'https://apimart.ai/model/nano-banana-3');
  assert.equal(byId.get('apimart-gpt-image-2-5-ext')?.modelPageUrl, 'https://apimart.ai/model/gpt-image-2-5');
  assert.equal(byId.get('apimart-gemini-omni-1.2-flash-ext-video')?.modelPageUrl, 'https://apimart.ai/model/gemini-omni-1-2-flash');
});
