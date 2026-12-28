import json
import os
import posixpath
import re
import subprocess
import sys
import tempfile
from zipfile import ZipFile

ALLOWED_ORIGINS = ["https://chatgpt.com/*", "https://gemini.google.com/*"]
EXPECTED_NAME = "ChatGPT Outline for Firefox"
EXPECTED_GECKO_ID = "{bd5f6873-abc3-40de-b590-9daedf9aade7}"
EXPECTED_MIN_VERSION = "140.0"
EXPECTED_BG_ORDER = ["storage.js", "background.js"]
EXPECTED_CS_ORDER = [
    "themes.js",
    "storage.js",
    "store.js",
    "chatgpt-api.js",
    "virtual.js",
    "ui.js",
    "main.js",
]
FORBIDDEN_MANIFEST_KEYS = (
    "optional_permissions",
    "host_permissions",
    "optional_host_permissions",
    "web_accessible_resources",
    "externally_connectable",
    "user_scripts",
    "update_url",
)
FORBIDDEN_PATH_PARTS = {"test", "META-INF", ".git"}
FORBIDDEN_SUFFIXES = (".pem", ".key", ".xpi")

REGEX_PRECEDING_KEYWORDS = {
    "return",
    "case",
    "throw",
    "typeof",
    "void",
    "delete",
    "in",
    "instanceof",
    "new",
    "of",
    "else",
    "do",
    "yield",
    "await",
}
CONTROL_PAREN_KEYWORDS = {"if", "while", "for", "with"}
REGEX_PRECEDING_PUNCT = set("=([,{,:;!&|?+-*%^~")

# Defense-in-depth static lint prompt only; never sole proof of safety.
FORBIDDEN_SINKS = [
    ("XMLHttpRequest", re.compile(r"\bXMLHttpRequest\b")),
    ("sendBeacon", re.compile(r"\bsendBeacon\b")),
    ("WebSocket", re.compile(r"\bWebSocket\b")),
    ("innerHTML", re.compile(r"\binnerHTML\b")),
    ("outerHTML", re.compile(r"\bouterHTML\b")),
    ("insertAdjacentHTML", re.compile(r"\binsertAdjacentHTML\b")),
    ("eval(", re.compile(r"\beval\s*\(")),
    ("new Function", re.compile(r"\bnew\s+Function\b")),
]
FETCH_CALL_RE = re.compile(r"\bfetch\s*\(")


