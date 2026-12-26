import subprocess
import json
import os
import sys
import tempfile
import shutil

ENGINE_PATH = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'skills', 'contextguard', 'engine.js'))
tmp_dir = tempfile.mkdtemp(prefix='cg-py-res-')

try:
    env = os.environ.copy()
    env['CONTEXTGUARD_DATA_DIR'] = tmp_dir

    test_js = f"""
const engine = require({json.dumps(ENGINE_PATH)});

const chatsToTest = [
    'abe85271-ee69-4a49-81d6-e6c6fb9396df',
    '0dfcd89f-b50f-4829-ba88-824449b25316',
    '24858c01-0619-4d4f-a5a0-d482f8c7413d',
    'c3e511ab-c9a3-48fd-ac33-84af51c68f84'
];

for (const id of chatsToTest) {{
    const res = engine.updateChatState(id, null, {{ updateLive: false }});
    const pct = res.percentageUsed !== null ? res.percentageUsed + '%' : res.level;
    console.log(`[CHAT ${{id.substring(0,8)}}] Pct: ${{pct}}, Tokens: ${{res.tokensUsed}}, Precision: '${{res.precision}}', Badge: '${{res.badge}}'`);
}}
"""

    res = subprocess.run(['node', '-e', test_js], capture_output=True, text=True, env=env)
    print(res.stdout)
    if res.stderr:
        print("ERR:", res.stderr)
    if res.returncode != 0:
        sys.exit(res.returncode)
finally:
    shutil.rmtree(tmp_dir, ignore_errors=True)
