<script setup lang="ts">
const exchange = [
  { title: 'Asks for a job', detail: 'when it is free', toStudio: true },
  { title: 'Gets the job', detail: 'prompt and reference files', toStudio: false },
  { title: 'Uploads the result', detail: 'image or video', toStudio: true },
]
</script>

<template>
  <figure class="runner-diagram" aria-label="How Remix Runner works">
    <div class="flow">
      <div class="side">
        <div class="name">Remix Studio</div>
        <div class="where">Your server</div>
        <div class="step"><b>Drafts</b><span>You choose what to run</span></div>
        <div class="step"><b>Queue</b><span>Jobs wait for a runner</span></div>
        <div class="step"><b>Album</b><span>Results are saved here</span></div>
      </div>

      <div class="exchange">
        <div v-for="item in exchange" :key="item.title" class="message" :class="{ 'to-studio': item.toStudio }">
          <div class="label"><b>{{ item.title }}</b><span>{{ item.detail }}</span></div>
          <svg class="arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6" /></svg>
        </div>
      </div>

      <div class="side machine">
        <div class="name">Remix Runner</div>
        <div class="where">Your computer or Colab</div>
        <div class="step"><b>Open models</b><span>MiniMax H3, Qwen Image 2.1, LTX-2.5</span></div>
        <div class="step"><b>Hardware</b><span>Apple Silicon or an NVIDIA GPU</span></div>
      </div>
    </div>
    <figcaption>Runner initiates the connection to Studio. You can leave inbound ports closed on the Runner machine.</figcaption>
  </figure>
</template>

<style scoped>
.runner-diagram {
  margin: 24px 0;
  container-type: inline-size;
}

.flow {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 0.9fr) minmax(0, 1fr);
  gap: 16px;
}

.side {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 20px;
  border: 1px solid var(--vp-c-border);
  border-radius: 24px;
  background: var(--m3-surface-low);
}

.machine {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}

.name {
  font-size: 18px;
  font-weight: 700;
  line-height: 24px;
}

.where {
  margin: -6px 0 6px;
  color: var(--vp-c-text-2);
  font-size: 14px;
  line-height: 20px;
}

.step {
  display: flex;
  flex: 1;
  flex-direction: column;
  justify-content: center;
  padding: 10px 14px;
  border-radius: 14px;
  background: var(--vp-c-bg-elv);
}

.step b,
.label b {
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
}

.step span,
.label span {
  color: var(--vp-c-text-2);
  font-size: 13px;
  line-height: 18px;
}

.exchange {
  display: flex;
  flex-direction: column;
  justify-content: space-around;
  gap: 16px;
}

.message {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
}

.label {
  display: flex;
  flex-direction: column;
}

.arrow {
  width: 32px;
  height: 32px;
  fill: none;
  stroke: var(--vp-c-brand-1);
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 2;
}

.to-studio .arrow {
  transform: rotate(180deg);
}

figcaption {
  margin-top: 12px;
  color: var(--vp-c-text-2);
  font-size: 14px;
  line-height: 20px;
  text-align: center;
}

@container (max-width: 599px) {
  .flow {
    grid-template-columns: minmax(0, 1fr);
  }

  .message {
    flex-direction: row-reverse;
    justify-content: flex-end;
    gap: 12px;
    padding-left: 20px;
    text-align: left;
  }

  .arrow {
    flex: none;
    transform: rotate(90deg);
  }

  .to-studio .arrow {
    transform: rotate(-90deg);
  }
}
</style>
