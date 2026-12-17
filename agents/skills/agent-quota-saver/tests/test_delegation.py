import json, os, pathlib, shlex, subprocess, sys, tempfile, unittest

SKILL=pathlib.Path(__file__).resolve().parents[1]
RUNNER=SKILL/'scripts/workflow.py'
sys.path.insert(0,str(RUNNER.parent))
import delegate, benchmark

@unittest.skipIf(os.name=='nt','POSIX mock CLI integration')
class Delegation(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root=pathlib.Path(self.tmp.name); self.env=os.environ.copy()
        self.bin=self.root/'bin'; self.bin.mkdir(); self.env['PATH']=str(self.bin)+os.pathsep+self.env['PATH']
    def cli(self,body):
        p=self.bin/'claude'; p.write_text('#!'+sys.executable+'\n'+body); p.chmod(0o700)
    def run_cli(self,*args,expected=0):
        p=subprocess.run([sys.executable,str(RUNNER),*args],cwd=self.root,env=self.env,capture_output=True,text=True,timeout=15)
        self.assertEqual(p.returncode,expected,(p.stdout,p.stderr)); return p.stdout
    def run_dir(self,rid): return self.root/'.agent-workflow/runs'/rid
    def state(self,rid): return json.loads((self.run_dir(rid)/'status.json').read_text())
    def mock(self,model='sonnet',tools='',artifact='full private body\n'+('long detail\n'*1000),brief='key fact'):
        self.cli('import sys,json\nassert sys.argv[sys.argv.index("--model")+1]=='+repr(model)+'\nassert sys.argv[sys.argv.index("--tools")+1]=='+repr(tools)+'\nassert "--restricted" in sys.argv and "--strict-mcp-config" in sys.argv\nprint(json.dumps('+repr(dict(brief=brief,artifact=artifact))+'))')
    def delegate(self,role='docs',rid='del',opts=(),expected=0):
        return self.run_cli('delegate','--role',role,'--run-id',rid,'--authorize','--query','verified facts',*opts,expected=expected)
    def test_all_routes(self):
        for role in delegate.ROLES:
            self.assertIn(delegate.model_for(role),('haiku','sonnet'))
            self.assertEqual(delegate.model_for(role,'complex'),'sonnet')
        self.assertEqual(delegate.model_for('docs','simple'),'haiku')
        for role in ('benchmark','research','review'): self.assertEqual(delegate.model_for(role,'simple'),'sonnet')
    def test_default_haiku_and_complex_sonnet(self):
        self.mock('haiku'); out=self.delegate('scout'); self.assertIn('key fact',out); self.assertNotIn('full private body',out); self.assertIn('full private body',(self.run_dir('del')/'artifact.md').read_text())
        self.mock('sonnet','Read,Grep,Glob'); self.delegate('scout','complex',('--difficulty','complex','--repo-read')); self.assertEqual(self.state('complex')['model'],'sonnet')
    def test_document_direct_apply(self):
        self.mock(artifact='# New report\nVerified result',brief='do not return doc text')
        out=self.delegate(opts=('--target','docs/report.md','--apply'))
        self.assertEqual((self.root/'docs/report.md').read_text(),'# New report\nVerified result\n'); self.assertNotIn('Verified result',out); self.assertTrue(self.state('del')['applied'])
    def test_document_stage_only(self):
        self.mock(); self.delegate(opts=('--target','README.md')); self.assertFalse((self.root/'README.md').exists()); self.assertFalse(self.state('del')['applied'])
    def test_document_scope_and_roles(self):
        for target in ('src/A.java','../bad.md','docs/AGENTS.md','docs/skill.md','workflow.json'):
            self.delegate(opts=('--target',target,'--apply'),expected=125)
        self.delegate('review',opts=('--target','README.md','--apply'),expected=125)
        self.delegate(opts=('--repo-read',),expected=125)
        self.run_cli('delegate','--role','plan','--query','plan',expected=2)
    def test_symlink_and_changed_target(self):
        (self.root/'docs').mkdir(); (self.root/'elsewhere.md').write_text('keep'); (self.root/'docs/link.md').symlink_to(self.root/'elsewhere.md')
        self.delegate(opts=('--target','docs/link.md','--apply'),expected=125)
        target=self.root/'docs/report.md'; target.write_text('old')
        self.cli('import json\nfrom pathlib import Path\nPath("docs/report.md").write_text("user change")\nprint(json.dumps(dict(brief="ok",artifact="replacement")))')
        self.delegate(opts=('--target','docs/report.md','--apply'),expected=125); self.assertEqual(target.read_text(),'user change'); self.assertTrue((self.run_dir('del')/'artifact.md').exists())
    def test_auth_and_input_protection(self):
        self.run_cli('delegate','--role','scout','--query','find',expected=125)
        self.run_cli('scout','--query','find',expected=125)
        (self.root/'secret.txt').write_text('password=abc'); self.delegate('scout',opts=('--input','secret.txt'),expected=125)
    def test_bad_json_nonzero_no_apply(self):
        self.cli('print("invalid output")'); self.delegate(opts=('--target','README.md','--apply'),expected=125); self.assertFalse((self.root/'README.md').exists())
        self.cli('import json\nprint(json.dumps(dict(brief="ok",artifact="x")))\nraise SystemExit(7)'); self.delegate(rid='bad2',opts=('--target','README.md','--apply'),expected=125); self.assertFalse((self.root/'README.md').exists())
    def spec(self):
        p=self.root/'gates.json'; p.write_text(json.dumps(dict(context={'scenario':'weak'},gates=[dict(metric='p99',op='max_increase_pct',baseline=100,limit=5),dict(metric='throughput',op='max_decrease_pct',baseline=1000,limit=3)]))); return str(p)
    def bench(self,rid,metrics=None,context=None,expected=0,run_id=None):
        data=dict(context=context or {'scenario':'weak'},metrics=metrics)
        code='import os,json; from pathlib import Path; d='+repr(data)+'; d["runId"]='+('os.environ["AGY_RUN_ID"]' if run_id is None else repr(run_id))+'; Path(os.environ["AGY_METRICS_FILE"]).write_text(json.dumps(d))'
        cmd='true' if metrics is None else shlex.quote(sys.executable)+' -c '+shlex.quote(code)
        return self.run_cli('run','--long','--run-id',rid,'--gates',self.spec(),'--cmd',cmd,expected=expected)
    def test_benchmark_pass_fail(self):
        out=self.bench('pass',{'p99':104,'throughput':1001}); self.assertIn('GATES: 2/2',out); self.assertEqual(self.state('pass')['acceptance'],'PASS')
        out=self.bench('fail',{'p99':130,'throughput':1001},expected=1); self.assertIn('FAIL: p99',out); self.assertEqual(self.state('fail')['testExitCode'],0); self.assertEqual(self.state('fail')['status'],'FAIL')
    def test_benchmark_missing_mismatch(self):
        for rid,metrics,context,run_id in [('missing',None,None,None),('partial',{'p99':100},None,None),('context',{'p99':100,'throughput':1000},{'scenario':'wrong'},None),('old',{'p99':100,'throughput':1000},None,'old-run')]:
            self.bench(rid,metrics,context,126,run_id); self.assertEqual(self.state(rid)['status'],'INCONCLUSIVE')
    def test_no_gates_and_output_bounds(self):
        out=self.run_cli('run','--long','--run-id','raw','--cmd','echo P99=20; echo UNIQUE_RAW_LOG'); self.assertIn('NOT_EVALUATED',out); self.assertNotIn('UNIQUE_RAW_LOG',out); self.assertIn('UNIQUE_RAW_LOG',(self.run_dir('raw')/'output.log').read_text())
        self.mock('haiku',brief='X'*10000); out=self.delegate('scout'); self.assertLess(len(out.encode()),3100)
    def test_gate_invalid_and_failure_before_evaluation(self):
        p=self.root/'bad.json'; p.write_text('{"context":{},"gates":[]}'); self.run_cli('run','--gates',str(p),'--cmd','true',expected=125)
        self.run_cli('run','--run-id','failed','--gates',self.spec(),'--cmd','exit 7',expected=7); self.assertEqual(self.state('failed')['acceptance'],'NOT_RUN')

if __name__=='__main__': unittest.main(verbosity=2)
