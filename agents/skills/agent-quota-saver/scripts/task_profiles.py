"""Task-specific quota policies. Primary supplies observable facts; no model calls."""
import copy, json, re
import workflow as w

PROFILES=('feature','bugfix','deep-debug')
COMPLEX=('concurrency','network-timing','performance','resource-leak','multi-module','long-repro')
ID=re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,39}\Z')

def task_path(task_id):
    if not isinstance(task_id,str) or not ID.fullmatch(task_id): raise ValueError('invalid task ID')
    return w.checked_state_path(w.STATE/'tasks'/task_id)

def task_file(task_id, name):
    path = w.checked_state_path(task_path(task_id) / name)
    if path.exists():
        return path
    return w.checked_state_path(w.LEGACY_STATE / 'tasks' / task_id / name)

def state(task_id):
    if not task_id: return {}
    p=task_file(task_id,'profile.json')
    if p.is_symlink(): raise ValueError('symlink profile state')
    if not p.exists(): return {}
    s=json.loads(p.read_text(encoding='utf-8'))
    if s.get('taskId')!=task_id or s.get('profile') not in PROFILES: raise ValueError('invalid task profile state')
    return s

def select(task_id=None, requested=None, failed_attempts=0, debug_seconds=0, signals=(), persist=False):
    if requested is not None and requested not in PROFILES: raise ValueError('invalid profile')
    if any(type(x) is not int or x<0 for x in (failed_attempts,debug_seconds)): raise ValueError('invalid debug counters')
    if any(x not in COMPLEX for x in signals): raise ValueError('invalid complexity signal')
    old=state(task_id); before=old.get('profile'); chosen=requested or before or 'feature'
    if before=='deep-debug' and chosen=='bugfix': chosen='deep-debug' # no downgrade within same task
    if before=='feature' and chosen!='feature': raise ValueError('feature scope cannot be reduced within task; use new task ID')
    reasons=[]
    if chosen=='bugfix':
        if failed_attempts>=3: reasons.append('three failed repair attempts')
        if debug_seconds>=1800: reasons.append('root cause unresolved after 30 minutes')
        if signals: reasons.extend(signals)
        if reasons: chosen='deep-debug'
    if persist and task_id and (before!=chosen or not old):
        new=dict(taskId=task_id,profile=chosen,previousProfile=before,reason=reasons or ['Primary selection / default'],updatedAt=w.now())
        w.atomic(task_path(task_id)/'profile.json',json.dumps(new,ensure_ascii=False,indent=2)+'\n')
    return chosen,reasons

def effective(cfg,profile):
    if profile not in PROFILES: raise ValueError('invalid profile')
    result=copy.deepcopy(cfg)
    p=cfg.get('profile_'+profile.replace('-','_'))
    for sec,keys in {'context':('prepareTokens','candidateTokens','preferredTokens'), 'handoff':('target','softMax','minIntervalSeconds','minGrowthTokens','longTaskSeconds','resumeBytes'), 'fullAuto':('cooldownSeconds',)}.items():
        if p is not None:
            for k in keys: result[sec][k]=p[k]
    if p is not None: result['fullAuto']['minGrowthTokens']=p['compactMinGrowthTokens']
    c=result['context']; h=result['handoff']
    if not 0<c['prepareTokens']<=c['candidateTokens']<=c['preferredTokens'] or not 0<=h['target']<=h['softMax']: raise ValueError('inconsistent profile thresholds/budget')
    return result

def add_selection(p,signals=False):
    p.add_argument('--profile',choices=PROFILES)
    if signals:
        p.add_argument('--failed-attempts',type=int,default=0)
        p.add_argument('--debug-seconds',type=int,default=0,help='time with unresolved root cause')
        p.add_argument('--complex-symptom',choices=COMPLEX,action='append',default=[])

def from_args(a,persist=False,default=None):
    return select(getattr(a,'task_id',None),getattr(a,'profile',None) or default,getattr(a,'failed_attempts',0),getattr(a,'debug_seconds',0),getattr(a,'complex_symptom',()),persist)

def compact_history(task_id):
    if not task_id: return None
    p=task_file(task_id,'compact.json')
    if p.is_symlink(): raise ValueError('symlink compact state')
    return json.loads(p.read_text(encoding='utf-8')) if p.exists() else None

def record_compact(a):
    if a.tokens is not None and a.tokens<0: raise ValueError('invalid token count')
    w.atomic(task_path(a.task_id)/'compact.json',json.dumps({'at':w.now(),'tokensAfter':a.tokens})+'\n')
    print('STATUS: RECORDED')
    return 0
