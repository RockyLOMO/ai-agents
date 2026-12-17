import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import host_adapter as hosts
import pipeline
import workflow


class RunBoundaries(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        paths = patch.multiple(workflow, ROOT=self.root, LEGACY_STATE=self.root/'.agent-workflow',
                               DAILY_STATE=self.root/'daily', STATE=self.root/'state')
        paths.start()
        self.addCleanup(paths.stop)

    def cli(self, *args):
        with patch.object(sys, 'argv', ['workflow.py', *args]):
            return workflow.main()

    def test_share_logs_requires_current_permission(self):
        workflow.LEGACY_STATE.mkdir()
        settings = workflow.LEGACY_STATE/'workflow.json'
        settings.write_text('{"haiku":{"shareLogs":true}}', encoding='utf-8')
        cmd = '1..55 | ForEach-Object { "line" }; exit 1' if os.name == 'nt' else 'i=0; while [ "$i" -lt 55 ]; do echo line; i=$((i+1)); done; exit 1'
        with patch.object(workflow, 'helper', return_value=('summary', 'ok', {})) as helper:
            for flags in ([], ['--no-haiku']):
                self.assertEqual(self.cli('run', '--cmd', cmd, *flags), 1)
                helper.assert_not_called()
            self.assertEqual(self.cli('run', '--cmd', cmd, '--haiku'), 1)
            helper.assert_called_once()

    def test_startup_write_failure_releases_owner(self):
        spec = self.root/'spec.json'
        spec.write_text('{"taskId":"task","stages":[{"id":"check","cmd":"echo checked"}]}', encoding='utf-8')
        generation = hosts.claim('task', 'codex', 'session')['generation']
        args = ['pipeline', '--spec', str(spec), '--owner-session', 'session', '--generation', str(generation)]
        real_dump = pipeline.dump
        for name in ('batch.json', 'launch.json', 'status.json'):
            with self.subTest(file=name):
                def fail_write(path, data):
                    if path.name == name:
                        raise OSError('simulated write failure')
                    real_dump(path, data)
                with patch.object(pipeline, 'dump', side_effect=fail_write):
                    self.assertEqual(self.cli(*args), 125)
                self.assertNotIn('activeRun', hosts.owner())
        self.assertEqual(self.cli(*args, '--run-id', 'retry'), 0)
        self.assertNotIn('activeRun', hosts.owner())
        hosts.release('task', 'session', generation)

    def test_resume_delivery_attempted_only_once(self):
        generation = hosts.claim('task', 'codex', 'session')['generation']
        (self.root/'resume-codex.txt').write_text('continue', encoding='utf-8')
        args = ['resume-host', 'test-run', '--host', 'codex', '--session', 'session',
                '--generation', str(generation), '--confirm-idle']
        with patch.object(hosts, 'validate_ready', return_value=(self.root, {'taskId':'task'})), \
             patch.object(hosts, 'capabilities', return_value={'queueSyntaxAvailable':True}), \
             patch.object(hosts, 'codex_command', return_value=['mock-codex']), \
             patch.object(hosts.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)) as send:
            self.assertEqual(self.cli(*args), 0)
            self.assertEqual(self.cli(*args), 125)
            send.assert_called_once()
        event = json.loads((self.root/f'resume-event-{generation}.json').read_text(encoding='utf-8'))
        self.assertEqual(event['status'], 'SUBMITTED_UNVERIFIED')
