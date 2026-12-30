"""Offline coverage and measurement verification. No database connection."""
import csv, gzip, json, hashlib
from pathlib import Path
from collections import Counter
base=Path(__file__).resolve().parents[1]
d=base/'results'
def load(name):
    with (d/(name+'.tsv')).open() as f:
        return list(csv.DictReader(f,delimiter='\t',quotechar=None,quoting=csv.QUOTE_NONE))
def data(name):
    return json.load(gzip.open(d/(name+'.json.gz')))
def save(name,rows):
    with (d/(name+'.tsv')).open('w') as f:
        w=csv.DictWriter(f,delimiter='\t',fieldnames=list(rows[0]),lineterminator='\n',quotechar=None,quoting=csv.QUOTE_NONE)
        w.writeheader()
        w.writerows(rows)
def validate_sql(row,sql):
    assert int(row['n'])==30 and int(sql['n'])==30 and not row['error'] and not sql['plan_error']
    assert hashlib.sha256(sql['sql'].encode()).hexdigest()[:16]==sql['shape']
    assert sql['exec_ms'] and sql['nodes']
src=load('../sources')
def loc(r):return r['path'],r.get('line',r.get('start')),r['end'],r.get('hash',r.get('sha256_80bit'))
orm={loc(r) for r in src if r['kind']=='ORM'}
assert len(orm)==952
results=[]
for size in ['small','large']:
    dest='prisma-'+size
    if (d/('orm-'+size+'-full.tsv')).exists():
        entries={}
        for run in ['full','refine']:
            key='orm-'+size+'-'+run
            if not (d/(key+'.tsv')).exists(): continue
            rows=load(key)
            details=load(key+'-sql')
            plan={str(r['id']):r for r in data(key)}
            for r in rows:
                idx=r['id']
                parts=[a for a in details if a['id']==idx]
                assert len(parts)==len(plan[idx]['samples'])==int(r['statements'])>0
                for a in parts:
                    assert plan[idx]['samples'][int(a['seq'])-1]['shape']==a['shape']
                entries[int(idx)]=(r,parts,plan[idx])
        assert len(entries)==952
        save(dest,[entries[i][0] for i in sorted(entries)])
        save(dest+'-sql',[s for i in sorted(entries) for s in entries[i][1]])
        with gzip.open(d/(dest+'.json.gz'),'wt') as handle: json.dump([entries[i][2] for i in sorted(entries)],handle,separators=(',',':'))
    rows=load(dest); assert {loc(r) for r in rows}==orm
    detail=load(dest+'-sql')
    plans=data(dest)
    for sql in detail:
        r=rows[int(sql['id'])-1];validate_sql(r,sql)
        s=plans[int(sql['id'])-1]['samples'][int(sql['seq'])-1]
        assert len(s['ms'])==30 and s['plan'] and s['shape']==sql['shape']
    raw=load('raw-base-'+size);tx=load('transactions-'+size)
    assert len(raw)==51 and len(tx)==26 and all(int(r['n'])==30 and not r['error'] for r in raw+tx)
    assert len({r['id'] for r in raw})==32 and all(r['exec_ms'] for r in raw)
    assert len({(r['path'],r['line']) for r in tx})==26
    results.append(dict(scale=size,records=sum(int(r['rows']) for r in load('seed-'+size)),raw_scenarios=len(raw),raw_samples=sum(int(r['n']) for r in raw),orm=len(rows),orm_driver_statements=len(detail),sql_shapes=len(set(r['shape'] for r in detail)),orm_samples=sum(int(r['n']) for r in rows),orm_driver_samples=sum(int(r['n']) for r in detail),no_rows=sum(int(r['rows'])==0 for r in rows),txn_samples=sum(int(r['n']) for r in tx),plans=len(detail)+len(raw)))
    print(results[-1])
    print(Counter(r['flags'] for r in rows).most_common(6))
for k in ['base','upgrade']:
    assert [r['id'] for r in load('migrate-'+k)]==[r['id'] for r in load('../migrations')]
assert len(load('admin'))==5 and all(int(r['errors'])==0 for r in load('concurrency'))
save('coverage',results)
print('Coverage verified')

# One row per measured statement, with call and transaction totals kept separate.
ledger=[]
def record(name,kind,r,ref,scenario,operation):
    ledger.append(dict(dataset=name,kind=kind,id=ref,scenario=scenario,
        path=r.get('path',r.get('src')),line=r.get('line',r.get('start')),
        end=r.get('end',r.get('line')),operation=operation,seq=r.get('seq',''),
        shape=r.get('shape',''),n=r.get('n',1),single_ms=r.get('ms',''),
        **{k:r.get(k,'') for k in ['median_ms','p95_ms','max_ms','mean_ms']},
        rows=r.get('rows',r.get('affected','')),
        **{k:r.get(k,'') for k in ['exec_ms','planning_ms','hits','reads','dirty','temp','wal','nodes','indexes']}))

for name in ['raw-base-small','raw-base-large','index-comparison','fk-paired']:
    table=load(name)
    profiles=data(name)
    assert len(table)==len(profiles)
    for r,p in zip(table,profiles):
        assert not r['error'] and p['plan'] and len(p['ms'])==int(r['n'])==30
        assert all(str(v)==r[k] for k,v in p['info'].items())
        if name.startswith('raw'):
            record(name,'raw',r,r['id'],r['mode'],p['sql'].strip().split()[0])
for name in ['prisma-small','prisma-large','orm-large-hits','orm-large-candidate']:
    calls={r['id']:r for r in load(name)}
    profiles={str(r['id']):r for r in data(name)}
    parts=load(name+'-sql')
    assert calls.keys()==profiles.keys()==set(s['id'] for s in parts)
    if name=='orm-large-hits':
        assert set(calls)=={r['id'] for r in load('prisma-large') if r['rows']=='0'}
        assert all(int(r['rows'])>0 for r in calls.values())
    if name=='orm-large-candidate':assert len(calls)==9
    for i,r in calls.items():
        assert loc(r) in orm and len(profiles[i]['time'])==int(r['n'])==30
        count=int(r['statements'])
        assert len(profiles[i]['samples'])==count
        assert [int(s['seq']) for s in parts if s['id']==i]==list(range(1,count+1))
    for s in parts:
        validate_sql(calls[s['id']],s)
        p=profiles[s['id']]['samples'][int(s['seq'])-1]
        assert p['plan'] and len(p['ms'])==30 and p['shape']==s['shape']
        if name!='orm-large-candidate':
            record(name+'-sql','prisma',s,s['id'],s['flags'],s['model']+'.'+s['method'])
for version in ['base','upgrade']:
    name='migrate-'+version
    for r in load(name):record(name,'migration',r,r['id'],version,r['kind']+' '+r['obj'])
admin_ids={'75':'O01','83':'O02','91':'O03','23':'T02','24':'T03'}
for r in load('admin'):record('admin','admin',r,admin_ids[r['line']],'scratch',r['op'])
assert len(ledger)==2*(51+1157+404)+58+5
assert len({(r['dataset'],r['id'],r['scenario'],r['seq']) for r in ledger})==len(ledger)
for item in data('concurrency'):
    match=[r for r in load('concurrency') if r['kind']==item['kind'] and int(r['workers'])==item['workers']]
    assert len(match)==1 and len(item['data'])==int(match[0]['n'])
state=json.loads((d/'ownership.json').read_text())
assert len(state['databases'])==5 and all(r['dropped'] for r in state['databases'].values())
save('all-statements',ledger)
print('Verified',len(ledger),'measurements, supplemental plans and cleanup journal')

