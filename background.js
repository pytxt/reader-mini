'use strict';

// Reader Mini background service worker (MV3).
// Note: DOMParser is NOT available in service workers. All XML parsing below uses
// a self-contained, non-HTML-executing tag tokenizer. HTML is only sanitized and
// rendered inside reader.js.

const ALARM_NAME = 'refreshFeeds';
const REFRESH_PERIOD_MINUTES = 30;
const FETCH_TIMEOUT_MS = 15000;
const MAX_ARTICLES_PER_FEED = 300;
const MAX_ITEMS_PER_FETCH = 500;
const FETCH_CONCURRENCY = 5;
const MAX_SUMMARY_CHARS = 120000;

const UNREAD_BADGE_COLOR = '#d84b2a';
const FEED_BADGE_COLOR = '#188038';

const FEED_MIME_TYPES = new Set([
  'application/rss+xml',
  'application/atom+xml',
  'application/xml',
  'text/xml'
]);

const XML_VOID_TAGS = new Set([
  'br', 'hr', 'img', 'meta', 'input', 'base', 'area', 'col',
  'source', 'wbr', 'param', 'embed', 'track'
]);

const SAMPLE_FEEDS = [
  {
    title: 'Hacker News',
    url: 'https://news.ycombinator.com/rss',
    siteUrl: 'https://news.ycombinator.com/'
  },
  {
    title: 'Ars Technica',
    url: 'https://feeds.arstechnica.com/arstechnica/index',
    siteUrl: 'https://arstechnica.com/'
  }
];

// ---------------------------------------------------------------------------
// String, URL, and hashing helpers
// ---------------------------------------------------------------------------

function hashString(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + (i & 31)), 0x85ebca6b);
  }
  return (h1 >>> 0).toString(36) + '-' + (h2 >>> 0).toString(36);
}

function makeFeedId(url) {
  return 'f_' + hashString('feed:' + url);
}

function makeArticleId(feedId, guid) {
  return 'a_' + hashString(feedId + '|' + guid);
}

function decodeEntities(str) {
  if (!str || str.indexOf('&') === -1) return str;
  return String(str)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => codePointToChar(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => codePointToChar(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function codePointToChar(n) {
  try {
    if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff) return '';
    return String.fromCodePoint(n);
  } catch (_) {
    return '';
  }
}

function escapeXml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Used on values that already come from XML text/attributes (tags already separated by
// the tokenizer). Only collapse whitespace so literal "<C>" or "a < b" stay intact.
function cleanPlainText(str) {
  return String(str || '').replace(/\s+/g, ' ').trim();
}

function toHttpUrl(raw, base) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = base ? new URL(trimmed, base) : new URL(trimmed);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch (_) {
    // Try adding https:// for bare domains entered manually.
    if (!base && !/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
      try {
        const u = new URL('https://' + trimmed);
        if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
      } catch (__) {
        return null;
      }
    }
  }
  return null;
}

function normalizeComparableUrl(url) {
  const u = toHttpUrl(url);
  if (!u) return '';
  return u.replace(/\/+$/, '');
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch (_) {
    return '';
  }
}

function parseDateToTs(raw) {
  if (!raw) return null;
  const ts = Date.parse(String(raw).trim());
  return Number.isFinite(ts) ? ts : null;
}

function formatError(err) {
  if (!err) return 'Unknown error';
  if (err.name === 'AbortError') return 'Request timed out';
  return String(err.message || err).slice(0, 200);
}

// ---------------------------------------------------------------------------
// Minimal safe XML tokenizer + tree (no DOMParser, no innerHTML)
// ---------------------------------------------------------------------------

function createXmlNode(tag, attrs) {
  const idx = tag.lastIndexOf(':');
  return {
    tag,
    local: idx === -1 ? tag : tag.slice(idx + 1),
    attrs: attrs || {},
    parts: [],
    children: []
  };
}

function appendXmlPart(node, part) {
  if (!part) return;
  const parts = node.parts;
  if (typeof part === 'string' && parts.length && typeof parts[parts.length - 1] === 'string') {
    parts[parts.length - 1] += part;
  } else {
    parts.push(part);
  }
}

function parseTagAttrs(rawTag, tagTokenLength) {
  const attrs = {};
  const slice = rawTag.slice(tagTokenLength || 1);
  const re = /([^\s=<>'"/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/g;
  let m;
  while ((m = re.exec(slice)) !== null) {
    const name = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] || '';
    attrs[name] = decodeEntities(val);
  }
  return attrs;
}

function parseXml(xmlInput) {
  const xml = String(xmlInput || '').slice(0, 12 * 1024 * 1024);
  const root = createXmlNode('#root', {});
  const stack = [root];
  const len = xml.length;
  let i = 0;

  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      appendXmlPart(stack[stack.length - 1], decodeEntities(xml.slice(i)));
      break;
    }
    if (lt > i) {
      appendXmlPart(stack[stack.length - 1], decodeEntities(xml.slice(i, lt)));
    }

    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const closeAt = end === -1 ? len : end;
      appendXmlPart(stack[stack.length - 1], xml.slice(lt + 9, closeAt));
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      let j = lt + 2;
      let depth = 0;
      let quote = null;
      for (; j < len; j++) {
        const ch = xml[j];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '[') {
          depth++;
        } else if (ch === ']') {
          if (depth > 0) depth--;
        } else if (ch === '>' && depth === 0) {
          break;
        }
      }
      i = Math.min(len, j + 1);
      continue;
    }

    // Find closing '>' while ignoring '>' inside quoted attribute values.
    let j = lt + 1;
    let quote = null;
    for (; j < len; j++) {
      const ch = xml[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
    }
    const rawTag = xml.slice(lt, Math.min(j + 1, len));
    const nameMatch = rawTag.match(/^<\s*\/?\s*([^\s/>]+)/);
    if (!nameMatch) {
      appendXmlPart(stack[stack.length - 1], '<');
      i = lt + 1;
      continue;
    }

    i = Math.min(j + 1, len);
    const fullName = nameMatch[1].toLowerCase();
    const isClosing = /^<\s*\//.test(rawTag);
    const local = fullName.includes(':') ? fullName.slice(fullName.lastIndexOf(':') + 1) : fullName;

    if (isClosing) {
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tag === fullName) {
          stack.length = s;
          break;
        }
      }
      continue;
    }

    const node = createXmlNode(fullName, parseTagAttrs(rawTag, nameMatch[0].length));
    const parent = stack[stack.length - 1];
    parent.parts.push(node);
    parent.children.push(node);

    // Atom <link href="..."/> (or sloppy <link href="...">) is self-contained, whereas
    // RSS <link>https://...</link> contains text and must be pushed onto the stack.
    const selfClosing =
      /\/>$/.test(rawTag) || XML_VOID_TAGS.has(local) || (local === 'link' && /\shref\s*=/i.test(rawTag));
    if (!selfClosing && stack.length < 100) {
      stack.push(node);
    }
  }

  return root;
}

