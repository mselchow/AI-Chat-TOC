# ChatGPT Outline for Firefox

A security-hardened, Firefox-only fork of [AI Chat TOC](https://github.com/harshmann10/AI-Chat-TOC) targeting long **ChatGPT** (`https://chatgpt.com`) and **Gemini** (`https://gemini.google.com`) conversations.

The packaged **0.1.0** Firefox Manifest V2 extension is scoped strictly to `https://chatgpt.com/*`, `https://gemini.google.com/*`, and `storage`, with `"strict_min_version": "140.0"`, stable Gecko ID `{bd5f6873-abc3-40de-b590-9daedf9aade7}`, `data_collection_permissions: { "required": ["none"] }`, strict CSP (`connect-src 'none'`), no `update_url`, and no `web_accessible_resources`. It uses an independent numeric `MAJOR.MINOR.PATCH` version scheme in [`manifests/firefox_manifest.json`](manifests/firefox_manifest.json).

## Local data and DOM-only mode

For both ChatGPT and Gemini, the outline is rebuilt on reload or when switching chats (from the page DOM and, on ChatGPT when assisted mode is active, the existing ChatGPT API; **Gemini is always DOM-only**). Same-tab search and navigation use an in-memory index of prompt text, answer text, and conversation/message IDs. Account/workspace IDs and session tokens used by the ChatGPT API remain in memory only. Distant jumps on ChatGPT can temporarily put a message ID in the current ChatGPT URL for native routing. Firefox manages its own browsing history and session restore. Explicit copy and download actions export the selected outline.

The popup provides **`DOM-only mode (loaded messages only)`** (default off on ChatGPT for API-assisted full-chat indexing and distant jumps; Gemini always makes zero direct extension network requests):

- **Fail-closed startup:** The extension starts in an unresolved mode and sends zero direct ChatGPT requests until settings are read successfully. If storage is unavailable or returns an error, it stays fail-closed until a valid `storage.onChanged` event resolves `domOnlyMode`.
- **Live switching and abort:** Turning DOM-only mode on aborts in-flight `chatgpt-api.js` requests, clears cached auth state, cancels active jumps and scans, resets the in-memory store, clears rendered rows and stale search hits immediately, and rebuilds strictly from mounted turns. Turning it off triggers a single guarded ChatGPT API refresh without duplicating observers, listeners, or panels. Changes sync across tabs via a single `storage.onChanged` listener.
- **No auto-history scrolling in DOM-only mode:** On both ChatGPT and Gemini, clicking scan refreshes mounted turns only without automatic history scrolling or Gemini 10-turn batch loading. On ChatGPT, jumping to an already-mounted turn works, while unmounted turns report that the message is not loaded instead of writing permalink URLs or scrolling.

The extension persists only allowlisted UI preferences in extension-local storage: theme mode, accent themes (ChatGPT and Gemini), answer visibility, docking preferences, and `domOnlyMode`. Each supported site keeps only its own allowlisted floating-geometry site-storage keys (floating position, dimensions, and collapsed state: `chatgpt-toc-position*`, `gemini-toc-position*`), with no conversation or credential persistence on either site.

On install, update, or Firefox startup, the fork removes legacy outline records, their index, the cache-clear timestamp, and the obsolete cache toggle from its own extension storage while preserving valid UI preferences. Because the fork uses a distinct add-on ID, it cannot access the original extension's storage; clear or uninstall the original extension separately. The development harness no longer writes reports to site storage.

## DOM data isolation

- Full prompt text, answer text, and store/message IDs are stored in an isolated-world per-view in-memory row registry keyed by opaque sequential identifiers (`data-toc-row`), never in TOC DOM attributes (`data-answer`, `data-text`, and `data-store-id` are removed).
- Rendered rows display bounded previews (`180` characters for questions; `200` characters for answers when `Show answers in TOC` is enabled) and bounded tooltips using `.textContent` only (never `innerHTML`). Search, copy, and export read full untruncated text from memory.
- On Gemini, host scroll anchors use non-destructive synthetic `[data-toc-q]` and `[data-toc-a]` markers (`toc-question-N` / `toc-answer-N`) without overwriting native Gemini IDs or writing message text into the host DOM.
- Route changes and DOM-only switches clear rendered TOC rows, the in-memory row registry, and search items immediately.

## Packaged Firefox network paths

The isolated content script uses [`src/chatgpt-api.js`](src/chatgpt-api.js) for every direct request. All direct requests use `GET` on the exact HTTPS origin `https://chatgpt.com` only, with `credentials: 'include'`, no request body or referrer, and redirect rejection, and are gated by `domOnlyMode` (with active abort via `AbortSignal` / `abortAll()` on DOM-only or route switches). **Gemini uses DOM-only extraction with zero direct extension network requests**; any older-turn batch loading on Gemini in assisted mode comes from scrolling Gemini's own page, not extension API calls.

| Path and allowed query | Purpose | Explicit auth headers |
| --- | --- | --- |
| `/api/auth/session` | Read the current session token and available user/account IDs | None |
| `/backend-api/conversation/<id>` with no query or `?include_full_conversation=true` | Read the active branch. C3 tries the plain request first and checks mapping completeness | Bearer token and the session account ID when supplied |
| `/backend-api/conversations/<id>/messages?num_turns=100&include_has_versions=true`, optionally with `&before=<cursor>` | Same-workspace fallback of up to five pages when mappings are incomplete or unavailable | Bearer token and the session account ID when supplied |
| `/backend-api/share/<id>` | Read a public shared chat | None |

The helper constructs paths from UUIDs, encodes the optional pagination cursor as one query value, rejects embedded URL credentials, and never forwards caller-supplied URLs, methods, bodies, or headers. The extension sends a valid `account.id` as `ChatGPT-Account-Id` on both authenticated endpoints, or relies on ChatGPT's implicit session context when no valid ID is supplied. API diagnostics omit bodies, tokens, account IDs, and request URLs.

C3 coalesces session lookups within the active chat route and caches the bearer in memory for up to 60 seconds, shortened by token or session expiry. A new chat route gets a fresh session. A 401, 403, or classified authorization 404 can trigger one token refresh across mapping and pagination. The extension never enumerates workspaces or tries alternate account IDs.

Route changes, page exits, and changes to user or account IDs reported by a fresh session invalidate previous auth and outline state. Permalink query changes preserve the current outline. If a context switch leaves the same chat ID mounted, DOM navigation pauses until a different chat opens or the page reloads.

- **Messaging and background.** The background script handles legacy storage cleanup and forwards `Ctrl+Shift+F` (`toggle-toc`) only to exact `https://chatgpt.com` or `https://gemini.google.com` tabs. The popup sends layout reset messages. Both validate sender and exact origin, carry no network payload, and have no XHR, WebSocket, beacon, page-message network bridge, or injected page-world script. The development harness ships only in unpacked dev builds.
- **Page behavior.** On ChatGPT in assisted mode, native navigation writes a validated message UUID to the current URL and dispatches `popstate`; ChatGPT's own router performs any resulting requests. Scrolling and clicking controls can cause ChatGPT or Gemini themselves to load older turns.
- **Resource loading and external links.** The popup loads bundled scripts, CSS, and an icon. Content CSS uses inline data-URI masks. Outline links target page fragments and exports use local blob URLs. The only external link is the static GitHub Sponsors URL, which opens on user click and carries no chat or account data.
- **Scope.** The Firefox MV2 CSP restricts extension pages to packaged scripts, styles, and images and disallows their network connections (`connect-src 'none'`). Content-script direct requests are checked by `chatgpt-api.js`. Host-page traffic and the rest of the browser remain outside extension scope. [Mozilla's extension CSP documentation](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Content_Security_Policy)

## Known limitations

- **Unobservable same-document ChatGPT workspace switches:** If a workspace switch keeps the same URL and document without triggering a session lookup or changing session metadata, it cannot be detected until the next session lookup or navigation. There is no background session polling.
- **No Markdown heading extraction:** The outline indexes conversation turns (prompts and answers), not headings inside assistant responses.
- **Dual Gemini UI maintenance:** Extraction supports both Gemini's React/Tailwind UI and legacy Angular UI until Angular is retired.

## Verification and temporary loading

With Node.js 24 (or compatible), Python 3, `unzip`, and PowerShell 7 (`pwsh`) installed, run from the repository root:

```bash
bash scripts/verify.sh
```

This runs, in order:

1. `node --check` on every tracked `.js` file.
2. `node --test scripts/test-*.js` (memory-only storage, ChatGPT network/auth/workspace, Gemini dual-UI & origin guards, DOM-only mode, DOM data isolation, and package/build regression tests).
3. `pwsh -NoProfile -File ./build.ps1` (cleans up `temp_build/` in a `finally` block).
4. `unzip -t firefox.zip`.
5. `python3 scripts/check-firefox-package.py firefox.zip` (archive hygiene, metadata, `strict_min_version`, exact origin/permission/CSP rules, script load order, strict packaged-file allowlist including `LICENSE`, `node --check` on packaged JS extracted from the archive, and a defense-in-depth static sink lint).
6. `sha256sum firefox.zip`.

[CI](.github/workflows/checks.yml) runs `bash scripts/verify.sh` on branch pushes and pull requests with `contents: read`, `persist-credentials: false`, and zero secrets or publishing steps.

To load temporarily in Firefox, use a separate Firefox test profile, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select the unsigned `firefox.zip`. Firefox removes temporary add-ons on restart. [Mozilla's temporary installation guide](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)

`build.ps1` emits only `firefox.zip`. `dev.ps1` stages separate unpacked Firefox and upstream Chromium folders with the development harness.

## Firefox MV2 retention rationale

This fork stays on Firefox Manifest V2 with `"strict_min_version": "140.0"`:

- Firefox continues supporting MV2 with non-persistent event pages, while `data_collection_permissions` requires Firefox 140+.
- Keeping MV2 minimizes divergence from upstream and avoids MV3 optional host-permission UX friction on the two fixed target origins.
- **Future MV3 reassessment note:** Runtime guards in [`src/background.js`](src/background.js), [`src/popup.js`](src/popup.js), [`src/ui.js`](src/ui.js), and [`src/main.js`](src/main.js) currently identify the Firefox fork via `manifest_version === 2` (`firefoxBuild`). Replace or decouple those guards before attempting any MV3 migration.

## Unlisted AMO signing, rollback, and upstream updates

- **Unlisted AMO signing (manual owner workflow only):** This repository contains no signing keys, update URL, or publishing/signing workflow. To obtain a signed build for persistent Firefox installation, the repository owner manually uploads a verified `firefox.zip` to AMO as an unlisted add-on under the stable ID `{bd5f6873-abc3-40de-b590-9daedf9aade7}`. After downloading the signed `.xpi`, record its SHA-256, verify that its payload matches the unsigned `firefox.zip` (differing only by `META-INF/` signature files), and verify behavior across a Firefox restart.
- **Rollback and recovery:** Disable or remove the add-on via `about:addons` (and clear extension storage or site `*-toc-position*` keys if needed). To roll back, reinstall the previously verified signed `.xpi` or revert to a prior verified commit and re-run `bash scripts/verify.sh`.
- **Selective upstream updates:** Port only targeted DOM/navigation fixes from upstream rather than doing full syncs. Keep exact two-origin scoping, memory-only storage, `domOnlyMode` gating and abort behavior, DOM data isolation, and zero-network Gemini operation intact, then pass `bash scripts/verify.sh` and manual Firefox smoke testing before merging.

## Release provenance and status

| Item | Value / Status |
| --- | --- |
| Upstream base | [`harshmann10/AI-Chat-TOC` v2.0.0](https://github.com/harshmann10/AI-Chat-TOC/releases/tag/v2.0.0) (`e18513c40f72ffc5d743b65270d2300240ef8022`) |
| Selective Gemini port | `harshmann10/AI-Chat-TOC` commit `34ffd8561bfb26fc2c5c206c06f911d87a2bf6fe` (DOM-only dual-UI Gemini pieces only) |
| Fork pre-hardening baseline | `ec075a4c1cd389286390e52c72a5cc014a2dff6c` |
| Version & Gecko ID | `0.1.0` / `{bd5f6873-abc3-40de-b590-9daedf9aade7}` (`strict_min_version`: `140.0`, MV2, no `update_url`) |
| Fork source SHA | Recorded on the release PR and tag for each candidate build |
| Unsigned `firefox.zip` SHA-256 | Emitted per candidate build by `bash scripts/verify.sh` (non-reproducible across rebuilds due to manifest timestamping) |
| Status: **code complete** | Yes (automated checks and `bash scripts/verify.sh` pass) |
| Status: **Firefox validated** | Pending manual Firefox test checkpoint |
| Status: **merged** | Pending manual Firefox validation |
| Status: **signed** | Not signed (manual owner unlisted AMO submission only) |
| Status: **installed** | Not installed |

## License and attribution

The fork retains the upstream copyright notice and [MIT license](LICENSE), including in the packaged ZIP. Upstream AI Chat TOC credits [chatgpt_toc by sk5268](https://github.com/sk5268/chatgpt_toc) as its foundation.
