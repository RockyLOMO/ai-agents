"""Typed long pipeline stages; only primary-authored commands run. No provider credentials stored."""
import json, os, re, subprocess, sys, time, urllib.request, urllib.error, urllib.parse
import workflow as w

TYPES={'build','unit-test','publish','deploy','wait-job','readiness','migration','integration-test','e2e-test','benchmark','cleanup','analysis','report','command'}
SIDE_EFFECT={'publish','deploy','migration'}
BLOCKING={'build','publish','deploy','wait-job','readiness','migration'}
PROJECTS=('library','backend','frontend','fullstack','infrastructure','generic')
ENVIRONMENTS=('local','test','staging','production')

def normalize(raw, allow_deploy=False, allow_production=False, allow_migration=False):
    """Preflight all stages before any side effect. Legacy untyped batch stays compatible."""
    if not isinstance(raw,dict): raise ValueError('pipeline must be object')
    out=dict(raw); env=out.get('environment','local'); project=out.get('projectType','generic')
    if env not in ENVIRONMENTS or project not in PROJECTS: raise ValueError('invalid environment/projectType')
    existing=out.get('existingDeployment',False)
    if type(existing) is not bool: raise ValueError('existingDeployment must be boolean')
    out.update(environment=env,projectType=project,existingDeployment=existing)
    stages=out.get('stages'); result=[]; deployed=False; readiness_ids=set(); deploy_ids=set(); job_ids=set(); ancestors={}
    if not isinstance(stages,list): raise ValueError('invalid stages')
    for stage in stages:
        if not isinstance(stage,dict): raise ValueError('invalid stage')
        s=dict(stage); typ=s.get('type','command'); sid=s.get('id')
        if typ not in TYPES: raise ValueError('invalid stage type')
        deps=s.get('dependsOn',[])
        if not isinstance(deps,list) or any(not isinstance(d,str) or d not in ancestors for d in deps): raise ValueError('dependencies must refer to prior stages')
        chain=set(deps)
        for d in deps: chain.update(ancestors[d])
        if typ in SIDE_EFFECT:
            if not allow_deploy: raise ValueError('publish/deploy/migration require explicit --allow-deploy')
            if env=='production' and not allow_production: raise ValueError('production requires explicit --allow-production')
            if typ=='migration' and not allow_migration: raise ValueError('migration requires explicit --allow-migration')
        if typ=='deploy':
            if existing: raise ValueError('existingDeployment cannot include deploy')
            deployed=True; deploy_ids.add(sid); readiness_ids.clear()
        if typ in ('wait-job','readiness'):
            if 'cmd' in s or 'gates' in s: raise ValueError('probe stages do not accept cmd/gates')
            if typ=='wait-job':
                argv=s.get('argv')
                if not isinstance(argv,list) or not argv or any(not isinstance(x,str) or not x or '\x00' in x or w.redact(x)!=x for x in argv): raise ValueError('wait-job requires safe argv; 0=success, 75=pending, others=failed')
                if not existing and not (chain & deploy_ids): raise ValueError('wait-job must depend on deployment or declare existingDeployment')
                job_ids.add(sid); readiness_ids.clear()
            else:
                url=s.get('url',''); u=urllib.parse.urlsplit(url)
                if u.scheme not in ('http','https') or not u.hostname or u.username or u.password or u.query or u.fragment: raise ValueError('readiness URL must be HTTP(S), without credentials/query/fragment')
                if (deployed or existing) and (not deploy_ids.issubset(chain) or not job_ids.issubset(chain) or not isinstance(s.get('expectedVersion'),str) or not s['expectedVersion']): raise ValueError('post-deploy readiness requires deployment dependency and expectedVersion')
                if ('healthField' in s)!=('healthValue' in s) or ('healthField' in s and (not isinstance(s['healthField'],str) or not s['healthField'])): raise ValueError('healthField and healthValue must be paired')
                if 'expectedVersion' in s and (not isinstance(s['expectedVersion'],str) or not s['expectedVersion'] or not isinstance(s.get('versionField'),str) or not s['versionField']): raise ValueError('version check requires expectedVersion and versionField')
                readiness_ids.add(sid)
            for key,default,limit in [('interval',5,300),('consecutive',3 if typ=='readiness' else 1,20),('probeTimeout',10,120)]:
                v=s.get(key,default)
                if type(v) is not int or not 1<=v<=limit: raise ValueError('invalid '+key)
                s[key]=v
            s.setdefault('timeout',300 if typ=='readiness' else 1800); s['long']=True
        elif set(s)&{'url','expectedVersion','versionField','argv','interval','consecutive','probeTimeout','healthField','healthValue'}: raise ValueError('probe fields only allowed for wait-job/readiness')
        if typ in ('integration-test','e2e-test','benchmark') and (deployed or existing) and not (chain & readiness_ids): raise ValueError('post-deploy tests require dependency on version readiness')
        if typ in BLOCKING: s['blocking']=True
        if typ in SIDE_EFFECT|{'wait-job','readiness','integration-test','e2e-test','benchmark'}: s.setdefault('long',True)
        if typ=='cleanup':
            # Cleanup is an explicitly authored, independently safe command; no destructive default.
            if s.get('blocking') or deps: raise ValueError('cleanup must be independent and nonblocking')
            if env=='production' and not allow_production: raise ValueError('production cleanup requires authorization')
        if typ!='command': s['type']=typ
        result.append(s); ancestors[sid]=chain
    out['stages']=result
    return out

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs): return None

