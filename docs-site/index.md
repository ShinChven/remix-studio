---
layout: home

hero:
  name: Remix Studio
  text: From first draft to finished collection
  tagline: Combine text and media, review each draft, and run selected jobs in your self-hosted workspace. Work directly, with the Assistant, or through MCP.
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
      text: "What's new"
      link: /whats-new

features:
  - icon: 🤖
    title: Multi-Agent Assistant
    details: Run single-agent turns or /agents multi-agent teams with a coordinator and parallel specialist agents, custom instructions and memory, a shared blackboard, interactive architecture graph, step tracker, web search grounding, and generation batch auto-resume.
    link: /concepts/assistant
    linkText: Explore the assistant
  - icon: 🪟
    title: Interactive MCP Apps
    details: Five sandboxed ui:// views — media grid, queue monitor, post preview, project overview, and live generation batch tracker — render inline both in the built-in assistant and in compliant MCP clients.
    link: /integrations/mcp
    linkText: MCP & MCP Apps
  - icon: 🎨
    title: Find your way around
    details: A completely rebuilt workspace with dynamic themes from a seed color or uploaded image, virtualized job lists, and Cmd/Ctrl+K search with @ settings jump.
    link: /guide/studio-navigation
    linkText: Tour the studio
  - icon: 🧩
    title: Combination Engine
    details: Build workflows from reusable libraries and direct inputs, then expand them into full combination sweeps or randomized shuffle samples — 3 subjects × 4 styles × 2 references becomes 24 drafts before you send anything.
    link: /concepts/workflows
    linkText: How workflows work
  - icon: 📚
    title: Reusable Libraries
    details: Store prompt fragments, tags, and media inputs in text, image, video, and audio libraries — plus dedicated assistant skills — and reuse them across every project, campaign, and agent turn.
    link: /concepts/libraries
    linkText: Libraries & prompts
  - icon: 📅
    title: Campaign Workspace
    details: Turn generated copy and media into tagged campaign posts, schedule them on a timeline, and publish across connected social channels like X, Threads, Instagram, and DeviantArt.
    link: /concepts/campaigns
    linkText: Plan campaigns
  - icon: 🖥️
    title: ComfyUI & Civitai
    details: Batch an API-format ComfyUI workflow on a GPU you host, or generate images and Wan or Hunyuan videos with any checkpoint and LoRA on Civitai — every input combines and shuffles like a regular workflow step.
    link: /concepts/projects#project-types
    linkText: Project types
  - icon: 🌅
    title: Ultra HDR
    details: Give album images a gain map that lights up highlights on HDR screens and leaves the original untouched elsewhere. Tune each picture in a dedicated studio with SDR and HDR side by side, batch-generate selected gain maps, then download or export `_HDR.jpg` Ultra HDR JPEGs.
    link: /concepts/ultra-hdr
    linkText: Ultra HDR
  - icon: 📺
    title: Albums on Your TV
    details: Browse albums on the living-room TV with a remote-friendly viewer, in Finder or Explorer over WebDAV, or in a TV's own media app over DLNA — read-only, per device.
    link: /integrations/tv-and-devices
    linkText: TV, WebDAV & DLNA
  - icon: 🏠
    title: Self-Hosted Control
    details: Run Studio with PostgreSQL and S3-compatible storage. Choose which providers receive generation inputs and where you release finished work.
    link: /guide/docker-deployment
    linkText: Deploy it
---

These guides cover **2.11.0**. [See what's new](/whats-new#_2-11-0-—-run-models-on-your-own-machines). Runner, agent visibility controls and drive imports need 2.11.0 or later, so check your installed version first.

[Connect an app](/integrations/connected-apps) · [Use your own machine](/integrations/runner-jobs) · [Manage accounts](/operations/administration) · [Troubleshoot a problem](/operations/troubleshooting)

## Watch the demo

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

## Multimodal by design

Remix Studio 2.0 runs text, image, video, and audio generation projects — plus ComfyUI workflows you host and Civitai models — from one workspace. It combines four layers in one product:

- A **Multi-Agent Assistant** with `/agents` multi-agent teams, inline **MCP Apps**, step tracking, web search, and batch auto-resume
- A **project system** for composing workflows from library-backed and direct inputs
- A **campaign workspace** for scheduling and publishing social posts
- A **background execution stack** for queueing, batch tracking, storing, exporting, and delivering results

Available in English, Simplified Chinese, Traditional Chinese, Japanese, Korean, and French.

> Built with **Google AI Studio** and **Antigravity**.

## Found a bug or have a request?

Please report it on [GitHub Issues](https://github.com/ShinChven/remix-studio/issues). Bug reports, feature requests, and questions are all welcome — clear reports with steps to reproduce help the most.
