import argparse
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr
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
            repo_read=True,
            target=None,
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

    def test_delegate_defaults_read_repo_but_never_write_targets(self):
        response = json.dumps({'brief': 'summary', 'artifact': '# Draft'})
        doc = self.root / 'docs' / 'guide.md'
        doc.write_text('original', encoding='utf-8')
        for role in d.ROLES:
            argv = ['workflow.py', 'delegate', '--role', role, '--query', 'inspect', '--run-id', role]
            if role == 'docs':
                argv.extend(['--target', 'docs/guide.md'])
            with self.subTest(role=role), mock.patch.object(sys, 'argv', argv), redirect_stdout(io.StringIO()):
                with mock.patch.object(w, 'helper', return_value=(response, 'ok', {'cwd': str(self.root)})) as helper:
                    self.assertEqual(w.main(), 0)
                self.assertTrue(helper.call_args.kwargs['repo_read'])
                run = w.run_path(role)
                self.assertFalse(w.read_status(run)['applied'])
                self.assertEqual((run / 'artifact.md').read_text(encoding='utf-8'), '# Draft\n')
        self.assertEqual(doc.read_text(encoding='utf-8'), 'original')

    def test_removed_apply_is_rejected_before_model_call(self):
        argv = ['workflow.py', 'delegate', '--role', 'docs', '--query', 'draft', '--target', 'docs/a.md', '--apply']
        with mock.patch.object(sys, 'argv', argv), redirect_stderr(io.StringIO()), mock.patch.object(w, 'helper') as helper:
            with self.assertRaises(SystemExit):
                w.main()
            helper.assert_not_called()
        self.assertFalse((self.root / 'docs' / 'a.md').exists())

    def test_delegate_blocks_illegal_paths_and_secrets(self):
        for name in ('AGENTS.md', 'docs/plans/foo.md', '../escape.md', '.git/config'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                d.local_path(name, draft=True)
        path = self.root / 'docs' / 'guide.md'
        self.assertEqual(d.local_path('docs/guide.md', draft=True), path)
        path.write_text('password=example', encoding='utf-8')
        with self.assertRaises(ValueError):
            d.read_inputs(['docs/guide.md'], 4096)

    def test_run_analyzes_only_redacted_failures_by_default(self):
        for name, code, flags, calls in [('ok', 0, [], 0), ('fail', 3, [], 1), ('local', 3, ['--no-analyze'], 0)]:
            cmd = f'''python -c "import sys; print('password=example'); sys.exit({code})"'''
            argv = ['workflow.py', 'run', '--run-id', name, '--cmd', cmd, *flags]
            with self.subTest(name=name), mock.patch.object(sys, 'argv', argv), redirect_stdout(io.StringIO()):
                with mock.patch.object(w, 'helper', return_value=(None, 'unavailable', {'cwd': str(self.root)})) as helper:
                    self.assertEqual(w.main(), code)
                self.assertEqual(helper.call_count, calls)
                if calls:
                    self.assertFalse(helper.call_args.kwargs['repo_read'])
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
