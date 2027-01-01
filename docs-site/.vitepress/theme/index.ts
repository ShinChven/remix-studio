import type { Theme } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import RunnerDiagram from './components/RunnerDiagram.vue'
import PostcardExample from './components/PostcardExample.vue'
import './style.css'

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component('RunnerDiagram', RunnerDiagram)
    app.component('PostcardExample', PostcardExample)
  },
} satisfies Theme
