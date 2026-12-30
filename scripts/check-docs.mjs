// Static checks only. Run after VitePress builds, with no application, DB or network.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = file => readFileSync(join(root, file), 'utf8')
const dist = 'docs-site/.vitepress/dist'
const errors = new Set()
const capture = (source, re) => [...source.matchAll(re)].map(match => match[1])
const directory = join(root, dist)
if (!existsSync(join(directory, 'index.html'))) throw Error('Run npm run docs:build first.')
const html = new Map(readdirSync(directory, { recursive: true })
  .filter(name => name.endsWith('.html') && name !== '404.html')
  .map(name => [name.replaceAll('\\', '/'), read(join(dist, name))]))
// Read the generated asset path so a Pages build can be checked in a separate command.
const base = html.get('index.html').match(/href="(\/[^"]*\/?)vp-icons\.css"/)?.[1]
if (!base) throw Error('Cannot determine the VitePress base from index.html.')
const origin = 'https://docs.invalid'
const ids = new Map([...html].map(([name, body]) => [name, new Set(capture(body, /\sid="([^"]+)"/g))]))
const config = read('docs-site/.vitepress/config.ts')
const links = new Set(capture(config, /link:\s*['"](\/[^'"]*)['"]/g))
for (const [file, body] of html) {
  const path = '/' + file.slice(0, -5)
  if (file !== 'index.html' && !links.has(path)) errors.add('Missing nav or sidebar link: ' + path)
  for (const ref of capture(body, /<(?:a|img|script|link)\b[^>]*?\s(?:href|src)="([^"]+)"/g)) {
    const url = new URL(ref, origin + base + file)
    if (url.origin !== origin) continue
    if (!url.pathname.startsWith(base)) {
      errors.add(file + ': link outside base ' + ref)
      continue
    }
    const target = decodeURIComponent(url.pathname.slice(base.length))
    const page = target.endsWith('/') || !target ? target + 'index.html'
      : target.endsWith('.html') ? target : target + '.html'
    if (html.has(page)) {
      if (url.hash && !ids.get(page).has(decodeURIComponent(url.hash.slice(1)))) errors.add(file + ': missing anchor ' + ref)
    } else if (!existsSync(join(directory, target))) errors.add(file + ': missing file ' + ref)
  }
}

// Compare the user-facing tables with source declarations. Fail loudly if a format changes.
function compare(label, source, documented) {
  const expected = new Set(source)
  const actual = new Set(documented)
  if (!expected.size || !actual.size) errors.add('Cannot extract ' + label + '. Check source and Markdown formats.')
  for (const item of expected) if (!actual.has(item)) errors.add(label + ' missing: ' + item)
  for (const item of actual) if (!expected.has(item)) errors.add(label + ' stale: ' + item)
  console.log(expected.size, label)
}

const inventory = read('agent/skills/update-docs/references/coverage.md')
const mappedPages = []
for (const [, article, modules] of inventory.matchAll(/^\| ([\w-]+\/[\w-]+) \| ([\w ]+) \|/gm)) {
  if (!html.has(article + '.html')) errors.add('Unbuilt guide in page ownership map: ' + article)
  mappedPages.push(...modules.trim().split(/\s+/))
}
const pages = readdirSync(join(root, 'src/v2/pages')).filter(name => name.endsWith('.tsx'))
compare('page modules in the guide map', pages.map(name => name.slice(0, -4)), mappedPages)

const models = read('docs-site/concepts/models.md')
const services = new Map([...read('src/v2/components/providers/providerMeta.ts')
  .matchAll(/^\s+(\w+): \{ label: '([^']+)', shape:/gm)].map(([, key, label]) => [key, label]))
const normalize = name => name.replace('Anthropic (Claude)', 'Claude').replace(' DashScope', '').replace(' (Moonshot AI)', '')
compare('provider families', services.values(), capture(models.split('## 2.')[0], /^\| \*\*([^*]+)\*\*/gm).map(normalize))
const chat = read('server/assistant/chat-provider-factory.ts').split('ASSISTANT_SUPPORTED_PROVIDER_TYPES:')[1].split('];')[0]
compare('assistant providers', capture(chat, /'(\w+)'/g).map(key => services.get(key) ?? key),
  capture(models.split('## 6.')[1].split('## Choosing')[0], /^- \*\*([^*]+)\*\*/gm).map(normalize))
const tools = ['tool-definitions', 'project-group-tools', 'project-note-tools', 'campaign-media-tools', 'ultra-hdr-tools']
  .flatMap(name => capture(read('server/mcp/' + name + '.ts'), /^\s+name: '([a-z_0-9]+)',/gm))
const catalog = read('docs-site/integrations/mcp.md').split('## Tool Catalog')[1].split('Important boundaries')[0]
compare('MCP tools', tools, capture(catalog, /\x60([a-z_0-9]+)\x60/g))
const env = new Set(['.env.example', '.env.docker.example'].flatMap(file =>
  capture(read(file), /^(?:#\s*)?([A-Z][A-Z0-9_]+)=/gm)))
const reference = read('docs-site/guide/configuration.md')
for (const key of env) if (!new RegExp('\\b' + key + '\\b').test(reference)) errors.add('Configuration missing: ' + key)
if (!env.size) errors.add('No example configuration keys found.')
console.log(env.size, 'example keys and', html.size, 'pages at', base)
if (errors.size) {
  console.error([...errors].join('\n'))
  process.exitCode = 1
}
