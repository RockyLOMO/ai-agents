from storage_fixture import isolated_env, run_dir
import json, os, pathlib, subprocess, sys, tempfile, unittest
SKILL=pathlib.Path(__file__).resolve().parents[1]; RUNNER=SKILL/'scripts/workflow.py'
@unittest.skipIf(os.name=='nt','POSIX integration fixtures')
class Profiles(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup); self.root=pathlib.Path(self.tmp.name)
        self.env=isolated_env(self); self.bin=self.root/'bin'; self.bin.mkdir(); self.env['PATH']=str(self.bin)+os.pathsep+self.env['PATH']
    def call(self,*args,rc=0):
        p=subprocess.run([sys.executable,str(RUNNER),*args],cwd=self.root,env=self.env,text=True,capture_output=True,timeout=30)
        self.assertEqual(p.returncode,rc,(p.stdout,p.stderr)); return p.stdout
    def policy(self,*args): return json.loads(self.call('context-policy',*args))
    def task(self,*args): return json.loads(self.call('task-profile','--task-id','task1',*args))
    def spec(self,**kw):
        p=self.root/'batch.json'; p.write_text(json.dumps(dict(taskId='task1',stages=[dict(id='repro',cmd='false')],**kw))); return str(p)
    def run_dir(self,r): return run_dir(self,r)
    def state(self,r): return json.loads((self.run_dir(r)/'status.json').read_text())
    def mock(self,body):
        p=self.bin/'claude'; p.write_text('#!'+sys.executable+'\n'+body); p.chmod(0o700)
    def test_thresholds_and_scaling(self):
        for name,expected in [('feature',[262144,393216,524288]),('bugfix',[65536,131072,196608]),('deep-debug',[131072,262144,393216])]:
            self.assertEqual(self.policy('--profile',name)['thresholds'],expected)
        self.assertEqual(self.policy('--profile','feature','--capacity','200000')['thresholds'],[100000,130000,156000])
    def test_bugfix_no_routine_manual_handoff(self):
        self.assertEqual(self.policy('--profile','bugfix','--tokens','140000','--seconds','1800','--boundary')['action'],'PREPARE')
        self.assertEqual(self.policy('--profile','bugfix','--tokens','210000','--boundary')['action'],'PREPARE')
        self.assertEqual(self.policy('--profile','bugfix','--tokens','210000','--boundary','--seconds','1800')['action'],'COLD_HANDOFF')
        self.assertEqual(self.policy('--profile','bugfix','--tokens','210000','--boundary','--seconds','1800','--handoffs','1','--elapsed','9999','--growth','99999')['action'],'PREPARE')
    def test_near_end_and_hard_limit(self):
        self.assertEqual(self.policy('--profile','bugfix','--tokens','210000','--ending','--boundary')['action'],'CONTINUE')
        self.assertEqual(self.policy('--profile','bugfix','--tokens','90000','--capacity','100000','--ending')['action'],'PROTECT_CONTEXT')
    def test_persistent_promotion(self):
        self.assertEqual(self.task('--profile','bugfix')['profile'],'bugfix')
        self.assertEqual(self.task('--failed-attempts','2')['profile'],'bugfix')
        self.assertEqual(self.task('--failed-attempts','3')['profile'],'deep-debug')
        self.assertEqual(self.task('--profile','bugfix')['profile'],'deep-debug')
        self.assertEqual(self.policy('--task-id','task1','--tokens','300000','--debug','--boundary')['action'],'CONTINUE')
    def test_complexity_signals(self):
        for i,flags in enumerate([['--debug-seconds','1800'],['--complex-symptom','performance'],['--complex-symptom','concurrency']]):
            out=json.loads(self.call('task-profile','--task-id','t'+str(i),'--profile','bugfix',*flags)); self.assertEqual(out['profile'],'deep-debug')
    def test_profile_batch_ledger_and_tamper(self):
        (self.root/'decisions.md').write_text('AGY rejected hypothesis A based on evidence X')
        self.call('batch','--spec',self.spec(profile='bugfix',handoffInputs=['decisions.md']),'--run-id','one','--failed-attempts','3',rc=1)
        self.assertEqual(self.state('one')['profile'],'deep-debug'); ledger=self.run_dir('one')/'debug-ledger.md'
        self.assertIn('decisions.md',ledger.read_text()); self.assertIn('repro: FAIL',ledger.read_text())
        self.call('batch','--spec',self.spec(previousRun='one'),'--run-id','two',rc=1)
        self.assertIn('one/debug-ledger.md',(self.run_dir('two')/'debug-ledger.md').read_text())
        self.assertIn('deep-debug',(self.run_dir('two')/'next-prompt.txt').read_text())
        ledger.write_text('tamper'); self.call('resume','one',rc=125)
    def test_profile_route(self):
        self.task('--profile','bugfix')
        self.mock('import sys,json\nassert sys.argv[sys.argv.index("--model")+1]=="haiku"\nprint(json.dumps(dict(type="result",subtype="success",is_error=False,result=json.dumps(dict(brief="fact",artifact="body")))))')
        self.call('delegate','--role','docs','--task-id','task1','--authorize','--query','fact','--run-id','doc')
        self.assertEqual(self.state('doc')['model'],'haiku')
        self.mock('import sys,json\nassert sys.argv[sys.argv.index("--model")+1]=="sonnet"\nprint(json.dumps(dict(type="result",subtype="success",is_error=False,result=json.dumps(dict(brief="fact",artifact="body")))))')
        self.call('delegate','--role','test-select','--profile','feature','--authorize','--query','tests','--run-id','sel')
        self.assertEqual(self.state('sel')['model'],'sonnet')
    def test_haiku_escalation_same_call(self):
        self.mock('import sys,json\nm=sys.argv[sys.argv.index("--model")+1]\nresult=json.dumps(dict(brief="fact",artifact="body",needsMoreAnalysis=m=="haiku"))\nprint(json.dumps(dict(type="result",subtype="success",is_error=False,result=result)))')
        self.call('delegate','--role','scout','--profile','bugfix','--authorize','--query','fact','--run-id','esc'); s=self.state('esc')
        self.assertEqual((s['model'],s['claudeCalls'],s['escalatedFrom']),('sonnet',2,'haiku')); self.assertEqual(s['cwd'],str(self.root.resolve())); self.assertEqual(len(s['sessionIds']),2); self.assertNotEqual(s['sessionIds'][0],s['sessionIds'][1]); self.assertEqual(s['sessionId'],s['sessionIds'][-1])
    def test_deep_debug_batch_routes_sonnet(self):
        self.mock('import sys,json\nassert sys.argv[sys.argv.index("--model")+1]=="sonnet"\nprint(json.dumps(dict(type="result",subtype="success",is_error=False,result="evidence")))')
        self.call('batch','--authorize','--spec',self.spec(profile='deep-debug'),'--run-id','deep',rc=1)
        self.assertEqual(self.state('deep')['analysisModel'],'sonnet')
    def test_compact_record_cooldown(self):
        args=['--task-id','task1','--profile','bugfix','--mode','full-auto','--tokens','220000','--boundary']
        self.assertEqual(self.policy(*args)['action'],'CONTINUE')
        self.assertEqual(self.policy(*args,'--elapsed','3600','--growth','100000')['action'],'COMPACT')
        self.call('compact-record','--task-id','task1','--tokens','10000')
        self.assertEqual(self.policy(*args)['action'],'CONTINUE')
        self.assertEqual(self.policy(*args,'--elapsed','1201')['action'],'COMPACT')
    def test_config_override_and_invalid_profile(self):
        p=self.root/'.agent-workflow'; p.mkdir(); (p/'workflow.json').write_text(json.dumps({'profile_bugfix':{'prepareTokens':60000,'target':0}}))
        self.assertEqual(self.policy('--profile','bugfix')['thresholds'][0],60000)
        self.call('batch','--spec',self.spec(profile='invalid'),rc=125)
if __name__=='__main__': unittest.main()