function getText(node) {
  if (!node) return '';
  let out = '';
  for (const part of node.parts) {
    out += typeof part === 'string' ? part : getText(part);
  }
  return out;
}

function serializeXmlNode(node) {
  const attrs = Object.entries(node.attrs)
    .map(([k, v]) => ` ${k}="${escapeXml(v)}"`)
    .join('');
  if (!node.parts.length) return `<${node.tag}${attrs}/>`;
  return `<${node.tag}${attrs}>${serializeXmlParts(node.parts)}</${node.tag}>`;
}

function serializeXmlParts(parts) {
  let out = '';
  for (const p of parts) {
    out += typeof p === 'string' ? escapeXml(p) : serializeXmlNode(p);
  }
  return out;
}

function getInnerMarkup(node) {
  if (!node) return '';
  if (!node.children.length) {
    return node.parts.filter((p) => typeof p === 'string').join('');
  }
  return serializeXmlParts(node.parts);
}

function findFirst(node, predicate) {
  for (const child of node.children) {
    if (predicate(child)) return child;
    const found = findFirst(child, predicate);
    if (found) return found;
  }
  return null;
}

function findAll(node, predicate, out) {
  const result = out || [];
  for (const child of node.children) {
    if (predicate(child)) result.push(child);
    findAll(child, predicate, result);
  }
  return result;
}

function directChild(node, tag) {
  if (!node) return null;
  return node.children.find((c) => c.tag === tag) || null;
}

function firstChildText(node, tags) {
  if (!node) return '';
  for (const tag of tags) {
    const child = node.children.find((c) => c.tag === tag);
    if (child) {
      const text = getText(child).trim();
      if (text) return text;
    }
  }
  return '';
}

// ---------------------------------------------------------------------------
// RSS / Atom / OPML extraction
// ---------------------------------------------------------------------------

function extractAtomLink(entryNode, baseUrl) {
  const links = entryNode.children.filter((c) => c.local === 'link');
  const scoreLink = (l) => {
    const rel = (l.attrs.rel || 'alternate').toLowerCase();
    if (rel === 'alternate') return 0;
    if (!rel || rel === '') return 1;
    return 2;
  };
  const withHref = links.filter((l) => l.attrs.href && !String(l.attrs.type || '').includes('rss'));
  withHref.sort((a, b) => scoreLink(a) - scoreLink(b));

  for (const l of withHref) {
    const base = l.attrs['xml:base']
      ? toHttpUrl(l.attrs['xml:base'], baseUrl) || baseUrl
      : baseUrl;
    const resolved = toHttpUrl(l.attrs.href, base);
    if (resolved) return resolved;
  }
  for (const l of links) {
    if (l.attrs.href) {
      const resolved = toHttpUrl(l.attrs.href, baseUrl);
      if (resolved) return resolved;
    }
  }
  return '';
}

function extractRssLink(itemNode, feedUrl) {
  const links = itemNode.children.filter((c) => c.local === 'link');
  for (const l of links) {
    const txt = getText(l).trim();
    if (txt) {
      const u = toHttpUrl(txt, feedUrl);
      if (u) return u;
    }
  }
  for (const l of links) {
    if (l.attrs.href) {
      const u = toHttpUrl(l.attrs.href, feedUrl);
      if (u) return u;
    }
  }
  const guidNode = directChild(itemNode, 'guid');
  if (guidNode && guidNode.attrs.ispermalink !== 'false') {
    const guidUrl = toHttpUrl(getText(guidNode).trim(), feedUrl);
    if (guidUrl) return guidUrl;
  }
  return '';
}

