<script setup lang="ts">
import { ref } from 'vue'

const subjects = ['A lighthouse at dusk', 'A sailboat at dawn']
const styles = ['Paper collage', 'Ink drawing']
const drafts = subjects.flatMap(subject => styles.map(style => ({ subject, style })))
const selected = ref(0)
</script>

<template>
  <figure class="postcards">
    <figcaption>Coastal postcards · 4 drafts</figcaption>
    <p>Choose a draft to preview its prompt. This example runs in your browser and sends nothing.</p>
    <div class="choices" role="group" aria-label="Preview one of four drafts">
      <button v-for="(draft, i) in drafts" :key="i" type="button"
        :aria-pressed="selected === i" @click="selected = i">
        <strong>{{ draft.subject }}</strong>
        <span>{{ draft.style }}</span>
      </button>
    </div>
    <div class="preview" aria-live="polite" aria-atomic="true">
      <strong>Prompt {{ selected + 1 }} of {{ drafts.length }}</strong>
      <div>{{ drafts[selected].subject }}</div>
      <div>{{ drafts[selected].style }}</div>
    </div>
  </figure>
</template>

<style scoped>
.postcards {
  margin: 24px 0;
  padding: 20px;
  background: var(--m3-surface-low);
  border-radius: 20px;
  font-size: 15px;
  line-height: 1.5;
  container-type: inline-size;
}
figcaption { font-size: 17px; font-weight: 650; }
.postcards p { margin: 6px 0 16px; line-height: inherit; color: var(--vp-c-text-2); }
.choices {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
@container (max-width: 400px) {
  .choices { grid-template-columns: 1fr; }
}
button, .preview {
  border-radius: 14px;
  padding: 12px 16px;
  background: var(--vp-c-bg-elv);
}
button { text-align: left; border: 1px solid var(--vp-c-border); }
button:hover, button[aria-pressed="true"] { border-color: var(--vp-c-brand-1); }
button[aria-pressed="true"] { background: var(--vp-c-brand-soft); box-shadow: inset 0 0 0 1px var(--vp-c-brand-1); }
button:focus-visible { outline: 2px solid var(--vp-c-brand-1); outline-offset: 2px; }
span { display: block; color: var(--vp-c-text-2); }
.preview { margin-top: 16px; }
.preview strong { color: var(--vp-c-brand-1); }
.preview div { font: 14px/1.6 var(--vp-font-family-mono); margin-top: 10px; }
</style>
