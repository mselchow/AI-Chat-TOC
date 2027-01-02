const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const CHECK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-firefox-package.py');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toc-regression-'));
let zipCounter = 0;

after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

function baseManifest() {
    return {
        manifest_version: 2,
        name: 'ChatGPT Outline for Firefox',
        version: '0.1.0',
        icons: {
            '48': 'icons/icon48.png',
            '128': 'icons/icon128.png',
        },
        content_security_policy:
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
        permissions: [
            'https://chatgpt.com/*',
            'https://gemini.google.com/*',
            'storage',
        ],
        background: {
            scripts: ['storage.js', 'background.js'],
            persistent: false,
        },
        commands: {
            'toggle-toc': {
                suggested_key: { default: 'Ctrl+Shift+F' },
                description: 'Toggle Table of Contents',
            },
        },
        browser_action: { default_popup: 'popup.html' },
        content_scripts: [
            {
                matches: ['https://chatgpt.com/*', 'https://gemini.google.com/*'],
                include_globs: ['https://chatgpt.com/*', 'https://gemini.google.com/*'],
                js: [
                    'themes.js',
                    'storage.js',
                    'store.js',
                    'chatgpt-api.js',
                    'virtual.js',
                    'ui.js',
                    'main.js',
                ],
                css: ['style.css'],
                run_at: 'document_idle',
            },
        ],
        browser_specific_settings: {
            gecko: {
                id: '{bd5f6873-abc3-40de-b590-9daedf9aade7}',
                strict_min_version: '140.0',
                data_collection_permissions: { required: ['none'] },
            },
        },
    };
}

function baseEntries(manifestOverride = null, fileOverrides = {}) {
    const manifest = manifestOverride || baseManifest();
    return {
        'manifest.json': JSON.stringify(manifest, null, 2),
        'LICENSE': 'MIT License\nCopyright (c) test\n',
        'popup.html':
            '<!doctype html><link rel="stylesheet" href="popup.css"><img src="icons/icon48.png"><script src="themes.js"></script><script src="storage.js"></script><script src="popup.js"></script>',
        'popup.css': 'body {}',
        'popup.js': 'const ok = true;',
        'style.css': 'body {}',
        'icons/icon48.png': 'PNG48',
        'icons/icon128.png': 'PNG128',
        'themes.js': 'const themes = 1;',
        'storage.js': 'const urlRe = /^toc_chat_https:\\/\\/chatgpt\\.com(?=\\/).*\\/(?:c|share)\\//;',
        'background.js': 'const bg = 1;',
        'store.js': 'const store = 1;',
        'chatgpt-api.js': 'async function get(u) { return fetch(u); }',
        'virtual.js': '// fetch (luna-toc pattern) comment must be ignored\nconst tpl = `ok ${/* innerHTML */ 1}`;\nconst v = 1;',
        'ui.js': 'const ui = 1;',
        'main.js': 'const main = 1;',
        ...fileOverrides,
    };
}

function writeZip(entriesList) {
    const zipPath = path.join(tmpDir, `pkg-${++zipCounter}.zip`);
    const payload = JSON.stringify({ zipPath, entries: entriesList });
    execFileSync(
        'python3',
        [
            '-c',
            [
                'import json, sys, zipfile',
                'data = json.loads(sys.stdin.read())',
                'with zipfile.ZipFile(data["zipPath"], "w") as zf:',
                '    for name, content in data["entries"]:',
                '        zf.writestr(name, content.encode("utf-8"))',
            ].join('\n'),
        ],
        { input: payload }
    );
    return zipPath;
}

function runCheck(entriesList) {
    const zipPath = writeZip(entriesList);
    return spawnSync('python3', [CHECK_SCRIPT, zipPath], { encoding: 'utf8' });
}

function entriesArray(obj) {
    return Object.entries(obj).filter(([, v]) => v !== null);
}

test('valid synthetic Firefox package passes including comment and regex edge cases', () => {
    const res = runCheck(entriesArray(baseEntries()));
    assert.equal(res.status, 0, res.stderr || res.stdout);
});

const sinkCases = [
    ['innerHTML', 'const bad = el.innerHTML;'],
    ['outerHTML', 'const bad = el.outerHTML;'],
    ['insertAdjacentHTML', 'el.insertAdjacentHTML("beforeend", "x");'],
    ['XMLHttpRequest', 'const x = new XMLHttpRequest();'],
    ['sendBeacon', 'navigator.sendBeacon("/x", "y");'],
    ['WebSocket', 'const w = new WebSocket("wss://example.test");'],
    ['eval(', 'eval("1+1");'],
    ['new Function', 'const fn = new Function("return 1");'],
    ['fetch( outside chatgpt-api.js', 'fetch("https://example.test");'],
];

