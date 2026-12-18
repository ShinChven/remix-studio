/**
 * The newer Gemini 3.x and 4 models are tuned for their default sampling and reject
 * the legacy knobs (`temperature`, `topP`, `topK`) instead of ignoring them, so
 * those fields have to be left out of the request entirely.
 *
 * Kept in one place so the assistant chat adapter and the text generators agree
 * on which models still accept them.
 */
const MODELS_WITHOUT_SAMPLING_PARAMETERS = new Set([
  'gemini-helium',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
]);

export function geminiSupportsSamplingParameters(modelId: string): boolean {
  return !MODELS_WITHOUT_SAMPLING_PARAMETERS.has(modelId);
}

/**
 * Gemini models that expose thinking output / thought streaming.
 * Gemini Helium dropped the `4` generation digit from its model ID, so keep
 * this check centralized instead of matching `gemini-4` directly at call sites.
 */
export function geminiSupportsThinking(modelId: string): boolean {
  return (
    modelId.includes('gemini-helium') ||
    modelId.includes('gemini-4') ||
    modelId.includes('gemini-3') ||
    modelId.includes('thinking')
  );
}

export function nanoBanana3Background(background?: string, format?: string): string | undefined {
  const mode = background?.toUpperCase();
  if (mode === 'TRANSPARENT' && /^(jpe?g)$/i.test(format || '')) {
    throw new Error('Transparent background requires PNG or WebP output format');
  }
  if (mode === 'AUTO' || mode === 'TRANSPARENT' || mode === 'OPAQUE') return mode;
}
