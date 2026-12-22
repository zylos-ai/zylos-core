import cjkFriendly from './markdown-it-cjk-friendly/index.js';

// A bare address ends at the first CJK or full-width punctuation mark (、。，：）」 and the like), so
// "文档见 https://zylos.ai/docs，有问题再说。" links only the address, as in the phone App.
const CJK_PUNCTUATION = /[\u2000-\u206F\u3000-\u303F\uFF00-\uFFEF]/;
function trimLink(link) {
  const cut = link?.raw.search(CJK_PUNCTUATION) ?? -1;
  if (cut <= 0) return link;
  const tail = link.raw.length - cut;
  return Object.assign(link, { raw: link.raw.slice(0, cut), text: link.text.slice(0, -tail),
    url: link.url.slice(0, -tail), lastIndex: link.lastIndex - tail });
}
/** Makes markdown-it's linkify end bare addresses at CJK punctuation. */
export function endLinksAtCjkPunctuation(md) {
  const { linkify } = md;
  const match = linkify.match.bind(linkify), matchAtStart = linkify.matchAtStart.bind(linkify);
  linkify.match = text => match(text)?.map(trimLink) ?? null;
  linkify.matchAtStart = text => trimLink(matchAtStart(text));
  return md;
}

const CODE_COPY_KEY = 'chat.copy.code';
/**
 * Puts a copy button beside every code block (fenced or indented); `installCodeCopy` handles its taps.
 * The markup around markdown-it's own escaped output is fixed, so `html: false` safety is unchanged.
 * `label` returns the button's title in the current language.
 */
export function addCodeCopy(md, label = key => key) {
  for (const rule of ['fence', 'code_block']) {
    const render = md.renderer.rules[rule];
    md.renderer.rules[rule] = (...args) => {
      const title = md.utils.escapeHtml(label(CODE_COPY_KEY));
      return `<div class="md-code">${render(...args)}<button type="button" class="md-code-copy" data-code-copy`
        + ` data-i18n-title="${CODE_COPY_KEY}" title="${title}"><i class="wb-ico wb-ico-copy" aria-hidden="true"></i></button></div>\n`;
    };
  }
  return md;
}
/** The code of a block whose copy button is `button`, without the final line break markdown-it keeps. */
export function codeBlockText(button) {
  return (button.closest('.md-code')?.querySelector('pre')?.textContent ?? '').replace(/\n$/, '');
}
/**
 * One listener for every code block's copy button on the page. Copied shows a check and "Copied" for
 * 2 seconds, as the message copy button does; a failed copy says so in the title for 4 seconds.
 */
export function installCodeCopy(document, t, copy) {
  const view = document.defaultView;
  document.addEventListener('click', async event => {
    const button = event.target?.closest?.('[data-code-copy]');
    if (!button) return;
    // The button belongs to the block alone: a message row does not also treat the tap as its own.
    event.preventDefault();
    event.stopPropagation();
    const copied = await copy(codeBlockText(button), view);
    view.clearTimeout(Number(button.dataset.copyTimer));
    const mark = button.querySelector('.wb-ico');
    mark?.classList.toggle('wb-ico-copy', !copied);
    mark?.classList.toggle('wb-ico-check', copied);
    button.dataset.i18nTitle = copied ? 'chat.copy.copied' : 'chat.copy.failed';
    button.title = t(button.dataset.i18nTitle);
    button.dataset.copyTimer = String(view.setTimeout(() => {
      mark?.classList.replace('wb-ico-check', 'wb-ico-copy');
      button.dataset.i18nTitle = CODE_COPY_KEY;
      button.title = t(CODE_COPY_KEY);
    }, copied ? 2000 : 4000));
  }, true);
}

// Memory content is semi-trusted (agent-written): html:false keeps raw HTML escaped,
// and every link opens in a new tab without access to this page.
// `referenceLinks: false` keeps a line such as `[Bob]: ok` as text instead of removing it as a link reference
// definition (memory notes); changelogs keep their `[1.2.0]: https://…` reference links.
export function createMarkdownRenderer(markdownit, label, { referenceLinks = true } = {}) {
  if (typeof markdownit !== 'function') return null;
  const md = markdownit({ html: false, linkify: true }).use(cjkFriendly);
  if (!referenceLinks) md.disable('reference');
  if (label) addCodeCopy(md, label);
  // Only links with a scheme (https://, ftp:// …) become links. Bare file names such as identity.md or
  // notes.md would otherwise turn into links to a .md domain; www. addresses without a scheme stay text too.
  md.linkify.set({ fuzzyLink: false });
  endLinksAtCjkPunctuation(md);
  const renderToken = (tokens, idx, options, env, self) => self.renderToken(tokens, idx, options);
  const defaultLinkOpen = md.renderer.rules.link_open || renderToken;
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    tokens[idx].attrSet('target', '_blank');
    tokens[idx].attrSet('rel', 'noopener noreferrer');
    return defaultLinkOpen(tokens, idx, options, env, self);
  };
  return md;
}

/** Rendered HTML; when the vendored script failed to load, the escaped raw view instead. */
export function markdownHtml(md, text, esc) {
  const source = String(text || '');
  if (!md) return `<pre class="memory-raw"><code>${esc(source)}</code></pre>`;
  return md.render(source);
}
