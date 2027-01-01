import { writeFileSync } from 'node:fs';

// Regenerates assets/runner-{light,dark}.svg used in README.md.
const out = process.argv[2] ?? new URL('../assets', import.meta.url).pathname;

const themes = {
  light: {
    bg: '#fffbfa', bgStroke: '#eedfdc', card: '#ffffff', cardStroke: '#dccbc8',
    text: '#211a19', muted: '#5b4d4b', label: '#7c6a67', tile: '#fdf1ee', tileLine: '#c9a7a1',
    accent: '#c8434f', accentSoft: '#fff1ee', accentStroke: '#eda79f', track: '#f5cfc9',
  },
  dark: {
    bg: '#161112', bgStroke: '#33282a', card: '#1f1819', cardStroke: '#463739',
    text: '#f1e6e5', muted: '#c9b9b7', label: '#a39190', tile: '#33282a', tileLine: '#8d7674',
    accent: '#ff8f86', accentSoft: '#2b1b1d', accentStroke: '#8c4649', track: '#57383a',
  },
};

// Sky, far hill, near hill
const scenes = [
  ['#f8c9c2', '#e0685c', '#96322f'], ['#fbe0a8', '#e0a63c', '#835413'],
  ['#f3c6dd', '#c64f8a', '#702450'], ['#bfe5df', '#4fa69b', '#1c544f'],
  ['#c5e6cd', '#52a56b', '#1d5630'],
];

const FONT = `'Roboto Flex', Roboto, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif`;
const TITLE = 'How Remix Runner works. Jobs wait in the Remix Studio queue. Each runner asks for work, makes the image or video on your machine and uploads the result to the album. Runners with the same model share a batch.';

const icons = {
  gpu: '<rect x="2" y="5" width="20" height="12" rx="2.5"/><circle cx="8" cy="11" r="2.8"/><circle cx="16" cy="11" r="2.8"/><path d="M6 17v3M10 17v3"/>',
  laptop: '<rect x="4" y="4" width="16" height="11" rx="2"/><path d="M2 19h20"/>',
  outgoing: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>',
  match: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
};

