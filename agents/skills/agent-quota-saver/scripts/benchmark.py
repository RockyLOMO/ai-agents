"""Deterministic performance gates. No model participates in PASS/FAIL."""
import json, math, os
from pathlib import Path


def read_json(path):
    with path.open('rb') as f:
        raw = f.read(1024*1024+1)
    if len(raw)>1024*1024: raise ValueError('JSON exceeds 1 MiB')
    def unique(pairs):
        d={}
        for k,v in pairs:
            if k in d: raise ValueError('duplicate JSON key')
            d[k]=v
        return d
    return json.loads(raw.decode('utf-8-sig'),object_pairs_hook=unique)


def number(v):
    if type(v) not in (int,float) or not math.isfinite(v): raise ValueError('nonfinite or invalid number')
    return v


def load_gates(path):
    d=read_json(Path(path))
    if not isinstance(d,dict) or not isinstance(d.get('context'),dict) or not d['context'] or not isinstance(d.get('gates'),list) or not 1<=len(d['gates'])<=200: raise ValueError('invalid gate definition')
    seen=set()
    for g in d['gates']:
        if not isinstance(g,dict) or not isinstance(g.get('metric'),str) or not g['metric'] or len(g['metric'])>160 or g['metric'] in seen: raise ValueError('invalid or duplicate gate metric')
        seen.add(g['metric']); op=g.get('op'); limit=number(g.get('limit'))
        if op not in ('min','max','max_increase_pct','max_decrease_pct'): raise ValueError('invalid gate operator')
        if op.endswith('_pct') and (number(g.get('baseline'))<=0 or limit<0): raise ValueError('relative gate requires positive baseline, nonnegative tolerance')
    return d


def evaluate(spec,path,rid):
    try:
        if path.is_symlink() or not path.is_file(): raise ValueError('missing or unsafe metrics file')
        d=read_json(path)
        if d.get('runId')!=rid or json.dumps(d.get('context'),sort_keys=True)!=json.dumps(spec['context'],sort_keys=True): raise ValueError('run ID or benchmark context mismatch')
        metrics=d.get('metrics'); rows=[]
        if not isinstance(metrics,dict): raise ValueError('missing metrics object')
        for g in spec['gates']:
            key=g['metric']; op=g['op']; limit=g['limit']
            try:
                v=number(metrics[key]); actual=v
                if op=='max_increase_pct': actual=number((v-g['baseline'])/g['baseline']*100)
                if op=='max_decrease_pct': actual=number((g['baseline']-v)/g['baseline']*100)
                ok=actual>=limit if op=='min' else actual<=limit
                rows.append(dict(metric=key,op=op,value=v,actual=actual,limit=limit,status='PASS' if ok else 'FAIL'))
            except (KeyError,ValueError,OverflowError): rows.append(dict(metric=key,status='INCONCLUSIVE',reason='missing or invalid metric'))
        status='FAIL' if any(r['status']=='FAIL' for r in rows) else 'INCONCLUSIVE' if any(r['status']=='INCONCLUSIVE' for r in rows) else 'PASS'
        return dict(status=status,total=len(rows),passed=sum(r['status']=='PASS' for r in rows),gates=rows)
    except (OSError,ValueError,TypeError,AttributeError,OverflowError) as e:
        return dict(status='INCONCLUSIVE',total=len(spec['gates']),passed=0,reason='metrics missing, invalid or mismatched',gates=[])
