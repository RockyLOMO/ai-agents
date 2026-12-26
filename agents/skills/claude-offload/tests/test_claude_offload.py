import argparse
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

SKILL_ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = SKILL_ROOT / 'scripts'
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import workflow as w
import delegate as d


class ClaudeOffloadTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        (self.root / 'src').mkdir()
        (self.root / 'src' / 'app.py').write_text('line1\nline2\nline3\nline4\n', encoding='utf-8')
        (self.root / 'docs').mkdir()
        self.orig_root = w.ROOT
        self.orig_key = w.WORKSPACE_KEY
        self.orig_state = w.STATE
        w.ROOT = self.root
        w.WORKSPACE_KEY = w.workspace_key(self.root)
        self.orig_daily = w.DAILY_STATE
        w.DAILY_STATE = self.root / 'temp' / 'ai'
        w.STATE = self.root / 'temp' / w.NAME / w.WORKSPACE_KEY

    def tearDown(self):
        w.ROOT = self.orig_root
        w.WORKSPACE_KEY = self.orig_key
        w.STATE = self.orig_state
        w.DAILY_STATE = self.orig_daily
        self.tmp.cleanup()

    def test_rename_uses_new_path_and_preserves_old_ids(self):
        day = w.date.today().strftime('%Y%m%d')
        old = w.DAILY_STATE / day / w.workspace_key(self.root, w.LEGACY_NAME) / 'runs' / 'prior'
        old.mkdir(parents=True)
        self.assertEqual(w.run_path('prior'), old)
        with self.assertRaises(FileExistsError):
            w.create_run('prior')
        fresh = w.create_run('new')
        self.assertTrue(fresh.parent.parent.name.startswith('claude-offload-'))
        self.assertEqual(w.run_path('new'), fresh)

    def test_config_and_claude_args_use_sonnet_high_without_write_tools(self):
        cfg = w.config()
        self.assertEqual(cfg['claude']['model'], 'sonnet')
        self.assertEqual(cfg['claude']['effort'], 'high')

        args_read = w.build_claude_args(['claude'], cfg['claude'], 'hello', repo_read=True)
        self.assertIn('--model', args_read)
        self.assertEqual(args_read[args_read.index('--model') + 1], 'sonnet')
        self.assertEqual(args_read[args_read.index('--effort') + 1], 'high')
        self.assertIn('--no-session-persistence', args_read)
        self.assertEqual(args_read[args_read.index('--tools') + 1], 'Read,Grep,Glob')
        self.assertEqual(args_read[args_read.index('--disallowedTools') + 1], 'Edit,Write,NotebookEdit')

        args_no_read = w.build_claude_args(['claude'], cfg['claude'], 'hello', repo_read=False)
        self.assertEqual(args_no_read[args_no_read.index('--tools') + 1], '')

    def test_verify_refs_flags_missing_files_and_oob_lines(self):
        sample = 'ok src/app.py:2-4, missing src/fake.py:10, oob src/app.py:99'
        annotated, verified, issues = d.verify_refs(sample, self.root)
        self.assertEqual(verified, 1)
        self.assertEqual(len(issues), 2)
        self.assertIn('src/app.py:2-4', annotated)
        self.assertNotIn('src/app.py:2-4 [UNVERIFIED_REF]', annotated)
        self.assertIn('src/fake.py:10 [UNVERIFIED_REF]', annotated)
        self.assertIn('src/app.py:99 [UNVERIFIED_REF]', annotated)

    def test_delegate_marks_hallucinated_refs_and_saves_status(self):
        cfg = w.config()
        fake_resp = json.dumps({
            'brief': 'Check src/app.py:2 and src/ghost.py:7',
            'artifact': '# Report\n- Valid: src/app.py:1-3\n- Fake: src/ghost.py:7\n',
        })
        args = argparse.Namespace(
            role='scout',
            query='locate app',
            input=[],
            authorize=True,
            repo_read=True,
            target=None,
            apply=False,
            run_id='test-delegate-grounding',
        )
        buf = io.StringIO()
        with mock.patch.object(w, 'helper', return_value=(fake_resp, 'ok', {'cwd': str(self.root)})):
            with redirect_stdout(buf):
                rc = d.execute(args, cfg)
        self.assertEqual(rc, 0)
        out = buf.getvalue()
        self.assertIn('MODEL: sonnet EFFORT: high', out)
        self.assertIn('UNVERIFIED_REFS: 1', out)
        self.assertIn('src/ghost.py:7 [UNVERIFIED_REF]', out)

        run_dir = w.run_path('test-delegate-grounding')
        st = w.read_status(run_dir)
        self.assertEqual(st['model'], 'sonnet')
        self.assertEqual(st['effort'], 'high')
        self.assertEqual(len(st['unverifiedRefs']), 1)
        self.assertEqual(st['unverifiedRefs'][0]['ref'], 'src/ghost.py:7')

    def test_delegate_blocks_unauthorized_and_illegal_paths(self):
        cfg = w.config()
        base = dict(role='docs', query='write', input=[], authorize=False, repo_read=False, target=None, apply=False, run_id=None)
        with self.assertRaises(ValueError):
            d.execute(argparse.Namespace(**base), cfg)
        with self.assertRaises(ValueError):
            d.local_path('AGENTS.md', write=True)
        with self.assertRaises(ValueError):
            d.local_path('docs/plans/foo.md', write=True)
        self.assertEqual(d.local_path('docs/guide.md', write=True), self.root / 'docs' / 'guide.md')

    def test_run_locks_fail_status_even_if_sonnet_claims_pass(self):
        cfg = w.config()
        args = argparse.Namespace(
            cmd='python -c "import sys; print(\'AssertionError: boom\'); sys.exit(2)"',
            shell='powershell' if w.WINDOWS else 'bash',
            long=False,
            timeout=30,
            run_id='test-run-fail-lock',
            analyze=True,
            full=False,
        )
        buf = io.StringIO()
        with mock.patch.object(w, 'helper', return_value=('PASS: everything is fine', 'ok', {'cwd': str(self.root)})):
            with redirect_stdout(buf):
                rc = w.execute(args, cfg)
        self.assertEqual(rc, 2)
        out = buf.getvalue()
        self.assertIn('STATUS: FAIL TEST_EXIT: 2', out)
        st = w.read_status(w.run_path('test-run-fail-lock'))
        self.assertEqual(st['status'], 'FAIL')
        self.assertEqual(st['testExitCode'], 2)


if __name__ == '__main__':
    unittest.main()
