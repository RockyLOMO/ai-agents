import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import workflow as w
import delegate as d


class ClaudeOffloadTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        (self.root / 'src').mkdir()
        (self.root / 'src/app.py').write_text('line1\nline2\nline3\nline4\n', encoding='utf-8')
        state = mock.patch.multiple(w, ROOT=self.root, WORKSPACE_KEY=w.workspace_key(self.root),
                                    DAILY_STATE=self.root / 'temp')
        state.start()
        self.addCleanup(state.stop)

    def cli(self, *args, code=0):
        buf = io.StringIO()
        with mock.patch.object(sys, 'argv', ['workflow.py', *args]), redirect_stdout(buf):
            self.assertEqual(w.main(), code)
        return buf.getvalue()

    def task(self, *args, code=0):
        output = self.cli(*args, code=code)
        rid = output.splitlines()[0].removeprefix('RUN_ID: ')
        return output, w.read_status(w.run_path(rid))

    def fake_cli(self, result):
        msg = json.dumps(dict(type='result', subtype='success', is_error=False, result=result))
        return mock.patch.object(w, 'claude_command', return_value=[sys.executable, '-c', f'print({msg!r})'])

    def test_ids_and_activity_are_workspace_scoped(self):
        with redirect_stdout(io.StringIO()), w.run_activity('delegate', 'high') as (run, st):
            self.assertEqual(run, w.run_path(st['runId']))
            self.assertEqual(run.parents[2].name, st['runId'][:8])
            self.assertEqual(w.read_status(run)['nextAction'], 'WAIT')
            with mock.patch.object(w, 'WORKSPACE_KEY', 'other'):
                self.assertFalse(w.run_path(st['runId']).exists())
        self.assertEqual(w.read_status(run)['nextAction'], 'VERIFY_INTERRUPTION')
        with self.assertRaises(ValueError):
            w.run_path('../invalid')

    def test_claude_tool_permissions(self):
        for delegation, tools in [(True, 'Read,Grep,Glob'), (False, '')]:
            args = w.build_claude_args(['claude'], 'max', 'hello', delegation=delegation)
            self.assertIn('--no-session-persistence', args)
            for flag, value in [('--model', 'sonnet'), ('--effort', 'max'), ('--tools', tools),
                                ('--disallowedTools', 'Edit,Write,NotebookEdit')]:
                self.assertEqual(args[args.index(flag) + 1], value)

    def test_refs_validate_paths_and_ranges(self):
        (self.root / '.git').mkdir()
        (self.root / '.git/hidden.py').write_text('hidden')
        (body,), valid, issues = d.verify_refs(
            'src/app.py:2-4 .git/hidden.py:1 src/app.py:3-1 src/app.py:0 src/app.py:99 src/fake.py:10')
        self.assertEqual((valid, len(issues)), (1, 5))
        self.assertNotIn('src/app.py:2-4 [UNVERIFIED_REF]', body)
        self.assertEqual(body.count('[UNVERIFIED_REF]'), 5)

    def test_delegate_deduplicates_refs_and_bounds_status(self):
        response = json.dumps(dict(brief='src/app.py:2 src/app.py:1-3 ghost0.py:7',
                                   artifact='src/app.py:1-3 ' + ' '.join(f'ghost{i}.py:7' for i in range(100))))
        with self.fake_cli(response):
            out, st = self.task('delegate', 'locate app')
        self.assertIn('MODEL: sonnet EFFORT: high', out)
        self.assertIn('VERIFIED_REFS: 2 UNVERIFIED_REFS: 100', out)
        self.assertEqual(st['claudeCalls'], 1)
        artifact = Path(st['runDir']) / 'artifact.md'
        self.assertIn('ghost0.py:7 [UNVERIFIED_REF]', artifact.read_text(encoding='utf-8'))
        self.assertEqual(len(st['unverifiedRefs']), 100)
        summary = json.loads(self.cli('status', st['runId']))
        self.assertEqual(summary['unverifiedRefCount'], 100)
        self.assertNotIn('unverifiedRefs', summary)
        self.assertNotIn('brief', summary)

    def test_read_only_drafts_and_effort(self):
        doc = self.root / 'guide.md'
        doc.write_text('original', encoding='utf-8')
        response = json.dumps({'brief': 'summary', 'artifact': '# Draft'})
        for flags, expected in [(['--effort', 'max'], 'max'), ([], 'high'), (['--effort', 'high'], 'high')]:
            with mock.patch.object(w, 'helper', return_value=(response, 'ok')) as helper:
                _, st = self.task('delegate', 'Draft a guide', '--input', 'guide.md', '--input', 'src/app.py', *flags)
            self.assertTrue(helper.call_args.kwargs['delegation'])
            _, _, prompt, inputs = helper.call_args.args
            self.assertIn('Draft a guide', prompt)
            self.assertIn('original', inputs)
            self.assertIn('line1', inputs)
            self.assertEqual(st['effort'], expected)
            self.assertEqual((Path(st['runDir']) / 'artifact.md').read_text(encoding='utf-8'), '# Draft\n')
        self.assertEqual(doc.read_text(encoding='utf-8'), 'original')

    def test_parse_plain_and_fenced_json(self):
        text = json.dumps(dict(brief='facts', artifact='# Draft'))
        for result in (text, '```json\n' + text + '\n```'):
            self.assertEqual(d.parse_result(result), ('# Draft', 'facts'))
        for bad in ('x', '{}', '{"brief": "facts", "artifact": 1}'):
            with self.assertRaises(ValueError):
                d.parse_result(bad)

    def test_reject_invalid_effort(self):
        for action in ('delegate', 'run'):
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as e:
                self.cli(action, 'unused', '--effort', 'medium')
            self.assertEqual(e.exception.code, 2)

    def test_delegate_blocks_illegal_paths_and_secrets(self):
        for name in ('../escape.md', '.git/config', 'src', '.claude/settings.json'):
            with self.assertRaises(ValueError):
                d.local_path(name)
        path = self.root / 'guide.md'
        path.write_text('password=example', encoding='utf-8')
        with self.assertRaises(ValueError):
            d.read_inputs(['guide.md'])
        key = '-----BEGIN PRIVATE KEY-----\nexample\n-----END PRIVATE KEY-----'
        self.assertNotIn('example', w.redact(key))
        with redirect_stderr(io.StringIO()):
            self.cli('delegate', key, code=125)

    def test_unavailable_and_failed_launch_count_zero(self):
        for cmd in (None, [str(self.root / 'missing-executable')]):
            with mock.patch.object(w, 'claude_command', return_value=cmd):
                for action, arg, code in [('delegate', 'inspect', 125), ('run', 'exit 3', 3)]:
                    _, st = self.task(action, arg, code=code)
                    self.assertEqual(st['claudeCalls'], 0)

    def test_pass_log_retention_and_timeout(self):
        with mock.patch.object(w, 'helper') as helper:
            for args, seconds, keep in [([], 120, False), (['--timeout', '1799'], 1799, False),
                                       (['--timeout', '1800'], 1800, True)]:
                _, st = self.task('run', 'echo ok', *args)
                self.assertEqual(st['timeoutSeconds'], seconds)
                self.assertEqual((Path(st['runDir']) / 'output.log').exists(), keep)
            helper.assert_not_called()

    def test_only_redacted_failures_are_analyzed(self):
        cmd = '''python -c "import sys; print('password=example'); sys.exit(3)"'''
        for flags, effort in [([], 'high'), (['--effort', 'max'], 'max'), (['--no-analyze'], None)]:
            with mock.patch.object(w, 'helper', return_value=(None, 'unavailable')) as helper:
                _, st = self.task('run', cmd, *flags, code=3)
            self.assertTrue(st['logRetained'])
            self.assertEqual(helper.call_count, int(effort is not None))
            if effort:
                self.assertEqual(st['effort'], effort)
                self.assertFalse(helper.call_args.kwargs['delegation'])
                self.assertNotIn('password=example', helper.call_args.args[3])
                self.assertIn('[REDACTED]', helper.call_args.args[3])

    def test_run_locks_fail_status_even_if_sonnet_claims_pass(self):
        with self.fake_cli('PASS: everything is fine'):
            out, st = self.task('run', 'echo boom; exit 2', code=2)
        self.assertIn('STATUS: FAIL TEST_EXIT: 2', out)
        self.assertEqual(st['status'], 'FAIL')
        self.assertEqual(st['testExitCode'], 2)
        self.assertEqual(st['analyzeStatus'], 'ok')
        self.assertEqual(st['claudeCalls'], 1)


if __name__ == '__main__':
    unittest.main()
