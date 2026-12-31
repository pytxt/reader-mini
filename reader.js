(function () {
  'use strict';

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  let state = { feeds: [], articles: [], unreadCount: 0 };
  let articleById = new Map();
  let feedById = new Map();
  let searchHaystack = new Map();
  let currentFilter = { type: 'all' };
  let searchQuery = '';
  let visibleIds = [];
  let selectedId = null;
  let lastDetailRenderedId = null;
  let detectedInfo = { feeds: [], sources: [], pageTitle: '', pageUrl: '', tabId: null };
  let selectedSourceTabId = null;
  let isRefreshing = false;
  let loadSeq = 0;
  const toastTimers = new Set();

  // Popup "Read More" opens reader.html?articleId=... to deep-link a story.
  let pendingDeepLinkId = null;
  try {
    pendingDeepLinkId = new URLSearchParams(window.location.search).get('articleId');
  } catch (_) {
    pendingDeepLinkId = null;
  }
  let deepLinkHandled = false;

  // Sanitizer allowlists
  const ALLOWED_TAGS = new Set([
    'A', 'P', 'DIV', 'SPAN', 'BR', 'HR',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE',
    'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'INS', 'SMALL', 'SUB', 'SUP',
    'IMG', 'FIGURE', 'FIGCAPTION',
    'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD', 'CAPTION',
    'DL', 'DT', 'DD', 'MARK', 'ABBR', 'CITE', 'Q', 'TIME'
  ]);

  const DROP_WITH_CONTENT = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'IFRAME', 'FRAME', 'FRAMESET', 'OBJECT',
    'EMBED', 'PARAM', 'FORM', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'OPTION',
    'SVG', 'MATH', 'LINK', 'META', 'BASE', 'AUDIO', 'VIDEO', 'SOURCE', 'CANVAS',
    'TEMPLATE', 'DIALOG', 'APPLET'
  ]);

  const ALLOWED_ATTRS = new Set([
    'href', 'src', 'alt', 'title', 'colspan', 'rowspan',
    'width', 'height', 'cite', 'datetime', 'lang'
  ]);

  // DOM references
  const $ = (id) => document.getElementById(id);
  const el = {
    btnSubscribeDetected: $('btn-subscribe-detected'),
    detectedCaret: $('detected-caret'),
    detectedPopover: $('detected-popover'),
    btnRefresh: $('btn-refresh'),
    refreshIcon: $('refresh-icon'),
    refreshLabel: $('refresh-label'),
    btnImportOpml: $('btn-import-opml'),
    opmlFileInput: $('opml-file-input'),
    btnExportOpml: $('btn-export-opml'),
    sidebarBackdrop: $('sidebar-backdrop'),
    btnCloseSidebar: $('btn-close-sidebar'),
    countAll: $('count-all'),
    countStarred: $('count-starred'),
    countUnread: $('count-unread'),
    feedTotalCount: $('feed-total-count'),
    feedList: $('feed-list'),
    feedErrorNote: $('feed-error-note'),
    addFeedForm: $('add-feed-form'),
    addFeedInput: $('add-feed-input'),
    btnAddFeed: $('btn-add-feed'),
    btnMobileFeeds: $('btn-mobile-feeds'),
    listTitle: $('list-title'),
    listSubtitle: $('list-subtitle'),
    btnMarkAllRead: $('btn-mark-all-read'),
    searchInput: $('search-input'),
    searchClear: $('search-clear'),
    articleList: $('article-list'),
    emptyList: $('empty-list'),
    readingPane: $('reading-pane'),
    btnMobileBack: $('btn-mobile-back'),
    articleDetail: $('article-detail'),
    detailMeta: $('detail-meta'),
    detailTitleLink: $('detail-title-link'),
    btnDetailStar: $('btn-detail-star'),
    btnDetailRead: $('btn-detail-read'),
    btnOpenOriginal: $('btn-open-original'),
    detailContent: $('detail-content'),
    emptyDetail: $('empty-detail'),
    toastContainer: $('toast-container'),
    viewButtons: Array.from(document.querySelectorAll('.view-item'))
  };

  // -------------------------------------------------------------------------
  // Utilities
  // -------------------------------------------------------------------------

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
            reject(new Error('No response from background service worker'));
            return;
          }
          resolve(response);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  function normalizeUrlKey(url) {
    try {
      return new URL(url).href.replace(/\/+$/, '').toLowerCase();
    } catch (_) {
      return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
    }
  }

  function safeHttpLink(raw) {
    try {
      const u = new URL(String(raw || ''));
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
    } catch (_) {
      return null;
    }
  }

  function sanitizeUrl(raw, baseUrl, allowedProtocols, allowDataImage) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;

    if (allowDataImage) {
      if (/^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,[a-z0-9+/=\s]+$/i.test(trimmed)) {
        return trimmed;
      }
    }

    try {
      const u = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
      if (allowedProtocols.includes(u.protocol)) return u.href;
    } catch (_) {
      return null;
    }
    return null;
  }

  function formatDateFull(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit'
    });
  }

  function formatRelativeTime(ts) {
    if (!ts) return '';
    const diff = Date.now() - ts;
    if (diff < 0) return formatDateFull(ts).split(',')[0];
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours + 'h ago';
    const days = Math.floor(hours / 24);
    if (days < 7) return days + 'd ago';
    return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function stripHtmlPreview(html) {
    return String(html || '')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 150);
  }

  function toast(message, kind, durationMs) {
    const node = document.createElement('div');
    node.className = 'toast' + (kind ? ' ' + kind : '');
    node.textContent = message;
    el.toastContainer.appendChild(node);

    const timer = setTimeout(() => {
      toastTimers.delete(timer);
      node.remove();
    }, durationMs || (kind === 'error' ? 5200 : 3400));
    toastTimers.add(timer);
  }

  // -------------------------------------------------------------------------
  // HTML sanitization (DOMParser is available in extension pages)
  // -------------------------------------------------------------------------

  function sanitizeUrlForTag(elNode, tag, baseUrl) {
    if (tag === 'A') {
      const href = sanitizeUrl(elNode.getAttribute('href'), baseUrl, ['http:', 'https:', 'mailto:'], false);
      if (!href) return false;
      elNode.setAttribute('href', href);
      elNode.setAttribute('target', '_blank');
      elNode.setAttribute('rel', 'noopener noreferrer nofollow');
      return true;
    }
    if (tag === 'IMG') {
      const src = sanitizeUrl(elNode.getAttribute('src'), baseUrl, ['http:', 'https:'], true);
      if (!src) return false;
      elNode.setAttribute('src', src);
      if (!elNode.hasAttribute('alt')) elNode.setAttribute('alt', '');
      return true;
    }
    return true;
  }

  function sanitizeHtmlToFragment(dirtyHtml, baseUrl) {
    const out = document.createDocumentFragment();
    const raw = String(dirtyHtml || '');
    if (!raw.trim()) return out;

    // Plain-text summaries (no markup) become clean paragraphs per line.
    if (raw.indexOf('<') === -1) {
      const lines = raw.split(/\r?\n+/).map((s) => s.trim()).filter(Boolean);
      for (const line of lines) {
        const p = document.createElement('p');
        p.textContent = line;
        out.appendChild(p);
      }
      if (!out.childNodes.length) {
        const p = document.createElement('p');
        p.textContent = raw;
        out.appendChild(p);
      }
      return out;
    }

    const parser = new DOMParser();
    let doc;
    try {
      doc = parser.parseFromString(raw, 'text/html');
    } catch (_) {
      return out;
    }
    if (!doc || !doc.body) return out;

    const elements = Array.from(doc.body.querySelectorAll('*'));
    for (const node of elements) {
      if (!node.isConnected) continue;
      const tag = node.tagName.toUpperCase();

      if (DROP_WITH_CONTENT.has(tag)) {
        node.remove();
        continue;
      }

      if (!ALLOWED_TAGS.has(tag)) {
        const children = Array.from(node.childNodes);
        node.replaceWith(...children);
        continue;
      }

      for (const attr of Array.from(node.attributes)) {
        const name = attr.name.toLowerCase();
        if (!ALLOWED_ATTRS.has(name)) {
          node.removeAttribute(attr.name);
        } else if (name === 'width' || name === 'height') {
          if (!/^\d{1,4}(\.\d+)?(px|%)?$/i.test(attr.value.trim())) {
            node.removeAttribute(attr.name);
          }
        } else if (name === 'colspan' || name === 'rowspan') {
          if (!/^\d{1,3}$/.test(attr.value.trim())) {
            node.removeAttribute(attr.name);
          }
        }
      }

      const keep = sanitizeUrlForTag(node, tag, baseUrl || '');
      if (!keep) {
        if (tag === 'A') node.replaceWith(...Array.from(node.childNodes));
        else node.remove();
      }
    }

    out.append(...Array.from(doc.body.childNodes));
    return out;
  }

  // -------------------------------------------------------------------------
  // Filtering and state helpers
  // -------------------------------------------------------------------------

  function rebuildMaps() {
    articleById = new Map();
    searchHaystack = new Map();
    for (const a of state.articles) {
      articleById.set(a.id, a);
      const feed = state.feeds.find((f) => f.id === a.feedId);
      const haystack = [
        a.title,
        a.author,
        a.link,
        feed && feed.title,
        stripHtmlPreview(a.summaryHtml)
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      searchHaystack.set(a.id, haystack);
    }
    feedById = new Map();
    for (const f of state.feeds) feedById.set(f.id, f);
  }

  function matchesSearch(a) {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return true;
    const haystack = searchHaystack.get(a.id) || '';
    return query.split(/\s+/).filter(Boolean).every((term) => haystack.includes(term));
  }

  function matchesFilter(a) {
    if (!feedById.has(a.feedId)) return false;
    let viewMatch;
    switch (currentFilter.type) {
      case 'starred':
        viewMatch = !!a.isStarred;
        break;
      case 'unread':
        viewMatch = !a.isRead;
        break;
      case 'feed':
        viewMatch = a.feedId === currentFilter.feedId;
        break;
      case 'all':
      default:
        viewMatch = true;
        break;
    }
    return viewMatch && matchesSearch(a);
  }

  function computeMatchingIds() {
    return state.articles.filter(matchesFilter).map((a) => a.id);
  }

  function reconcileVisibleIds() {
    const existing = new Set(visibleIds);
    const keepIds = visibleIds.filter((id) => articleById.has(id));
    for (const id of computeMatchingIds()) {
      if (!existing.has(id)) keepIds.push(id);
    }
    keepIds.sort((x, y) => {
      const ax = articleById.get(x);
      const ay = articleById.get(y);
      return (ay.publishedAt || 0) - (ax.publishedAt || 0) || String(x).localeCompare(String(y));
    });
    visibleIds = keepIds;
  }

  function getVisibleArticles() {
    const list = [];
    for (const id of visibleIds) {
      const a = articleById.get(id);
      if (a && feedById.has(a.feedId)) list.push(a);
    }
    return list;
  }

  function computeFilterHeading() {
    if (currentFilter.type === 'starred') return 'Starred';
    if (currentFilter.type === 'unread') return 'Unread';
    if (currentFilter.type === 'feed') {
      const feed = feedById.get(currentFilter.feedId);
      return feed ? feed.title : 'Feed';
    }
    return 'All Items';
  }

  function applyStatePayload(payload) {
    state = {
      feeds: Array.isArray(payload.feeds) ? payload.feeds : [],
      articles: Array.isArray(payload.articles) ? payload.articles : [],
      unreadCount: typeof payload.unreadCount === 'number' ? payload.unreadCount : 0
    };
    rebuildMaps();
  }

  function ensureValidSelection(oldIndex) {
    const vis = getVisibleArticles();
    if (selectedId && vis.some((a) => a.id === selectedId)) return;
    if (!vis.length) {
      selectedId = null;
      return;
    }
    const idx = Math.min(Math.max(typeof oldIndex === 'number' ? oldIndex : 0, 0), vis.length - 1);
    selectedId = vis[idx].id;
  }

  async function loadState(opts) {
    const options = Object.assign(
      { recomputeVisible: false, reconcile: false, rescanDetected: false, resetScroll: false },
      opts || {}
    );
    const mySeq = ++loadSeq;

    try {
      // Core state is the critical path; detected-page feeds are progressive enhancement
      // and must never block the reader from rendering.
      const stateRes = await sendMessage({ type: 'GET_STATE' });
      if (mySeq !== loadSeq) return;
      if (!stateRes || stateRes.ok === false) {
        throw new Error((stateRes && stateRes.error) || 'Failed to load state');
      }

      const oldVis = getVisibleArticles();
      const oldIndex = selectedId ? oldVis.findIndex((a) => a.id === selectedId) : -1;

      applyStatePayload(stateRes);

      if (options.recomputeVisible || (!visibleIds.length && !oldVis.length)) {
        visibleIds = computeMatchingIds();
      } else if (options.reconcile) {
        reconcileVisibleIds();
      } else {
        visibleIds = visibleIds.filter((id) => articleById.has(id));
      }

      ensureValidSelection(oldIndex < 0 ? 0 : oldIndex);

      let deepLinkJumped = false;
      if (!deepLinkHandled && pendingDeepLinkId) {
        const deepId = pendingDeepLinkId;
        deepLinkHandled = true;
        pendingDeepLinkId = null;

        if (articleById.has(deepId)) {
          // Deep links always open in the full All Items list with search cleared
          // so the target row cannot be hidden by an active query.
          currentFilter = { type: 'all' };
          searchQuery = '';
          if (el.searchInput) el.searchInput.value = '';
          if (el.searchClear) el.searchClear.classList.add('hidden');
          visibleIds = computeMatchingIds();
          selectedId = deepId;

          const deepArticle = articleById.get(deepId);
          if (deepArticle && !deepArticle.isRead) {
            updateLocalArticleState([deepId], { isRead: true });
            persistArticlePatch([deepId], { isRead: true });
          }
          deepLinkJumped = true;
        }
      }

      renderAll(options.resetScroll);

      if (deepLinkJumped) {
        requestAnimationFrame(() => {
          scrollSelectedRowIntoView();
          if (window.matchMedia && window.matchMedia('(max-width: 760px)').matches) {
            document.body.classList.add('mobile-reading');
          }
        });
      }

      // Detection loads after the main render; failures only hide the subscribe button.
      sendMessage({ type: 'GET_DETECTED_FEEDS', rescan: options.rescanDetected })
        .then((detRes) => {
          if (mySeq !== loadSeq) return;
          if (detRes && detRes.ok !== false) {
            detectedInfo = detRes;
            updateDetectedButton();
          }
        })
        .catch(() => {});
    } catch (err) {
      toast('Reader error: ' + (err && err.message ? err.message : String(err)), 'error');
    }
  }

  function setFilter(filter) {
    currentFilter = filter;
    visibleIds = computeMatchingIds();
    selectedId = visibleIds.length ? visibleIds[0] : null;
    document.body.classList.remove('mobile-reading');
    closeMobileSidebar();
    renderAll(true);
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  function renderAll(resetScroll) {
    renderSidebar();
    renderList(resetScroll);
    renderDetail();
    updateDetectedButton();
  }

  function renderSidebar() {
    const unreadByFeed = new Map();
    let totalUnread = 0;
    let starredCount = 0;
    let totalCount = 0;

    for (const a of state.articles) {
      if (!feedById.has(a.feedId)) continue;
      totalCount++;
      if (!a.isRead) {
        unreadByFeed.set(a.feedId, (unreadByFeed.get(a.feedId) || 0) + 1);
        totalUnread++;
      }
      if (a.isStarred) starredCount++;
    }

    el.countAll.textContent = String(totalCount);
    el.countStarred.textContent = String(starredCount);
    el.countUnread.textContent = totalUnread > 999 ? '999+' : String(totalUnread);
    el.countUnread.classList.toggle('has-unread', totalUnread > 0);

    for (const btn of el.viewButtons) {
      const view = btn.getAttribute('data-view');
      btn.classList.toggle('active', currentFilter.type === view);
    }

    el.feedTotalCount.textContent = String(state.feeds.length);

    const frag = document.createDocumentFragment();
    for (const feed of state.feeds) {
      const unread = unreadByFeed.get(feed.id) || 0;
      const li = document.createElement('li');
      li.className = 'feed-item';
      if (currentFilter.type === 'feed' && currentFilter.feedId === feed.id) li.classList.add('active');
      if (unread > 0) li.classList.add('has-unread');

      const linkBtn = document.createElement('button');
      linkBtn.type = 'button';
      linkBtn.className = 'feed-link';
      linkBtn.title = feed.title + (feed.error ? '\nLast refresh error: ' + feed.error : '');
      linkBtn.addEventListener('click', () => {
        setFilter({ type: 'feed', feedId: feed.id });
      });

      const dot = document.createElement('span');
      dot.className = 'feed-dot';
      dot.setAttribute('aria-hidden', 'true');
      dot.textContent = (feed.title || '?').trim().charAt(0).toUpperCase() || '?';

      const name = document.createElement('span');
      name.className = 'feed-name';
      name.textContent = feed.title;

      linkBtn.appendChild(dot);
      linkBtn.appendChild(name);

      if (feed.error) {
        const flag = document.createElement('span');
        flag.className = 'feed-error-flag';
        flag.title = 'Last fetch failed: ' + feed.error;
        flag.textContent = '!';
        linkBtn.appendChild(flag);
      }

      if (unread > 0) {
        const badge = document.createElement('span');
        badge.className = 'feed-unread';
        badge.textContent = unread > 999 ? '999+' : String(unread);
        linkBtn.appendChild(badge);
      }

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'feed-remove';
      removeBtn.title = 'Unsubscribe from ' + feed.title;
      removeBtn.setAttribute('aria-label', 'Unsubscribe from ' + feed.title);
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        confirmRemoveFeed(feed);
      });

      li.appendChild(linkBtn);
      li.appendChild(removeBtn);
      frag.appendChild(li);
    }
    el.feedList.replaceChildren(frag);

    const errorFeeds = state.feeds.filter((f) => f.error);
    if (errorFeeds.length) {
      el.feedErrorNote.classList.remove('hidden');
      el.feedErrorNote.textContent =
        errorFeeds.length === 1
          ? '1 feed failed last refresh'
          : errorFeeds.length + ' feeds failed last refresh';
      el.feedErrorNote.title = errorFeeds
        .map((f) => '• ' + f.title + ': ' + f.error)
        .join('\n');
    } else {
      el.feedErrorNote.classList.add('hidden');
      el.feedErrorNote.title = '';
    }
  }

  function renderList(resetScroll) {
    const list = getVisibleArticles();
    el.listTitle.textContent = computeFilterHeading();

    let unreadShown = 0;
    for (const a of list) if (!a.isRead) unreadShown++;
    const baseSubtitle =
      list.length === 0
        ? '0 items'
        : `${unreadShown} unread · ${list.length} item${list.length === 1 ? '' : 's'}`;
    el.listSubtitle.textContent = searchQuery.trim()
      ? `${list.length} result${list.length === 1 ? '' : 's'} for “${searchQuery.trim()}” · ${baseSubtitle}`
      : baseSubtitle;

    const prevScroll = el.articleList.scrollTop;
    const frag = document.createDocumentFragment();

    for (const a of list) {
      const feed = feedById.get(a.feedId);
      const row = document.createElement('div');
      row.className = 'article-row' + (a.isRead ? '' : ' unread') + (a.id === selectedId ? ' selected' : '');
      row.dataset.articleId = a.id;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(a.id === selectedId));
      row.title = a.title || '';

      const top = document.createElement('div');
      top.className = 'row-top';

      const feedSpan = document.createElement('span');
      feedSpan.className = 'row-feed';
      feedSpan.textContent = feed ? feed.title : 'Unknown feed';

      const right = document.createElement('span');
      right.className = 'row-right';
      if (a.isStarred) {
        const star = document.createElement('span');
        star.className = 'row-star';
        star.textContent = '★';
        star.title = 'Starred';
        right.appendChild(star);
      }
      const dateSpan = document.createElement('span');
      dateSpan.className = 'row-date';
      dateSpan.textContent = formatRelativeTime(a.publishedAt);
      right.appendChild(dateSpan);

      top.appendChild(feedSpan);
      top.appendChild(right);

      const titleDiv = document.createElement('div');
      titleDiv.className = 'row-title';
      if (!a.isRead) {
        const dot = document.createElement('span');
        dot.className = 'row-unread-dot';
        dot.setAttribute('aria-hidden', 'true');
        titleDiv.appendChild(dot);
      }
      titleDiv.appendChild(document.createTextNode(a.title || '(untitled)'));

      row.appendChild(top);
      row.appendChild(titleDiv);

      const snippetText = stripHtmlPreview(a.summaryHtml);
      if (snippetText && snippetText.toLowerCase() !== String(a.title || '').toLowerCase()) {
        const snippet = document.createElement('div');
        snippet.className = 'row-snippet';
        snippet.textContent = snippetText;
        row.appendChild(snippet);
      }

      row.addEventListener('click', () => {
        selectArticle(a.id, { markRead: true, openMobileDetail: true });
      });

      frag.appendChild(row);
    }

    el.articleList.replaceChildren(frag);

    if (!list.length) {
      el.emptyList.classList.remove('hidden');
      if (searchQuery.trim()) {
        el.emptyList.textContent = `No articles match “${searchQuery.trim()}”. Try different keywords or clear search.`;
      } else if (currentFilter.type === 'unread') {
        el.emptyList.textContent = 'No unread items. Enjoy your day!';
      } else if (currentFilter.type === 'starred') {
        el.emptyList.textContent = 'No starred items yet. Press s on any article to star it.';
      } else if (currentFilter.type === 'feed') {
        el.emptyList.textContent = 'No articles in this feed yet. Try Refresh (r).';
      } else {
        el.emptyList.textContent = 'No articles yet. Add a feed or click Refresh.';
      }
    } else {
      el.emptyList.classList.add('hidden');
    }

    if (resetScroll) {
      el.articleList.scrollTop = 0;
    } else {
      el.articleList.scrollTop = prevScroll;
    }
  }

  function scrollSelectedRowIntoView() {
    const sel = el.articleList.querySelector('.article-row.selected');
    if (sel && typeof sel.scrollIntoView === 'function') {
      sel.scrollIntoView({ block: 'nearest' });
    }
  }

  function renderDetail() {
    const a = selectedId ? articleById.get(selectedId) : null;
    if (!a) {
      el.articleDetail.classList.add('hidden');
      el.emptyDetail.classList.remove('hidden');
      lastDetailRenderedId = null;
      return;
    }

    el.emptyDetail.classList.add('hidden');
    el.articleDetail.classList.remove('hidden');

    const feed = feedById.get(a.feedId);
    const metaFrag = document.createDocumentFragment();
    const feedSpan = document.createElement('span');
    feedSpan.className = 'detail-feed-name';
    feedSpan.textContent = feed ? feed.title : 'Feed';
    metaFrag.appendChild(feedSpan);
    metaFrag.appendChild(document.createTextNode(formatDateFull(a.publishedAt)));
    if (a.author) metaFrag.appendChild(document.createTextNode('  ·  ' + a.author));
    el.detailMeta.replaceChildren(metaFrag);

    const link = safeHttpLink(a.link);
    el.detailTitleLink.textContent = a.title || '(untitled)';
    if (link) {
      el.detailTitleLink.href = link;
      el.btnOpenOriginal.href = link;
      el.btnOpenOriginal.classList.remove('hidden');
    } else {
      el.detailTitleLink.removeAttribute('href');
      el.btnOpenOriginal.classList.add('hidden');
    }

    el.btnDetailStar.textContent = a.isStarred ? '★ Starred' : '☆ Star';
    el.btnDetailStar.classList.toggle('starred', !!a.isStarred);
    el.btnDetailRead.textContent = a.isRead ? 'Mark as unread' : 'Mark as read';

    if (lastDetailRenderedId !== a.id) {
      lastDetailRenderedId = a.id;
      const frag = sanitizeHtmlToFragment(a.summaryHtml || '', link || undefined);
      el.detailContent.textContent = '';
      el.detailContent.append(frag);
      if (!el.detailContent.textContent.trim() && !el.detailContent.querySelector('img')) {
        const p = document.createElement('p');
        p.textContent = '(No summary provided by this feed. Click "Open Original" to read the full article.)';
        el.detailContent.appendChild(p);
      }
      el.readingPane.scrollTop = 0;
    }
  }

  function updateDetectedButton() {
    const feeds = Array.isArray(detectedInfo.feeds) ? detectedInfo.feeds : [];
    if (!feeds.length) {
      el.btnSubscribeDetected.classList.add('hidden');
      el.detectedPopover.classList.add('hidden');
      return;
    }

    el.btnSubscribeDetected.classList.remove('hidden');
    const sourceTitle = detectedInfo.pageTitle || detectedInfo.pageUrl || 'current page';
    el.btnSubscribeDetected.title = `Detected on: ${sourceTitle}`;

    const subscribedKeys = new Set(state.feeds.map((f) => normalizeUrlKey(f.url)));
    const unsubscribedCount = feeds.filter((f) => !subscribedKeys.has(normalizeUrlKey(f.url))).length;

    // Keep the required button label; caret indicates additional choices when relevant.
    const sources = Array.isArray(detectedInfo.sources) ? detectedInfo.sources : [];
    if (el.detectedCaret) {
      el.detectedCaret.style.display = feeds.length > 1 || sources.length > 1 ? '' : 'none';
    }
  }

  function renderDetectedPopover() {
    if (el.detectedPopover.classList.contains('hidden')) return;
    el.detectedPopover.textContent = '';

    const title = document.createElement('div');
    title.className = 'popover-title';
    title.textContent = 'Feeds detected on current page';
    el.detectedPopover.appendChild(title);

    const sources = Array.isArray(detectedInfo.sources) ? detectedInfo.sources : [];
    if (sources.length > 1) {
      const label = document.createElement('div');
      label.className = 'popover-source-label';
      label.textContent = 'Detected source tab:';
      el.detectedPopover.appendChild(label);

      const select = document.createElement('select');
      select.className = 'popover-source-select';
      for (const src of sources) {
        const opt = document.createElement('option');
        opt.value = String(src.tabId);
        opt.textContent = (src.pageTitle || src.pageUrl || 'Page').slice(0, 70);
        if (Number(selectedSourceTabId) === Number(src.tabId)) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener('change', () => {
        const chosenId = Number(select.value);
        selectedSourceTabId = chosenId;
        const chosen = sources.find((s) => Number(s.tabId) === chosenId);
        if (chosen) {
          detectedInfo = Object.assign({}, detectedInfo, {
            feeds: chosen.feeds,
            pageTitle: chosen.pageTitle,
            pageUrl: chosen.pageUrl,
            tabId: chosen.tabId
          });
          renderDetectedPopover();
          updateDetectedButton();
        }
      });
      el.detectedPopover.appendChild(select);
    }

    const subscribedKeys = new Set(state.feeds.map((f) => normalizeUrlKey(f.url)));
    const unsubscribed = [];

    for (const feed of detectedInfo.feeds || []) {
      const already = subscribedKeys.has(normalizeUrlKey(feed.url));
      if (!already) unsubscribed.push(feed);

      const row = document.createElement('div');
      row.className = 'popover-feed-row';

      const info = document.createElement('div');
      info.className = 'popover-feed-info';

      const nameDiv = document.createElement('div');
      nameDiv.className = 'popover-feed-title';
      nameDiv.textContent = feed.title || feed.url;

      const urlDiv = document.createElement('div');
      urlDiv.className = 'popover-feed-url';
      urlDiv.textContent = feed.url;
      urlDiv.title = feed.url;

      info.appendChild(nameDiv);
      info.appendChild(urlDiv);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-small';
      if (already) {
        btn.textContent = 'Added ✓';
        btn.disabled = true;
      } else {
        btn.textContent = 'Subscribe';
        btn.addEventListener('click', () => subscribeToFeedUrl(feed.url, feed.title));
      }

      row.appendChild(info);
      row.appendChild(btn);
      el.detectedPopover.appendChild(row);
    }

    if (unsubscribed.length > 1) {
      const actions = document.createElement('div');
      actions.className = 'popover-actions';
      const allBtn = document.createElement('button');
      allBtn.type = 'button';
      allBtn.className = 'btn btn-accent btn-small';
      allBtn.textContent = `Subscribe to all (${unsubscribed.length})`;
      allBtn.addEventListener('click', async () => {
        allBtn.disabled = true;
        let okCount = 0;
        for (const f of unsubscribed) {
          try {
            const res = await sendMessage({ type: 'ADD_FEED', url: f.url, title: f.title });
            if (res && res.ok && res.added) okCount++;
          } catch (_) {
            // Continue with remaining feeds.
          }
        }
        toast(`Subscribed to ${okCount} feed${okCount === 1 ? '' : 's'}.`, 'success');
        await loadState({ reconcile: true });
        renderDetectedPopover();
      });
      actions.appendChild(allBtn);
      el.detectedPopover.appendChild(actions);
    }
  }

  function toggleDetectedPopover() {
    const isHidden = el.detectedPopover.classList.contains('hidden');
    if (isHidden) {
      selectedSourceTabId = detectedInfo.tabId;
      el.detectedPopover.classList.remove('hidden');
      renderDetectedPopover();
    } else {
      el.detectedPopover.classList.add('hidden');
    }
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  async function subscribeToFeedUrl(url, title) {
    try {
      toast('Checking feed…');
      const res = await sendMessage({ type: 'ADD_FEED', url, title });
      if (!res.ok) {
        toast('Could not add feed: ' + (res.error || 'Unknown error'), 'error');
        return false;
      }
      if (res.alreadySubscribed || res.added === false) {
        toast('Already subscribed to "' + (res.feedTitle || title || url) + '".');
      } else {
        toast('Subscribed to "' + (res.feedTitle || title || url) + '"', 'success');
      }
      await loadState({ reconcile: true });
      if (!el.detectedPopover.classList.contains('hidden')) renderDetectedPopover();
      return true;
    } catch (err) {
      toast('Could not add feed: ' + (err.message || String(err)), 'error');
      return false;
    }
  }

  async function confirmRemoveFeed(feed) {
    const ok = window.confirm('Unsubscribe from "' + feed.title + '"?\n\nCached articles from this feed will be removed.');
    if (!ok) return;
    try {
      const res = await sendMessage({ type: 'REMOVE_FEED', feedId: feed.id });
      if (!res || res.ok === false) {
        toast('Failed to remove feed: ' + ((res && res.error) || 'Unknown error'), 'error');
        return;
      }
      applyStatePayload(res);
      if (currentFilter.type === 'feed' && currentFilter.feedId === feed.id) {
        currentFilter = { type: 'all' };
        visibleIds = computeMatchingIds();
        selectedId = visibleIds[0] || null;
      } else {
        visibleIds = visibleIds.filter((id) => articleById.has(id));
        ensureValidSelection(0);
      }
      toast('Unsubscribed from "' + feed.title + '"');
      renderAll(false);
    } catch (err) {
      toast('Failed to remove feed: ' + err.message, 'error');
    }
  }

  function persistArticlePatch(ids, patch) {
    sendMessage(Object.assign({ type: 'SET_ARTICLE_STATE', articleIds: ids }, patch)).catch((err) => {
      toast('Could not save state: ' + err.message, 'error');
    });
  }

  function updateLocalArticleState(ids, patch) {
    const idSet = new Set(ids);
    for (const a of state.articles) {
      if (!idSet.has(a.id)) continue;
      if (typeof patch.isRead === 'boolean') a.isRead = patch.isRead;
      if (typeof patch.isStarred === 'boolean') a.isStarred = patch.isStarred;
    }
  }

  function selectArticle(id, opts) {
    const options = Object.assign({ markRead: false, openMobileDetail: false }, opts || {});
    if (!articleById.has(id)) return;
    selectedId = id;

    if (options.markRead) {
      const a = articleById.get(id);
      if (!a.isRead) {
        updateLocalArticleState([id], { isRead: true });
        persistArticlePatch([id], { isRead: true });
      }
    }

    if (options.openMobileDetail) {
      document.body.classList.add('mobile-reading');
    }
    renderSidebar();
    renderList(false);
    renderDetail();
    if (!options.openMobileDetail) scrollSelectedRowIntoView();
  }

  function goNext() {
    const list = getVisibleArticles();
    if (!list.length) return;
    const idx = list.findIndex((a) => a.id === selectedId);
    const nextIdx = idx === -1 ? 0 : Math.min(idx + 1, list.length - 1);
    const target = list[nextIdx];
    selectArticle(target.id, { markRead: true });
  }

  function goPrev() {
    const list = getVisibleArticles();
    if (!list.length) return;
    const idx = list.findIndex((a) => a.id === selectedId);
    const prevIdx = idx === -1 ? 0 : Math.max(idx - 1, 0);
    const target = list[prevIdx];
    selectArticle(target.id, { markRead: false });
  }

  function toggleSelectedRead() {
    if (!selectedId) return;
    const a = articleById.get(selectedId);
    if (!a) return;
    const next = !a.isRead;
    updateLocalArticleState([selectedId], { isRead: next });
    persistArticlePatch([selectedId], { isRead: next });
    renderSidebar();
    renderList(false);
    renderDetail();
  }

  function toggleSelectedStar() {
    if (!selectedId) return;
    const a = articleById.get(selectedId);
    if (!a) return;
    const next = !a.isStarred;
    updateLocalArticleState([selectedId], { isStarred: next });
    persistArticlePatch([selectedId], { isStarred: next });
    renderSidebar();
    renderList(false);
    renderDetail();
  }

  function openSelectedOriginal() {
    if (!selectedId) return;
    const a = articleById.get(selectedId);
    const url = a && safeHttpLink(a.link);
    if (url) {
      window.open(url, '_blank', 'noopener,noreferrer');
    } else {
      toast('This article has no valid external link.');
    }
  }

  async function markVisibleAllRead() {
    const unreadIds = getVisibleArticles().filter((a) => !a.isRead).map((a) => a.id);
    if (!unreadIds.length) {
      toast('All visible articles are already read.');
      return;
    }
    updateLocalArticleState(unreadIds, { isRead: true });
    persistArticlePatch(unreadIds, { isRead: true });
    toast(`Marked ${unreadIds.length} item${unreadIds.length === 1 ? '' : 's'} as read.`);
    renderSidebar();
    renderList(false);
    renderDetail();
  }

  async function refreshAll() {
    if (isRefreshing) return;
    isRefreshing = true;
    el.btnRefresh.disabled = true;
    el.refreshIcon.classList.add('spinning');
    el.refreshLabel.textContent = 'Refreshing…';

    try {
      const res = await sendMessage({ type: 'REFRESH_ALL' });
      if (!res || res.ok === false) {
        toast('Refresh failed: ' + ((res && res.error) || 'Unknown error'), 'error');
        await loadState({ reconcile: true });
        return;
      }

      const oldVis = getVisibleArticles();
      const oldIndex = selectedId ? oldVis.findIndex((a) => a.id === selectedId) : -1;
      applyStatePayload(res);
      reconcileVisibleIds();
      ensureValidSelection(oldIndex < 0 ? 0 : oldIndex);
      renderAll(false);

      const r = res.results || { total: 0, succeeded: 0, failed: 0, errors: [] };
      if (r.failed > 0) {
        const names = (r.errors || []).map((e) => e.title).join(', ');
        toast(`Refreshed ${r.succeeded}/${r.total} feeds (${r.failed} failed: ${names})`, 'error', 6000);
      } else if (r.total === 0) {
        toast('No subscriptions to refresh yet.');
      } else {
        toast(`Refreshed ${r.succeeded} feed${r.succeeded === 1 ? '' : 's'}.`, 'success');
      }

      // Refresh detected feed info too (non-blocking).
      sendMessage({ type: 'GET_DETECTED_FEEDS' })
        .then((det) => {
          if (det && det.ok !== false) {
            detectedInfo = det;
            updateDetectedButton();
          }
        })
        .catch(() => {});
    } catch (err) {
      toast('Refresh failed: ' + err.message, 'error');
    } finally {
      isRefreshing = false;
      el.btnRefresh.disabled = false;
      el.refreshIcon.classList.remove('spinning');
      el.refreshLabel.textContent = 'Refresh';
    }
  }

  function exportOpml() {
    sendMessage({ type: 'EXPORT_OPML' })
      .then((res) => {
        if (!res || res.ok === false || typeof res.opml !== 'string') {
          toast('OPML export failed: ' + ((res && res.error) || 'Unknown error'), 'error');
          return;
        }
        const blob = new Blob([res.opml], { type: 'text/xml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const dateStr = new Date().toISOString().slice(0, 10);
        const a = document.createElement('a');
        a.href = url;
        a.download = `reader-mini-subscriptions-${dateStr}.opml`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        toast(`Exported ${res.count} subscription${res.count === 1 ? '' : 's'} to OPML.`, 'success');
      })
      .catch((err) => toast('OPML export failed: ' + err.message, 'error'));
  }

  async function handleOpmlFileSelected() {
    const file = el.opmlFileInput.files && el.opmlFileInput.files[0];
    if (!file) return;
    try {
      if (file.size > 10 * 1024 * 1024) {
        toast('OPML file is too large (max 10 MB).', 'error');
        return;
      }
      const text = await file.text();
      toast('Importing OPML…');
      const res = await sendMessage({ type: 'IMPORT_OPML', opml: text });
      if (!res || res.ok === false) {
        toast('OPML import failed: ' + ((res && res.error) || 'Unknown error'), 'error');
        return;
      }
      toast(
        `Imported ${res.added} new feed${res.added === 1 ? '' : 's'}` +
          (res.skipped ? ` (${res.skipped} already subscribed)` : '') +
          '. Fetching articles in background…',
        'success',
        5000
      );
      await loadState({ reconcile: true });
    } catch (err) {
      toast('OPML import failed: ' + err.message, 'error');
    } finally {
      el.opmlFileInput.value = '';
    }
  }

  async function handleAddFeedSubmit(e) {
    e.preventDefault();
    const url = el.addFeedInput.value.trim();
    if (!url) return;
    el.btnAddFeed.disabled = true;
    el.addFeedInput.disabled = true;
    try {
      const ok = await subscribeToFeedUrl(url, '');
      if (ok) el.addFeedInput.value = '';
    } finally {
      el.btnAddFeed.disabled = false;
      el.addFeedInput.disabled = false;
      el.addFeedInput.focus();
    }
  }

  // -------------------------------------------------------------------------
  // Mobile navigation helpers
  // -------------------------------------------------------------------------

  function openMobileSidebar() {
    document.body.classList.add('mobile-sidebar-open');
    el.sidebarBackdrop.classList.remove('hidden');
  }

  function closeMobileSidebar() {
    document.body.classList.remove('mobile-sidebar-open');
    el.sidebarBackdrop.classList.add('hidden');
  }

  // -------------------------------------------------------------------------
  // Event wiring
  // -------------------------------------------------------------------------

  for (const btn of el.viewButtons) {
    btn.addEventListener('click', () => {
      const view = btn.getAttribute('data-view');
      setFilter({ type: view });
    });
  }

  el.btnSubscribeDetected.addEventListener('click', (e) => {
    e.stopPropagation();
    const feeds = Array.isArray(detectedInfo.feeds) ? detectedInfo.feeds : [];
    if (feeds.length === 1) {
      subscribeToFeedUrl(feeds[0].url, feeds[0].title);
    } else {
      toggleDetectedPopover();
    }
  });

  document.addEventListener('click', (e) => {
    if (!el.detectedPopover.classList.contains('hidden')) {
      if (!el.detectedPopover.contains(e.target) && e.target !== el.btnSubscribeDetected) {
        el.detectedPopover.classList.add('hidden');
      }
    }
  });

  el.btnRefresh.addEventListener('click', () => refreshAll());
  el.btnImportOpml.addEventListener('click', () => el.opmlFileInput.click());
  el.opmlFileInput.addEventListener('change', () => handleOpmlFileSelected());
  el.btnExportOpml.addEventListener('click', () => exportOpml());
  el.addFeedForm.addEventListener('submit', (e) => handleAddFeedSubmit(e));
  el.btnMarkAllRead.addEventListener('click', () => markVisibleAllRead());

  let readerSearchTimer = null;
  function applyReaderSearch() {
    searchQuery = el.searchInput.value || '';
    el.searchClear.classList.toggle('hidden', !searchQuery);
    visibleIds = computeMatchingIds();
    ensureValidSelection(0);
    renderList(true);
    renderDetail();
  }

  el.searchInput.addEventListener('input', () => {
    el.searchClear.classList.toggle('hidden', !el.searchInput.value);
    if (readerSearchTimer) clearTimeout(readerSearchTimer);
    readerSearchTimer = setTimeout(applyReaderSearch, 110);
  });

  el.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (readerSearchTimer) {
        clearTimeout(readerSearchTimer);
        readerSearchTimer = null;
      }
      applyReaderSearch();
      const firstRow = el.articleList.querySelector('.article-row');
      if (firstRow) firstRow.focus();
    }
  });

  el.searchClear.addEventListener('click', () => {
    el.searchInput.value = '';
    if (readerSearchTimer) clearTimeout(readerSearchTimer);
    applyReaderSearch();
    el.searchInput.focus();
  });

  el.feedErrorNote.addEventListener('click', () => {
    const errorFeeds = state.feeds.filter((f) => f.error);
    if (errorFeeds.length) {
      toast('Feed error — ' + errorFeeds[0].title + ': ' + errorFeeds[0].error, 'error', 6500);
    }
  });

  el.btnDetailStar.addEventListener('click', () => toggleSelectedStar());
  el.btnDetailRead.addEventListener('click', () => toggleSelectedRead());

  el.btnMobileFeeds.addEventListener('click', () => openMobileSidebar());
  el.btnCloseSidebar.addEventListener('click', () => closeMobileSidebar());
  el.sidebarBackdrop.addEventListener('click', () => closeMobileSidebar());
  el.btnMobileBack.addEventListener('click', () => {
    document.body.classList.remove('mobile-reading');
  });

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;

    const t = e.target;
    const tag = t && t.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) {
      if (e.key === 'Escape') {
        if (t === el.searchInput && t.value) {
          t.value = '';
          if (readerSearchTimer) clearTimeout(readerSearchTimer);
          applyReaderSearch();
        } else {
          t.blur();
        }
      }
      return;
    }

    if (e.key === '/' && el.searchInput) {
      e.preventDefault();
      el.searchInput.focus();
      el.searchInput.select();
      return;
    }

    switch (e.key) {
      case 'j':
        e.preventDefault();
        goNext();
        break;
      case 'k':
        e.preventDefault();
        goPrev();
        break;
      case 'm':
        e.preventDefault();
        toggleSelectedRead();
        break;
      case 's':
        e.preventDefault();
        toggleSelectedStar();
        break;
      case 'v':
        e.preventDefault();
        openSelectedOriginal();
        break;
      case 'r':
        e.preventDefault();
        refreshAll();
        break;
      case 'Escape':
        el.detectedPopover.classList.add('hidden');
        if (document.body.classList.contains('mobile-sidebar-open')) {
          closeMobileSidebar();
        } else if (document.body.classList.contains('mobile-reading')) {
          document.body.classList.remove('mobile-reading');
        }
        break;
      default:
        break;
    }
  });

  // Live background updates (alarms, OPML imports, updates from other tabs).
  let externalReloadTimer = null;
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'STATE_UPDATED') return false;
    const reason = msg.reason || '';
    if (externalReloadTimer) clearTimeout(externalReloadTimer);
    externalReloadTimer = setTimeout(() => {
      externalReloadTimer = null;
      if (reason === 'state') {
        // 'state' patches from other views/tabs: keep list membership stable.
        loadState({ reconcile: false });
      } else {
        loadState({ reconcile: true });
      }
    }, 180);
    return false;
  });

  // Initial load: scan current/other tabs once for feed links.
  loadState({ recomputeVisible: true, rescanDetected: true }).catch(() => {});
})();
