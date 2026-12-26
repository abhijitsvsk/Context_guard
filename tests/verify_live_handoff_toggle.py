import urllib.request, json, asyncio, websockets, subprocess, sys

def find_cdp_target():
    ports = [50270, 60152, 61009, 9229, 9222]
    try:
        ps = subprocess.run(
            ['powershell', '-NoProfile', '-Command',
             "$agPids = (Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue).Id; "
             "if ($agPids) { Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | "
             "Where-Object { $agPids -contains $_.OwningProcess } | Select-Object -ExpandProperty LocalPort -Unique | ConvertTo-Json }"],
            capture_output=True, text=True, timeout=5
        )
        if ps.stdout.strip():
            extra = json.loads(ps.stdout.strip())
            if isinstance(extra, int):
                extra = [extra]
            for p in extra:
                if p not in ports:
                    ports.append(p)
    except Exception:
        pass

    for port in ports:
        try:
            res = urllib.request.urlopen(f'http://127.0.0.1:{port}/json/list', timeout=1)
            targets = json.loads(res.read())
            for t in targets:
                if (
                    t.get('type') == 'page'
                    and t.get('webSocketDebuggerUrl')
                    and 'BatteryWidget' not in t.get('url', '')
                    and 'EBWebView' not in t.get('url', '')
                    and ('/c/' in t.get('url', '') or '127.0.0.1' in t.get('url', '') or 'Antigravity' in t.get('title', '') or 'ContextGuard' in t.get('title', ''))
                ):
                    return port, t
        except Exception:
            continue
    return None, None

async def test_live():
    port, p = find_cdp_target()
    if not p:
        print("No active Antigravity CDP page target found.")
        sys.exit(1)
    print(f"Connected to CDP port {port}: {p.get('url')}")
    async with websockets.connect(p['webSocketDebuggerUrl']) as ws:
        await asyncio.sleep(0.5)
        
        # 1. Inspect initial badge state (must be collapsed)
        eval_state = '''
        (() => {
            const el = document.getElementById('contextguard-dom-badge');
            const header = document.getElementById('contextguard-badge-header');
            const panel = document.getElementById('contextguard-badge-panel');
            const btn = document.getElementById('contextguard-refresh-action-btn');
            return {
                exists: !!el,
                hasHeader: !!header,
                hasPanel: !!panel,
                hasRefreshButton: !!btn,
                panelDisplay: panel ? panel.style.display : null,
                isExpanded: el ? !!el.__isExpanded : false,
                headerText: header ? header.innerText.trim() : null
            };
        })()
        '''
        await ws.send(json.dumps({'id': 1, 'method': 'Runtime.evaluate', 'params': {'expression': eval_state, 'returnByValue': True}}))
        r1 = json.loads(await ws.recv())['result']['result']['value']
        print('1. INITIAL BADGE STATE (COLLAPSED):', json.dumps(r1, indent=2))
        assert r1['exists'] and r1['hasHeader'] and r1['hasPanel'] and r1['hasRefreshButton'], f"Badge DOM incomplete: {r1}"

        # 2. Click the header to expand
        click_header = '''
        (() => {
            const header = document.getElementById('contextguard-badge-header');
            if (!header) return { clicked: false };
            header.click();
            const panel = document.getElementById('contextguard-badge-panel');
            const el = document.getElementById('contextguard-dom-badge');
            const btn = document.getElementById('contextguard-refresh-action-btn');
            return {
                clicked: true,
                isExpanded: el ? !!el.__isExpanded : false,
                panelDisplay: panel ? panel.style.display : null,
                panelVisible: panel ? (panel.offsetHeight > 0) : false,
                buttonVisible: btn ? (btn.offsetHeight > 0) : false,
                buttonText: btn ? btn.innerText.trim() : null
            };
        })()
        '''
        await ws.send(json.dumps({'id': 2, 'method': 'Runtime.evaluate', 'params': {'expression': click_header, 'returnByValue': True}}))
        r2 = json.loads(await ws.recv())['result']['result']['value']
        print('\n2. AFTER HEADER CLICK (EXPANDED):', json.dumps(r2, indent=2))
        assert r2['isExpanded'] and r2['panelVisible'] and r2['buttonVisible'], f"Expand failed: {r2}"

        # 3. Click the refresh button
        click_btn = '''
        (() => {
            const btn = document.getElementById('contextguard-refresh-action-btn');
            if (!btn) return { clicked: false };
            btn.click();
            return { clicked: true };
        })()
        '''
        await ws.send(json.dumps({'id': 3, 'method': 'Runtime.evaluate', 'params': {'expression': click_btn, 'returnByValue': True}}))
        r3 = json.loads(await ws.recv())['result']['result']['value']
        print('\n3. CLICKED REFRESH BUTTON:', json.dumps(r3, indent=2))
        assert r3['clicked'], f"Refresh button click failed: {r3}"

        await asyncio.sleep(0.5)

        # 4. Check button feedback text
        check_btn = '''
        (() => {
            const btn = document.getElementById('contextguard-refresh-action-btn');
            return btn ? btn.innerText.trim() : null;
        })()
        '''
        await ws.send(json.dumps({'id': 4, 'method': 'Runtime.evaluate', 'params': {'expression': check_btn, 'returnByValue': True}}))
        btn_text = json.loads(await ws.recv())['result']['result']['value']
        btn_clean = btn_text.encode('ascii', 'backslashreplace').decode('ascii') if btn_text else None
        print('Button feedback text (ASCII):', repr(btn_clean))
        assert btn_text and 'Refreshed!' in btn_text, f"Refresh binding did not confirm refresh (got {btn_clean!r})"

        # 5. Click outside to test collapse
        click_outside = '''
        (() => {
            document.body.click();
            const el = document.getElementById('contextguard-dom-badge');
            const panel = document.getElementById('contextguard-badge-panel');
            return {
                isExpandedAfterOutsideClick: el ? !!el.__isExpanded : false,
                panelDisplay: panel ? panel.style.display : null
            };
        })()
        '''
        await ws.send(json.dumps({'id': 5, 'method': 'Runtime.evaluate', 'params': {'expression': click_outside, 'returnByValue': True}}))
        r4 = json.loads(await ws.recv())['result']['result']['value']
        print('\n4. OUTSIDE CLICK (COLLAPSE CHECK):', json.dumps(r4, indent=2))
        assert not r4['isExpandedAfterOutsideClick'], f"Collapse failed: {r4}"

if __name__ == '__main__':
    asyncio.run(test_live())