function extractArticleImage(node, baseUrl) {
  if (!node) return '';
  const imageNodes = findAll(
    node,
    (n) =>
      n.local === 'enclosure' ||
      n.local === 'thumbnail' ||
      n.local === 'image' ||
      (n.local === 'content' && !!(n.attrs && n.attrs.url))
  );

  for (const imgNode of imageNodes) {
    const attrs = imgNode.attrs || {};
    const rawUrl = attrs.url || attrs.href || (imgNode.local === 'image' ? getText(imgNode).trim() : '');
    if (!rawUrl) continue;

    const type = String(attrs.type || '').toLowerCase();
    const medium = String(attrs.medium || '').toLowerCase();
    if (type && !type.startsWith('image/')) continue;
    if (medium && medium !== 'image') continue;
    if (!type && !medium && !/\.(?:png|jpe?g|gif|webp|avif|bmp)(?:[?#]|$)/i.test(rawUrl)) continue;

    const resolved = toHttpUrl(rawUrl, baseUrl);
    if (resolved) return resolved;
  }
  return '';
}

function mapRssItem(node, feedUrl) {
  const title = cleanPlainText(firstChildText(node, ['title'])) || '(untitled)';
  const link = extractRssLink(node, feedUrl);
  const guid = firstChildText(node, ['guid', 'id']) || link || title;

  let summaryHtml = '';
  const contentEncoded = directChild(node, 'content:encoded');
  const description = directChild(node, 'description') || node.children.find((c) => c.local === 'description');
  const contentTag = directChild(node, 'content');
  const summaryTag = directChild(node, 'summary');
  if (contentEncoded) summaryHtml = getInnerMarkup(contentEncoded);
  else if (description) summaryHtml = getInnerMarkup(description);
  else if (contentTag) summaryHtml = getInnerMarkup(contentTag);
  else if (summaryTag) summaryHtml = getInnerMarkup(summaryTag);

  const dateRaw = firstChildText(node, ['pubdate', 'dc:date', 'published', 'date', 'updated']);
  const ts = parseDateToTs(dateRaw);

  return {
    guid: String(guid).slice(0, 1000),
    title: title.slice(0, 500),
    link,
    author: cleanPlainText(firstChildText(node, ['author', 'dc:creator'])).slice(0, 200),
    summaryHtml: String(summaryHtml || '').slice(0, MAX_SUMMARY_CHARS),
    imageUrl: extractArticleImage(node, feedUrl),
    publishedAt: ts || Date.now()
  };
}

function mapAtomItem(node, feedUrl) {
  const title = cleanPlainText(firstChildText(node, ['title'])) || '(untitled)';
  const link = extractAtomLink(node, feedUrl);
  const guid = firstChildText(node, ['id']) || link || title;

  let summaryHtml = '';
  const contentNode = directChild(node, 'content');
  const summaryNode = directChild(node, 'summary');
  if (contentNode) summaryHtml = getInnerMarkup(contentNode);
  if (!summaryHtml.trim() && summaryNode) summaryHtml = getInnerMarkup(summaryNode);

  let author = '';
  const authorNode = directChild(node, 'author') || directChild(node, 'dc:creator');
  if (authorNode) {
    const nameNode = directChild(authorNode, 'name');
    author = cleanPlainText(nameNode ? getText(nameNode) : getText(authorNode));
  }

  const dateRaw = firstChildText(node, ['published', 'updated', 'issued', 'dc:date']);
  const ts = parseDateToTs(dateRaw);

  return {
    guid: String(guid).slice(0, 1000),
    title: title.slice(0, 500),
    link,
    author: author.slice(0, 200),
    summaryHtml: String(summaryHtml || '').slice(0, MAX_SUMMARY_CHARS),
    imageUrl: extractArticleImage(node, feedUrl),
    publishedAt: ts || Date.now()
  };
}

function parseFeedXml(xmlText, feedUrl) {
  if (!xmlText || typeof xmlText !== 'string' || !xmlText.trim()) {
    throw new Error('Empty response from feed URL');
  }
  const root = parseXml(xmlText);

  const channel = findFirst(root, (n) => n.tag === 'channel');
  if (channel) {
    const feedTitle = cleanPlainText(firstChildText(channel, ['title'])) || feedUrl;
    let siteUrl = '';
    const channelLink = channel.children.find(
      (c) => c.local === 'link' && (getText(c).trim() || c.attrs.href)
    );
    if (channelLink) siteUrl = toHttpUrl(getText(channelLink).trim() || channelLink.attrs.href, feedUrl) || '';

    let itemNodes = channel.children.filter((c) => c.tag === 'item');
    if (!itemNodes.length) itemNodes = findAll(root, (n) => n.tag === 'item');

    const items = itemNodes.slice(0, MAX_ITEMS_PER_FETCH).map((n) => mapRssItem(n, feedUrl));
    return { format: 'rss', title: feedTitle, siteUrl, items };
  }

  const feed = findFirst(root, (n) => n.tag === 'feed');
  if (feed) {
    const feedTitle = cleanPlainText(firstChildText(feed, ['title'])) || feedUrl;
    const siteUrl = extractAtomLink(feed, feedUrl);
    const entryNodes = feed.children.filter((c) => c.tag === 'entry');
    const items = entryNodes.slice(0, MAX_ITEMS_PER_FETCH).map((n) => mapAtomItem(n, feedUrl));
    return { format: 'atom', title: feedTitle, siteUrl, items };
  }

  throw new Error('Not a valid RSS or Atom feed');
}

function discoverFeedLinksInHtml(htmlText, pageUrl) {
  const candidates = [];
  const seen = new Set();
  const add = (url, title) => {
    const u = toHttpUrl(url, pageUrl);
    if (u && !seen.has(u)) {
      seen.add(u);
      candidates.push({ url: u, title: title || '' });
    }
  };

  // YouTube pages expose channel RSS via link tag or channelId metadata.
  const linkTagRe = /<link\b[^>]*>/gi;
  let m;
  while ((m = linkTagRe.exec(htmlText)) !== null) {
    const attrs = parseTagAttrs(m[0], 5);
    const rels = String(attrs.rel || '').toLowerCase().split(/\s+/);
    const type = String(attrs.type || '').split(';')[0].trim().toLowerCase();
    if ((rels.includes('alternate') || rels.includes('feed')) && FEED_MIME_TYPES.has(type)) {
      add(attrs.href, attrs.title || '');
    }
  }

  const ytFeedMatch = htmlText.match(/https?:\/\/(?:www\.)?youtube\.com\/feeds\/videos\.xml\?channel_id=UC[A-Za-z0-9_-]{22}/);
  const ytIdMatch =
    htmlText.match(/"externalId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/) ||
    htmlText.match(/"channelId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/) ||
    htmlText.match(/[?&]channel_id=(UC[A-Za-z0-9_-]{22})/);
  if (ytFeedMatch) {
    add(ytFeedMatch[0], 'YouTube channel feed');
  } else if (ytIdMatch) {
    add('https://www.youtube.com/feeds/videos.xml?channel_id=' + ytIdMatch[1], 'YouTube channel feed');
  }

  return candidates;
}

function parseOpml(opmlText) {
  const root = parseXml(opmlText);
  const outlines = findAll(root, (n) => n.local === 'outline');
  const found = new Map();

  for (const node of outlines) {
    const url = toHttpUrl(node.attrs.xmlurl || '');
    if (!url) continue;
    const norm = normalizeComparableUrl(url);
    if (found.has(norm)) continue;
    const title = cleanPlainText(node.attrs.title || node.attrs.text || url).slice(0, 300) || url;
    const siteUrl = toHttpUrl(node.attrs.htmlurl || '') || '';
    found.set(norm, { url, title, siteUrl });
  }

  return Array.from(found.values());
}

function buildOpml(subscriptions) {
  const sorted = subscriptions.slice().sort((a, b) =>
    String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base' })
  );
  const now = new Date().toUTCString();
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    '    <title>Reader Mini Subscriptions</title>',
    `    <dateCreated>${escapeXml(now)}</dateCreated>`,
    '  </head>',
    '  <body>'
  ];
  for (const sub of sorted) {
    const title = sub.title || sub.url;
    lines.push(
      `    <outline type="rss" text="${escapeXml(title)}" title="${escapeXml(title)}" xmlUrl="${escapeXml(sub.url)}" htmlUrl="${escapeXml(sub.siteUrl || '')}"/>`
    );
  }
  lines.push('  </body>', '</opml>', '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Storage helpers and serialized read-modify-write queue
// ---------------------------------------------------------------------------

let storageQueue = Promise.resolve();

function enqueueStorageUpdate(fn) {
  const next = storageQueue.then(fn, fn);
  storageQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function readStoredState() {
  const stored = await chrome.storage.local.get({ subscriptions: [], articles: {} });
  const subscriptions = Array.isArray(stored.subscriptions) ? stored.subscriptions : [];
  let articles = {};
  if (Array.isArray(stored.articles)) {
    for (const a of stored.articles) {
      if (a && a.id) articles[a.id] = a;
    }
  } else if (stored.articles && typeof stored.articles === 'object') {
    articles = stored.articles;
  }
  return { subscriptions, articles };
}

function mergeItemsIntoArticles(articles, feedId, items) {
  // Secondary dedupe by link handles feeds whose GUIDs change between fetches.
  const linkIndex = new Map();
  for (const [id, a] of Object.entries(articles)) {
    if (a && a.feedId === feedId && a.link) {
      const k = a.link;
      if (!linkIndex.has(k)) linkIndex.set(k, id);
    }
  }

  const batchSeen = new Set();
  for (const item of items) {
    const guid = item.guid || item.link || item.title;
    let id = makeArticleId(feedId, guid);
    if (item.link && linkIndex.has(item.link)) {
      id = linkIndex.get(item.link);
    }
    if (batchSeen.has(id)) continue;
    batchSeen.add(id);

    const existing = articles[id];
    const record = {
      id,
      feedId,
      title: item.title || '(untitled)',
      link: item.link || '',
      author: item.author || '',
      publishedAt:
        existing && typeof existing.publishedAt === 'number' && item.publishedAt
          ? existing.publishedAt
          : item.publishedAt || Date.now(),
      summaryHtml: item.summaryHtml || '',
      imageUrl: item.imageUrl || (existing && existing.imageUrl) || '',
      isRead: existing ? !!existing.isRead : false,
      isStarred: existing ? !!existing.isStarred : false
    };
    articles[id] = record;
    if (record.link && !linkIndex.has(record.link)) linkIndex.set(record.link, id);
  }
}

function pruneArticles(articles, validFeedIds) {
  const byFeed = new Map();
  const toDelete = new Set();

  for (const [id, a] of Object.entries(articles)) {
    if (!a || !validFeedIds.has(a.feedId)) {
      toDelete.add(id);
      continue;
    }
    if (!byFeed.has(a.feedId)) byFeed.set(a.feedId, []);
    byFeed.get(a.feedId).push(a);
  }

  for (const list of byFeed.values()) {
    list.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
    let kept = 0;
    for (const a of list) {
      if (a.isStarred) continue; // Never prune starred items.
      kept++;
      if (kept > MAX_ARTICLES_PER_FEED) toDelete.add(a.id);
    }
  }

  for (const id of toDelete) delete articles[id];
}

function computeUnreadCount(subscriptions, articles) {
  const valid = new Set(subscriptions.map((s) => s.id));
  let unread = 0;
  for (const a of Object.values(articles)) {
    if (a && valid.has(a.feedId) && !a.isRead) unread++;
  }
  return unread;
}

async function buildState() {
  const { subscriptions, articles } = await readStoredState();
  const unreadByFeed = new Map();
  let unreadCount = 0;

  for (const a of Object.values(articles)) {
    if (!a || a.isRead) continue;
    unreadByFeed.set(a.feedId, (unreadByFeed.get(a.feedId) || 0) + 1);
  }

  const feeds = subscriptions
    .map((s) => ({
      id: s.id,
      title: s.title || s.url,
      url: s.url,
      siteUrl: s.siteUrl || '',
      lastFetched: s.lastFetched || 0,
      error: s.error || null,
      unreadCount: unreadByFeed.get(s.id) || 0
    }))
    .sort((a, b) => String(a.title).localeCompare(String(b.title), undefined, { sensitivity: 'base' }));

  for (const s of subscriptions) {
    unreadCount += unreadByFeed.get(s.id) || 0;
  }

  const articleList = Object.values(articles).sort(
    (a, b) => (b.publishedAt || 0) - (a.publishedAt || 0) || String(a.id).localeCompare(String(b.id))
  );

  return { feeds, articles: articleList, unreadCount };
}

function notifyReaders(message) {
  try {
    const p = chrome.runtime.sendMessage(message);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (_) {
    // No open reader tabs to receive the message.
  }
}

// ---------------------------------------------------------------------------
// Network fetching with timeout and per-feed error isolation
// ---------------------------------------------------------------------------

async function fetchWithTimeout(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-store',
      headers: {
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.8, */*;q=0.5'
      }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}${res.statusText ? ' ' + res.statusText : ''}`);
    }
    const text = await res.text();
    return { text, finalUrl: res.url || url };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFeedData(inputUrl) {
  const startUrl = toHttpUrl(inputUrl);
  if (!startUrl) throw new Error('Invalid feed URL (must be http or https)');

  const first = await fetchWithTimeout(startUrl);
  try {
    const parsed = parseFeedXml(first.text, first.finalUrl);
    return { parsed, feedUrl: toHttpUrl(startUrl) || first.finalUrl };
  } catch (parseErr) {
    const looksLikeHtml =
      /<\s*!doctype\s+html/i.test(first.text) || /<\s*html[\s>]/i.test(first.text);
    if (!looksLikeHtml) throw parseErr;

    const candidates = discoverFeedLinksInHtml(first.text, first.finalUrl);
    if (!candidates.length) throw new Error('No RSS/Atom feed link found on that page');

    const limit = Math.min(candidates.length, 4);
    for (let i = 0; i < limit; i++) {
      const candidateUrl = candidates[i].url;
      if (candidateUrl === startUrl) continue;
      try {
        const fetched = await fetchWithTimeout(candidateUrl);
        const parsed = parseFeedXml(fetched.text, fetched.finalUrl);
        return { parsed, feedUrl: candidateUrl };
      } catch (_) {
        // Try next discovered candidate.
      }
    }
    throw new Error('Discovered feed links could not be parsed as RSS/Atom');
  }
}

let activeRefreshPromise = null;

function refreshAllFeeds() {
  if (activeRefreshPromise) return activeRefreshPromise;
  activeRefreshPromise = doRefreshAllFeeds().finally(() => {
    activeRefreshPromise = null;
  });
  return activeRefreshPromise;
}

async function doRefreshAllFeeds() {
  await initPromise;
  const { subscriptions } = await readStoredState();
  const snapshot = subscriptions.slice();

  if (!snapshot.length) {
    await syncBadges();
    return { total: 0, succeeded: 0, failed: 0, errors: [] };
  }

  const results = new Array(snapshot.length);
  let cursor = 0;

  async function worker() {
    while (cursor < snapshot.length) {
      const idx = cursor++;
      const sub = snapshot[idx];
      try {
        const data = await fetchFeedData(sub.url);
        results[idx] = { sub, ok: true, data };
      } catch (err) {
        results[idx] = { sub, ok: false, error: formatError(err) };
      }
    }
  }

  const workerCount = Math.min(FETCH_CONCURRENCY, snapshot.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  await enqueueStorageUpdate(async () => {
    const fresh = await readStoredState();
    const currentSubs = fresh.subscriptions;
    const articles = fresh.articles;
    const subIndexById = new Map(currentSubs.map((s, i) => [s.id, i]));

    for (const res of results) {
      if (!res || !subIndexById.has(res.sub.id)) continue; // Removed while fetching.
      const idx = subIndexById.get(res.sub.id);
      if (res.ok) {
        const sub = currentSubs[idx];
        sub.title = res.data.parsed.title || sub.title || sub.url;
        sub.siteUrl = res.data.parsed.siteUrl || sub.siteUrl || '';
        sub.lastFetched = Date.now();
        sub.error = null;
        mergeItemsIntoArticles(articles, sub.id, res.data.parsed.items);
      } else {
        currentSubs[idx].error = res.error;
        currentSubs[idx].lastAttempt = Date.now();
      }
    }

    pruneArticles(articles, new Set(currentSubs.map((s) => s.id)));
    await chrome.storage.local.set({ subscriptions: currentSubs, articles });
  });

  await syncBadges();
  notifyReaders({ type: 'STATE_UPDATED', reason: 'refresh' });

  let succeeded = 0;
  const errors = [];
  for (const res of results) {
    if (!res) continue;
    if (res.ok) succeeded++;
    else errors.push({ feedId: res.sub.id, title: res.sub.title || res.sub.url, error: res.error });
  }

  return { total: results.filter(Boolean).length, succeeded, failed: errors.length, errors };
}

async function addSingleFeed(rawUrl, fallbackTitle) {
  const url = toHttpUrl(rawUrl);
  if (!url) throw new Error('Please enter a valid http:// or https:// URL');

  const { parsed, feedUrl } = await fetchFeedData(url);
  const feedUrlNorm = normalizeComparableUrl(feedUrl);
  let result = null;

  await enqueueStorageUpdate(async () => {
    const { subscriptions, articles } = await readStoredState();
    const duplicate = subscriptions.find(
      (s) =>
        normalizeComparableUrl(s.url) === feedUrlNorm ||
        normalizeComparableUrl(s.url) === normalizeComparableUrl(url)
    );

    if (duplicate) {
      result = { added: false, alreadySubscribed: true, feedId: duplicate.id, feedTitle: duplicate.title };
      return;
    }

    const sub = {
      id: makeFeedId(feedUrl),
      url: feedUrl,
      title: cleanPlainText(fallbackTitle || parsed.title || originOf(feedUrl)).slice(0, 300) || feedUrl,
      siteUrl: parsed.siteUrl || originOf(feedUrl),
      lastFetched: Date.now(),
      error: null
    };

    subscriptions.push(sub);
    mergeItemsIntoArticles(articles, sub.id, parsed.items);
    pruneArticles(articles, new Set(subscriptions.map((s) => s.id)));
    await chrome.storage.local.set({ subscriptions, articles });
    result = { added: true, feedId: sub.id, feedTitle: sub.title };
  });

  await syncBadges();
  notifyReaders({ type: 'STATE_UPDATED', reason: 'add' });
  return result;
}

async function removeFeedByIdOrUrl(feedId, url) {
  const urlNorm = normalizeComparableUrl(url || '');
  let removed = 0;

  await enqueueStorageUpdate(async () => {
    const { subscriptions, articles } = await readStoredState();
    const toRemoveIds = new Set(
      subscriptions
        .filter(
          (s) =>
            (feedId && s.id === feedId) || (urlNorm && normalizeComparableUrl(s.url) === urlNorm)
        )
        .map((s) => s.id)
    );
    if (!toRemoveIds.size) return;

    removed = toRemoveIds.size;
    const nextSubs = subscriptions.filter((s) => !toRemoveIds.has(s.id));
    for (const [id, a] of Object.entries(articles)) {
      if (a && toRemoveIds.has(a.feedId)) delete articles[id];
    }
    await chrome.storage.local.set({ subscriptions: nextSubs, articles });
  });

  await syncBadges();
  notifyReaders({ type: 'STATE_UPDATED', reason: 'remove' });
  return removed;
}

// ---------------------------------------------------------------------------
// Badge and per-tab feed detection state
// ---------------------------------------------------------------------------

let detectedCache = {};
let lastNonReaderTabId = null;

async function loadDetectedCache() {
  try {
    if (chrome.storage.session) {
      const data = await chrome.storage.session.get({ detectedFeeds: {} });
      detectedCache = data.detectedFeeds && typeof data.detectedFeeds === 'object' ? data.detectedFeeds : {};
    }
  } catch (_) {
    detectedCache = {};
  }
}

async function saveDetectedCache() {
  try {
    if (chrome.storage.session) {
      await chrome.storage.session.set({ detectedFeeds: detectedCache });
    }
  } catch (_) {
    // In-memory cache still works if session storage is unavailable.
  }
}

async function pruneDetectedToOpenTabs(openTabs) {
  const tabs = openTabs || (await chrome.tabs.query({}));
  const tabMap = new Map(tabs.map((t) => [t.id, t]));
  let changed = false;
  for (const key of Object.keys(detectedCache)) {
    const tabId = Number(key);
    const entry = detectedCache[key];
    const tab = tabMap.get(tabId);
    if (!tab || (entry && entry.pageUrl && tab.url && tab.url !== entry.pageUrl)) {
      delete detectedCache[key];
      changed = true;
    }
  }
  if (changed) await saveDetectedCache();
  return tabs;
}

const initPromise = (async () => {
  await loadDetectedCache();
  try {
    const tabs = await chrome.tabs.query({});
    await pruneDetectedToOpenTabs(tabs);
  } catch (_) {
    // Ignore tab query errors during startup.
  }
})();

async function syncBadges() {
  await initPromise;
  let subscriptions = [];
  let articles = {};
  try {
    const stored = await readStoredState();
    subscriptions = stored.subscriptions;
    articles = stored.articles;
  } catch (_) {
    // Use zeros on storage failure.
  }

  const unread = computeUnreadCount(subscriptions, articles);
  const globalText = unread > 0 ? (unread > 999 ? '999+' : String(unread)) : '';
  const globalTitle = unread > 0 ? `Reader Mini — ${unread} unread article${unread === 1 ? '' : 's'}` : 'Reader Mini';

  await chrome.action.setBadgeBackgroundColor({ color: UNREAD_BADGE_COLOR });
  await chrome.action.setBadgeText({ text: globalText });
  await chrome.action.setTitle({ title: globalTitle });
  if (chrome.action.setBadgeTextColor) {
    try {
      await chrome.action.setBadgeTextColor({ color: '#ffffff' });
    } catch (_) {
      // Older browsers ignore unsupported color setting.
    }
  }

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (_) {
    return;
  }
  const openIds = new Set(tabs.map((t) => t.id));
  let pruned = false;
  for (const key of Object.keys(detectedCache)) {
    if (!openIds.has(Number(key))) {
      delete detectedCache[key];
      pruned = true;
    }
  }
  if (pruned) await saveDetectedCache();

  // Per-tab override shows how many feeds are available on that page; tabs that
  // previously had an override but now report 0 feeds are explicitly reset to globalText.
  for (const key of Object.keys(detectedCache)) {
    const tabId = Number(key);
    const entry = detectedCache[key];
    const count = entry && Array.isArray(entry.feeds) ? entry.feeds.length : 0;
    if (count > 0) {
      await chrome.action.setBadgeText({ tabId, text: String(Math.min(count, 99)) });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: FEED_BADGE_COLOR });
      await chrome.action.setTitle({
        tabId,
        title: `${count} feed${count === 1 ? '' : 's'} detected on this page — click to open Reader Mini (${unread} unread)`
      });
    } else {
      await chrome.action.setBadgeText({ tabId, text: globalText });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: UNREAD_BADGE_COLOR });
      await chrome.action.setTitle({ tabId, title: globalTitle });
    }
  }
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(response || null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}

async function getDetectedFeedsForReader(msg) {
  await initPromise;
  const tabs = await chrome.tabs.query({});
  await pruneDetectedToOpenTabs(tabs);
  const tabById = new Map(tabs.map((t) => [t.id, t]));
  const readerPrefix = chrome.runtime.getURL('');

  if (msg && msg.rescan) {
    const candidateIds = new Set();
    if (lastNonReaderTabId != null) candidateIds.add(lastNonReaderTabId);
    for (const t of tabs) {
      if (t.active && t.url && /^https?:/.test(t.url) && !t.url.startsWith(readerPrefix)) {
        candidateIds.add(t.id);
      }
    }
    for (const key of Object.keys(detectedCache)) candidateIds.add(Number(key));
    const limited = Array.from(candidateIds).slice(0, 8);
    await Promise.all(limited.map((id) => sendTabMessage(id, { type: 'RESCAN_FEEDS' })));
    await new Promise((r) => setTimeout(r, 250));
  }

  const sources = [];
  for (const key of Object.keys(detectedCache)) {
    const entry = detectedCache[key];
    const tab = tabById.get(Number(key));
    if (!entry || !tab || !tab.url || !/^https?:/.test(tab.url) || tab.url.startsWith(readerPrefix)) continue;
    if (!Array.isArray(entry.feeds) || !entry.feeds.length) continue;
    sources.push({
      tabId: tab.id,
      pageTitle: entry.pageTitle || tab.title || entry.pageUrl,
      pageUrl: entry.pageUrl || tab.url,
      feeds: entry.feeds,
      updatedAt: entry.updatedAt || 0,
      isActive: !!tab.active
    });
  }
  sources.sort((a, b) => b.updatedAt - a.updatedAt);

  let chosen = null;
  if (msg && msg.tabId != null) {
    chosen = sources.find((s) => s.tabId === msg.tabId) || null;
  }
  if (!chosen) {
    chosen = sources.find((s) => s.isActive) || null;
  }
  if (!chosen && lastNonReaderTabId != null) {
    chosen = sources.find((s) => s.tabId === lastNonReaderTabId) || null;
  }
  if (!chosen && sources.length) chosen = sources[0];

  return {
    ok: true,
    feeds: chosen ? chosen.feeds : [],
    pageTitle: chosen ? chosen.pageTitle : '',
    pageUrl: chosen ? chosen.pageUrl : '',
    tabId: chosen ? chosen.tabId : null,
    sources
  };
}

// ---------------------------------------------------------------------------
// Message actions
// ---------------------------------------------------------------------------

async function importOpmlFeeds(opmlText) {
  if (!opmlText || typeof opmlText !== 'string') {
    throw new Error('OPML content is empty');
  }
  const parsedEntries = parseOpml(opmlText);
  if (!parsedEntries.length) {
    throw new Error('No valid feed URLs (xmlUrl) found in OPML file');
  }

  let added = 0;
  let skipped = 0;

  await enqueueStorageUpdate(async () => {
    const { subscriptions, articles } = await readStoredState();
    const existingUrls = new Set(subscriptions.map((s) => normalizeComparableUrl(s.url)));

    for (const entry of parsedEntries) {
      const norm = normalizeComparableUrl(entry.url);
      if (!norm || existingUrls.has(norm)) {
        skipped++;
        continue;
      }
      existingUrls.add(norm);
      subscriptions.push({
        id: makeFeedId(entry.url),
        url: entry.url,
        title: entry.title || entry.url,
        siteUrl: entry.siteUrl || originOf(entry.url),
        lastFetched: 0,
        error: null
      });
      added++;
    }

    pruneArticles(articles, new Set(subscriptions.map((s) => s.id)));
    await chrome.storage.local.set({ subscriptions, articles });
  });

  await syncBadges();
  notifyReaders({ type: 'STATE_UPDATED', reason: 'opml-import' });

  // Fetch newly imported feeds asynchronously so the UI responds immediately,
  // even if some feeds are slow or offline. Individual failures never block others.
  if (added > 0) {
    refreshAllFeeds().catch(() => {});
  }

  return { added, skipped, totalFound: parsedEntries.length };
}

async function setArticlesState(msg) {
  const ids = [];
  if (typeof msg.articleId === 'string') ids.push(msg.articleId);
  if (typeof msg.id === 'string') ids.push(msg.id);
  if (Array.isArray(msg.articleIds)) {
    for (const id of msg.articleIds) if (typeof id === 'string') ids.push(id);
  }
  const hasRead = typeof msg.isRead === 'boolean';
  const hasStarred = typeof msg.isStarred === 'boolean';
  if (!ids.length || (!hasRead && !hasStarred)) {
    return { ok: false, error: 'SET_ARTICLE_STATE requires articleId(s) and isRead/isStarred' };
  }

  let unreadCount = 0;
  let updated = 0;

  await enqueueStorageUpdate(async () => {
    const { subscriptions, articles } = await readStoredState();
    for (const id of new Set(ids)) {
      const a = articles[id];
      if (!a) continue;
      if (hasRead) a.isRead = msg.isRead;
      if (hasStarred) a.isStarred = msg.isStarred;
      updated++;
    }
    await chrome.storage.local.set({ articles });
    unreadCount = computeUnreadCount(subscriptions, articles);
  });

  await syncBadges();
  notifyReaders({ type: 'STATE_UPDATED', reason: 'state' });
  return { ok: true, updated, unreadCount };
}

async function dispatchAction(action, msg, sender) {
  switch (action) {
    case 'GET_STATE': {
      const state = await buildState();
      return { ok: true, ...state };
    }

    case 'ADD_FEED': {
      try {
        const result = await addSingleFeed(msg.url, msg.title);
        const state = await buildState();
        return { ok: true, ...result, ...state };
      } catch (err) {
        return { ok: false, error: formatError(err) };
      }
    }

    case 'REMOVE_FEED': {
      const removed = await removeFeedByIdOrUrl(msg.feedId || msg.id, msg.url);
      const state = await buildState();
      return { ok: true, removed, ...state };
    }

    case 'REFRESH_ALL': {
      const results = await refreshAllFeeds();
      const state = await buildState();
      return { ok: true, results, ...state };
    }

    case 'SET_ARTICLE_STATE': {
      const res = await setArticlesState(msg);
      return res;
    }

    case 'IMPORT_OPML': {
      try {
        const res = await importOpmlFeeds(msg.opml || msg.opmlText || '');
        const state = await buildState();
        return { ok: true, ...res, ...state };
      } catch (err) {
        return { ok: false, error: formatError(err) };
      }
    }

    case 'EXPORT_OPML': {
      const { subscriptions } = await readStoredState();
      return { ok: true, opml: buildOpml(subscriptions), count: subscriptions.length };
    }

    case 'GET_DETECTED_FEEDS': {
      return await getDetectedFeedsForReader(msg || {});
    }

    default:
      return null;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  const action = msg.type || msg.action;

  if (action === 'FEEDS_DETECTED') {
    (async () => {
      await initPromise;
      const tabId = sender.tab && sender.tab.id;
      if (typeof tabId !== 'number') {
        sendResponse({ ok: false, error: 'Missing sender tab' });
        return;
      }
      const rawFeeds = Array.isArray(msg.feeds) ? msg.feeds.slice(0, 20) : [];
      const cleanFeeds = [];
      const seen = new Set();
      for (const f of rawFeeds) {
        const u = toHttpUrl(f && f.url);
        if (!u || seen.has(u)) continue;
        seen.add(u);
        cleanFeeds.push({ url: u, title: String((f && f.title) || '').slice(0, 200) });
      }

      detectedCache[tabId] = {
        tabId,
        pageUrl: String(msg.pageUrl || (sender.tab && sender.tab.url) || ''),
        pageTitle: String(msg.pageTitle || '').slice(0, 300),
        feeds: cleanFeeds,
        updatedAt: Date.now()
      };
      await saveDetectedCache();
      await syncBadges();
      sendResponse({ ok: true });
    })().catch((err) => {
      sendResponse({ ok: false, error: formatError(err) });
    });
    return true;
  }

  const resultPromise = dispatchAction(action, msg, sender);
  if (!resultPromise) return false; // Ignore broadcasts like STATE_UPDATED.

  resultPromise
    .then((res) => {
      sendResponse(res === null ? { ok: false, error: 'Unknown action: ' + action } : res);
    })
    .catch((err) => {
      sendResponse({ ok: false, error: formatError(err) });
    });
  return true;
});

// ---------------------------------------------------------------------------
// Lifecycle, alarms, action click, and tab events
// ---------------------------------------------------------------------------

async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing || existing.periodInMinutes !== REFRESH_PERIOD_MINUTES) {
    await chrome.alarms.create(ALARM_NAME, { periodInMinutes: REFRESH_PERIOD_MINUTES });
  }
}

async function openOrFocusReader() {
  const readerUrl = chrome.runtime.getURL('reader.html');
  const matches = await chrome.tabs.query({ url: readerUrl + '*' });
  if (matches && matches.length) {
    const tab = matches[0];
    if (tab.id != null) await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: readerUrl });
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  (async () => {
    await ensureAlarm();
    const { subscriptions } = await readStoredState();
    if (!subscriptions.length) {
      const seeded = SAMPLE_FEEDS.map((s) => ({
        id: makeFeedId(s.url),
        title: s.title,
        url: s.url,
        siteUrl: s.siteUrl,
        lastFetched: 0,
        error: null
      }));
      await chrome.storage.local.set({ subscriptions: seeded, articles: {} });
    }
    await syncBadges();
    refreshAllFeeds().catch(() => {});
  })().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm().catch(() => {});
  syncBadges().catch(() => {});
});

ensureAlarm().catch(() => {});
syncBadges().catch(() => {});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === ALARM_NAME) {
    refreshAllFeeds().catch(() => {});
  }
});

chrome.action.onClicked.addListener(() => {
  openOrFocusReader().catch(() => {});
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs
    .get(tabId)
    .then((tab) => {
      const u = (tab && tab.url) || '';
      if (/^https?:/.test(u) && !u.startsWith(chrome.runtime.getURL(''))) {
        lastNonReaderTabId = tabId;
      }
    })
    .catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;
  initPromise
    .then(async () => {
      if (detectedCache[tabId]) {
        delete detectedCache[tabId];
        await saveDetectedCache();
        await syncBadges();
      }
    })
    .catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  initPromise
    .then(async () => {
      if (detectedCache[tabId]) {
        delete detectedCache[tabId];
        await saveDetectedCache();
      }
      if (lastNonReaderTabId === tabId) lastNonReaderTabId = null;
    })
    .catch(() => {});
});

// Export pure helpers for non-browser verification harnesses without affecting MV3 runtime.
if (typeof globalThis !== 'undefined' && globalThis.__READER_MINI_TEST__) {
  globalThis.__READER_MINI_TEST__.exports = {
    parseXml,
    parseFeedXml,
    parseOpml,
    buildOpml,
    discoverFeedLinksInHtml,
    decodeEntities,
    escapeXml,
    cleanPlainText,
    toHttpUrl,
    normalizeComparableUrl,
    makeFeedId,
    makeArticleId
  };
}
