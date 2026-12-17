from storage_fixture import isolated_env, run_dir
import json, os, pathlib, subprocess, sys, tempfile, unittest
RUNNER=pathlib.Path(__file__).resolve().parents[1]/'scripts/workflow.py'
@unittest.skipIf(os.name=='nt','POSIX mock CLI integration')
class GitCommit(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup); self.root=pathlib.Path(self.tmp.name)
        self.env=isolated_env(self,dict(os.environ,PATH=str(self.root/'bin')+os.pathsep+os.environ['PATH'])); (self.root/'bin').mkdir()
        self.git('init','-q'); self.git('config','user.email','test@example.com'); self.git('config','user.name','Test'); self.git('config','commit.gpgsign','false')
        (self.root/'a.txt').write_text('old\n'); self.git('add','a.txt'); self.git('commit','-qm','initial'); self.old=self.git('rev-parse','HEAD')
        (self.root/'a.txt').write_text('new\n'); self.git('add','a.txt')
    def git(self,*args): return subprocess.check_output(['git',*args],cwd=self.root,env=self.env,text=True).strip()
    def mock(self,model='haiku',extra='',msg='fix: update a'):
        p=self.root/'bin/claude'; p.write_text('#!'+sys.executable+'\nimport sys,json,subprocess\nassert sys.argv[sys.argv.index("--model")+1]=='+repr(model)+'\nassert sys.argv[sys.argv.index("--tools")+1]==""\nassert "a.txt" in sys.stdin.read()\n'+extra+'\nresult=json.dumps({"message":'+repr(msg)+'})\nprint(json.dumps(dict(type="result",subtype="success",is_error=False,result=result)))\n');p.chmod(0o700)
    def run_commit(self,*args,expected=0,auth=True):
        p=subprocess.run([sys.executable,str(RUNNER),'git-commit','--path','a.txt','--run-id','commit-test',*(['--authorize','--allow-commit'] if auth else []),*args],cwd=self.root,env=self.env,text=True,capture_output=True,timeout=20)
        self.assertEqual(p.returncode,expected,(p.stdout,p.stderr));return p.stdout+p.stderr
    def test_small_delegated_commit(self):
        self.mock();out=self.run_commit(); self.assertIn('MODEL: haiku',out);self.assertEqual(self.git('log','-1','--format=%s'),'fix: update a');self.assertNotEqual(self.git('rev-parse','HEAD'),self.old)
        st=json.loads((run_dir(self,'commit-test')/'status.json').read_text());self.assertEqual(st['claudeCalls'],1)
    def test_complex_sonnet(self):
        self.mock('sonnet');self.assertIn('MODEL: sonnet',self.run_commit('--difficulty','complex'))
    def test_no_auth(self):
        self.mock();self.run_commit(expected=125,auth=False);self.assertEqual(self.git('rev-parse','HEAD'),self.old)
    def test_unapproved_staged(self):
        self.mock();(self.root/'other.txt').write_text('user work');self.git('add','other.txt');self.run_commit(expected=125);self.assertEqual(self.git('rev-parse','HEAD'),self.old)
    def test_index_change(self):
        self.mock(extra='from pathlib import Path\nPath("a.txt").write_text("concurrent change")\nsubprocess.check_call(["git","add","a.txt"])'); self.assertIn('changed during delegation',self.run_commit(expected=125));self.assertEqual(self.git('rev-parse','HEAD'),self.old)
    def test_invalid_message(self):
        self.mock(msg='');self.run_commit(expected=125);self.assertEqual(self.git('rev-parse','HEAD'),self.old)
    def test_sensitive_diff(self):
        self.mock();(self.root/'a.txt').write_text('password=abc\n');self.git('add','a.txt');self.run_commit(expected=125);self.assertEqual(self.git('rev-parse','HEAD'),self.old)
    def test_claude_failure(self):
        self.mock(extra='raise SystemExit(3)');self.assertIn('no commit made',self.run_commit(expected=125));self.assertEqual(self.git('rev-parse','HEAD'),self.old)
    def test_local_message_no_claude_or_sharing(self):
        marker=self.root/'called'
        p=self.root/'bin/claude'; p.write_text('#!'+sys.executable+'\nfrom pathlib import Path\nPath("called").touch()\nraise SystemExit(9)\n');p.chmod(0o700)
        out=self.run_commit('--allow-commit','--message','fix: local change',auth=False)
        self.assertIn('MODEL: none',out); self.assertIn('MESSAGE_SOURCE: primary',out)
        self.assertFalse(marker.exists()); self.assertEqual(self.git('log','-1','--format=%s'),'fix: local change')
        st=json.loads((run_dir(self,'commit-test')/'status.json').read_text());self.assertEqual(st['claudeCalls'],0);self.assertEqual(st['messageSource'],'primary')
    def test_local_message_commit_permission(self):
        self.run_commit('--message','fix: local change',auth=False,expected=125);self.assertEqual(self.git('rev-parse','HEAD'),self.old)
    def test_local_message_unapproved_staged(self):
        (self.root/'other.txt').write_text('user work');self.git('add','other.txt')
        self.run_commit('--allow-commit','--message','fix: local change',auth=False,expected=125);self.assertEqual(self.git('rev-parse','HEAD'),self.old)
    def test_local_message_invalid(self):
        self.run_commit('--allow-commit','--message','',auth=False,expected=125);self.assertEqual(self.git('rev-parse','HEAD'),self.old)
    def test_local_message_conflicting_query(self):
        self.run_commit('--allow-commit','--message','fix: local change','--query','delegate',auth=False,expected=125);self.assertEqual(self.git('rev-parse','HEAD'),self.old)
