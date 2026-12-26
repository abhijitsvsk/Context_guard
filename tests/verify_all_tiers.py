import subprocess
import json
import datetime
import os
import sys
import tempfile
import shutil

ENGINE_PATH = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'skills', 'contextguard', 'engine.js'))
tmp_dir = tempfile.mkdtemp(prefix='cg-py-tiers-')

tests = [
    ("Modern JSONL", "abe85271-ee69-4a49-81d6-e6c6fb9396df"),
    ("Intermediate Overview", "24858c01-0619-4d4f-a5a0-d482f8c7413d"),
    ("Old Protobuf", "71b20f30-5940-435a-b7d1-9512ae6f373d"),
    ("Empty/Non-existent", "test_race_condition_session_999")
]

print(f"=== CROSS-TIER VERIFICATION TIMESTAMP: {datetime.datetime.now().isoformat()} ===\n")

try:
    env = os.environ.copy()
    env['CONTEXTGUARD_DATA_DIR'] = tmp_dir

    for label, sid in tests:
        js_cmd = f"""
        const engine = require({json.dumps(ENGINE_PATH)});
        const res = engine.updateChatState({json.dumps(sid)}, null, {{ updateLive: false }});
        console.log(JSON.stringify(res));
        """
        res = subprocess.run(['node', '-e', js_cmd], capture_output=True, text=True, env=env)
        if res.returncode != 0 or not res.stdout.strip():
            print(f"[{label}] FAILED (rc={res.returncode}): {res.stderr.strip()}")
            sys.exit(1)
        out = json.loads(res.stdout.strip())
        print(f"[{label}] Session: {sid}")
        print(f"  - Level      : {out.get('level')}")
        print(f"  - Percentage : {out.get('percentageUsed')}")
        print(f"  - Tokens     : {out.get('tokensUsed')}")
        print(f"  - Precision  : '{out.get('precision')}'")
        print(f"  - Badge      : '{out.get('badge')}'")
        print()
finally:
    shutil.rmtree(tmp_dir, ignore_errors=True)
