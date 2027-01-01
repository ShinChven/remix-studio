import { defineConfig } from 'vitepress'

// https://vitepress.dev/reference/site-config
export default defineConfig({
  title: 'Remix Studio',
  description:
    'Create text, images, video and audio with Remix Studio. Compose drafts, choose a hosted provider or Remix Runner, and save results in your own workspace.',
  lang: 'en-US',
  // Served from a sub-path on GitHub Pages (e.g. /remix-studio/).
  // CI sets DOCS_BASE; local builds and root-domain hosts default to '/'.
  base: process.env.DOCS_BASE || '/',
  cleanUrls: true,
  lastUpdated: true,
  srcExclude: ['README.md'],

  head: [
    ['meta', { name: 'theme-color', content: '#4f46e5' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.googleapis.com' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' }],
    [
      'link',
      {
        rel: 'stylesheet',
        href: 'https://fonts.googleapis.com/css2?family=Roboto+Flex:opsz,wght@8..144,400..700&family=Roboto+Mono:wght@400;500&display=swap',
      },
    ],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:title', content: 'Remix Studio documentation' }],
    [
      'meta',
      {
        property: 'og:description',
        content:
          'Create text, images, video and audio with Remix Studio. Compose drafts, choose a hosted provider or Remix Runner, and save results in your own workspace.',
      },
    ],
  ],

  themeConfig: {
    logo: undefined,

    nav: [
      { text: 'Guide', link: '/guide/first-project', activeMatch: '/guide/' },
      {
        text: 'Concepts',
        link: '/concepts/workflows',
        activeMatch: '/concepts/',
      },
      {
        text: 'Integrations',
        link: '/integrations/connected-apps',
        activeMatch: '/integrations/(?!runner|remix-runner)',
      },
      {
        text: 'Runner',
        link: '/integrations/runner',
        activeMatch: '/integrations/(runner|remix-runner)',
      },
      {
        text: 'Operations',
        link: '/operations/troubleshooting',
        activeMatch: '/operations/',
      },
      { text: "What's New", link: '/whats-new' },
      {
        text: 'Links',
        items: [
          {
            text: 'GitHub',
            link: 'https://github.com/ShinChven/remix-studio',
          },
          {
            text: 'Releases',
            link: 'https://github.com/ShinChven/remix-studio/releases',
          },
          {
            text: 'Report an Issue',
            link: 'https://github.com/ShinChven/remix-studio/issues',
          },
          {
            text: 'Docker Image',
            link: 'https://github.com/ShinChven/remix-studio/pkgs/container/remix-studio',
          },
        ],
      },
    ],

    sidebar: {
      '/guide/': [
        {
          text: 'Start here',
          collapsed: false,
          items: [
            { text: 'What Is Remix Studio', link: '/guide/introduction' },
            { text: 'Create your first project', link: '/guide/first-project' },
            { text: 'Studio navigation', link: '/guide/studio-navigation' },
            { text: 'Why It Feels Different', link: '/guide/why-different' },
            { text: 'Architecture', link: '/guide/architecture' },
          ],
        },
        {
          text: 'Setup and accounts',
          collapsed: false,
          items: [
            { text: 'Local Development', link: '/guide/local-development' },
            { text: 'Docker Deployment', link: '/guide/docker-deployment' },
            { text: 'Configuration Reference', link: '/guide/configuration' },
            { text: 'Storage Providers', link: '/guide/storage-providers' },
            {
              text: 'Accounts & Security',
              link: '/guide/account-and-security',
            },
            { text: 'Install as an App (PWA)', link: '/guide/install-pwa' },
          ],
        },
      ],
      '/concepts/': [
        {
          text: 'Create',
          items: [
            { text: 'Providers & Models', link: '/concepts/providers' },
            { text: 'Libraries & Prompts', link: '/concepts/libraries' },
            { text: 'Workflows & Combinations', link: '/concepts/workflows' },
            { text: 'Projects & Albums', link: '/concepts/projects' },
            { text: 'Multi-Agent Assistant', link: '/concepts/assistant' },
          ],
        },
        {
          text: 'Review and deliver',
          items: [
            { text: 'Queue & Concurrency', link: '/concepts/queue' },
            { text: 'Work with albums', link: '/concepts/albums' },
            { text: 'Ultra HDR', link: '/concepts/ultra-hdr' },
            { text: 'Exports & Delivery', link: '/concepts/exports' },
            { text: 'Selling Exports', link: '/concepts/selling-exports' },
            { text: 'Campaigns', link: '/concepts/campaigns' },
            { text: 'Storage', link: '/concepts/storage' },
            { text: 'Recycle Bin (Trash)', link: '/concepts/trash' },
          ],
        },
        {
          text: 'Recipes and reference',
          items: [
            { text: 'Supported Workflows', link: '/concepts/supported-workflows' },
            { text: 'ComfyUI', link: '/concepts/comfyui' },
            { text: 'Civitai', link: '/concepts/civitai' },
            { text: 'Model Profiles', link: '/concepts/models' },
          ],
        },
      ],
      '/integrations/': [
        {
          text: 'Integrations',
          collapsed: false,
          items: [
            { text: 'Connected apps', link: '/integrations/connected-apps' },
            { text: 'MCP & MCP Apps', link: '/integrations/mcp' },
            {
              text: 'Calling MCP Tools over HTTP',
              link: '/integrations/mcp-http-client',
            },
            { text: 'Open API', link: '/integrations/open-api' },
          ],
        },
        {
          text: 'Remix Runner',
          collapsed: false,
          items: [
            { text: 'Overview', link: '/integrations/runner' },
            { text: 'Authorizing a Runner', link: '/integrations/remix-runner' },
            { text: 'Run a job on your machine', link: '/integrations/runner-jobs' },
          ],
        },
        {
          text: 'Capture and devices',
          items: [
            {
              text: 'Browser Extension',
              link: '/integrations/chrome-extension',
            },
            {
              text: 'Mobile Share (PWA)',
              link: '/integrations/mobile-share',
            },
            {
              text: 'TV, WebDAV & DLNA',
              link: '/integrations/tv-and-devices',
            },
          ],
        },
        {
          text: 'Social Channels',
          collapsed: false,
          items: [
            { text: 'X (Twitter) Setup', link: '/integrations/x-platform' },
            { text: 'Threads Setup', link: '/integrations/threads-platform' },
            { text: 'Instagram Setup', link: '/integrations/instagram-platform' },
            { text: 'DeviantArt Setup', link: '/integrations/deviantart-platform' },
          ],
        },
      ],
      '/operations/': [
        {
          text: 'Operations',
          collapsed: false,
          items: [
            { text: 'Troubleshooting', link: '/operations/troubleshooting' },
            { text: 'Administration', link: '/operations/administration' },
            {
              text: 'Backup & Restore',
              link: '/operations/backup-and-restore',
            },
            { text: 'Memory Monitoring', link: '/operations/memory-monitoring' },
            { text: 'Upgrading', link: '/operations/upgrading' },
          ],
        },
      ],
    },

    socialLinks: [
      { icon: 'github', link: 'https://github.com/ShinChven/remix-studio' },
    ],

    search: {
      provider: 'local',
    },

    editLink: {
      pattern:
        'https://github.com/ShinChven/remix-studio/edit/main/docs-site/:path',
      text: 'Edit this page on GitHub',
    },

    footer: {
      message: 'Released under the MIT License.',
      copyright: 'Copyright © 2026 ShinChven',
    },
  },
})
