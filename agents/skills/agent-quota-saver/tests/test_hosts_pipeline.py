from storage_fixture import isolated_env, run_dir
import json, os, pathlib, subprocess, sys, tempfile, threading, time, unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
SKILL=pathlib.Path(__file__).resolve().parents[1]; RUNNER=SKILL/'scripts/workflow.py'
@unittest.skipIf(os.name=='nt','POSIX CLI fixtures')
class HostsPipeline(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup); self.root=pathlib.Path(self.tmp.name)
        self.env=isolated_env(self); self.bin=self.root/'bin'; self.bin.mkdir(); self.env['PATH']=str(self.bin)+os.pathsep+self.env['PATH']
        self.env.pop('CLAUDECODE',None); self.env.pop('QUOTA_DRIVER_REQUEST',None)
    def call(self,*args,rc=0):
        p=subprocess.run([sys.executable,str(RUNNER),*map(str,args)],cwd=self.root,env=self.env,text=True,capture_output=True,timeout=35)
        self.assertEqual(p.returncode,rc,(p.stdout,p.stderr)); return p.stdout
    def spec(self,stages,**kw):
        p=self.root/'batch.json'; p.write_text(json.dumps(dict(taskId='task1',stages=stages,**kw))); return p
    def state(self,r): return json.loads((run_dir(self,r)/'status.json').read_text())
    def mock(self,name,body):
        p=self.bin/name; p.write_text('#!'+sys.executable+'\n'+body); p.chmod(0o700)
    def git(self):
        def git(*args): subprocess.run(['git',*args],cwd=self.root,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        git('init'); (self.root/'.gitignore').write_text('.agent-workflow/\n'); (self.root/'plan.md').write_text('primary original plan'); git('add','.'); git('-c','user.name=Test','-c','user.email=t@example.com','commit','-m','init')
    def server(self,version='new'):
        class H(BaseHTTPRequestHandler):
            def do_GET(s):
                b=json.dumps({'version':version,'status':'UP'}).encode(); s.send_response(200); s.send_header('Content-Length',str(len(b))); s.end_headers(); s.wfile.write(b)
            def log_message(self,*a): pass
        http=ThreadingHTTPServer(('127.0.0.1',0),H); t=threading.Thread(target=http.serve_forever,daemon=True); t.start(); self.addCleanup(http.server_close); self.addCleanup(http.shutdown)
        return 'http://127.0.0.1:'+str(http.server_port)+'/health'
    def stages(self,url):
        return [dict(id='build',type='build',cmd='true'),dict(id='deploy',type='deploy',cmd='true',dependsOn=['build']),dict(id='wait',type='wait-job',argv=[sys.executable,'-c','import sys;sys.exit(0)'],dependsOn=['deploy'],interval=1,timeout=5),dict(id='ready',type='readiness',url=url,expectedVersion='new',versionField='version',healthField='status',healthValue='UP',dependsOn=['wait'],interval=1,timeout=3,consecutive=1),dict(id='api1',type='integration-test',cmd='false',dependsOn=['ready']),dict(id='api2',type='integration-test',cmd='true',dependsOn=['ready'])]
    def test_pipeline_deploy_wait_ready_and_batch(self):
        self.call('pipeline','--spec',self.spec(self.stages(self.server()),environment='staging',projectType='backend'),'--allow-deploy','--run-id','r',rc=1)
        self.assertEqual([x['status'] for x in self.state('r')['stages']],['PASS','PASS','PASS','PASS','FAIL','PASS'])
    def test_old_version_blocks_tests(self):
        stages=self.stages(self.server('old')); self.call('pipeline','--spec',self.spec(stages,environment='staging'),'--allow-deploy','--run-id','r',rc=124)
        self.assertEqual([x['status'] for x in self.state('r')['stages']][-3:],['TIMEOUT','BLOCKED','BLOCKED'])
    def test_authorization_preflight(self):
        p=self.spec([dict(id='build',cmd='touch must-not-run'),dict(id='deploy',type='deploy',cmd='true')],environment='production')
        self.call('pipeline','--spec',p,rc=125); self.call('pipeline','--spec',p,'--allow-deploy',rc=125); self.assertFalse((self.root/'must-not-run').exists())
        self.call('pipeline','--spec',self.spec([dict(id='db',type='migration',cmd='true')],environment='staging'),'--allow-deploy',rc=125)
    def test_no_version_or_dependency_rejected(self):
        self.call('pipeline','--spec',self.spec([dict(id='deploy',type='deploy',cmd='true'),dict(id='api',type='integration-test',cmd='true')]),'--allow-deploy',rc=125)
        stages=self.stages('http://localhost/health'); del stages[3]['expectedVersion']; self.call('pipeline','--spec',self.spec(stages),'--allow-deploy',rc=125)
    def test_existing_version_without_redeploy(self):
        s=self.stages(self.server())[3:]; s[0]['dependsOn']=[]; s[1]['cmd']='true'; self.call('pipeline','--spec',self.spec(s,existingDeployment=True,environment='staging'),'--run-id','r')
        self.assertEqual(self.state('r')['status'],'PASS')
    def test_pending_job_poll_and_cleanup(self):
        script=self.root/'job.py'; script.write_text('import pathlib,os,sys\np=pathlib.Path(os.environ["QUOTA_PIPELINE_DIR"])/"polled"\nif p.exists(): sys.exit(0)\np.touch(); sys.exit(75)')
        stages=self.stages(self.server()); stages[2]['argv']=[sys.executable,str(script)]; stages[2]['timeout']=8
        stages.append(dict(id='cleanup',type='cleanup',cmd='true'))
        self.call('pipeline','--spec',self.spec(stages),'--allow-deploy','--run-id','r',rc=1); self.assertEqual(self.state('r')['stages'][-1]['status'],'PASS')
    def test_owner_reservation_and_stale_release(self):
        o=json.loads(self.call('owner','claim','--task-id','task1','--host','agy','--session','s1','--confirm-idle')); g=o['generation']
        self.call('owner','claim','--task-id','task2','--host','codex','--session','s2','--confirm-idle',rc=125)
        self.call('pipeline','--spec',self.spec([dict(id='a',cmd='true')]),rc=125)
        self.call('pipeline','--spec',self.spec([dict(id='a',cmd='true')]),'--owner-session','s1','--generation',g,'--run-id','r')
        self.call('owner','release','--task-id','task1','--session','s1','--generation',g,'--confirm-idle'); self.call('owner','claim','--task-id','task1','--host','codex','--session','s2','--confirm-idle')
        self.call('owner','release','--task-id','task1','--session','s1','--generation',g,'--confirm-idle',rc=125)
    def test_portable_prompts_and_tamper(self):
        p=self.spec([dict(id='a',cmd='true')]); self.git(); self.call('pipeline','--spec',p,'--run-id','r'); d=run_dir(self,'r')
        for host in ('agy','codex','claude','generic'):
            self.assertIn('agent-quota-saver',(d/f'resume-{host}.txt').read_text()); self.call('resume','r','--host',host)
        (d/'resume-codex.txt').write_text('tamper'); self.call('resume','r','--host','codex',rc=125)
    def test_codex_queue_single_attempt(self):
        p=self.spec([dict(id='a',cmd='true')]); self.mock('codex','import sys\nif "--help" in sys.argv: print("--thread --message")\nelse: assert "--thread" in sys.argv'); self.git(); self.call('pipeline','--spec',p,'--run-id','r')
        o=json.loads(self.call('owner','claim','--task-id','task1','--host','codex','--session','s2','--confirm-idle')); args=['resume-host','r','--host','codex','--session','s2','--generation',o['generation'],'--confirm-idle']
        self.assertIn('SUBMITTED_UNVERIFIED',self.call(*args)); self.call(*args,rc=125)
    def test_pipeline_plan_aggregates_without_execution(self):
        p=self.spec([dict(id='a',cmd='touch forbidden',timeout=100,expectedSeconds=30),dict(id='b',cmd='true',timeout=300,expectedSeconds=200)])
        d=json.loads(self.call('pipeline-plan','--spec',p)); self.assertEqual(d['expectedStageSeconds'],230); self.assertEqual(d['stageTimeoutBudgetSeconds'],400); self.assertFalse((self.root/'forbidden').exists())
    def test_codex_detached_queue_once(self):
        p=self.spec([dict(id='a',cmd='true')],handoffInputs=['plan.md']); self.mock('codex','import sys\nif "--help" in sys.argv: print("--thread --message")\nelse: assert "--thread" in sys.argv'); self.git()
        o=json.loads(self.call('owner','claim','--task-id','task1','--host','codex','--session','s2','--confirm-idle'))
        self.call('pipeline','--spec',p,'--run-id','r','--owner-session','s2','--generation',o['generation'],'--detach','--queue-on-complete','--confirm-idle','--no-notify')
        ev=run_dir(self,'r')/f'resume-event-{o["generation"]}.json'
        end=time.monotonic()+20
        while time.monotonic()<end:
            if ev.exists() and json.loads(ev.read_text()).get('status')=='SUBMITTED_UNVERIFIED': break
            time.sleep(.1)
        self.assertEqual(json.loads(ev.read_text())['status'],'SUBMITTED_UNVERIFIED')
        self.assertNotIn('activeRun',json.loads(self.call('owner','status')))
        self.call('resume-host','r','--host','codex','--session','s2','--generation',o['generation'],'--confirm-idle',rc=125)
    def test_claude_policy(self):
        p=json.loads(self.call('context-policy','--host','claude','--profile','feature','--tokens','400000','--boundary')); self.assertEqual(p['action'],'AUTO_COLD_START'); self.assertEqual(p['thresholds'],[131072,262144,393216])
    def test_claude_supervisor_hot_and_cold(self):
        # Mock primary yields two batches: first hot resume, then cold new session. Third turn exits.
        plan=self.spec([dict(id='a',cmd='true')],handoffInputs=['plan.md']); prompt=self.root/'prompt.txt'; prompt.write_text('implement')
        self.mock('claude',f'''import sys,os,json,pathlib,subprocess
if '--help' in sys.argv: print('--resume --session-id --model --output-format'); sys.exit(0)
assert sys.argv[sys.argv.index('--model')+1]=='opus'
flag='--resume' if '--resume' in sys.argv else '--session-id'; session=sys.argv[sys.argv.index(flag)+1]
p=pathlib.Path(os.environ['TEMP'])/'calls'; calls=json.loads(p.read_text()) if p.exists() else []; calls.append([flag,session]); p.write_text(json.dumps(calls))
if len(calls)<3:
 a=[sys.executable,{str(RUNNER)!r},'yield-pipeline','--spec',{str(plan)!r}]
 if len(calls)==2:a.append('--cold')
 subprocess.run(a,check=True,stdout=subprocess.DEVNULL)
print(json.dumps(dict(session_id=session,is_error=False,result='ok')))
'''); self.git(); self.call('claude-drive','--task-id','task1','--prompt-file',prompt,'--confirm-idle','--max-cycles',4)
        calls=json.loads((pathlib.Path(self.env['TEMP'])/'calls').read_text()); self.assertEqual([x[0] for x in calls],['--session-id','--resume','--session-id']); self.assertEqual(calls[0][1],calls[1][1]); self.assertNotEqual(calls[1][1],calls[2][1]); self.assertEqual(json.loads(self.call('owner','status'))['state'],'released')
if __name__=='__main__': unittest.main()
