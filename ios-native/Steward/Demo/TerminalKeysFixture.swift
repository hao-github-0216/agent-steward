#if DEBUG
import Foundation

/// 本機終端機替身：記錄原生按鍵呼叫，不建立管家連線。
enum TerminalKeysFixture {
    static var enabled: Bool { UserDefaults.standard.bool(forKey: "terminalKeysFixture") }
    static let project = Project(id: "terminal-keys-fixture", name: "Terminal keys fixture", kind: "project", status: "active") // i18n-ok: 測試資料

    static let html = #"""
    <!doctype html>
    <html class="inapp nativekeys">
    <head>
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src about:; connect-src 'none'">
    <style>
    html, body { margin: 0; height: 100%; background: #1d2021; color: #fbf1c7; font: 14px monospace; }
    body { box-sizing: border-box; padding: 16px; display: flex; flex-direction: column; }
    #log { flex: 1; overflow: auto; } #log p { margin: 4px 0; }
    iframe { width: 100%; height: 64px; border: 0; }
    </style>
    </head>
    <body>
    <div id="count" role="status">calls:0</div>
    <div id="log" role="log" aria-label="terminal-key-calls"></div>
    <iframe id="term" title="terminal-input"></iframe>
    <script>
    const doc = document.getElementById('term').contentDocument;
    doc.open();
    doc.write('<!doctype html><html><body style="margin:0;background:#1d2021;color:#fbf1c7"><textarea aria-label="terminal-input" inputmode="none" style="box-sizing:border-box;width:100%;height:60px;font-size:16px;background:#1d2021;color:#fbf1c7">$ </textarea></body></html>');
    doc.close();
    const textarea = doc.querySelector('textarea');
    textarea.addEventListener('blur', () => { textarea.inputMode = 'none'; });
    const terminal = { textarea, focus: () => textarea.focus() };
    const xterm = () => terminal;
    const softKbdOpen = (ta) => !!ta && ta.ownerDocument.activeElement === ta && ta.inputMode !== 'none';
    function showSoftKbd() {
        const t = xterm(), ta = t?.textarea;
        if (!ta) return;
        if (ta.ownerDocument.activeElement === ta) ta.blur();
        ta.inputMode = 'text';
        t.focus();
    }
    let count = 0;
    const record = (entry) => {
        const line = document.createElement('p');
        line.textContent = entry;
        document.getElementById('log').append(line);
        document.getElementById('count').textContent = 'calls:' + (++count);
    };
    const post = (message) => window.webkit.messageHandlers.steward.postMessage(message);
    const mods = { ctrl: 0, alt: 0 }, last = { ctrl: 0, alt: 0 };
    const renderMods = () => post({ type: 'termMods', ctrl: mods.ctrl, alt: mods.alt });
    window.setMode = () => {};
    window.selectProject = () => {};
    window.termKeys = {
        type(text) { record('type:' + JSON.stringify(text)); },
        send(k) {
            record('send:' + k);
            for (const m of ['ctrl', 'alt']) if (mods[m] === 1) mods[m] = 0;
            renderMods();
        },
        mod(k) {
            const now = performance.now();
            mods[k] = mods[k] === 1 && now - last[k] < 400 ? 2 : mods[k] ? 0 : 1;
            last[k] = now;
            record('mod:' + k);
            renderMods();
        },
        herdr(k) { record('herdr:' + k); },
        closeTab() { record('closeTab'); },
        font(d) { record('font:' + d); },
        kbd() {
            record('kbd');
            const ta = xterm()?.textarea;
            if (softKbdOpen(ta)) { ta.blur(); return false; }
            if (ta.ownerDocument.activeElement === ta) ta.blur();
            ta.inputMode = 'text';
            return true;
        },
        paste(text) { record('paste:' + JSON.stringify(text)); },
        pasteImage(base64, type) { record('pasteImage:' + type + ':' + base64.length); }
    };
    renderMods();
    post({ type: 'ready', mode: 'term', project: 'terminal-keys-fixture' });
    </script>
    </body>
    </html>
    """#
}
#endif
