// Run from the repository root. Reads source only. Never imports application code.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from '@babel/parser';

const read = path => readFileSync(path, 'utf8');
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 20);
const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {encoding:'utf8'})
  .split('\0').filter(f => f && !f.startsWith('docs/sql-audit/')).sort();
const rows = [];
const models = new Set([...read('prisma/schema.prisma').matchAll(/^model (\w+)/gm)]
  .map(([, name]) => name[0].toLowerCase() + name.slice(1)));
const methods = /^(find(Unique|First)(OrThrow)?|findMany|create(Many(AndReturn)?)?|update(Many(AndReturn)?)?|delete(Many)?|count|aggregate|groupBy|upsert)$/;
const add = (...cells) => rows.push(cells.map(cell => cell === '' ? '-' : cell).join('\t'));
for (const path of files) {
  if (/\.(sql|prisma|sh)$/i.test(path) || ['agent/export-streaming-architecture.md','agent/social-media-campaigns-plan.md'].includes(path)) {
    const source = read(path);
    add('file',path,source ? 1 : 0,source ? source.split('\n').length - Number(source.endsWith('\n')) : 0,path.split('.').pop(),hash(source),'');
    continue;
  }
  if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
  const source = read(path);
  const plugins = [['typescript', { dts: /\.d\.[cm]?ts$/.test(path) }]];
  if (path.endsWith('x')) plugins.push('jsx');
  const file = parse(source,{sourceType:'unambiguous',plugins});
  const getText = node => source.slice(node.start,node.end);

  function visit(node) {
    const call = ['CallExpression','OptionalCallExpression'].includes(node.type);
    if (call || node.type === 'TaggedTemplateExpression') {
      let expr = call ? node.callee : node.tag;
      while (['TSAsExpression','TSNonNullExpression','TSSatisfiesExpression'].includes(expr.type)) expr = expr.expression;
      const method = getText(expr);
      const parts = method.split('.');
      const fn = parts.at(-1), model = parts.at(-2);
      let kind;
      if (/^\$(?:queryRaw|executeRaw|runCommandRaw)/.test(fn) || method === 'client.query') kind = 'SQL';
      else if (/^Prisma\.(sql|raw|join)$/.test(method)) kind = 'fragment';
      else if (fn === '$transaction') kind = 'transaction';
      else if (parts.length >= 3 && models.has(model) && methods.test(fn)) kind = 'ORM';
      if (kind) {
        const body = getText(node);
        const shape = [];
        if (kind === 'ORM') {
          const arg = node.arguments[0];
          if (arg && arg.type === 'ObjectExpression') {
            for (const prop of arg.properties) shape.push(prop.key ? getText(prop.key) : '...');
          } else if (arg) shape.push('indirect');
        }
        add(kind,path,node.loc.start.line,node.loc.end.line,method,hash(body),shape.join(','));
      }
    } else if (node.type === 'StringLiteral' && /^\s*(ALTER TABLE|DROP INDEX)\b/i.test(node.value)) {
      add('fixture',path,node.loc.start.line,node.loc.end.line,'expected diff',hash(node.value),'');
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) visit(child);
      } else if (value?.type) visit(value);
    }
  }
  visit(file);
}
const snapshot = ['kind\tpath\tstart\tend\toperation\tsha256_80bit\targument_fields',...rows].join('\n')+'\n';
if (process.argv.includes('--print')) process.stdout.write(snapshot);
else {
  const old = read('docs/sql-audit/sources.tsv');
  if (old !== snapshot) {
    const before = new Set(old.trimEnd().split('\n').slice(1)), now = new Set(rows);
    for (const row of before) if (!now.has(row)) console.error('-',row);
    for (const row of now) if (!before.has(row)) console.error('+',row);
    process.exitCode = 1;
  } else {
    // The first four ledger columns are plain tab-separated identifiers and line numbers.
    const ranges = new Map();
    for (const entry of read('docs/sql-audit/migrations.tsv').trimEnd().split('\n').slice(1)) {
      const [id, path, start, end] = entry.split('\t');
      const covered = ranges.get(path) ?? new Set();
      if (!files.includes(path) || !(+start > 0 && +start <= +end)) throw Error('Invalid range ' + id);
      for (let i = +start; i <= +end; i++) {
        if (covered.has(i)) throw Error('Overlapping range ' + id);
        covered.add(i);
      }
      ranges.set(path, covered);
    }
    for (const path of files.filter(f => f.endsWith('.sql'))) {
      const lines = read(path).split('\n');
      const covered = ranges.get(path) ?? new Set();
      for (const i of covered) if (i > lines.length) throw Error('Check range ' + path + '#' + i);
      lines.forEach((line, index) => {
        if (line.trim() && !line.trimStart().startsWith('--') && !covered.has(index + 1)) {
          throw Error('Unreviewed SQL ' + path + '#' + (index + 1));
        }
      });
    }
    console.log('SQL source inventory matches (' + rows.length + ' entries). All SQL lines covered.');
  }
}
