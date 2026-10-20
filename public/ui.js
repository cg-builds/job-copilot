// Small shared helpers for the page. Text is always added with textContent, never parsed as HTML.

export const $ = (id) => document.getElementById(id);

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

async function readBody(res, path) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || `${path} answered ${res.status}`), { status: res.status, body });
  return body;
}

export async function getJson(path) {
  return readBody(await fetch(path), path);
}

// POST or PATCH with a JSON body. The browser adds the Origin header the server checks.
export async function sendJson(method, path, value) {
  const res = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  return readBody(res, path);
}

export const TRACK_NAMES = { ai: 'AI', wordpress: 'WordPress/web' };

// Only http and https links become clickable; anything else stays plain text.
export function safeLink(url, text = url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return el('a', { href: parsed.href, textContent: text, target: '_blank', rel: 'noopener noreferrer' });
    }
  } catch {
    // not a URL
  }
  return document.createTextNode(text);
}
