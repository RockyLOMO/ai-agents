"""Host-neutral handoff, cooperative ownership and explicit CLI continuation.
No Desktop internals, no UI automation, no permission bypass. Ambiguous send = manual check.
"""
import argparse, contextlib, hashlib, json, os, re, shutil, subprocess, sys, time, uuid
from pathlib import Path
from types import SimpleNamespace
import workflow as w
import task_profiles as profiles
import benchmark

HOSTS=('agy','codex','claude','generic')
SESSION=re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}\Z')

def prompt_for(host,prompt):
    model={'agy':'AGY Desktop 主模型','codex':'Codex Desktop 当前选定主模型','claude':'Claude Code CLI Opus','generic':'当前主模型'}[host]
    return f'接力宿主：{model}。不得委托 Haiku/Sonnet 制定计划或实施代码。\n'+prompt+'\n接力前确认旧主模型已停止写入；通过 owner 状态校验控制权。不得自动切换其他宿主。'

def root():
    legacy = w.checked_state_path(w.LEGACY_STATE/'control')
    # Existing owners must keep their original lock and generation across versions.
    p = legacy if (legacy/'owner.json').exists() or (legacy/'owner.lock').exists() else w.checked_state_path(w.STATE/'control')
    p.mkdir(parents=True,exist_ok=True,mode=0o700); return p

def read(path):
    if path.is_symlink(): raise ValueError('unsafe state path')
    return benchmark.read_json(path)

def dump(path,val): w.atomic(path,json.dumps(val,ensure_ascii=False,indent=2)+'\n')

@contextlib.contextmanager
def lock():
    p=root()/'owner.lock'
    try: fd=os.open(p,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    except FileExistsError: raise ValueError('owner lock busy; verify no active process before manual recovery')
    try:
        os.write(fd,str(os.getpid()).encode()); os.close(fd); yield
    finally: p.unlink()

def owner():
    p=root()/'owner.json'
    return read(p) if p.exists() else {'generation':0,'state':'released'}

def check_session(s):
    if not s or not SESSION.fullmatch(s): raise ValueError('explicit valid session identifier required')
    return s

def claim(task,host,session,expected=None):
    profiles.task_path(task); check_session(session)
    if host not in HOSTS: raise ValueError('invalid host')
    with lock():
        o=owner()
        if expected is not None and o['generation']!=expected: raise ValueError('stale owner generation')
        if o['state']!='released': raise ValueError('workspace already owned; stop old writer then release')
        o=dict(taskId=task,host=host,sessionId=session,generation=o['generation']+1,state='active',updatedAt=w.now())
        dump(root()/'owner.json',o); return o

def release(task,session,generation):
    with lock():
        o=owner()
        if o['state']!='active' or (o.get('taskId'),o.get('sessionId'),o['generation'])!=(task,session,generation): raise ValueError('stale or wrong owner')
        if o.get('activeRun'): raise ValueError('pipeline still reserved; reconcile before release')
        o.update(state='released',updatedAt=w.now()); dump(root()/'owner.json',o); return o

def require(task,session,generation):
    o=owner()
    if o['state']!='active' or (o.get('taskId'),o.get('sessionId'),o['generation'])!=(task,session,generation): raise ValueError('stale owner; do not write or resume')
    return o

def reserve(task,session,generation,rid):
    with lock():
        o=owner()
        if o['state']=='released':
            if session is not None or generation is not None: raise ValueError('no active owner')
            return None # legacy unmanaged workflow
        o=require(task,session,generation)
        if o.get('activeRun'): raise ValueError('managed workspace already running a pipeline')
        o['activeRun']=rid; dump(root()/'owner.json',o); return {'session':session,'generation':generation}

def finish(task,binding,rid):
    if binding is None: return
    with lock():
        o=require(task,binding['session'],binding['generation'])
        if o.get('activeRun')!=rid: raise ValueError('pipeline owner mismatch')
        del o['activeRun']; dump(root()/'owner.json',o)

def help_text(args):
    try:
        p=subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=8,check=False)
        return p.stdout[:65536].decode('utf-8','replace') if p.returncode==0 else ''
    except (OSError,subprocess.SubprocessError): return ''

def codex_command():
    exe=shutil.which('codex')
    if not exe: return None
    # Windows npm wrappers require explicit native binary, no unsafe cmd argument interpolation.
    if w.WINDOWS and Path(exe).suffix.lower() in ('.cmd','.bat','.ps1'): return None
    return [exe]