for (const [label, snippet] of sinkCases) {
    test(`rejects forbidden sink: ${label}`, () => {
        const res = runCheck(entriesArray(baseEntries(null, { 'ui.js': snippet })));
        assert.notEqual(res.status, 0, `expected failure for ${label}`);
    });
}

test('rejects forbidden sink inside template literal expression', () => {
    const res = runCheck(
        entriesArray(baseEntries(null, { 'ui.js': 'const x = `${fetch("https://example.test")}`;' }))
    );
    assert.notEqual(res.status, 0);
});

const badPathCases = [
    ['extra unallowlisted file', ['extra.js', 'const x = 1;']],
    ['test/ entry', ['test/probe.js', 'const x = 1;']],
    ['META-INF entry', ['META-INF/mozilla.rsa', 'sig']],
    ['.pem key file', ['signing.pem', 'key']],
    ['.xpi archive file', ['nested.xpi', 'zip']],
    ['home prefix leak', ['~/leak.txt', 'secret']],
    ['backslash entry name', ['icons\\icon48.png', 'PNG48']],
];

for (const [label, extraEntry] of badPathCases) {
    test(`rejects invalid archive entry: ${label}`, () => {
        const entries = entriesArray(baseEntries());
        entries.push(extraEntry);
        const res = runCheck(entries);
        assert.notEqual(res.status, 0, `expected failure for ${label}`);
    });
}

test('rejects duplicate ZIP entries', () => {
    const entries = entriesArray(baseEntries());
    entries.push(['ui.js', 'const ui = 2;']);
    const res = runCheck(entries);
    assert.notEqual(res.status, 0);
});

test('rejects unauthorized origin, update_url, wrong name, non-numeric version, wrong ID, missing LICENSE, and wrong strict_min_version', () => {
    const badOrigin = baseManifest();
    badOrigin.permissions.push('https://claude.ai/*');
    assert.notEqual(runCheck(entriesArray(baseEntries(badOrigin))).status, 0);

    const rootUpdate = baseManifest();
    rootUpdate.update_url = 'https://example.test/updates.json';
    assert.notEqual(runCheck(entriesArray(baseEntries(rootUpdate))).status, 0);

    const geckoUpdate = baseManifest();
    geckoUpdate.browser_specific_settings.gecko.update_url = 'https://example.test/updates.json';
    assert.notEqual(runCheck(entriesArray(baseEntries(geckoUpdate))).status, 0);

    const badName = baseManifest();
    badName.name = 'Other Extension';
    assert.notEqual(runCheck(entriesArray(baseEntries(badName))).status, 0);

    const badVersion = baseManifest();
    badVersion.version = '0.1.0-beta';
    assert.notEqual(runCheck(entriesArray(baseEntries(badVersion))).status, 0);

    const badId = baseManifest();
    badId.browser_specific_settings.gecko.id = '{00000000-0000-0000-0000-000000000000}';
    assert.notEqual(runCheck(entriesArray(baseEntries(badId))).status, 0);

    const missingLicense = baseEntries();
    delete missingLicense.LICENSE;
    assert.notEqual(runCheck(entriesArray(missingLicense)).status, 0);

    const badMinVer = baseManifest();
    badMinVer.browser_specific_settings.gecko.strict_min_version = '120.0';
    assert.notEqual(runCheck(entriesArray(baseEntries(badMinVer))).status, 0);

    const missingMinVer = baseManifest();
    delete missingMinVer.browser_specific_settings.gecko.strict_min_version;
    assert.notEqual(runCheck(entriesArray(baseEntries(missingMinVer))).status, 0);
});

test('rejects wrong script load order', () => {
    const badCsOrder = baseManifest();
    badCsOrder.content_scripts[0].js = [
        'themes.js',
        'storage.js',
        'store.js',
        'virtual.js',
        'chatgpt-api.js',
        'ui.js',
        'main.js',
    ];
    assert.notEqual(runCheck(entriesArray(baseEntries(badCsOrder))).status, 0);

    const badBgOrder = baseManifest();
    badBgOrder.background.scripts = ['background.js', 'storage.js'];
    assert.notEqual(runCheck(entriesArray(baseEntries(badBgOrder))).status, 0);
});

test('rejects invalid JS syntax inside packaged archive', () => {
    const res = runCheck(entriesArray(baseEntries(null, { 'ui.js': 'function broken( {' })));
    assert.notEqual(res.status, 0);
});

test('build.ps1 cleans up temp_build in finally block and .gitignore ignores temp_build/', () => {
    const buildPs1 = fs.readFileSync(path.join(REPO_ROOT, 'build.ps1'), 'utf8');
    assert.match(buildPs1, /finally\s*\{[\s\S]*Remove-Item\s+-Path\s+\$tempFolder\s+-Recurse\s+-Force/);

    const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    assert.match(gitignore, /^temp_build\/\s*$/m);
});
