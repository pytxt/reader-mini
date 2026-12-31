(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------

  const $ = (id) => document.getElementById(id);

  const reel = $('reel');
  const cardCounter = $('card-counter');
  const filterPill = document.querySelector('.filter-pill');
  const filterButtons = Array.from(document.querySelectorAll('.filter-btn'));
  const btnRefresh = $('btn-refresh');
  const refreshGlyph = $('refresh-glyph');
  const btnFullView = $('btn-full-view');
  const subscribePill = $('subscribe-pill');
  const subscribeText = $('subscribe-text');
  const emptyState = $('empty-state');
  const emptyTitle = $('empty-title');
  const emptyText = $('empty-text');
  const btnEmptyRefresh = $('btn-empty-refresh');
  const toastEl = $('popup-toast');
  const btnPopupSearch = $('btn-popup-search');
  const popupSearch = $('popup-search');
  const popupSearchInput = $('popup-search-input');
  const popupSearchClear = $('popup-search-clear');

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  let state = { feeds: [], articles: [], unreadCount: 0 };
  let feedMap = new Map();
  let currentFilter = 'catchup';
  let searchQuery = '';
  let cards = [];
  let activeIndex = 0;
  let cardObserver = null;
  let autoReadTimer = null;
  let navigationLock = false;
  let programmaticScrollUntil = 0;
  let renderSeq = 0;
  let toastTimer = null;
  let detectedFeed = null;

  const PALETTES = [
    ['#fff3ea', '#ffd9c6', '#d84b2a', '#fff9f5'],
    ['#edf5ff', '#cfe4ff', '#2563eb', '#f7faff'],
    ['#eefaf2', '#cdeed8', '#188038', '#f7fdf9'],
    ['#f5f0ff', '#e2d4ff', '#7c3aed', '#fbf9ff'],
    ['#fff8db', '#ffecaa', '#b7791f', '#fffdf4'],
    ['#eafcf8', '#c7f2e9', '#0f9488', '#f5fffd'],
    ['#fdeef5', '#f9cfe0', '#db2777', '#fff8fb'],
    ['#f2f4f8', '#dce1eb', '#374151', '#fafbfd']
  ];

  // ---------------------------------------------------------------------------
  // Small utilities
  // ---------------------------------------------------------------------------

  function sendMessage(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const err = chrome.runtime.lastError;
          if (err) {
            reject(new Error(err.message || 'Extension error'));
            return;
          }
          if (!response) {
            reject(new Error('No response from background'));
            return;
          }
          resolve(response);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  function toast(message, kind) {
    if (!message) return;
    toastEl.textContent = message;
    toastEl.className = 'popup-toast' + (kind ? ' is-' + kind : '');
    toastEl.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.add('hidden');
    }, kind === 'error' ? 4600 : 2600);
  }

  function formatRelativeTime(ts) {
    if (!ts) return '';
    const diff = Date.now() - Number(ts);
    if (!Number.isFinite(diff)) return '';
    if (diff < 0) {
      return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    }
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'now';
    if (mins < 60) return mins + 'm';
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours + 'h';
    const days = Math.floor(hours / 24);
    if (days < 7) return days + 'd';
    return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function normalizeUrlKey(url) {
    try {
      return new URL(url).href.replace(/\/+$/, '').toLowerCase();
    } catch (_) {
      return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
    }
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch (_) {
      return '';
    }
  }

  function hashSeed(value) {
    const str = String(value || '');
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = (hash * 31 + str.charCodeAt(i)) | 0;
    }
    return Math.abs(hash);
  }

  function paletteFor(seed) {
    return PALETTES[hashSeed(seed) % PALETTES.length];
  }

  function applyState(payload) {
    state = {
      feeds: Array.isArray(payload.feeds) ? payload.feeds : [],
      articles: Array.isArray(payload.articles) ? payload.articles : [],
      unreadCount: typeof payload.unreadCount === 'number' ? payload.unreadCount : 0
    };
    feedMap = new Map(state.feeds.map((feed) => [feed.id, feed]));
  }

  // ---------------------------------------------------------------------------
  // Safe excerpt / cover extraction (textContent only — never inject HTML)
  // ---------------------------------------------------------------------------

  function makeExcerpt(html) {
    const raw = String(html || '');
    if (!raw.trim()) return '';
    try {
      const doc = new DOMParser().parseFromString(raw, 'text/html');
      doc.querySelectorAll('script,style,noscript,iframe,svg,form').forEach((node) => node.remove());
      const text = (doc.body && doc.body.textContent ? doc.body.textContent : '')
        .replace(/\s+/g, ' ')
        .trim();
      return text.slice(0, 280);
    } catch (_) {
      return raw
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 280);
    }
  }

  function safeImageUrl(raw, baseUrl) {
    const value = String(raw || '').trim();
    if (!value) return '';
    if (/^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,/i.test(value)) return value;
    try {
      const url = baseUrl ? new URL(value, baseUrl) : new URL(value);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
    } catch (_) {
      return '';
    }
    return '';
  }

  function extractCover(article) {
    if (!article) return '';
    const direct = safeImageUrl(article.imageUrl, article.link);
    if (direct) return direct;

    try {
      const doc = new DOMParser().parseFromString(String(article.summaryHtml || ''), 'text/html');
      const img = doc.querySelector('img[src]');
      if (img) {
        const resolved = safeImageUrl(img.getAttribute('src'), article.link);
        if (resolved) return resolved;
      }
    } catch (_) {
      // Ignore malformed summaries; cards still render text.
    }
    return '';
  }

  // ---------------------------------------------------------------------------
  // Filtering
  // ---------------------------------------------------------------------------

  function matchesPopupSearch(article) {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return true;
    const feed = feedMap.get(article.feedId);
    const haystack = [
      article.title,
      article.author,
      article.link,
      feed && feed.title,
      makeExcerpt(article.summaryHtml)
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return query.split(/\s+/).filter(Boolean).every((term) => haystack.includes(term));
  }

  function getFilteredArticles() {
    const valid = state.articles.filter(
      (article) => article && feedMap.has(article.feedId) && matchesPopupSearch(article)
    );

    if (currentFilter === 'starred') {
      return valid
        .filter((article) => article.isStarred)
        .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0) || String(a.id).localeCompare(String(b.id)));
    }

    const unread = valid.filter((article) => !article.isRead);

    if (currentFilter === 'catchup') {
      // Chronological queue: oldest unread first, so "Catch-Up" reads from where
      // the feed left off while "Unread" shows newest-first.
      return unread.sort((a, b) => (a.publishedAt || 0) - (b.publishedAt || 0) || String(a.id).localeCompare(String(b.id)));
    }

    return unread.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0) || String(a.id).localeCompare(String(b.id)));
  }

  function emptyCopyForFilter() {
    if (searchQuery.trim()) {
      return {
        title: 'No matching stories',
        text: `Nothing in this view matches “${searchQuery.trim()}”. Try another keyword or clear search.`
      };
    }
    if (currentFilter === 'starred') {
      return {
        title: 'No starred stories',
        text: 'Tap the star on a card or press s to save something for later.'
      };
    }
    if (currentFilter === 'catchup') {
      return {
        title: 'You’re caught up',
        text: 'No unread stories in your Catch-Up queue. New feed items will appear here.'
      };
    }
    return {
      title: 'No unread stories',
      text: 'Everything is read. Switch to Starred or refresh for new articles.'
    };
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function updateCounter() {
    if (!cards.length) {
      cardCounter.textContent = '0 / 0';
      return;
    }
    cardCounter.textContent = activeIndex + 1 + ' / ' + cards.length;
  }

  function showEmptyState(title, text) {
    emptyTitle.textContent = title || 'Nothing here yet';
    emptyText.textContent = text || '';
    emptyState.classList.remove('hidden');
  }

  function hideEmptyState() {
    emptyState.classList.add('hidden');
  }

  function createCard(article, index) {
    const feed = feedMap.get(article.feedId);
    const palette = paletteFor((feed && feed.id) || article.feedId || article.id);
    const card = document.createElement('article');
    card.className = 'reel-card' + (article.isRead ? ' is-read' : '');
    card.dataset.articleId = article.id;
    card.dataset.index = String(index);
    card.style.setProperty('--card-tint', palette[0]);
    card.style.setProperty('--card-glow', palette[1]);
    card.style.setProperty('--card-accent', palette[2]);
    card.style.setProperty('--card-tint-2', palette[3] || palette[0]);

    // Top meta row
    const top = document.createElement('div');
    top.className = 'card-top';

    const feedPill = document.createElement('span');
    feedPill.className = 'feed-pill';

    const dot = document.createElement('span');
    dot.className = 'feed-dot';
    dot.setAttribute('aria-hidden', 'true');

    const feedName = document.createElement('span');
    feedName.className = 'feed-pill-name';
    feedName.textContent = (feed && feed.title) || 'Unknown feed';

    feedPill.append(dot, feedName);

    const time = document.createElement('span');
    time.className = 'card-time';
    time.textContent = formatRelativeTime(article.publishedAt);

    top.append(feedPill, time);

    // Center content
    const center = document.createElement('div');
    center.className = 'card-center';

    const cover = extractCover(article);
    if (cover) {
      const img = document.createElement('img');
      img.className = 'card-cover';
      img.src = cover;
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => img.remove(), { once: true });
      center.appendChild(img);
    }

    const headline = document.createElement('h2');
    headline.className = 'card-headline';
    headline.textContent = article.title || '(untitled)';

    const excerpt = document.createElement('p');
    excerpt.className = 'card-excerpt';
    const excerptText = makeExcerpt(article.summaryHtml);
    excerpt.textContent =
      excerptText || 'No summary was included in this feed. Use Read More to open the original story.';

    center.append(headline, excerpt);

    // Bottom action bar
    const bottom = document.createElement('div');
    bottom.className = 'card-bottom';

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const starBtn = document.createElement('button');
    starBtn.type = 'button';
    starBtn.className = 'icon-action star-btn' + (article.isStarred ? ' is-starred' : '');
    starBtn.textContent = '★';
    starBtn.title = article.isStarred ? 'Unstar (s)' : 'Star (s)';
    starBtn.setAttribute('aria-label', article.isStarred ? 'Unstar article' : 'Star article');
    starBtn.setAttribute('aria-pressed', String(!!article.isStarred));
    starBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleStar(article);
    });

    const readBtn = document.createElement('button');
    readBtn.type = 'button';
    readBtn.className = 'icon-action read-btn' + (article.isRead ? ' is-read' : '');
    readBtn.textContent = '✓';
    readBtn.title = article.isRead ? 'Mark as unread (m)' : 'Mark as read (m)';
    readBtn.setAttribute('aria-label', article.isRead ? 'Mark as unread' : 'Mark as read');
    readBtn.setAttribute('aria-pressed', String(!!article.isRead));
    readBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      setRead(article, !article.isRead);
    });

    actions.append(starBtn, readBtn);

    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'read-more-btn';
    moreBtn.title = 'Mark as read and open in full reader';
    const moreLabel = document.createElement('span');
    moreLabel.textContent = 'Read More';
    const arrow = document.createElement('span');
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '→';
    moreBtn.append(moreLabel, arrow);
    moreBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      openInFullReader(article);
    });

    bottom.append(actions, moreBtn);
    card.append(top, center, bottom);

    card._refs = { starBtn, readBtn };
    return card;
  }

  function syncCardState(article) {
    const card = reel.querySelector('.reel-card[data-article-id="' + cssEscape(article.id) + '"]');
    if (!card || !card._refs) return;
    card.classList.toggle('is-read', !!article.isRead);

    const { starBtn, readBtn } = card._refs;
    starBtn.classList.toggle('is-starred', !!article.isStarred);
    starBtn.title = article.isStarred ? 'Unstar (s)' : 'Star (s)';
    starBtn.setAttribute('aria-label', article.isStarred ? 'Unstar article' : 'Star article');
    starBtn.setAttribute('aria-pressed', String(!!article.isStarred));

    readBtn.classList.toggle('is-read', !!article.isRead);
    readBtn.title = article.isRead ? 'Mark as unread (m)' : 'Mark as read (m)';
    readBtn.setAttribute('aria-label', article.isRead ? 'Mark as unread' : 'Mark as read');
    readBtn.setAttribute('aria-pressed', String(!!article.isRead));
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value);
    return String(value).replace(/["\\]/g, '\\$&');
  }

  function disconnectObserver() {
    if (cardObserver) {
      cardObserver.disconnect();
      cardObserver = null;
    }
  }

  function renderCards(preserveArticleId) {
    renderSeq += 1;
    clearAutoReadTimer();
    disconnectObserver();

    cards = getFilteredArticles();
    reel.replaceChildren();

    if (!cards.length) {
      activeIndex = 0;
      updateCounter();
      const copy = emptyCopyForFilter();
      showEmptyState(copy.title, copy.text);
      return;
    }

    hideEmptyState();

    let initialIndex = 0;
    if (preserveArticleId) {
      const preserved = cards.findIndex((article) => article.id === preserveArticleId);
      if (preserved >= 0) initialIndex = preserved;
    }
    activeIndex = initialIndex;

    cardObserver = new IntersectionObserver(
      (entries) => {
        // Wheel/keyboard navigation updates the active card optimistically and
        // smooth-scrolls. Ignore transient outgoing-card intersections during
        // that animation so the counter cannot bounce back.
        if (Date.now() < programmaticScrollUntil) return;
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= 0.55) {
            const index = Number(entry.target.dataset.index);
            if (Number.isInteger(index) && index !== activeIndex) {
              activeIndex = index;
              updateCounter();
              scheduleAutoRead();
            }
          }
        }
      },
      { root: reel, threshold: [0.55, 0.75] }
    );

    const fragment = document.createDocumentFragment();
    cards.forEach((article, index) => {
      const card = createCard(article, index);
      fragment.appendChild(card);
      cardObserver.observe(card);
    });
    reel.appendChild(fragment);

    // Restore position synchronously; cards have definite height.
    programmaticScrollUntil = Date.now() + 250;
    reel.scrollTop = initialIndex * reel.clientHeight;
    updateCounter();
    scheduleAutoRead();
  }

  // ---------------------------------------------------------------------------
  // Article actions
  // ---------------------------------------------------------------------------

  function persistStatePatch(articleId, patch) {
    sendMessage(Object.assign({ type: 'SET_ARTICLE_STATE', articleId }, patch)).catch((err) => {
      toast('Could not save: ' + (err.message || err), 'error');
    });
  }

  function setRead(article, isRead) {
    if (!article || article.isRead === isRead) return;
    article.isRead = !!isRead;
    syncCardState(article);
    persistStatePatch(article.id, { isRead: !!isRead });
  }

  function toggleStar(article) {
    if (!article) return;
    article.isStarred = !article.isStarred;
    syncCardState(article);
    persistStatePatch(article.id, { isStarred: article.isStarred });
  }

  function clearAutoReadTimer() {
    if (autoReadTimer) {
      clearTimeout(autoReadTimer);
      autoReadTimer = null;
    }
  }

  function scheduleAutoRead() {
    clearAutoReadTimer();
    const article = cards[activeIndex];
    if (!article || article.isRead) return;

    const seq = renderSeq;
    const articleId = article.id;
    autoReadTimer = setTimeout(() => {
      autoReadTimer = null;
      if (seq !== renderSeq) return;
      const current = cards[activeIndex];
      if (current && current.id === articleId && !current.isRead) {
        setRead(current, true);
      }
    }, 1500);
  }

  async function openInFullReader(article) {
    const readerUrl = chrome.runtime.getURL('reader.html');
    const targetUrl = article
      ? readerUrl + '?articleId=' + encodeURIComponent(article.id)
      : readerUrl;

    if (article) setRead(article, true);

    try {
      const matches = await chrome.tabs.query({ url: readerUrl + '*' });
      if (matches && matches.length) {
        const tab = matches[0];
        await chrome.tabs.update(tab.id, { active: true, url: targetUrl });
        if (tab.windowId != null) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
      } else {
        await chrome.tabs.create({ url: targetUrl });
      }
    } catch (_) {
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    }

    try {
      window.close();
    } catch (_) {
      // Popup may be opened as a normal tab during debugging; closing is optional.
    }
  }

  // ---------------------------------------------------------------------------
  // Refresh
  // ---------------------------------------------------------------------------

  function setRefreshing(isRefreshing) {
    btnRefresh.disabled = !!isRefreshing;
    refreshGlyph.classList.toggle('is-spinning', !!isRefreshing);
  }

  async function refreshFeeds() {
    if (refreshGlyph.classList.contains('is-spinning')) return;
    const preserveId = cards[activeIndex] ? cards[activeIndex].id : null;
    setRefreshing(true);
    try {
      const response = await sendMessage({ type: 'REFRESH_ALL' });
      if (response && response.ok !== false && Array.isArray(response.articles)) {
        applyState(response);
        renderCards(preserveId);
        const results = response.results;
        if (results && results.failed > 0) {
          toast('Refreshed with ' + results.failed + ' failed feed' + (results.failed === 1 ? '' : 's'), 'error');
        } else {
          toast('Feeds refreshed', 'success');
        }
      } else {
        const stateRes = await sendMessage({ type: 'GET_STATE' });
        if (stateRes && stateRes.ok !== false) {
          applyState(stateRes);
          renderCards(preserveId);
        }
        toast('Refresh failed', 'error');
      }
    } catch (err) {
      try {
        const stateRes = await sendMessage({ type: 'GET_STATE' });
        if (stateRes && stateRes.ok !== false) {
          applyState(stateRes);
          renderCards(preserveId);
        }
      } catch (_) {
        // Keep current cards visible if the worker is unavailable.
      }
      toast('Refresh failed: ' + (err.message || err), 'error');
    } finally {
      setRefreshing(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Current-site subscribe pill
  // ---------------------------------------------------------------------------

  function hideSubscribePill() {
    detectedFeed = null;
    subscribePill.classList.add('hidden');
    subscribePill.classList.remove('is-busy');
    reel.classList.remove('pill-visible');
  }

  async function detectCurrentSiteFeed() {
    try {
      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = activeTabs && activeTabs[0];
      if (!tab || typeof tab.id !== 'number' || !/^https?:/i.test(tab.url || '')) return;

      const detection = await sendMessage({ type: 'GET_DETECTED_FEEDS', tabId: tab.id, rescan: true });
      if (!detection || detection.ok === false) return;

      const source =
        (Array.isArray(detection.sources) && detection.sources.find((item) => item.tabId === tab.id)) || null;
      if (!source || !Array.isArray(source.feeds) || !source.feeds.length) return;

      const subscribedKeys = new Set(state.feeds.map((feed) => normalizeUrlKey(feed.url)));
      const feed = source.feeds.find((item) => item && item.url && !subscribedKeys.has(normalizeUrlKey(item.url)));
      if (!feed) return;

      detectedFeed = { feed, source };
      const siteName =
        source.pageTitle || hostOf(source.pageUrl) || feed.title || hostOf(feed.url) || 'current site';
      subscribeText.textContent = 'Subscribe: ' + siteName;
      subscribePill.classList.remove('hidden');
      reel.classList.add('pill-visible');
    } catch (_) {
      // Detection is progressive enhancement; the reel still works without it.
    }
  }

  async function subscribeToDetectedFeed() {
    if (!detectedFeed || subscribePill.classList.contains('is-busy')) return;
    const { feed } = detectedFeed;
    subscribePill.classList.add('is-busy');
    try {
      const response = await sendMessage({ type: 'ADD_FEED', url: feed.url, title: feed.title || '' });
      if (!response || response.ok === false) {
        throw new Error((response && response.error) || 'Could not subscribe to feed');
      }

      if (Array.isArray(response.feeds) && Array.isArray(response.articles)) {
        applyState(response);
      } else {
        const stateRes = await sendMessage({ type: 'GET_STATE' });
        if (stateRes && stateRes.ok !== false) applyState(stateRes);
      }

      const preserveId = cards[activeIndex] ? cards[activeIndex].id : null;
      hideSubscribePill();
      renderCards(preserveId);
      toast(
        response.alreadySubscribed
          ? 'Already subscribed to this site'
          : 'Subscribed to ' + (response.feedTitle || feed.title || 'feed'),
        'success'
      );
    } catch (err) {
      subscribePill.classList.remove('is-busy');
      toast(err.message || String(err), 'error');
    }
  }

  // ---------------------------------------------------------------------------
  // Wheel / keyboard reel navigation
  // ---------------------------------------------------------------------------

  function scrollToIndex(index, smooth) {
    const top = Math.max(0, index) * reel.clientHeight;
    programmaticScrollUntil = Date.now() + 700;
    try {
      reel.scrollTo({ top, behavior: smooth === false ? 'auto' : 'smooth' });
    } catch (_) {
      reel.scrollTop = top;
    }
  }

  function advanceCard(direction) {
    if (!cards.length || navigationLock) return;
    const next = Math.max(0, Math.min(cards.length - 1, activeIndex + direction));
    if (next === activeIndex) return;

    navigationLock = true;
    activeIndex = next;
    updateCounter();
    scrollToIndex(next, true);
    scheduleAutoRead();

    setTimeout(() => {
      navigationLock = false;
    }, 260);
  }

  reel.addEventListener(
    'wheel',
    (event) => {
      // Let horizontal trackpad gestures pass; own vertical reel stepping.
      if (Math.abs(event.deltaY) <= 10) return;
      event.preventDefault();
      if (navigationLock) return;
      advanceCard(event.deltaY > 0 ? 1 : -1);
    },
    { passive: false }
  );

  document.addEventListener('keydown', (event) => {
    const target = event.target;
    const tag = target && target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) {
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    switch (event.key) {
      case 'ArrowDown':
      case 'j':
        event.preventDefault();
        advanceCard(1);
        break;
      case 'ArrowUp':
      case 'k':
        event.preventDefault();
        advanceCard(-1);
        break;
      case 's':
        if (cards[activeIndex]) {
          event.preventDefault();
          toggleStar(cards[activeIndex]);
        }
        break;
      case 'm':
        if (cards[activeIndex]) {
          event.preventDefault();
          setRead(cards[activeIndex], !cards[activeIndex].isRead);
        }
        break;
      case 'r':
        event.preventDefault();
        refreshFeeds();
        break;
      case 'Enter':
        if (cards[activeIndex] && document.activeElement === reel) {
          event.preventDefault();
          openInFullReader(cards[activeIndex]);
        }
        break;
      default:
        break;
    }
  });

  // ---------------------------------------------------------------------------
  // Static wiring and init
  // ---------------------------------------------------------------------------

  filterPill.addEventListener('click', (event) => {
    const button = event.target.closest('.filter-btn');
    if (!button) return;
    const nextFilter = button.dataset.filter;
    if (!nextFilter || nextFilter === currentFilter) return;

    currentFilter = nextFilter;
    for (const btn of filterButtons) {
      const active = btn === button;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    renderCards();
  });

  function updatePopupSearchClearVisibility() {
    popupSearchClear.classList.toggle('hidden', !popupSearchInput.value);
  }

  function applyPopupSearch() {
    searchQuery = popupSearchInput.value || '';
    updatePopupSearchClearVisibility();
    renderCards();
  }

  function setPopupSearchOpen(open) {
    popupSearch.classList.toggle('hidden', !open);
    btnPopupSearch.setAttribute('aria-expanded', String(open));
    if (open) {
      setTimeout(() => popupSearchInput.focus(), 30);
    } else {
      popupSearchInput.value = '';
      searchQuery = '';
      updatePopupSearchClearVisibility();
      renderCards();
    }
  }

  btnPopupSearch.addEventListener('click', () => {
    setPopupSearchOpen(popupSearch.classList.contains('hidden'));
  });

  let popupSearchTimer = null;
  popupSearchInput.addEventListener('input', () => {
    updatePopupSearchClearVisibility();
    if (popupSearchTimer) clearTimeout(popupSearchTimer);
    popupSearchTimer = setTimeout(applyPopupSearch, 90);
  });

  popupSearchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (popupSearchInput.value) {
        popupSearchInput.value = '';
        applyPopupSearch();
      } else {
        setPopupSearchOpen(false);
        btnPopupSearch.focus();
      }
    }
  });

  popupSearchClear.addEventListener('click', () => {
    popupSearchInput.value = '';
    applyPopupSearch();
    popupSearchInput.focus();
  });

  btnRefresh.addEventListener('click', () => refreshFeeds());
  btnEmptyRefresh.addEventListener('click', () => refreshFeeds());
  btnFullView.addEventListener('click', () => openInFullReader(null));
  subscribePill.addEventListener('click', () => subscribeToDetectedFeed());

  async function init() {
    showEmptyState('Loading preview…', 'Fetching your latest stories.');
    try {
      const stateRes = await sendMessage({ type: 'GET_STATE' });
      if (!stateRes || stateRes.ok === false) {
        throw new Error((stateRes && stateRes.error) || 'Could not load reader state');
      }
      applyState(stateRes);
      renderCards();
    } catch (err) {
      showEmptyState('Reader unavailable', err.message || String(err));
    }

    // Detection is non-blocking and only reveals the floating pill when an
    // unsubscribed feed exists on the exact active tab.
    detectCurrentSiteFeed();
  }

  init();
})();
