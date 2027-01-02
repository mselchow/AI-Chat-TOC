/**
 * AI Chat TOC - Background Script
 * Handles global keyboard shortcuts and message passing.
 */

// The fork's Firefox MV2 build only serves the canonical ChatGPT and Gemini origins.
const firefoxBuild = chrome.runtime.getManifest().manifest_version === 2;
const FIREFOX_ALLOWED_ORIGINS = new Set(['https://chatgpt.com', 'https://gemini.google.com']);

function isAllowedFirefoxUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
        const parsed = new URL(url);
        return parsed.origin !== 'null' && FIREFOX_ALLOWED_ORIGINS.has(parsed.origin);
    } catch (e) {
        return false;
    }
}

if (firefoxBuild) {
    const cleanup = window.TOC.safeStorage.removeLegacyConversationCache;
    chrome.runtime.onInstalled.addListener(cleanup);
    chrome.runtime.onStartup.addListener(cleanup);
}

// Listen for commands from manifest.json
chrome.commands.onCommand.addListener((command) => {
    if (command === "toggle-toc") {
        // Find the active tab and send a toggle message
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            const [tab] = tabs;
            if (!tab || (firefoxBuild && !isAllowedFirefoxUrl(tab.url))) return;
            chrome.tabs.sendMessage(tab.id, { action: command }, () => {
                // The content script may be unavailable during a page load.
                void chrome.runtime.lastError;
            });
        });
    }
});
