from storage_fixture import isolated_env, run_dir
import json, os, pathlib, shlex, signal, subprocess, sys, tempfile, time, unittest

SKILL=pathlib.Path(__file__).resolve().parents[1]
RUNNER=SKILL/'scripts'/'workflow.py'
BASH=SKILL/'scripts'/'run_test.sh'

@unittest.skipIf(os.name=='nt','Bash integration tests require POSIX')
class Integration(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root=pathlib.Path(self.tmp.name); self.env=isolated_env(self)
        self.fake=self.root/'bin'; self.fake.mkdir(); self.env['PATH']=str(self.fake)+os.pathsep+self.env['PATH']
    def cli(self, code):
        f=self.fake/'claude'; f.write_text('#!'+sys.executable+'\n'+code); f.chmod(0o700)
    def run_cmd(self,cmd,rid='case',opts=(),expected=0):
        p=subprocess.run(['bash',str(BASH),'--run-id',rid,*opts,cmd],cwd=self.root,env=self.env,capture_output=True,text=True,timeout=15)
        self.assertEqual(p.returncode,expected,(p.stdout,p.stderr)); d=run_dir(self,rid)
        return json.loads((d/'status.json').read_text()),(d/'report.txt').read_text(),d
    def cfg(self, cfg):
        d=self.root/'.agent-workflow'; d.mkdir(exist_ok=True); (d/'workflow.json').write_text(json.dumps(cfg))
    def test_pass_and_keep_policy(self):
        st,report,d=self.run_cmd('echo "P99 latency 20ms"'); self.assertEqual(st['status'],'PASS'); self.assertIn('P99 latency',report); self.assertFalse((d/'output.log').exists())
        st,report,d=self.run_cmd('echo throughput=10','long',('--long',)); self.assertTrue((d/'output.log').exists())
    def test_fail_fast_and_pipeline(self):
        for i,cmd in enumerate(['false; true','false | true','exit 9','false']):
            st,report,d=self.run_cmd(cmd,str(i),expected=9 if i==2 else 1); self.assertEqual(st['status'],'FAIL'); self.assertTrue((d/'output.log').exists())
    def test_empty(self):
        st,_,_=self.run_cmd('',expected=125); self.assertEqual(st['status'],'ERROR')
    def test_stdin_closed(self):
        st,_,_=self.run_cmd('if read -r x; then exit 4; fi'); self.assertEqual(st['status'],'PASS')
    def test_early_error_redaction(self):
        st,report,d=self.run_cmd('echo "ERROR password=abc123"; for i in $(seq 1 500); do echo cleanup; done; exit 1',expected=1)
        self.assertIn('ERROR password=[REDACTED]',report); self.assertNotIn('abc123',report); self.assertIn('abc123',(d/'output.log').read_text())
    def test_timeout_and_child_kill(self):
        st,report,d=self.run_cmd('sleep 3; touch escaped',opts=('--timeout','1'),expected=124)
        self.assertEqual(st['status'],'TIMEOUT'); time.sleep(2.3); self.assertFalse((self.root/'escaped').exists())
    def test_concurrent_runs(self):
        p=subprocess.Popen(['bash',str(BASH),'--run-id','A','sleep 1; exit 7'],cwd=self.root,stdout=subprocess.DEVNULL)
        st,_,_=self.run_cmd('true','B'); self.assertEqual(st['status'],'PASS'); self.assertEqual(p.wait(timeout=5),7)
        a=json.loads((run_dir(self,'A')/'status.json').read_text()); self.assertEqual(a['status'],'FAIL')
        p=subprocess.run(['bash',str(BASH),'--run-id','B','false'],cwd=self.root,capture_output=True); self.assertEqual(p.returncode,125)
        self.assertEqual(json.loads((run_dir(self,'B')/'status.json').read_text())['status'],'PASS')
    def test_no_external_by_default(self):
        self.cli('from pathlib import Path\nPath("called").touch()\nprint("summary")')
        st,_,_=self.run_cmd('for i in $(seq 1 60); do echo item; done; exit 1',expected=1); self.assertFalse((self.root/'called').exists()); self.assertEqual(st['haikuCalls'],0)
    def test_helper_success_and_args(self):
        self.cli('import sys,json\nassert "--restricted" not in sys.argv and "--no-session-persistence" not in sys.argv and "--session-id" in sys.argv and "--strict-mcp-config" in sys.argv\nassert sys.argv[sys.argv.index("--tools")+1]==""\ns=sys.stdin.read(); assert "abc123" not in s and "[REDACTED]" in s\nprint(json.dumps(dict(type="result",subtype="success",is_error=False,result="mock evidence")))')
        st,report,_=self.run_cmd('echo password=abc123; for i in $(seq 1 60); do echo item; done; exit 1',opts=('--haiku',),expected=1)
        self.assertEqual(st['haikuCalls'],1); self.assertEqual(st['haikuStatus'],'ok'); self.assertIn('mock evidence',report); self.assertEqual(st['cwd'],str(self.root.resolve())); self.assertRegex(st['sessionId'],r'^[0-9a-f-]{36}\Z')
    def test_helper_nonzero_and_overflow(self):
        for i,code in enumerate(['print("invalid partial"); raise SystemExit(7)','print("x"*100000)']):
            self.cli(code); st,report,_=self.run_cmd('for i in $(seq 1 60); do echo item; done; exit 1',str(i),('--haiku',),1)
            self.assertNotEqual(st['haikuStatus'],'ok'); self.assertNotIn('invalid partial',report); self.assertLess(len(report.encode()),8193)
    def test_helper_timeout(self):
        self.cfg({'haiku':{'summaryTimeoutSeconds':1}}); self.cli('import time; time.sleep(10)')
        st,_,_=self.run_cmd('for i in $(seq 1 60); do echo item; done; exit 1',opts=('--haiku',),expected=1); self.assertIn('idle timeout',st['haikuStatus'])
    def test_scout(self):
        self.cli('import sys,json\nassert sys.argv[sys.argv.index("--tools")+1]=="Read,Grep,Glob"\nassert "--strict-mcp-config" in sys.argv\nprint(json.dumps(dict(type="result",subtype="success",is_error=False,result="src/A.java:1 - definition")))')
        p=subprocess.run([sys.executable,str(RUNNER),'scout','--authorize','--query','find A'],cwd=self.root,env=self.env,capture_output=True,text=True); self.assertEqual(p.returncode,0); self.assertIn('src/A.java:1',p.stdout)
    def test_large_line_and_report_limit(self):
        cmd=shlex.quote(sys.executable)+" -c 'print(\"ERROR \"+\"x\"*200000); raise SystemExit(1)'"
        st,report,_=self.run_cmd(cmd,expected=1); self.assertLessEqual(len(report.encode()),8192); self.assertLessEqual(len(report.splitlines()),40)
    def test_cancel(self):
        p=subprocess.Popen(['bash',str(BASH),'--run-id','cancel','sleep 10'],cwd=self.root,stdout=subprocess.DEVNULL)
        deadline=time.monotonic()+3
        while time.monotonic()<deadline:
            path=run_dir(self,'cancel')/'status.json'
            if path.exists() and 'childPid' in json.loads(path.read_text()): break
            time.sleep(.03)
        p.send_signal(signal.SIGTERM); self.assertEqual(p.wait(timeout=5),130); self.assertEqual(json.loads(path.read_text())['status'],'CANCELLED')

if __name__=='__main__': unittest.main(verbosity=2)
