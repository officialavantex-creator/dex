/* Legal pages (privacy, terms, acceptable use, security): fill the brand in from public/brand.js (the pages carry no brand text themselves,
   and read fine with JavaScript off). Draft text, to be reviewed by a lawyer before launch.
   [data-brand="name|legalEntity|supportEmail"] -> text; a[data-brand-mail] -> mailto link; img[data-brand-logo] -> logo. */
(function () {
  'use strict';
  var B = window.BRAND || {};
  var val = { name: B.name || '', legalEntity: B.legalEntity || B.name || '', supportEmail: B.supportEmail || '' };
  document.querySelectorAll('[data-brand]').forEach(function (el) {
    var v = val[el.getAttribute('data-brand')];
    if (v) el.textContent = v;
  });
  document.querySelectorAll('a[data-brand-mail]').forEach(function (a) {
    if (val.supportEmail) { a.setAttribute('href', 'mailto:' + val.supportEmail); a.textContent = val.supportEmail; }
  });
  document.querySelectorAll('img[data-brand-logo]').forEach(function (img) {
    if (B.legalLogo || B.logo) img.setAttribute('src', B.legalLogo || B.logo);
  });
})();