def strip_js_comments(source):
    """Replace JS line/block comments with spaces while preserving newlines,
    strings, template literals (including nested ${...}), and regex literals."""
    out = []
    i = 0
    n = len(source)
    mode = "code"
    template_braces = []
    paren_control_stack = []
    last_ident = None
    last_char = ""
    can_start_regex = True

    def is_ident_start(ch):
        return ch.isalpha() or ch in "_$"

    def is_ident_part(ch):
        return ch.isalnum() or ch in "_$"

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""

        if mode == "template":
            if ch == "\\" and i + 1 < n:
                out.append(ch)
                out.append(nxt)
                i += 2
                continue
            if ch == "`":
                out.append(ch)
                i += 1
                mode = "code"
                last_ident = None
                last_char = "`"
                can_start_regex = False
                continue
            if ch == "$" and nxt == "{":
                out.append("${")
                i += 2
                template_braces.append(0)
                mode = "code"
                last_ident = None
                last_char = "{"
                can_start_regex = True
                continue
            out.append(ch)
            i += 1
            continue

        # Whitespace
        if ch.isspace():
            out.append(ch)
            i += 1
            continue

        # Line comment
        if ch == "/" and nxt == "/":
            out.append("  ")
            i += 2
            while i < n and source[i] != "\n":
                out.append(" ")
                i += 1
            continue

        # Block comment
        if ch == "/" and nxt == "*":
            out.append("  ")
            i += 2
            while i < n:
                if source[i] == "*" and i + 1 < n and source[i + 1] == "/":
                    out.append("  ")
                    i += 2
                    break
                out.append("\n" if source[i] == "\n" else " ")
                i += 1
            continue

        # Quoted strings
        if ch in ("'", '"'):
            quote = ch
            out.append(ch)
            i += 1
            while i < n:
                c = source[i]
                out.append(c)
                if c == "\\" and i + 1 < n:
                    out.append(source[i + 1])
                    i += 2
                    continue
                i += 1
                if c == quote:
                    break
            last_ident = None
            last_char = quote
            can_start_regex = False
            continue

        # Template literal start
        if ch == "`":
            out.append(ch)
            i += 1
            mode = "template"
            continue

        # Regex literal
        if ch == "/" and can_start_regex:
            out.append(ch)
            i += 1
            in_class = False
            while i < n:
                c = source[i]
                out.append(c)
                if c == "\\" and i + 1 < n:
                    out.append(source[i + 1])
                    i += 2
                    continue
                if c == "[":
                    in_class = True
                elif c == "]":
                    in_class = False
                elif c == "/" and not in_class:
                    i += 1
                    break
                elif c == "\n":
                    i += 1
                    break
                i += 1
            while i < n and source[i].isalpha():
                out.append(source[i])
                i += 1
            last_ident = None
            last_char = "/"
            can_start_regex = False
            continue

        # Identifiers and keywords
        if is_ident_start(ch):
            start = i
            i += 1
            while i < n and is_ident_part(source[i]):
                i += 1
            word = source[start:i]
            out.append(word)
            is_prop = last_char == "."
            last_ident = None if is_prop else word
            last_char = word[-1]
            can_start_regex = (not is_prop) and (word in REGEX_PRECEDING_KEYWORDS)
            continue

        # Numbers
        if ch.isdigit():
            start = i
            i += 1
            while i < n and (source[i].isalnum() or source[i] in "._"):
                i += 1
            num = source[start:i]
            out.append(num)
            last_ident = None
            last_char = num[-1]
            can_start_regex = False
            continue

        # Arrow =>
        if ch == "=" and nxt == ">":
            out.append("=>")
            i += 2
            last_ident = None
            last_char = ">"
            can_start_regex = True
            continue

        # Increment / decrement
        if ch in "+-" and nxt == ch:
            out.append(ch + nxt)
            i += 2
            last_ident = None
            last_char = ch
            can_start_regex = False
            continue

        # Delimiters and template brace tracking
        if ch == "(":
            paren_control_stack.append(last_ident in CONTROL_PAREN_KEYWORDS)
            out.append(ch)
            i += 1
            last_ident = None
            last_char = "("
            can_start_regex = True
            continue

        if ch == ")":
            is_control = paren_control_stack.pop() if paren_control_stack else False
            out.append(ch)
            i += 1
            last_ident = None
            last_char = ")"
            can_start_regex = is_control
            continue

        if ch == "{":
            if template_braces:
                template_braces[-1] += 1
            out.append(ch)
            i += 1
            last_ident = None
            last_char = "{"
            can_start_regex = True
            continue

        if ch == "}":
            out.append(ch)
            i += 1
            if template_braces:
                if template_braces[-1] == 0:
                    template_braces.pop()
                    mode = "template"
                    continue
                template_braces[-1] -= 1
            last_ident = None
            last_char = "}"
            can_start_regex = True
            continue

        out.append(ch)
        i += 1
        last_ident = None
        last_char = ch
        can_start_regex = ch in REGEX_PRECEDING_PUNCT

    return "".join(out)


def check_archive_paths(files):
    assert files, "Archive is empty"
    assert len(files) == len(set(files)), "Archive contains duplicate entries"
    for name in files:
        assert "\\" not in name, f"Backslash in archive path: {name}"
        assert not name.startswith("/"), f"Leading slash in archive path: {name}"
        assert not name.startswith("~/"), f"Home prefix in archive path: {name}"
        assert not name.endswith("/"), f"Unexpected directory entry: {name}"
        parts = name.split("/")
        assert all(part not in ("", ".", "..") for part in parts), f"Invalid path segment: {name}"
        for part in parts:
            assert part not in FORBIDDEN_PATH_PARTS, f"Forbidden path entry: {name}"
        assert not name.lower().endswith(FORBIDDEN_SUFFIXES), f"Forbidden file type: {name}"


def check_script_order(scripts, expected_order, label):
    positions = []
    for name in expected_order:
        assert name in scripts, f"Missing {label} script: {name}"
        positions.append(scripts.index(name))
    assert positions == sorted(positions), f"Invalid {label} load order: {scripts}"


def check_static_sinks(name, raw_bytes):
    # Defense-in-depth lint prompt only; not sole proof of safety.
    source = raw_bytes.decode("utf-8")
    stripped = strip_js_comments(source)
    for label, pattern in FORBIDDEN_SINKS:
        match = pattern.search(stripped)
        if match:
            line = stripped.count("\n", 0, match.start()) + 1
            raise AssertionError(f"Forbidden sink {label} found in {name}:{line}")
    if name != "chatgpt-api.js":
        match = FETCH_CALL_RE.search(stripped)
        if match:
            line = stripped.count("\n", 0, match.start()) + 1
            raise AssertionError(f"Direct fetch( forbidden outside chatgpt-api.js: {name}:{line}")


