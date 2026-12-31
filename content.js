(function () {
  'use strict';

  if (window.top !== window.self) return;

  const FEED_MIME_TYPES = new Set([
    'application/rss+xml',
    'application/atom+xml',
    'application/xml',
    'text/xml'
  ]);

  let lastReportSignature = '';
  let lastHref = location.href;
  let reportTimer = null;

  function toHttpUrl(raw, base) {
    try {
      const u = new URL(raw, base || document.baseURI || location.href);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
    } catch (_) {
      // Ignore malformed URLs.
    }
    return null;
  }

  function isValidChannelId(id) {
    return typeof id === 'string' && /^UC[A-Za-z0-9_-]{22}$/.test(id);
  }

  function findYouTubeChannelId() {
    // 1. Standard YouTube / metadata tags
    const metaSelectors = [
      'meta[itemprop="channelId"]',
      'meta[property="channelId"]',
      'meta[name="channel_id"]',
      'meta[property="channel_id"]'
    ];
    for (const sel of metaSelectors) {
      const el = document.querySelector(sel);
      const content = el && el.getAttribute('content');
      if (content && isValidChannelId(content.trim())) return content.trim();
    }

    // 2. channel_id in URL or inline page metadata
    const urlParams = new URLSearchParams(location.search);
    const urlChannel = urlParams.get('channel_id');
    if (isValidChannelId(urlChannel)) return urlChannel;

    const isYouTube =
      location.hostname === 'youtube.com' ||
      location.hostname.endsWith('.youtube.com') ||
      /channel_id=UC[A-Za-z0-9_-]{22}/.test(document.documentElement.innerHTML.slice(0, 50000));

    if (isYouTube) {
      let html = '';
      try {
        html = document.documentElement.innerHTML;
      } catch (_) {
        html = '';
      }
      const patterns = [
        /"externalId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/,
        /"channelId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/,
        /[?&]channel_id=(UC[A-Za-z0-9_-]{22})/,
        /"browseId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/
      ];
      for (const re of patterns) {
        const m = html.match(re);
        if (m && isValidChannelId(m[1])) return m[1];
      }
    }

    return null;
  }

  function scanFeeds() {
    const found = new Map();

    function addFeed(rawUrl, title) {
      const url = toHttpUrl(rawUrl);
      if (!url) return;
      if (!found.has(url)) {
        found.set(url, {
          url,
          title: (title || '').trim().slice(0, 200)
        });
      }
    }

    const links = document.querySelectorAll(
      'link[rel~="alternate"], link[type="application/rss+xml"], link[type="application/atom+xml"]'
    );
    for (const link of links) {
      const type = (link.getAttribute('type') || '').split(';')[0].trim().toLowerCase();
      const href = link.getAttribute('href');
      if (!href) continue;
      if (FEED_MIME_TYPES.has(type)) {
        addFeed(href, link.getAttribute('title') || '');
      }
    }

    // YouTube channel detection (channel_id / externalId metadata or feed link)
    const channelId = findYouTubeChannelId();
    if (channelId) {
      addFeed(
        'https://www.youtube.com/feeds/videos.xml?channel_id=' + channelId,
        document.title ? document.title.replace(/\s*-\s*YouTube\s*$/, '') : ''
      );
    }

    return Array.from(found.values());
  }

  function sendToBackground(message) {
    try {
      chrome.runtime.sendMessage(message, () => {
        // Reading lastError suppresses "Unchecked runtime.lastError" console noise.
        void chrome.runtime.lastError;
      });
    } catch (_) {
      // Extension context may be invalidated during updates/reloads.
    }
  }

  function reportFeeds(force) {
    const feeds = scanFeeds();
    const pageTitle = document.title || '';
    const pageUrl = location.href;
    const signature = pageUrl + '|' + pageTitle + '|' + feeds.map((f) => f.url).join(',');

    if (!force && signature === lastReportSignature) return;
    lastReportSignature = signature;

    sendToBackground({
      type: 'FEEDS_DETECTED',
      pageUrl,
      pageTitle,
      feeds
    });
  }

  function scheduleReport(delayMs) {
    if (reportTimer) clearTimeout(reportTimer);
    reportTimer = setTimeout(() => {
      reportTimer = null;
      reportFeeds(false);
    }, delayMs);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'RESCAN_FEEDS') {
      reportFeeds(true);
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  reportFeeds(true);

  // Handle SPA navigation (e.g., YouTube) without polling DOM mutations constantly.
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      scheduleReport(250);
    }
  }, 1000);

  document.addEventListener('yt-navigate-finish', () => scheduleReport(150));
  window.addEventListener('load', () => scheduleReport(300));
})();
