// @ts-check
// Only committed route descriptors call this loader; never pass request or API markup.
/**
 * @typedef {{src:string, position?:'head'|'body', type?:string, defer?:boolean,
 *            async?:boolean, attributes?:Record<string,string>}} PageScript
 * @typedef {{head:string, body:string, scripts:PageScript[],
 *            htmlAttrs?:Record<string,string>, bodyAttrs?:Record<string,string>}} PageDocument
 */

/** @param {Element} element @param {Record<string,string>} attrs */
function replaceAttributes(element, attrs = {}) {
  for (const name of element.getAttributeNames()) element.removeAttribute(name);
  for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
}

/** @param {string} markup @returns {DocumentFragment} */
function fragment(markup) {
  const template = document.createElement('template');
  template.innerHTML = markup;
  if (template.content.querySelector('script')) throw new Error('Page markup must not contain executable scripts');
  return template.content;
}

/**
 * Install one document's own markup/attributes, in its original stylesheet order.
 * This is not a cross-route HTML sink: callers provide versioned literal templates.
 * @param {Pick<PageDocument,'head'|'body'|'htmlAttrs'|'bodyAttrs'>} descriptor
 * @returns {void}
 */
export function setDocumentMarkup({head, body, htmlAttrs, bodyAttrs}) {
  const headNodes = fragment(head), bodyNodes = fragment(body);
  replaceAttributes(document.documentElement, htmlAttrs || {lang:'zh-CN'});
  replaceAttributes(document.body, bodyAttrs);
  document.head.replaceChildren(headNodes);
  document.body.replaceChildren(bodyNodes);
}

/** @param {PageScript} spec @returns {HTMLScriptElement} */
function makeScript(spec) {
  const url = new URL(spec.src, location.origin);
  if (!spec.src.startsWith('/assets/') || url.origin !== location.origin || !url.pathname.startsWith('/assets/')) {
    throw new Error('Expected a local page script');
  }
  const script = document.createElement('script');
  for (const [name,value] of Object.entries(spec.attributes || {})) {
    if (!['integrity','crossorigin','referrerpolicy','fetchpriority','nomodule','id'].includes(name)) {
      throw new Error('Unknown page script attribute');
    }
    script.setAttribute(name, value);
  }
  if (spec.type) script.type = spec.type;
  script.async = !!spec.async;
  if (spec.defer) script.defer = true;
  script.src = url.href;
  return script;
}

/**
 * Recreate parser order: normal classics (including body scripts) precede
 * deferred classics / modules. Non-async dynamic scripts use the browser's
 * ordered execution queue, so downloads overlap without racing dependencies.
 * There is no document.write, injected script text, eval or synthetic DOM ready.
 * @param {PageDocument} descriptor Own markup and external scripts in source order.
 * @returns {Promise<void>} Resolves after the page's external scripts have loaded.
 */
export async function startDocument(descriptor) {
  setDocumentMarkup(descriptor);
  const deferred = script => !script.async && (script.defer || script.type === 'module');
  const ordered = [...descriptor.scripts.filter(script => !deferred(script)), ...descriptor.scripts.filter(deferred)];
  await Promise.all(ordered.map(spec => {
    const script = makeScript(spec);
    return new Promise((resolve, reject) => {
      script.addEventListener('load', () => resolve(undefined), { once:true });
      script.addEventListener('error', () => reject(new Error('Page script failed to load')), { once:true });
      (spec.position === 'head' ? document.head : document.body).append(script);
    });
  }));
}
