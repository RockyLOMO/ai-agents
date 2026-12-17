from datetime import date, timedelta
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from storage_fixture import isolated_env

RUNNER = Path(__file__).resolve().parents[1] / 'scripts' / 'workflow.py'
sys.path.insert(0, str(RUNNER.parent))
import workflow
import delegate
import pipeline


class RuntimeStorage(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.env = isolated_env(self)
        self.command = "Write-Output 'P99 latency 5 ms'" if os.name == 'nt' else "echo 'P99 latency 5 ms'"

    def call(self, *args, expected=0, cwd=None):
        process = subprocess.run([sys.executable, str(RUNNER), *args], cwd=cwd or self.root,
                                 env=self.env, capture_output=True, encoding='utf-8', timeout=30)
        self.assertEqual(process.returncode, expected, (process.stdout, process.stderr))
        return process.stdout if expected == 0 else process.stderr

    def status(self, rid, cwd=None):
        return json.loads(self.call('status', rid, cwd=cwd))

    def test_status_reports_live_runner_and_abrupt_stop(self):
        source = f"""
import sys, time
sys.path.insert(0, {str(RUNNER.parent)!r})
import workflow
run = workflow.create_run('observed')
with workflow.run_activity(run):
    workflow.atomic(run/'status.json', '{{"runId":"observed","status":"RUNNING","phase":"delegate"}}')
    print('ready', flush=True)
    time.sleep(30)
"""
        process = subprocess.Popen([sys.executable, '-B', '-c', source], cwd=self.root,
                                   env=self.env, stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual(process.stdout.readline().strip(), 'ready')
            live = self.status('observed')
            self.assertEqual(live['nextAction'], 'WAIT')
            self.assertIs(live['runnerAlive'], True)
        finally:
            process.kill()
            process.communicate(timeout=5)
        stopped = self.status('observed')
        self.assertEqual(stopped['nextAction'], 'VERIFY_INTERRUPTION')
        self.assertIs(stopped['runnerAlive'], False)
        self.assertIn('without recording a final status', stopped['detail'])

    def test_new_runs_use_dated_project_isolation(self):
        other = self.root / 'other'
        other.mkdir()
        self.call('run', '--run-id', 'same-id', '--cmd', self.command)
        self.call('run', '--run-id', 'same-id', '--cmd', self.command, cwd=other)
        first = Path(self.status('same-id')['runDir'])
        self.assertEqual(self.status('same-id')['nextAction'], 'READ_RESULT')
        second = Path(self.status('same-id', cwd=other)['runDir'])
        bucket = Path(self.env['TEMP']).resolve() / 'ai' / date.today().strftime('%Y%m%d')
        self.assertTrue(first.is_relative_to(bucket))
        self.assertTrue(second.is_relative_to(bucket))
        self.assertNotEqual(first.parent, second.parent)
        self.assertTrue((first/'report.txt').is_file())
        self.assertFalse((self.root/'.agent-workflow').exists())
        self.assertFalse((other/'.agent-workflow').exists())
        with patch.multiple(workflow, ROOT=self.root, LEGACY_STATE=self.root/'.agent-workflow',
                            DAILY_STATE=bucket.parent, WORKSPACE_KEY=workflow.workspace_key(self.root)):
            self.assertIn('P99 latency 5 ms', delegate.read_inputs([str(first/'report.txt')], 8192))
            with self.assertRaisesRegex(ValueError, 'this workspace'):
                delegate.read_inputs([str(second/'report.txt')], 8192)

    def test_reads_yesterday_and_legacy_without_reusing_ids(self):
        yesterday = (date.today() - timedelta(days=1)).strftime('%Y%m%d')
        old = Path(self.env['TEMP']).resolve() / 'ai' / yesterday / workflow.workspace_key(self.root) / 'runs'
        for parent, rid in ((old, 'yesterday'), (self.root/'.agent-workflow'/'runs', 'legacy')):
            run = parent / rid
            run.mkdir(parents=True)
            (run/'status.json').write_text(json.dumps({'runId': rid, 'status': 'PASS'}), encoding='utf-8')
            self.assertEqual(Path(self.status(rid)['runDir']), run)
            collision = self.call('run', '--run-id', rid, '--cmd', self.command, expected=125)
            self.assertIn('run ID already exists', collision)
            self.assertEqual(self.status(rid)['status'], 'PASS')

    def test_profile_and_new_owner_use_stable_temp(self):
        legacy_task = self.root / '.agent-workflow' / 'tasks' / 'old'
        legacy_task.mkdir(parents=True)
        (legacy_task/'profile.json').write_text('{"taskId":"old","profile":"bugfix"}', encoding='utf-8')
        result = json.loads(self.call('task-profile', '--task-id', 'old', '--failed-attempts', '3'))
        self.assertEqual(result['profile'], 'deep-debug')
        self.assertEqual(json.loads((legacy_task/'profile.json').read_text())['profile'], 'bugfix')
        claim = json.loads(self.call('owner', 'claim', '--task-id', 'old', '--host', 'agy',
                                     '--session', 'owner-a', '--confirm-idle'))
        settled = json.loads(self.call('owner', 'status'))
        self.assertEqual(settled, claim)
        self.assertFalse((self.root/'.agent-workflow'/'control').exists())
        self.call('owner', 'release', '--task-id', 'old', '--session', 'owner-a',
                  '--generation', str(claim['generation']), '--confirm-idle')

    def test_legacy_owner_generation_is_preserved(self):
        control = self.root / '.agent-workflow' / 'control'
        control.mkdir(parents=True)
        owner = {'taskId': 'old', 'host': 'agy', 'sessionId': 'owner-a',
                 'generation': 4, 'state': 'active'}
        (control/'owner.json').write_text(json.dumps(owner), encoding='utf-8')
        self.assertEqual(json.loads(self.call('owner', 'status')), owner)
        self.call('owner', 'release', '--task-id', 'old', '--session', 'owner-a',
                  '--generation', '4', '--confirm-idle')
        self.assertEqual(json.loads((control/'owner.json').read_text())['state'], 'released')

    def test_handoff_keeps_plan_once_and_preserves_full_artifacts(self):
        run = Path(self.env['TEMP']) / 'handoff'
        run.mkdir()
        (run/'analysis.md').write_text('ANALYSIS EVIDENCE', encoding='utf-8')
        state = {'runId': 'run', 'profile': 'bugfix', 'status': 'PASS',
                 'sourceBefore': {'head': 'commit-id'}, 'sourceAfter': {'head': 'commit-id'},
                 'sourceIntegrity': 'MATCH', 'stages': []}
        spec = {'taskId': 'task'}
        (run/'batch.json').write_text(json.dumps(spec), encoding='utf-8')
        inputs = [{'path': 'original-plan.md', 'sha256': 'expected-sha'}]
        cfg = {'claude': {'maxInputBytes': 262144}, 'handoff': {'resumeBytes': 8000}}
        with patch.object(delegate, 'read_inputs', return_value='authorized plan'), patch.object(
            pipeline, 'helper', return_value=('SUPPLEMENTAL SUMMARY', 'ok', None)
        ):
            summary = pipeline.prepare_code(run, state, cfg, True, inputs)
        pipeline.handoff(run, state, spec, cfg, inputs, summary)
        resume = (run/'resume.md').read_text(encoding='utf-8')
        plan_link = 'original-plan.md sha256=expected-sha'
        self.assertEqual(resume.count(plan_link), 1)
        self.assertEqual(resume.count('SUPPLEMENTAL SUMMARY'), 1)
        full_code = (run/'code-handoff.md').read_text(encoding='utf-8')
        self.assertIn(plan_link, full_code)
        self.assertIn('SUPPLEMENTAL SUMMARY', full_code)
        self.assertIn(str(run/'analysis.md'), (run/'test-handoff.md').read_text(encoding='utf-8'))
        manifest = json.loads((run/'manifest.json').read_text(encoding='utf-8'))
        self.assertEqual(manifest['inputs'], inputs)
        for name in ('code-handoff.md', 'resume.md', 'test-handoff.md', 'analysis.md'):
            self.assertEqual(manifest['files'][name], pipeline.sha(run/name))

    @unittest.skipUnless(shutil.which('git'), 'Git required for resume verification')
    def test_pipeline_handoff_and_child_reports_resolve(self):
        spec = Path(self.env['TEMP']) / 'pipeline.json'
        spec.write_text(json.dumps({'taskId': 'local', 'stages': [{'id': 'check', 'cmd': self.command}]}),
                        encoding='utf-8')
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)
        subprocess.run(['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
                        '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'test'],
                       cwd=self.root, check=True)
        output = self.call('pipeline', '--spec', str(spec), '--run-id', 'pipeline')
        state = json.loads(self.call('status', 'pipeline', '--full'))
        run = Path(state['runDir'])
        child = Path(self.status(state['stages'][0]['runId'])['runDir'])
        self.assertIn(str(run/'resume.md'), output)
        self.assertTrue((child/'report.txt').is_file())
        self.assertIn('SOURCE: MATCH', self.call('resume', 'pipeline'))
        self.assertFalse((self.root/'.agent-workflow').exists())
