import os
from datetime import date
from pathlib import Path
import tempfile


def isolated_env(test, env=None):
    directory = tempfile.TemporaryDirectory()
    test.addCleanup(directory.cleanup)
    return dict(os.environ if env is None else env, TEMP=directory.name, TMP=directory.name,
                TMPDIR=directory.name, PYTHONDONTWRITEBYTECODE='1')


def run_dir(test, rid):
    base = Path(test.env['TEMP']) / 'ai'
    matches = list(base.glob(f'*/agent-quota-saver-*/runs/{rid}'))
    if matches:
        return matches[0]
    return base / date.today().strftime('%Y%m%d') / 'missing-workspace' / 'runs' / rid
