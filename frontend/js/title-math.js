/* Title text stays literal; only delimited LaTeX expressions become formulas. */
'use strict';
window.TitleMath = (() => {
  const escape = text => String(text).replace(/[&<>"']/g, char =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const expressions = /(?<!\\)(\$\$)([^\n]+?)\1|(?<![\\$])\$(?!\$)([^\n$]+?)\$(?!\$)|\\\(([^\n]+?)\\\)|\\\[([^\n]+?)\\\]/g;
  let renderer, scheduled = false;

  function load() {
    if (!renderer) {
      const stylesheet = new URL('vendor/muya/index.css', document.baseURI).href;
      if (![...document.querySelectorAll('link[rel="stylesheet"]')].some(link => link.href === stylesheet)) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = stylesheet;
        document.head.appendChild(link);
      }
      renderer = import(new URL('vendor/muya/index.js', document.baseURI));
    }
    return renderer;
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(async () => {
      try {
        const kit = await load();
        for (const node of document.querySelectorAll('.title-math[data-tex]')) {
          try {
            const formula = document.createElement('span');
            formula.innerHTML = kit.renderToStaticHTML(' $' + node.dataset.tex.trim() + '$ ', { sanitize: true });
            const rendered = formula.querySelector('.katex');
            if (rendered) {
              node.setAttribute('role', 'math');
              node.setAttribute('aria-label', node.dataset.tex);
              node.replaceChildren(rendered);
            }
          } catch {
            // Keep invalid LaTeX literal without interrupting the other titles.
          } finally {
            node.removeAttribute('data-tex');
          }
        }
      } catch {
        // The escaped source remains readable if the local renderer cannot load.
      } finally {
        scheduled = false;
      }
    });
  }

  function html(title) {
    const text = String(title ?? '');
    let cursor = 0, output = '', found = false;
    for (const match of text.matchAll(expressions)) {
      const tex = match[2] ?? match[3] ?? match[4] ?? match[5];
      output += escape(text.slice(cursor, match.index));
      output += '<span class="title-math" data-tex="' + escape(tex) + '">' + escape(match[0]) + '</span>';
      cursor = match.index + match[0].length;
      found = true;
    }
    output += escape(text.slice(cursor));
    if (found) schedule();
    return output;
  }

  return { html };
})();
