from storage_fixture import isolated_env, run_dir
import json, os, pathlib, subprocess, sys, tempfile, time, unittest
SKILL=pathlib.Path(__file__).resolve().parents[1]; RUNNER=SKILL/'scripts/workflow.py'
@unittest.skipIf(os.name=='nt','POSIX integration fixtures')
class Batch(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup); self.root=pathlib.Path(self.tmp.name); self.env=isolated_env(self)
        self.bin=self.root/'bin'; self.bin.mkdir(); self.env['PATH']=str(self.bin)+os.pathsep+self.env['PATH']
    def call(self,*args,rc=0):
        p=subprocess.run([sys.executable,str(RUNNER),*args],cwd=self.root,env=self.env,text=True,capture_output=True,timeout=25)
        self.assertEqual(p.returncode,rc,(p.stdout,p.stderr)); return p.stdout
    def spec(self,stages,**kw):
        p=self.root/'batch.json'; p.write_text(json.dumps(dict(taskId='task1',stages=stages,**kw))); return str(p)
    def d(self,rid): return run_dir(self,rid)
    def st(self,rid): return json.loads((self.d(rid)/'status.json').read_text())
    def test_batch_independent_failures(self):
        spec=self.spec([dict(id='a',cmd='false'),dict(id='b',cmd='true'),dict(id='c',cmd='exit 8')]); out=self.call('batch','--spec',spec,'--run-id','one',rc=1)
        self.assertEqual([r['status'] for r in self.st('one')['stages']],['FAIL','PASS','FAIL']); self.assertIn('1/3 PASS',out); self.assertTrue((self.d('one')/'READY').exists())
    def test_blocking_and_dependency(self):
        spec=self.spec([dict(id='a',cmd='false'),dict(id='b',cmd='true',dependsOn=['a']),dict(id='c',cmd='false',blocking=True),dict(id='d',cmd='true')]); self.call('batch','--spec',spec,'--run-id','one',rc=1); self.assertEqual([r['status'] for r in self.st('one')['stages']],['FAIL','BLOCKED','FAIL','BLOCKED'])
    def test_invalid_dependency(self):
        self.call('batch','--spec',self.spec([dict(id='a',cmd='true',dependsOn=['b'])]),rc=125)
    def test_delta_changed_definition(self):
        self.call('batch','--spec',self.spec([dict(id='a',cmd='false')]),'--run-id','a',rc=1)
        self.call('batch','--spec',self.spec([dict(id='a',cmd='true')],previousRun='a'),'--run-id','b'); self.assertEqual(self.st('b')['delta'][0]['change'],'CHANGED_SPEC')
    def test_model_route_and_single_analysis(self):
        cli=self.bin/'claude'; cli.write_text('#!'+sys.executable+'\nimport sys,json\nassert sys.argv[sys.argv.index("--model")+1]=="sonnet"\nassert sys.argv[sys.argv.index("--tools")+1]==""\nprint(json.dumps(dict(type="result",subtype="success",is_error=False,result="analysis evidence")))\n'); cli.chmod(0o700)
        out=self.call('batch','--authorize','--spec',self.spec([dict(id='a',cmd='false',long=True),dict(id='b',cmd='false')]),'--run-id','a',rc=1); self.assertEqual(self.st('a')['analysisModel'],'sonnet'); self.assertIn('analysis evidence',(self.d('a')/'analysis.md').read_text()); self.assertIn('analysis evidence',out)
    def test_no_auth_and_resume_tamper(self):
        self.call('batch','--spec',self.spec([dict(id='a',cmd='true')]),'--run-id','a'); self.assertNotIn('analysisModel',self.st('a')); self.call('resume','a',rc=126); (self.d('a')/'resume.md').write_text('tampered'); self.call('resume','a',rc=125)
    def test_detach(self):
        (self.root/'plan.md').write_text('AGY plan'); spec=self.spec([dict(id='a',cmd='sleep .2; true')],handoffInputs=['plan.md']); self.assertIn('LAUNCHED',self.call('batch','--spec',spec,'--run-id','a','--detach'))
        until=time.monotonic()+12
        while not (self.d('a')/'READY').exists() and time.monotonic()<until: time.sleep(.1)
        self.assertTrue((self.d('a')/'READY').exists()); self.assertEqual(self.st('a')['status'],'PASS'); self.assertTrue((self.d('a')/'next-prompt.txt').exists())
        d=json.loads(self.call('context-policy','--task-id','task1','--tokens','600000','--boundary','--seconds','2000')); self.assertNotEqual(d['action'],'COLD_HANDOFF')
    def test_policy(self):
        def action(*args): return json.loads(self.call('context-policy',*args))['action']
        self.assertEqual(action('--tokens','280000'),'PREPARE'); self.assertEqual(action('--tokens','450000','--boundary','--seconds','1000'),'COLD_HANDOFF'); self.assertEqual(action('--tokens','600000','--boundary','--debug'),'CONTINUE'); self.assertEqual(action('--tokens','600000','--boundary','--handoffs','2'),'PREPARE'); self.assertEqual(action('--tokens','90000','--capacity','100000','--debug'),'PROTECT_CONTEXT'); self.assertEqual(action('--mode','full-auto','--tokens','600000','--boundary'),'COMPACT'); self.assertEqual(action('--mode','full-auto','--tokens','600000','--boundary','--elapsed','60'),'CONTINUE'); self.assertEqual(action('--tokens','600000','--ending'),'CONTINUE')
    def test_git_source_change(self):
        if not __import__('shutil').which('git'): self.skipTest('git missing')
        def git(*args): subprocess.run(['git',*args],cwd=self.root,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        git('init'); (self.root/'source').write_text('original'); (self.root/'.gitignore').write_text('.agent-workflow/\n'); git('add','source','.gitignore'); git('-c','user.name=Test','-c','user.email=test@example.com','commit','-m','init')
        self.call('batch','--spec',self.spec([dict(id='a',cmd='echo changed > source')]),'--run-id','a',rc=126); self.assertEqual(self.st('a')['sourceIntegrity'],'CHANGED')
    def test_gate_failure_batch(self):
        (self.root/'gates.json').write_text(json.dumps(dict(context={'s':'weak'},gates=[dict(metric='p99',op='max',limit=10)]))); self.call('batch','--spec',self.spec([dict(id='a',cmd='true',long=True,gates='gates.json'),dict(id='b',cmd='true')]),'--run-id','a',rc=126); self.assertEqual([r['status'] for r in self.st('a')['stages']],['INCONCLUSIVE','PASS'])
if __name__=='__main__': unittest.main()
