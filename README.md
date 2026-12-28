# ChatGPT Outline for Firefox

A Firefox-only fork of [AI Chat TOC](https://github.com/harshmann10/AI-Chat-TOC) targeting long **ChatGPT** (`https://chatgpt.com`) and **Gemini** (`https://gemini.google.com`) conversations. On current `main`, the packaged `0.1.0` Firefox manifest is still scoped to `https://chatgpt.com/*` and `storage` with no web-accessible resources until Gemini enablement changes land.

The fork starts at **0.1.0** and uses an independent numeric `MAJOR.MINOR.PATCH` version in the Firefox manifest. Its stable Firefox add-on ID is `{bd5f6873-abc3-40de-b590-9daedf9aade7}`. The upstream baseline is [release v2.0.0](https://github.com/harshmann10/AI-Chat-TOC/releases/tag/v2.0.0) at [`e18513c40f72ffc5d743b65270d2300240ef8022`](https://github.com/harshmann10/AI-Chat-TOC/commit/e18513c40f72ffc5d743b65270d2300240ef8022).

## Local data

For both ChatGPT and Gemini, the outline is rebuilt on reload or when switching chats (from the page DOM and, on ChatGPT, the existing ChatGPT API; Gemini is DOM-only). Same-tab search and navigation use the in-memory index of prompt text, answer text, and conversation and message IDs. Account/workspace IDs and session tokens used by the ChatGPT API are held in memory. Distant jumps on ChatGPT can temporarily put a message ID in the current ChatGPT URL for native routing. Firefox manages its own browsing history and session restore. Explicit copy and download actions still export the selected outline.

The extension stores theme mode, accent themes (ChatGPT and Gemini), answer visibility, and docking preferences in extension-local storage. Each supported site keeps only its own allowlisted floating-geometry site-storage keys (floating position, dimensions, and collapsed state: `chatgpt-toc-position*`, `gemini-toc-position*`), with no conversation or credential persistence on either site.

On install, update, or Firefox startup, the fork removes legacy outline records, their index, the cache-clear timestamp, and the obsolete cache toggle from its own extension storage. Other settings are preserved. The fork has a distinct extension ID and cannot access the original extension's storage. Clear the cache in the original extension or uninstall it separately.

The development harness no longer saves reports to site storage. If you explicitly saved a report with an older development build, its `toc-test-report` entry is in ChatGPT site storage, outside the fork's migration.

## Packaged Firefox network paths

The isolated content script uses [`src/chatgpt-api.js`](src/chatgpt-api.js) for every direct request. All direct requests use `GET` on the exact HTTPS origin `https://chatgpt.com` only, with `credentials: 'include'`, no request body or referrer, and redirect rejection. **Gemini uses DOM-only extraction with zero direct extension network requests**; any older-turn batch loading on Gemini comes from scrolling Gemini's own page, not extension API calls.

| Path and allowed query | Purpose | Explicit auth headers |
| --- | --- | --- |
| `/api/auth/session` | Read the current session token and available user/account IDs | None |
| `/backend-api/conversation/<id>` with no query or `?include_full_conversation=true` | Read the active branch. C3 tries the plain request first and checks mapping completeness | Bearer token and the session account ID when supplied |
| `/backend-api/conversations/<id>/messages?num_turns=100&include_has_versions=true`, optionally with `&before=<cursor>` | Same-workspace fallback of up to five pages when mappings are incomplete or unavailable | Bearer token and the session account ID when supplied |
| `/backend-api/share/<id>` | Read a public shared chat | None |

The helper constructs paths from UUIDs and encodes the optional pagination cursor as one query value. It rejects credentials embedded in the URL and never forwards caller-supplied URLs, methods, bodies, or headers. The extension uses the session response for the bearer and sends a valid `account.id` as `ChatGPT-Account-Id` on both authenticated endpoints. Without that ID, it uses ChatGPT’s implicit session context. API diagnostics omit bodies, tokens, account IDs, and request URLs.

C3 coalesces session lookups within the active chat route and caches the bearer in memory for up to 60 seconds, shortened by token or session expiry. A new chat route gets a fresh session. A 401, 403, or classified authorization 404 can trigger one token refresh across mapping and pagination. The extension never enumerates workspaces or tries alternate account IDs. If full indexing is unavailable, the outline can still use mounted messages and the scan control.

Route changes, page exits, and changes to the user or account IDs reported by a fresh session invalidate the previous auth and outline state. Permalink query changes preserve the current outline. If a context switch leaves the same chat ID on screen, the extension pauses DOM navigation because the still-mounted thread has no workspace marker. Opening a different chat or reloading restores DOM navigation. A switch that keeps the same URL and document can go undetected until the next session lookup, and changes absent from the session metadata are not observable. There is no background session polling.

- **Messaging and background.** The background handles storage cleanup and sends the keyboard command. The popup sends a layout reset. Both are internal extension messages with a single action field and no network operation. The content script checks the sender and source page for each action. The package has no XHR, WebSocket, beacon, page-message network bridge, or injected page-world script. The development harness ships only in unpacked dev builds.
- **ChatGPT page behavior.** Native navigation writes a validated message UUID to the current ChatGPT URL and dispatches `popstate`. ChatGPT's own router performs any resulting requests. Scanning, scrolling, and clicking existing ChatGPT controls can also cause ChatGPT itself to load older turns. Page navigation events carry no privileged request payload.
- **Resource loading and external links.** The popup loads bundled scripts, CSS and an icon. The content stylesheet uses inline data-URI masks. Outline links target page fragments and exports use local blob URLs. The only external link is the static GitHub Sponsors URL, which opens on user click and contains no chat or account data.
- **Scope.** The Firefox MV2 CSP restricts extension pages to packaged scripts, styles, and images and disallows their network connections. The content script's direct requests are checked by the helper. These controls and the host permission leave ChatGPT's own traffic and the rest of the browser outside their scope. [Mozilla's extension CSP documentation](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Content_Security_Policy)

## Build and temporarily load on Linux

With PowerShell 7 (`pwsh`) available, run from the repository root:

```bash
node --test scripts/test-memory-only-storage.js scripts/test-chatgpt-network.js
pwsh -NoProfile -File ./build.ps1
unzip -t firefox.zip
python3 scripts/check-firefox-package.py firefox.zip
```

In a separate Firefox test profile, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select the unsigned `firefox.zip`. Firefox removes the temporary add-on when it restarts. [Mozilla’s temporary installation guide](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)

For a manual smoke test, open a ChatGPT conversation, confirm outline search and navigation to an older turn, then switch chats and confirm that the outline updates. Change a popup setting and test the shortcut on ChatGPT and on an unrelated site.

`build.ps1` produces the Firefox distribution. `dev.ps1` stages separate unpacked Firefox and upstream Chromium folders with the development harness. The Firefox folder uses the same origin restrictions as the release.

## Baseline checks

- Built the unmodified upstream tree and then the fork with PowerShell 7.4.13 on Linux. Both Firefox archives passed `unzip -t`. The upstream ZIP has 14 entries. The fork ZIP has 15, including the MIT license. The 13 shared runtime files are byte-identical across packages: eight JavaScript files, popup HTML, two CSS files, and two icons.
- Inspected the root Firefox MV2 manifest, verified every referenced file exists, and confirmed the archive omits dev tests and signing metadata. The production build emits only `firefox.zip`.
- All 17 source JavaScript files passed `node --check` with Node 26.5.0. Offline, the five existing browser harness strategies registered and C6 extracted a synthetic turn from a stub DOM. The upstream [plan](PLAN.md) records the full browser harness run as pending and notes a pre-existing no-op if navigation is clicked during the initial store reset. Live Firefox and authenticated strategies were outside this verification.
- [CI](.github/workflows/checks.yml) runs syntax, build and ZIP checks with read-only access on branch pushes and pull requests. This checkout has no tag-triggered, publishing, or signing workflow.

## License and attribution

The fork retains the upstream copyright notice and [MIT license](LICENSE), including in the ZIP. Upstream AI Chat TOC credits [chatgpt_toc by sk5268](https://github.com/sk5268/chatgpt_toc) as its foundation.