function build(t) {
  const p = [];
  const text = (x, y, s, { size = 14, weight = 400, fill = t.text, anchor = 'start', ls = 0 } = {}) =>
    p.push(`<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}"${ls ? ` letter-spacing="${ls}"` : ''}>${s}</text>`);
  const rect = (x, y, w, h, fill, stroke = 'none', rx = 20, extra = '') =>
    p.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" stroke="${stroke}"${extra}/>`);
  const icon = (name, x, y) => {
    rect(x, y, 38, 38, t.tile, 'none', 12);
    p.push(`<g transform="translate(${x + 9} ${y + 9}) scale(0.833)" fill="none" stroke="${t.accent}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</g>`);
  };
  const label = (x, y, s) => text(x, y, s, { size: 11.5, weight: 700, fill: t.label, ls: 1.6 });
  const arrow = (x1, x2, y) =>
    p.push(`<path d="M${x1} ${y} L${x2} ${y}" stroke="${t.accent}" stroke-width="2" fill="none" marker-end="url(#arrow)"/>`);
  const job = (x, y, s = 34) => {
    rect(x, y, s, s, t.tile, t.accentStroke, 9);
    p.push(`<path d="M${x + 9} ${y + 12}h${s - 18}M${x + 9} ${y + 17}h${s - 18}M${x + 9} ${y + 22}h${s - 25}" stroke="${t.tileLine}" stroke-width="1.8" stroke-linecap="round"/>`);
  };
  const picture = (x, y, [sky, far, near]) =>
    p.push(`<g transform="translate(${x} ${y})" clip-path="url(#picture)"><path d="M0 0h50v50H0z" fill="${sky}"/><circle cx="35" cy="14" r="5" fill="#fff" fill-opacity=".85"/><path d="M0 29q12-11 25-2t25-3v26H0z" fill="${far}"/><path d="M0 40q14-9 27-2t23-3v15H0z" fill="${near}"/></g>`);

  const W = 1200, H = 560;
  rect(0.5, 0.5, W - 1, H - 1, t.bg, t.bgStroke, 28);

  // Queue
  label(40, 56, 'REMIX STUDIO');
  rect(40, 72, 290, 320, t.card, t.cardStroke);
  text(64, 110, 'Queue', { size: 18, weight: 700 });
  text(64, 131, 'One batch of jobs, waiting', { size: 13, fill: t.muted });
  for (let i = 0; i < 20; i++) job(64 + (i % 5) * 52, 160 + Math.floor(i / 5) * 54);

  // Jobs out
  text(390, 200, 'Runner asks,', { size: 13, weight: 600, anchor: 'middle' });
  text(390, 217, 'gets a job', { size: 13, weight: 600, anchor: 'middle' });
  arrow(342, 436, 236);

  // Runners
  label(450, 56, 'REMIX RUNNER · YOUR MACHINES');
  rect(450, 72, 300, 320, t.accentSoft, t.accentStroke, 20, ' stroke-width="1.5"');
  text(474, 110, 'Same model on each', { size: 18, weight: 700, fill: t.accent });
  text(474, 131, 'Each takes the next job when free', { size: 13, fill: t.muted });
  [0.75, 0.4, 0.6].forEach((done, i) => {
    const y = 148 + i * 58;
    rect(466, y, 268, 50, t.card, t.cardStroke, 14);
    icon('gpu', 472, y + 6);
    text(522, y + 21, `Runner ${i + 1}`, { size: 13.5, weight: 700 });
    p.push(`<path d="M523 ${y + 35}h150" stroke="${t.track}" stroke-width="4" stroke-linecap="round"/><path d="M523 ${y + 35}h${150 * done}" stroke="${t.accent}" stroke-width="4" stroke-linecap="round"/>`);
    job(692, y + 8);
  });
  rect(466, 322, 268, 50, 'none', t.accentStroke, 14, ' stroke-width="1.5" stroke-dasharray="5 5"');
  text(600, 352, '+ Add a runner to go faster', { size: 13.5, weight: 600, fill: t.accent, anchor: 'middle' });

  // Results back
  text(810, 200, 'Uploads', { size: 13, weight: 600, anchor: 'middle' });
  text(810, 217, 'the result', { size: 13, weight: 600, anchor: 'middle' });
  arrow(762, 856, 236);

  // Album
  label(870, 56, 'REMIX STUDIO');
  rect(870, 72, 290, 320, t.card, t.cardStroke);
  text(894, 110, 'Album', { size: 18, weight: 700 });
  text(894, 131, 'Images and videos, in your project', { size: 13, fill: t.muted });
  for (let i = 0; i < 9; i++) picture(894 + (i % 4) * 64, 160 + Math.floor(i / 4) * 64, scenes[(i * 2) % 5]);
  for (let i = 9; i < 12; i++) rect(894 + (i % 4) * 64, 288, 50, 50, 'none', t.cardStroke, 12, ' stroke-dasharray="4 4"');

  // Notes
  [
    ['laptop', 'Use what you have', 'Mac · Linux with NVIDIA · Google Colab'],
    ['outgoing', 'No open ports', 'Runners only make outgoing connections'],
    ['match', 'Matched by model', 'Jobs go to runners with that exact version'],
  ].forEach(([ic, title, sub], i) => {
    const x = 40 + i * 380;
    rect(x, 424, 360, 96, t.card, t.cardStroke);
    icon(ic, x + 20, 453);
    text(x + 72, 468, title, { size: 16, weight: 700 });
    text(x + 72, 489, sub, { size: 13, fill: t.muted });
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}" role="img" aria-labelledby="title">
<title id="title">${TITLE}</title>
<defs>
<marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M1 1 L9 5 L1 9 z" fill="${t.accent}"/></marker>
<clipPath id="picture"><rect width="50" height="50" rx="12"/></clipPath>
</defs>
${p.join('\n')}
</svg>
`;
}

for (const [name, t] of Object.entries(themes)) {
  writeFileSync(`${out}/runner-${name}.svg`, build(t));
}
