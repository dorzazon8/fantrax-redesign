// Safari's "Open in the Fantrax app" banner comes from the apple-itunes-app meta tag; without the tag Safari shows none.
(() => {
  if (window.__fxAppBanner) return;
  window.__fxAppBanner = true;

  const SELECTOR = 'meta[name="apple-itunes-app"]';
  const strip = () => document.querySelectorAll(SELECTOR).forEach((m) => m.remove());

  strip();
  new MutationObserver(strip).observe(document.head, { childList: true });
})();
