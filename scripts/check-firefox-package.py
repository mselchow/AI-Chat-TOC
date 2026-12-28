import json
import re
import sys
from zipfile import ZipFile


def check_package(archive):
    files = archive.namelist()

    def read(name):
        assert files.count(name) == 1, f"Expected one packaged {name}"
        return archive.read(name)

    manifest = json.loads(read("manifest.json"))
    allowed_matches = ["https://chatgpt.com/*", "https://gemini.google.com/*"]

    assert manifest["manifest_version"] == 2
    assert sorted(manifest["permissions"]) == sorted([*allowed_matches, "storage"]), manifest["permissions"]
    directives = dict(
        (parts[0], parts[1:])
        for directive in manifest["content_security_policy"].split(";")
        if (parts := directive.split())
    )
    for name in ("default-src", "connect-src", "object-src", "base-uri", "form-action"):
        assert directives[name] == ["'none'"], name
    for name in ("script-src", "style-src", "img-src"):
        assert directives[name] == ["'self'"], name
    for key in (
        "optional_permissions", "host_permissions", "optional_host_permissions",
        "web_accessible_resources", "externally_connectable", "user_scripts",
    ):
        assert key not in manifest, f"Unexpected manifest key {key}"

    [content] = manifest["content_scripts"]
    assert sorted(content["matches"]) == allowed_matches, content["matches"]
    assert sorted(content["include_globs"]) == allowed_matches, content.get("include_globs")
    for key in ("all_frames", "match_about_blank", "match_origin_as_fallback"):
        assert not content.get(key), f"Unexpected content script scope {key}"

    assert not any(name.startswith("test/") for name in files)
    assert manifest["commands"]["toggle-toc"]["suggested_key"]["default"]
    assert manifest["background"]["scripts"] and content["js"] and content["css"]
    assert content["js"].index("chatgpt-api.js") < content["js"].index("virtual.js")
    popup = read(manifest["browser_action"]["default_popup"]).decode("utf-8")
    popup_files = re.findall(r'<(?:script|link|img)\b[^>]*\b(?:src|href)="([^"]+)"', popup)
    for name in {
        *manifest["background"]["scripts"], *content["js"], *content["css"],
        *manifest["icons"].values(), *popup_files,
    }:
        read(name)


if __name__ == "__main__":
    with ZipFile(sys.argv[1] if len(sys.argv) > 1 else "firefox.zip") as package:
        check_package(package)
    print("Firefox package scope and file references passed")
