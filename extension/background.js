// background.js — service worker
// Right-click menu items + popup-driven walk-through + autofill triggers.

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'cv-draft',
    title: 'Draft with CareerVault',
    contexts: ['editable'],
  });
  chrome.contextMenus.create({
    id: 'cv-walk',
    title: 'Walk through page with CareerVault',
    contexts: ['page', 'editable'],
  });
  chrome.contextMenus.create({
    id: 'cv-autofill',
    title: 'Autofill page with CareerVault (no review)',
    contexts: ['page', 'editable'],
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === 'cv-draft') {
    chrome.tabs.sendMessage(tab.id, { type: 'CV_DRAFT_REQUEST' });
  } else if (info.menuItemId === 'cv-walk') {
    chrome.tabs.sendMessage(tab.id, { type: 'CV_WALK_REQUEST' });
  } else if (info.menuItemId === 'cv-autofill') {
    chrome.tabs.sendMessage(tab.id, { type: 'CV_AUTOFILL_REQUEST' });
  }
});

// Toolbar popup can ask us to fire walk or autofill on the active tab.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const map = {
    CV_POPUP_WALK: 'CV_WALK_REQUEST',
    CV_POPUP_AUTOFILL: 'CV_AUTOFILL_REQUEST',
  };
  const fwd = map[msg?.type];
  if (!fwd) return;
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs[0];
    if (tab?.id) chrome.tabs.sendMessage(tab.id, { type: fwd });
    sendResponse({ ok: true });
  });
  return true;
});