def check_extracted_js_syntax(archive, js_files):
    with tempfile.TemporaryDirectory() as tmpdir:
        for name in js_files:
            dest = os.path.join(tmpdir, name)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as fh:
                fh.write(archive.read(name))
            proc = subprocess.run(
                ["node", "--check", dest],
                capture_output=True,
                text=True,
                check=False,
            )
            assert proc.returncode == 0, (
                f"node --check failed for packaged {name}: {proc.stderr or proc.stdout}"
            )


def check_package(archive):
    files = archive.namelist()
    check_archive_paths(files)

    def read(name):
        assert name in files, f"Missing packaged {name}"
        return archive.read(name)

    manifest = json.loads(read("manifest.json"))

    assert manifest["manifest_version"] == 2, manifest.get("manifest_version")
    assert manifest.get("name") == EXPECTED_NAME, manifest.get("name")
    assert isinstance(manifest.get("version"), str) and re.fullmatch(
        r"\d+\.\d+\.\d+", manifest["version"]
    ), manifest.get("version")

    gecko = manifest["browser_specific_settings"]["gecko"]
    assert gecko.get("id") == EXPECTED_GECKO_ID, gecko.get("id")
    assert gecko.get("data_collection_permissions") == {"required": ["none"]}, gecko.get(
        "data_collection_permissions"
    )
    assert "update_url" not in gecko, "Unexpected gecko update_url"
    if "strict_min_version" in gecko:
        assert gecko["strict_min_version"] == EXPECTED_MIN_VERSION, gecko["strict_min_version"]

    assert len(manifest["permissions"]) == 3, manifest["permissions"]
    assert sorted(manifest["permissions"]) == sorted([*ALLOWED_ORIGINS, "storage"]), manifest[
        "permissions"
    ]

    directives = dict(
        (parts[0], parts[1:])
        for directive in manifest["content_security_policy"].split(";")
        if (parts := directive.split())
    )
    for name in ("default-src", "connect-src", "object-src", "base-uri", "form-action"):
        assert directives[name] == ["'none'"], name
    for name in ("script-src", "style-src", "img-src"):
        assert directives[name] == ["'self'"], name

    for key in FORBIDDEN_MANIFEST_KEYS:
        assert key not in manifest, f"Unexpected manifest key {key}"

    [content] = manifest["content_scripts"]
    assert len(content["matches"]) == 2 and sorted(content["matches"]) == ALLOWED_ORIGINS, content[
        "matches"
    ]
    include_globs = content.get("include_globs", [])
    assert len(include_globs) == 2 and sorted(include_globs) == ALLOWED_ORIGINS, include_globs
    for key in ("all_frames", "match_about_blank", "match_origin_as_fallback"):
        assert not content.get(key), f"Unexpected content script scope {key}"

    assert manifest["commands"]["toggle-toc"]["suggested_key"]["default"]
    bg_scripts = manifest["background"]["scripts"]
    cs_js = content["js"]
    assert bg_scripts and cs_js and content["css"]
    check_script_order(bg_scripts, EXPECTED_BG_ORDER, "background")
    check_script_order(cs_js, EXPECTED_CS_ORDER, "content script")

    license_bytes = read("LICENSE")
    assert len(license_bytes.strip()) > 0, "LICENSE is empty"

    popup_path = manifest["browser_action"]["default_popup"]
    popup_dir = posixpath.dirname(popup_path)
    popup = read(popup_path).decode("utf-8")
    raw_popup_refs = re.findall(r'<(?:script|link|img)\b[^>]*\b(?:src|href)="([^"]+)"', popup)
    popup_files = [
        posixpath.normpath(posixpath.join(popup_dir, ref)) if popup_dir else posixpath.normpath(ref)
        for ref in raw_popup_refs
    ]

    allowed_files = {
        "manifest.json",
        "LICENSE",
        popup_path,
        *bg_scripts,
        *cs_js,
        *content["css"],
        *manifest["icons"].values(),
        *popup_files,
    }
    assert set(files) == allowed_files, (
        f"Packaged file set mismatch: extra={sorted(set(files) - allowed_files)}, "
        f"missing={sorted(allowed_files - set(files))}"
    )

    js_files = [name for name in files if name.endswith(".js")]
    check_extracted_js_syntax(archive, js_files)
    for name in js_files:
        check_static_sinks(name, read(name))


if __name__ == "__main__":
    with ZipFile(sys.argv[1] if len(sys.argv) > 1 else "firefox.zip") as package:
        check_package(package)
    print("Firefox package scope, hygiene, syntax, static sink, and file allowlist checks passed")
