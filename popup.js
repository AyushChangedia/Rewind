/*
 * Rewind — toolbar popup.
 *
 * Shows what Rewind knows about the current site, a big "Time-travel this
 * site" button (same as the Alt+T shortcut) and two settings. On chrome://,
 * Web Store and other pages extensions can't touch, it says so instead.
 */
(async () => {
  'use strict';

  const RS = globalThis.RewindShared;
  const $ = (id) => document.getElementById(id);
  const nowYear = new Date().getFullYear();

  const RESTRICTED_WHY = {
    'Browser settings page': 'Chrome doesn’t let extensions change its own pages.',
    'Extension page': 'Extension pages have no history to travel through.',
    'Local file': 'Files on your computer aren’t in the Wayback Machine.',
    'Blank or generated page': 'There’s no website here to time-travel.',
    'Extension store': 'Chrome doesn’t let extensions run on the Web Store.',
  };

  function showRestricted(url) {
    const kind = RS.describeRestricted(url);
    $('restricted-why').textContent = RESTRICTED_WHY[kind] || 'Chrome doesn’t let extensions change this page.';
    $('restricted').hidden = false;
    $('ready').hidden = true;
    $('settings').hidden = true;
  }

  // The test suite opens popup.html in a tab and names the target tab with ?tabId=.
  const forcedTabId = Number(new URLSearchParams(location.search).get('tabId')) || null;
  let tab = null;
  try {
    tab = forcedTabId ? await chrome.tabs.get(forcedTabId) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  } catch {
    tab = null;
  }

  // Current shortcut (users can remap it at chrome://extensions/shortcuts).
  try {
    const cmd = (await chrome.commands.getAll()).find((c) => c.name === 'toggle-rewind');
    const shortcut = cmd?.shortcut || '';
    $('key').textContent = shortcut || 'not set';
    $('key').classList.toggle('unset', !shortcut);
    for (const el of document.querySelectorAll('.key-name')) el.textContent = shortcut || 'Alt+T';
  } catch {
    /* keep the default label */
  }
  $('remap').addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    window.close();
  });

  let info = null;
  if (tab && !RS.isRestrictedUrl(tab.url)) {
    try {
      info = await chrome.runtime.sendMessage({ type: 'rewind:popupInfo', tabId: tab.id });
    } catch {
      info = null;
    }
  }
  if (!tab || !info || info.restricted || !info.site) {
    showRestricted(tab?.url);
    return;
  }

  // --- The site ------------------------------------------------------------------
  const { site, cached, active } = info;
  $('host').textContent = site.display;
  $('host').title = site.display;
  $('mono').textContent = (site.display[0] || '?').toUpperCase();

  const facts = [];
  const born = [cached.first && RS.tsToDate(cached.first.ts), cached.registered && new Date(cached.registered.date)]
    .filter((d) => d && !Number.isNaN(d.getTime()))
    .sort((a, b) => a - b)[0];
  if (born) facts.push(`Born ${RS.formatMonthYear(born)}`);
  if (cached.years != null) facts.push(cached.years ? `archived in ${cached.years} year${cached.years === 1 ? '' : 's'}` : 'never archived');
  $('facts').textContent = facts.length ? facts.join(' · ') : 'Ready when you are';

  $('go-text').textContent = active ? `Back to ${nowYear}` : 'Time-travel this site';
  $('ready').hidden = false;
  $('settings').hidden = false;

  $('go').addEventListener('click', async () => {
    $('go').disabled = true;
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'rewind:popupToggle', tabId: tab.id });
    } catch {
      res = null;
    }
    if (res?.ok) window.close();
    else if (res?.reason === 'restricted') showRestricted(tab.url);
    else {
      $('go').disabled = false;
      $('facts').textContent = 'Something went wrong. Try again.';
    }
  });

  // --- Settings -------------------------------------------------------------------
  const settings = await RS.loadSettings();
  const modeButtons = [...document.querySelectorAll('.seg [data-mode]')];
  const renderMode = (mode) => {
    for (const b of modeButtons) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  };
  renderMode(settings.mode);
  for (const b of modeButtons) {
    b.addEventListener('click', () => {
      renderMode(b.dataset.mode);
      RS.saveSettings({ mode: b.dataset.mode });
    });
  }
  $('start').value = settings.startAt;
  $('start').addEventListener('change', () => RS.saveSettings({ startAt: $('start').value }));
})();