def http_probe(s,timeout):
    # No auth headers, cookies, redirects or response body logs. For authenticated checks use own script.
    try:
        with urllib.request.build_opener(NoRedirect()).open(s['url'],timeout=timeout) as r:
            if not 200<=r.status<300: return False,'HTTP not ready'
            if 'expectedVersion' in s or 'healthField' in s:
                b=r.read(65537)
                if len(b)>65536: return False,'version response too large'
                data=json.loads(b)
                for field,value in [('versionField','expectedVersion'),('healthField','healthValue')]:
                    if field not in s: continue
                    val=data
                    for k in s[field].split('.'): val=val[k]
                    if type(val) is not type(s[value]) or val!=s[value]: return False,'version mismatch' if field=='versionField' else 'health mismatch'
            return True,'ready'
    except (OSError,ValueError,KeyError,TypeError,urllib.error.URLError): return False,'readiness probe unavailable or invalid'

def job_probe(s,timeout,pipeline_dir):
    p=None
    try:
        p=w.popen(s['argv'],cwd=w.ROOT,env=dict(os.environ,QUOTA_PIPELINE_DIR=str(pipeline_dir)),stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        rc=p.wait(timeout=timeout)
        return rc==0, 'job successful' if rc==0 else 'job pending' if rc==75 else 'job terminal failure'
    except subprocess.TimeoutExpired: return False,'job probe timeout'
    except OSError: return False,'job terminal failure'
    finally:
        if p is not None and (not w.WINDOWS or p.poll() is None): w.terminate(p)

def bounded_http(s,timeout,pipeline_dir):
    # Separate process bounds even DNS lookup and slow-stream reads; no raw response forwarded.
    p=None
    try:
        p=w.popen([sys.executable,__file__,'http-probe',json.dumps(s),str(timeout)],cwd=w.ROOT,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
        data,_=p.communicate(timeout=timeout)
        if p.returncode!=0: return False,'readiness probe failed'
        ok,detail=json.loads(data)
        return bool(ok),str(detail)
    except (OSError,ValueError,subprocess.TimeoutExpired): return False,'readiness probe timed out or failed'
    finally:
        if p is not None and (not w.WINDOWS or p.poll() is None): w.terminate(p)

def execute(s,rid,pipeline_dir):
    run=w.create_run(rid)
    with w.run_activity(run):
        start=time.monotonic(); end=start+s['timeout']; consecutive=0; attempts=0; status='TIMEOUT'; detail='deadline expired'
        def save(status,phase):
            w.atomic(run/'status.json',json.dumps(dict(runId=rid,status=status,phase=phase,attempts=attempts,durationSeconds=round(time.monotonic()-start,3),detail=detail))+'\n')
        save('RUNNING','probe')
        try:
            with (run/'output.log').open('w',encoding='utf-8') as f:
                while time.monotonic()<end:
                    remaining=end-time.monotonic(); attempts+=1
                    ok,detail=(bounded_http if s['type']=='readiness' else job_probe)(s,min(s['probeTimeout'],max(.01,remaining)),pipeline_dir)
                    f.write(f'{attempts}: {detail}\n'); f.flush()
                    consecutive=consecutive+1 if ok else 0
                    if detail=='job terminal failure': status='FAIL'; break
                    if consecutive>=s['consecutive'] and time.monotonic()<=end: status='PASS'; break
                    time.sleep(max(0,min(s['interval'],end-time.monotonic())))
        except KeyboardInterrupt: status='CANCELLED'; detail='interrupted'
        except Exception: status='ERROR'; detail='probe execution error'
        w.atomic(run/'report.txt',f'STATUS: {status}\nDETAIL: {detail}\nATTEMPTS: {attempts}\n')
        save(status,'done')

if __name__=="__main__":
    if len(sys.argv)==4 and sys.argv[1]=="http-probe": print(json.dumps(http_probe(json.loads(sys.argv[2]),float(sys.argv[3]))))
    else: sys.exit(2)
