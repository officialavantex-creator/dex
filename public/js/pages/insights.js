/* Insights was folded into Overview (sleek pass 2026-11-18). app.js redirects #/insights -> #/overview;
   this stub only covers an old app.js. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};
  CV.pages.insights = { title: 'Overview', render() { if (CV.go) CV.go('/overview'); } };
})();
