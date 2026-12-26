import argparse
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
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

    def test_run_ids_are_scoped_to_the_current_workspace(self):
        prior = w.daily_runs('20200101') / 'prior'
        prior.mkdir(parents=True)
        self.assertEqual(w.run_path('prior'), prior)
        with self.assertRaises(FileExistsError):
            w.create_run('prior')
        other = w.DAILY_STATE / '20200101' / 'unrelated' / 'runs' / 'other'
        other.mkdir(parents=True)
        self.assertIsNone(w.find_run('other'))
        fresh = w.create_run('new')
        self.assertTrue(fresh.parent.parent.name.startswith('claude-offload-'))
        self.assertEqual(w.run_path('new'), fresh)

    def test_config_and_claude_args_use_sonnet_high_without_write_tools(self):
        cfg = w.config()
        self.assertEqual(cfg['claude']['model'], 'sonnet')
        self.assertEqual(cfg['claude']['effort'], 'high')

        args_read = w.build_claude_args(['claude'], cfg['claude'], 'hello', delegation=True)
        self.assertIn('--model', args_read)
        self.assertEqual(args_read[args_read.index('--model') + 1], 'sonnet')
        self.assertEqual(args_read[args_read.index('--effort') + 1], 'high')
        self.assertIn('--no-session-persistence', args_read)
        self.assertEqual(args_read[args_read.index('--tools') + 1], 'Read,Grep,Glob')
        self.assertEqual(args_read[args_read.index('--disallowedTools') + 1], 'Edit,Write,NotebookEdit')

        args_no_read = w.build_claude_args(['claude'], cfg['claude'], 'hello', delegation=False)
        self.assertEqual(args_no_read[args_no_read.index('--tools') + 1], '')

    def test_verify_refs_flags_missing_files_and_oob_lines(self):
        sample = 'ok src/app.py:2-4, missing src/fake.py:10, oob src/app.py:99'
        (annotated,), verified, issues = d.verify_refs(sample)
        self.assertEqual(verified, 1)
        self.assertEqual(len(issues), 2)
        self.assertIn('src/app.py:2-4', annotated)
        self.assertNotIn('src/app.py:2-4 [UNVERIFIED_REF]', annotated)
        self.assertIn('src/fake.py:10 [UNVERIFIED_REF]', annotated)
        self.assertIn('src/app.py:99 [UNVERIFIED_REF]', annotated)

    def test_references_follow_input_path_rules(self):
        (self.root / '.git').mkdir()
        (self.root / '.git' / 'hidden.py').write_text('hidden')
        _, valid, issues = d.verify_refs('.git/hidden.py:1 src/app.py:3-1', 'src/app.py:0')
        self.assertEqual((valid, len(issues)), (0, 3))

    def test_private_key_markers_block_tasks_and_redact_briefs(self):
        key = '-----BEGIN PRIVATE KEY-----\nexample\n-----END PRIVATE KEY-----'
        with self.assertRaises(ValueError):
            d.execute(argparse.Namespace(task=key), w.config())
        self.assertNotIn('example', w.redact(key))

    def test_delegate_marks_hallucinated_refs_and_saves_status(self):
        cfg = w.config()
        fake_resp = json.dumps({
            'brief': 'Check src/app.py:2, src/app.py:1-3 and src/ghost.py:7',
            'artifact': '# Report\n- Valid: src/app.py:1-3\n- Fake: src/ghost.py:7\n',
        })
        args = argparse.Namespace(task='locate app', input=[], run_id='test-delegate-grounding')
        buf = io.StringIO()
        with mock.patch.object(w, 'helper', return_value=(fake_resp, 'ok', {'cwd': str(self.root)})):
            with redirect_stdout(buf):
                rc = d.execute(args, cfg)
        self.assertEqual(rc, 0)
        out = buf.getvalue()
        self.assertIn('MODEL: sonnet EFFORT: high', out)
        self.assertIn('VERIFIED_REFS: 2 UNVERIFIED_REFS: 1', out)
        self.assertIn('src/ghost.py:7 [UNVERIFIED_REF]', out)

        run_dir = w.run_path('test-delegate-grounding')
        st = w.read_status(run_dir)
        self.assertEqual(st['model'], 'sonnet')
        self.assertEqual(st['effort'], 'high')
        self.assertEqual(st['verifiedRefCount'], 2)
        self.assertIn('src/ghost.py:7 [UNVERIFIED_REF]', (run_dir / 'artifact.md').read_text(encoding='utf-8'))
        self.assertEqual(len(st['unverifiedRefs']), 1)
        self.assertEqual(st['unverifiedRefs'][0]['ref'], 'src/ghost.py:7')

    def test_delegate_effort_and_read_only_drafts(self):
        response = json.dumps({'brief': 'summary', 'artifact': '# Draft'})
        doc = self.root / 'docs' / 'guide.md'
        doc.write_text('original', encoding='utf-8')
        for rid, flags, expected in [('deep', ['--effort', 'max'], 'max'), ('default', [], 'high'),
                                     ('explicit', ['--effort', 'high'], 'high')]:
            argv = ['workflow.py', 'delegate', 'Draft a guide', '--input', 'docs/guide.md',
                    '--input', 'src/app.py', '--run-id', rid, *flags]
            with self.subTest(rid=rid), mock.patch.object(sys, 'argv', argv), redirect_stdout(io.StringIO()):
                with mock.patch.object(w, 'helper', return_value=(response, 'ok', None)) as helper:
                    self.assertEqual(w.main(), 0)
                cc, prompt, inputs = helper.call_args.args
                self.assertTrue(helper.call_args.kwargs['delegation'])
                self.assertIn('Draft a guide', prompt)
                self.assertIn('original', inputs)
                self.assertIn('line1', inputs)
                self.assertEqual(cc['effort'], expected)
                run = w.run_path(rid)
                self.assertEqual(w.read_status(run)['effort'], expected)
                self.assertEqual((run / 'artifact.md').read_text(encoding='utf-8'), '# Draft\n')
        self.assertEqual(doc.read_text(encoding='utf-8'), 'original')

    def test_rejects_invalid_effort_before_execution(self):
        for action in ('delegate', 'run'):
            argv = ['workflow.py', action, 'unused', '--effort', 'medium']
            with mock.patch.object(sys, 'argv', argv), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as e:
                w.main()
            self.assertEqual(e.exception.code, 2)

    def test_delegate_blocks_illegal_paths_and_secrets(self):
        for name in ('../escape.md', '.git/config', 'docs', '.claude/settings.json'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                d.local_path(name)
        path = self.root / 'docs' / 'guide.md'
        path.write_text('password=example', encoding='utf-8')
        with self.assertRaises(ValueError):
            d.read_inputs(['docs/guide.md'], 4096)

    def test_run_analyzes_only_redacted_failures_by_default(self):
        for name, code, flags, effort in [
            ('ok', 0, [], None), ('fail', 3, [], 'high'),
            ('deep', 3, ['--effort', 'max'], 'max'), ('local', 3, ['--no-analyze'], None),
        ]:
            cmd = f'''python -c "import sys; print('password=example'); sys.exit({code})"'''
            argv = ['workflow.py', 'run', cmd, '--run-id', name, *flags]
            with self.subTest(name=name), mock.patch.object(sys, 'argv', argv), redirect_stdout(io.StringIO()):
                with mock.patch.object(w, 'helper', return_value=(None, 'unavailable', {'cwd': str(self.root)})) as helper:
                    self.assertEqual(w.main(), code)
                self.assertEqual(helper.call_count, int(effort is not None))
                if effort:
                    self.assertEqual(helper.call_args.args[0]['effort'], effort)
                    self.assertEqual(w.read_status(w.run_path(name))['effort'], effort)
                    self.assertFalse(helper.call_args.kwargs['delegation'])
                    self.assertNotIn('password=example', helper.call_args.args[2])
                    self.assertIn('[REDACTED]', helper.call_args.args[2])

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
