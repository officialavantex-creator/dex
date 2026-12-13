// Single source of truth for the product brand in the browser. Change name/tagline/logo HERE only.
// The UI reads window.BRAND everywhere (rail, login, page titles, legal pages, file names).
// Server code reads lib/brand.js (BRAND_NAME / BRAND_SLUG env vars): keep the two in step.
window.BRAND = {
  name: 'Dex',
  short: 'DX',
  tagline: 'Every channel. One vault.',
  // The owner's real logo files (public/img/dex_*): shown as they are, never redrawn. One recolour only, asked for by
  // the owner: dex_logo_transparent_light.png is the same picture with the letters in #16100E (ring and alpha untouched).
  // Paths are relative, so they work under any base path.
  logo: 'img/dex_icon_192.png?v=7',        // the app icon: narrow rail, phone bar
  logoImage: 'img/dex_icon_192.png?v=7',   // CV.ui.brandMark shows this picture
  legalLogo: 'img/dex_icon_192.png?v=7',   // the legal pages' header
  // the text logo. dark: the full logo (letters inside the glow ring, transparent) for dark backgrounds: the sign-in
  // card and the dark rail. light: the same ring logo with dark letters for the light rail. plain: cream letters without the ring.
  wordmark: { dark: 'img/dex_logo_transparent.png?v=7', light: 'img/dex_logo_transparent_light.png?v=8', plain: 'img/dex_wordmark.svg?v=7' },
  supportEmail: 'support@example.com', // placeholder: not decided yet
  legalEntity: 'Your Company Ltd',    // placeholder: not decided yet (shown on the Privacy and Terms pages)
};
// Tab title + home-screen name before the app boots (index.html carries no brand text).
(function () {
  'use strict';
  try {
    document.title = document.title ? document.title + ' · ' + window.BRAND.name : window.BRAND.name;
    var m = document.querySelector('meta[name="apple-mobile-web-app-title"]');
    if (m) m.setAttribute('content', window.BRAND.short || window.BRAND.name);
  } catch (e) { /* ignore */ }
})();
