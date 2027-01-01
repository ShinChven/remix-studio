---
layout: home

hero:
  name: Remix Studio
  text: From first draft to finished collection
  tagline: Create text, images, video and audio in a self-hosted workspace. Review drafts, then run the ones you choose with a hosted provider or on your own hardware.
  image:
    light: /Screenshot-light.jpg
    dark: /Screenshot-dark.jpg
    alt: Remix Studio 2.0
  actions:
    - theme: brand
      text: Create your first project
      link: /guide/first-project
    - theme: alt
      text: Set up a server
      link: /guide/docker-deployment
    - theme: alt
      text: Remix Runner
      link: /integrations/runner

features:
  - title: Compose four drafts
    details: Pair two subjects with two styles. See every prompt before sending anything for generation.
    link: /guide/introduction
    linkText: See how Studio works
  - title: Choose where to run
    details: Use a hosted model or generate images and video on an Apple Silicon Mac, a Linux PC with an NVIDIA GPU, or Google Colab.
    link: /integrations/runner#runner-comfyui-or-civitai
    linkText: Compare your options
  - title: Keep the result
    details: Revisit the settings behind a picture, try another variation or collect your favorites in an archive.
    link: /concepts/albums
    linkText: Work with albums
---

These guides cover **2.11.0**. [See what's new](/whats-new#_2-11-0-—-run-models-on-your-own-machines) · [Find a setting](/guide/studio-navigation) · [Troubleshoot a problem](/operations/troubleshooting)

## New: run models on your own machine

Studio keeps your projects and albums on your server. [Remix Runner](/integrations/runner) is a separate program that asks Studio for image and video jobs. Your GPU can be on another machine, even behind a home router.

<RunnerDiagram />

Using Studio 2.11.0 or later? [Check your hardware](/integrations/runner#what-you-need), [connect a machine](/integrations/remix-runner) or [follow one image](/integrations/runner-jobs#follow-one-image). Most model versions are experimental. Colab uses paid compute units.

## Multimodal by design

- **Create** — Build [libraries](/concepts/libraries) from text and media, then [combine or shuffle](/concepts/workflows) them in a project. Try a [video, speech or text workflow](/concepts/supported-workflows#try-a-workflow).
- **Automate** — Ask the [Assistant](/concepts/assistant) to prepare drafts or connect an [MCP client](/integrations/mcp) to the same workspace. Review the proposed changes before starting a batch.
- **Share** — Prepare [campaign posts](/concepts/campaigns), [export a collection](/concepts/exports), make [Ultra HDR images](/concepts/ultra-hdr) or [browse albums on TV](/integrations/tv-and-devices).

Studio is available in English, Simplified Chinese, Traditional Chinese, Japanese, Korean and French.

## Watch the demo

This walkthrough shows Studio 2.0. The [first project guide](/guide/first-project) covers the current controls.

<div class="home-video-frame">
  <iframe
    src="https://www.youtube-nocookie.com/embed/gPqX6lN5-yM"
    title="Remix Studio 2.0 Demo"
    loading="lazy"
    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
    referrerpolicy="strict-origin-when-cross-origin"
    allowfullscreen
  ></iframe>
</div>

## Found a bug or have a request?

Please report it on [GitHub Issues](https://github.com/ShinChven/remix-studio/issues). Bug reports, feature requests, and questions are all welcome — clear reports with steps to reproduce help the most.