def capabilities(host):
    c=w.claude_command() if host=='claude' else codex_command() if host=='codex' else None
    h=help_text(c+(['queue','--help'] if host=='codex' else ['--help'])) if c else ''
    return {'host':host,'defaultMode':'full-auto' if host=='claude' else 'semi-auto',
            'cliFound':bool(c),'queueSyntaxAvailable':host=='codex' and all(x in h for x in ('--thread','--message')),
            'resumeSyntaxAvailable':host=='claude' and all(x in h for x in ('--resume','--session-id','--output-format','--model')),
            'desktopConnectionVerified':False,'contextMeasurement':'host-supplied','coldStart':'supervised-cli' if host=='claude' else 'manual','periodicPrimaryWakeup':False}

def validate_ready(rid):
    import pipeline
    with contextlib.redirect_stdout(__import__('io').StringIO()): rc=pipeline.resume(SimpleNamespace(run_id=rid,clipboard=False,host=None))
    if rc!=0: raise ValueError('workspace identity not verified; reconcile before auto resume')
    run=w.run_path(rid); return run,read(run/'manifest.json')

def record_event(run,host,gen,action):
    # Single attempt per target generation, including uncertain delivery. Explicit human reconciliation required.
    p=run/f'resume-event-{gen}.json'
    if p.exists(): raise ValueError('resume already attempted for this owner generation; check target manually')
    fd=os.open(p,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    with os.fdopen(fd,'w') as f: json.dump(dict(host=host,generation=gen,action=action,status='ATTEMPTING',at=w.now()),f); f.flush(); os.fsync(f.fileno())
    return p

def send_codex(a):
    run,m=validate_ready(a.run_id)
    with lock():
        o=require(m['taskId'],a.session,a.generation)
        if o.get('activeRun'): raise ValueError('pipeline still active')
        if o['host']!='codex': raise ValueError('target owner not Codex')
        if not a.confirm_idle: raise ValueError('explicit --confirm-idle required (verify Desktop thread and no active writer)')
        if not capabilities('codex')['queueSyntaxAvailable']: raise ValueError('queue not supported; use manual resume --host codex --clipboard')
        ev=record_event(run,'codex',o['generation'],'queue')
        # Only a short pointer to validated material. Do not use --resume on an unverified Desktop thread.
        cmd=codex_command()+['queue','--thread',o['sessionId'],'--message',(run/'resume-codex.txt').read_text(encoding='utf-8')]
        try:
            p=subprocess.run(cmd,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=30)
            result='SUBMITTED_UNVERIFIED' if p.returncode==0 else 'UNKNOWN_CHECK_MANUALLY'
        except (OSError,subprocess.SubprocessError): result='UNKNOWN_CHECK_MANUALLY'
        dump(ev,dict(status=result,host='codex',generation=o['generation'],at=w.now()))
    print('STATUS: '+result+'\nDo not retry automatically. Check Desktop thread; queue exit code is not proof of execution.')
    return 0 if result=='SUBMITTED_UNVERIFIED' else 126

def yield_pipeline(a):
    # Only the supervised primary receives these env vars; helpers remove them. No implicit permissions.
    path=os.environ.get('QUOTA_DRIVER_REQUEST'); task=os.environ.get('QUOTA_DRIVER_TASK'); nonce=os.environ.get('QUOTA_DRIVER_NONCE')
    if not path or not task or not nonce: raise ValueError('yield-pipeline only inside claude-drive')
    p=Path(path)
    if p.parent!=root() or not p.name.startswith('request-') or p.exists(): raise ValueError('invalid or duplicate driver request')
    spec=benchmark.read_json(Path(a.spec))
    if spec.get('taskId')!=task: raise ValueError('pipeline task ID mismatch')
    # Snapshot spec; the supervisor alone executes it after Opus exits.
    dump(p,dict(nonce=nonce,spec=spec,cold=a.cold,authorize=a.authorize))
    print('STATUS: YIELDED\nEnd this Opus turn now. Supervisor runs entire pipeline, then resumes once. Do not run or poll it yourself.')
    return 0

def clean_env():
    return {k:v for k,v in os.environ.items() if k not in ('CLAUDECODE','CLAUDE_CODE_SESSION_ID','QUOTA_DRIVER_REQUEST','QUOTA_DRIVER_TASK','QUOTA_DRIVER_NONCE')}

def last_cold(task):
    if not task: return None
    p=profiles.task_file(task,'cold-start.json')
    return read(p) if p.exists() else None

def drive(a):
    """Foreground *external* supervisor. Opus exits before each pipeline. Explicit user opt-in."""
    import pipeline
    if not a.confirm_idle: raise ValueError('stop other writers/Claude session; require --confirm-idle')
    if not 1<=a.max_cycles<=30 or not 1<=a.turn_timeout<=86400: raise ValueError('invalid driver limits')
    if not capabilities('claude')['resumeSyntaxAvailable']: raise ValueError('Claude CLI resume/model/json flags unavailable')
    profiles.task_path(a.task_id)
    if os.environ.get('QUOTA_DRIVER_REQUEST') or os.environ.get('CLAUDECODE'): raise ValueError('launch driver from ordinary terminal, not inside Claude')
    rid='driver-'+uuid.uuid4().hex[:12]; d=w.create_run(rid)
    if a.run_id:
        run,m=validate_ready(a.run_id)
        if m['taskId']!=a.task_id: raise ValueError('handoff task mismatch')
        prompt=(run/'resume-claude.txt').read_text(encoding='utf-8')
    else:
        prompt=Path(a.prompt_file).read_text(encoding='utf-8')
    if not prompt.strip() or len(prompt.encode())>65536: raise ValueError('empty/oversized primary prompt')
    session=check_session(a.session) if a.session else str(uuid.uuid4())
    o=claim(a.task_id,'claude',session); resume=bool(a.session)
    state={'driverId':rid,'taskId':a.task_id,'status':'RUNNING','sessionId':session,'cycles':0}; dump(d/'status.json',state)
    try:
        for n in range(a.max_cycles):
            nonce=uuid.uuid4().hex; request=root()/('request-'+nonce+'.json')
            env=clean_env(); env.update(QUOTA_DRIVER_REQUEST=str(request),QUOTA_DRIVER_TASK=a.task_id,QUOTA_DRIVER_NONCE=nonce)
            guidance=(f'\n使用 agent-quota-saver Skill；当前主模型 Opus，taskId={a.task_id}。计划、代码、最终验收由你负责。'
                f'长任务请在项目根调用 {sys.executable!r} {str(w.BASE/"scripts/workflow.py")!r} yield-pipeline --spec 路径 '
                '[--cold] [--authorize]，然后立即结束本轮。不要运行或等待该流水线；不要轮询。--cold 仅在策略建议自动冷启动且已保存权威交接输入时使用。'
                '没有后续主模型工作时直接结束，不创建请求。部署权限只能由启动 supervisor 的用户显式授权。')
            cmd=w.claude_command()+['-p','--model','opus','--output-format','json','--permission-mode',a.permission_mode,'--resume' if resume else '--session-id',session,prompt+guidance]
            require(a.task_id,session,o['generation'])
            with (d/f'primary-{n}.json').open('wb') as out,(d/f'primary-{n}.err').open('wb') as err:
                p=w.popen(cmd,cwd=w.ROOT,env=env,stdin=subprocess.DEVNULL,stdout=out,stderr=err)
                try: rc=p.wait(timeout=a.turn_timeout)
                except (subprocess.TimeoutExpired,KeyboardInterrupt): w.terminate(p); raise
                finally:
                    if not w.WINDOWS: w.terminate(p)
            result=read(d/f'primary-{n}.json')
            if rc!=0 or result.get('is_error') or result.get('session_id')!=session: raise ValueError('Opus turn failed or session ID mismatch; inspect driver files')
            if not request.exists(): state.update(status='PRIMARY_EXITED',cycles=n+1,sessionId=session); break
            req=read(request)
            if req.get('nonce')!=nonce or req['spec'].get('taskId')!=a.task_id: raise ValueError('invalid driver request')
            if req.get('cold') and not req['spec'].get('handoffInputs'): raise ValueError('cold resume requires authoritative handoff inputs')
            specpath=d/f'pipeline-{n}.json'; dump(specpath,req['spec'])
            batch=w.new_id(); args=[sys.executable,str(w.BASE/'scripts/workflow.py'),'pipeline','--spec',str(specpath),'--run-id',batch,'--mode','full-auto','--owner-session',session,'--generation',str(o['generation'])]
            if a.authorize and req.get('authorize'): args+=['--authorize']
            for flag in ('allow_deploy','allow_production','allow_migration'):
                if getattr(a,flag): args+=['--'+flag.replace('_','-')]
            # One blocking child command, no primary model waiting or polling.
            with (d/f'pipeline-{n}.log').open('wb') as log:
                p=subprocess.Popen(args,cwd=w.ROOT,env=clean_env(),stdin=subprocess.DEVNULL,stdout=log,stderr=log)
                try: p.wait()
                except KeyboardInterrupt: p.terminate(); p.wait(); raise
            run,m=validate_ready(batch)
            require(a.task_id,session,o['generation'])
            event=record_event(run,'claude',o['generation'],'cold' if req.get('cold') else 'hot')
            if req.get('cold'):
                release(a.task_id,session,o['generation']); session=str(uuid.uuid4()); o=claim(a.task_id,'claude',session); resume=False
                dump(profiles.task_path(a.task_id)/'cold-start.json',dict(at=w.now(),sessionId=session,runId=batch))
            else: resume=True
            dump(event,dict(status='NEXT_TURN_PREPARED',sessionId=session,generation=o['generation'],at=w.now()))
            prompt=(run/'resume-claude.txt').read_text(encoding='utf-8'); state.update(cycles=n+1,sessionId=session,lastRun=batch); dump(d/'status.json',state)
        else: state['status']='CYCLE_LIMIT'; state['cycles']=a.max_cycles
    except (Exception,KeyboardInterrupt) as e:
        state.update(status='STOPPED_VERIFY_REQUIRED',detail=w.bounded(w.redact(str(e)),512))
        # retain owner on ambiguous external state, require manual reconciliation.
        dump(d/'status.json',state); print('STATUS: '+state['status']+'\nDRIVER: '+rid+'\nRUN_DIR: '+str(d)+'\nDETAIL: '+state['detail']); return 125
    release(a.task_id,session,o['generation']); dump(d/'status.json',state)
    print('STATUS: '+state['status']+'\nDRIVER: '+rid+'\nRUN_DIR: '+str(d)+'\nSESSION: '+session+'\nCYCLES: '+str(state['cycles']))
    return 0 if state['status']=='PRIMARY_EXITED' else 126

def add_args(subs):
    p=subs.add_parser('host-capabilities'); p.add_argument('--host',choices=HOSTS,required=True)
    p=subs.add_parser('owner'); p.add_argument('operation',choices=['status','claim','release']); p.add_argument('--task-id'); p.add_argument('--host',choices=HOSTS); p.add_argument('--session'); p.add_argument('--generation',type=int); p.add_argument('--confirm-idle',action='store_true')
    p=subs.add_parser('resume-host'); p.add_argument('run_id'); p.add_argument('--host',choices=['codex'],required=True); p.add_argument('--session',required=True); p.add_argument('--generation',type=int,required=True); p.add_argument('--confirm-idle',action='store_true')
    p=subs.add_parser('yield-pipeline'); p.add_argument('--spec',required=True); p.add_argument('--cold',action='store_true'); p.add_argument('--authorize',action='store_true')
    p=subs.add_parser('claude-drive'); p.add_argument('--task-id',required=True); g=p.add_mutually_exclusive_group(required=True); g.add_argument('--prompt-file'); g.add_argument('--run-id'); p.add_argument('--session'); p.add_argument('--confirm-idle',action='store_true'); p.add_argument('--max-cycles',type=int,default=12); p.add_argument('--turn-timeout',type=int,default=3600); p.add_argument('--permission-mode',choices=['default','acceptEdits','dontAsk'],default='default'); p.add_argument('--authorize',action='store_true'); p.add_argument('--allow-deploy',action='store_true'); p.add_argument('--allow-production',action='store_true'); p.add_argument('--allow-migration',action='store_true')

def dispatch(a):
    if a.action=='host-capabilities': print(json.dumps(capabilities(a.host))); return 0
    if a.action=='resume-host': return send_codex(a)
    if a.action=='yield-pipeline': return yield_pipeline(a)
    if a.action=='claude-drive': return drive(a)
    if a.operation=='status': o=owner()
    else:
        if not a.confirm_idle: raise ValueError('confirm old writer has stopped with --confirm-idle')
        if a.operation=='claim': o=claim(a.task_id,a.host,a.session,a.generation)
        else: o=release(a.task_id,a.session,a.generation)
    print(json.dumps(o)); return 0
