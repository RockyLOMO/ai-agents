from storage_fixture import isolated_env, run_dir
import json, os, pathlib, shlex, subprocess, sys, tempfile, unittest
from unittest.mock import patch

SKILL=pathlib.Path(__file__).resolve().parents[1]
RUNNER=SKILL/'scripts/workflow.py'
sys.path.insert(0,str(RUNNER.parent))
import delegate, benchmark, workflow


class ClaudeResult(unittest.TestCase):
    def call_helper(self, response, exit_code=0, stderr=None, before_result='', idle_timeout=None, on_progress=None):
        stderr = self.warning if stderr is None else stderr
        args = f"""
import json, sys, time
assert sys.argv[sys.argv.index('--output-format') + 1] == 'stream-json'
assert '--verbose' in sys.argv and '--include-partial-messages' in sys.argv
assert all(flag not in sys.argv for flag in ('--max-turns','--effort','--settings','--append-system-prompt','--allowedTools','--disallowedTools'))
{before_result}
print({json.dumps(response)!r})
print({stderr!r}, file=sys.stderr)
raise SystemExit({exit_code})
"""
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            with patch.multiple(workflow, ROOT=root, LEGACY_STATE=root / '.agent-workflow'), patch.object(
                workflow, 'claude_command', return_value=[sys.executable, '-u', '-c', args]
            ):
                cfg = workflow.config()['haiku']
                if idle_timeout is not None:
                    cfg['scoutTimeoutSeconds'] = idle_timeout
                return workflow.helper(cfg, 'synthetic scout', scout=True, artifact=True, on_progress=on_progress)

    warning = '[claude-code:unrecognized_model] {"model":"custom[1m]"}'

    def test_model_warning_with_success(self):
        result, why, meta = self.call_helper(dict(
            type='result', subtype='success', is_error=False, num_turns=2, result='evidence'
        ))
        self.assertEqual((result, why), ('evidence', 'ok'))
        self.assertEqual((meta['claudeResultSubtype'], meta['claudeTurns']), ('success', 2))

    def test_turn_limit_takes_precedence_over_model_warning(self):
        result, why, meta = self.call_helper(dict(
            type='result', subtype='error_max_turns', is_error=True, num_turns=21,
            errors=['Reached maximum number of turns (20)'],
        ), exit_code=1)
        self.assertIsNone(result)
        self.assertIn('Reached maximum number of turns (20)', why)
        self.assertNotIn('unrecognized_model', why)
        self.assertEqual((meta['claudeResultSubtype'], meta['claudeTurns']), ('error_max_turns', 21))

    def test_startup_error_precedes_model_warning(self):
        result, why, _ = self.call_helper(None, exit_code=1, stderr='Error: CLI startup failed\n'+self.warning)
        self.assertIsNone(result)
        self.assertIn('CLI startup failed', why)

    def test_structured_error_with_zero_exit_is_rejected(self):
        result, why, _ = self.call_helper(dict(
            type='result', subtype='error_during_execution', is_error=True, result='API Error: synthetic failure',
        ))
        self.assertIsNone(result)
        self.assertIn('synthetic failure', why)

    def test_result_text_keeps_original_byte_limit(self):
        result, why, _ = self.call_helper(dict(
            type='result', subtype='success', is_error=False, result='x' * 8193,
        ))
        self.assertEqual((result, why), (None, 'output limit'))

    def test_streaming_progress_outlives_idle_budget(self):
        updates = []
        result, why, meta = self.call_helper(dict(
            type='result', subtype='success', is_error=False, result='evidence',
        ), before_result="""
for _ in range(31):
    print(json.dumps({'type': 'stream_event', 'event': {'type': 'content_block_delta'}}))
    time.sleep(0.2)
""", idle_timeout=1, on_progress=lambda progress: updates.append(dict(progress)))
        self.assertEqual((result, why), ('evidence', 'ok'))
        self.assertEqual(updates[0]['sessionId'], meta['sessionId'])
        self.assertNotIn('lastProgressAt', updates[0])
        self.assertIn('lastProgressAt', updates[-1])
        self.assertEqual(meta['claudeExitCode'], 0)

    def test_stalled_stream_ignores_diagnostics_and_pings(self):
        result, why, _ = self.call_helper(None, before_result="""
print(json.dumps({'type': 'stream_event', 'event': {'type': 'message_start'}}))
for _ in range(15):
    print(json.dumps({'type': 'stream_event', 'event': {'type': 'ping'}}))
    print('CLI diagnostic', file=sys.stderr)
    time.sleep(0.2)
""", idle_timeout=1)
        self.assertIsNone(result)
        self.assertIn('idle timeout (no Claude progress for 1s)', why)

    def test_large_intermediate_frames_are_skipped(self):
        result, why, _ = self.call_helper(dict(
            type='result', subtype='success', is_error=False, result='evidence',
        ), before_result="""
print(json.dumps({'type': 'user', 'message': 'x' * 150000}))
""")
        self.assertEqual((result, why), ('evidence', 'ok'))

