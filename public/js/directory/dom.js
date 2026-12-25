// Small DOM and clipboard helpers for the public directory.
// Kept compatible with older mobile browsers.

export function $(id) {
  return document.getElementById(id);
}

export function flatten(list, out) {
  out = out || [];
  for (var i = 0; i < list.length; i++) {
    if (Array.isArray(list[i])) flatten(list[i], out);
    else out.push(list[i]);
  }
  return out;
}

export function el(tag, attrs) {
  var node = document.createElement(tag);
  attrs = attrs || {};
  Object.keys(attrs).forEach(function (k) {
    var v = attrs[k];
    if (v === undefined || v === null || v === false) return;
    if (k === 'class') node.className = v;
    else if (k.indexOf('on') === 0) node.addEventListener(k.slice(2), v);
    else if (k === 'checked') node.checked = Boolean(v);
    else node.setAttribute(k, v === true ? '' : v);
  });
  flatten(Array.prototype.slice.call(arguments, 2)).forEach(function (c) {
    if (c === undefined || c === null || c === false || c === '') return;
    node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  });
  return node;
}

export function hidden(text) {
  return el('span', { class: 'visually-hidden' }, text);
}

export function setChildren(node, children) {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
  flatten(children).forEach(function (c) {
    if (c) node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  });
}

export function clearCopyFallback(node) {
  if (node) setChildren(node, []);
}

export function clearAllCopyFallbacks() {
  var boxes = document.querySelectorAll('.copy-fallback');
  for (var i = 0; i < boxes.length; i++) setChildren(boxes[i], []);
}

var copyRev = 0;

export async function copyText(text, statusId, message, fallbackId) {
  var status = $(statusId);
  if (!status) return;
  var fallback = fallbackId ? $(fallbackId) : null;
  var revision = status.dataset.copyRevision = String(++copyRev);
  clearCopyFallback(fallback);
  status.textContent = 'Copying\u2026';
  try {
    await navigator.clipboard.writeText(text);
    if (status.dataset.copyRevision === revision) {
      clearCopyFallback(fallback);
      status.textContent = message;
    }
  } catch (err) {
    if (status.dataset.copyRevision !== revision) return;
    var previous = document.activeElement;
    var ta = el('textarea', { readonly: true, 'aria-label': 'Text to copy' });
    ta.value = text;
    status.textContent = 'Could not copy automatically. Select and copy this text.';
    if (fallback) setChildren(fallback, [ta]);
    else setChildren(status, ['Could not copy automatically. Select and copy this text.', ta]);
    ta.focus();
    ta.select();
    try {
      if (document.execCommand('copy')) {
        clearCopyFallback(fallback);
        status.textContent = message;
        if (previous && previous.focus) previous.focus();
      }
    } catch (ignored) { /* Leave the selected text available for manual copy. */ }
  }
}
