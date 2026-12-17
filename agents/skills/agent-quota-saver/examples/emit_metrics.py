"""Synthetic demo only; never use these numbers as real benchmark evidence."""
import json, os
from pathlib import Path
spec=json.loads((Path(__file__).parent/'gates.json').read_text())
Path(os.environ['QUOTA_METRICS_FILE']).write_text(json.dumps({'runId':os.environ['QUOTA_RUN_ID'],'context':spec['context'],'metrics':{'weak.p99_ms':98,'weak.throughput_ops_s':1020}}),encoding='utf-8')