@unittest.skipIf(os.name=='nt','POSIX mock CLI integration')
class Delegation(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root=pathlib.Path(self.tmp.name); self.env=isolated_env(self)
        self.bin=self.root/'bin'; self.bin.mkdir(); self.env['PATH']=str(self.bin)+os.pathsep+self.env['PATH']
    def cli(self,body):
        p=self.bin/'claude'; p.write_text('#!'+sys.executable+'\n'+body); p.chmod(0o700)
    def run_cli(self,*args,expected=0):
        p=subprocess.run([sys.executable,str(RUNNER),*args],cwd=self.root,env=self.env,capture_output=True,text=True,timeout=15)
        self.assertEqual(p.returncode,expected,(p.stdout,p.stderr)); return p.stdout
    def run_dir(self,rid): return run_dir(self,rid)
    def state(self,rid): return json.loads((self.run_dir(rid)/'status.json').read_text())
    def mock(self,model='sonnet',tools='',artifact='full private body\n'+('long detail\n'*1000),brief='key fact'):
        result = json.dumps(dict(brief=brief, artifact=artifact))
        response = json.dumps(dict(type='result', subtype='success', is_error=False, result=result))
        self.cli('import sys\nassert "--no-session-persistence" not in sys.argv\nassert sys.argv[sys.argv.index("--session-id")+1]\nassert sys.argv[sys.argv.index("--model")+1]=='+repr(model)+'\nassert sys.argv[sys.argv.index("--tools")+1]=='+repr(tools)+'\nassert "--restricted" not in sys.argv and "--strict-mcp-config" in sys.argv\nprint('+repr(response)+')')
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
        st=self.state('del'); self.assertEqual(st['cwd'],str(self.root.resolve())); self.assertRegex(st['sessionId'],r'^[0-9a-f-]{36}\Z'); self.assertEqual(st['sessionIds'],[st['sessionId']]); self.assertIn('SESSION: '+st['sessionId'],out); self.assertIn('CWD: '+st['cwd'],out)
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
        self.cli('import json\nfrom pathlib import Path\nPath("docs/report.md").write_text("user change")\nprint(json.dumps(dict(type="result",subtype="success",is_error=False,result=json.dumps(dict(brief="ok",artifact="replacement")))))')
        self.delegate(opts=('--target','docs/report.md','--apply'),expected=125); self.assertEqual(target.read_text(),'user change'); self.assertTrue((self.run_dir('del')/'artifact.md').exists())
    def test_auth_and_input_protection(self):
        self.run_cli('delegate','--role','scout','--query','find',expected=125)
        self.run_cli('scout','--query','find',expected=125)
        (self.root/'secret.txt').write_text('password=abc'); self.delegate('scout',opts=('--input','secret.txt'),expected=125)
    def test_bad_json_nonzero_no_apply(self):
        self.cli('print("invalid output")'); self.delegate(opts=('--target','README.md','--apply'),expected=125); self.assertFalse((self.root/'README.md').exists())
        self.cli('import json\nprint(json.dumps(dict(type="result",subtype="success",is_error=False,result=json.dumps(dict(brief="ok",artifact="x")))))\nraise SystemExit(7)'); self.delegate(rid='bad2',opts=('--target','README.md','--apply'),expected=125); self.assertFalse((self.root/'README.md').exists())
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
