/* Temporary Christmas theme for 21–28 Dec 2026, Malaysia time (UTC+8). */
(function () {
  'use strict';

  var DISMISS_KEY = 'iht_xmas_banner_dismissed';
  var SNOW_COUNT = 18;
  var MYT_OFFSET_MS = 8 * 60 * 60 * 1000;

  function malaysiaDate(nowMs) {
    return new Date((nowMs == null ? Date.now() : nowMs) + MYT_OFFSET_MS);
  }

  function malaysiaYmd(d) {
    var y = d.getUTCFullYear();
    var m = String(d.getUTCMonth() + 1).padStart(2, '0');
    var day = String(d.getUTCDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  function inChristmasWindow(nowMs) {
    var d = malaysiaDate(nowMs);
    var y = d.getUTCFullYear();
    var m = d.getUTCMonth() + 1;
    var day = d.getUTCDate();
    var h = d.getUTCHours();
    var min = d.getUTCMinutes();
    if (y !== 2026 || m !== 12) return false;
    if (day < 21 || day > 28) return false;
    if (day === 28 && (h > 23 || (h === 23 && min > 59))) return false;
    return true;
  }

  function forceFlag() {
    try {
      var value = new URLSearchParams(window.location.search).get('xmas');
      if (value === '1') return true;
      if (value === '0') return false;
    } catch (e) {}
    return null;
  }

  function isActive() {
    var forced = forceFlag();
    if (forced === true) return true;
    if (forced === false) return false;
    return inChristmasWindow();
  }

  function bannerDismissedToday() {
    try {
      return localStorage.getItem(DISMISS_KEY) === malaysiaYmd(malaysiaDate());
    } catch (e) {
      return false;
    }
  }

  function dismissBanner() {
    try {
      localStorage.setItem(DISMISS_KEY, malaysiaYmd(malaysiaDate()));
    } catch (e) {}
    var banner = document.getElementById('xmasBanner');
    if (banner) banner.remove();
  }

  function injectBanner() {
    if (bannerDismissedToday()) return;
    if (document.getElementById('xmasBanner')) return;
    var header = document.querySelector('header');
    if (!header || !header.parentNode) return;

    var banner = document.createElement('div');
    banner.id = 'xmasBanner';
    banner.className = 'xmas-banner';
    banner.setAttribute('role', 'status');

    var text = document.createElement('span');
    text.className = 'xmas-banner-text';
    text.textContent = '🎄 Merry Christmas from Ipoh Hydrotech';

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'xmas-banner-dismiss';
    closeBtn.setAttribute('aria-label', 'Dismiss Christmas banner');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', dismissBanner);

    banner.appendChild(text);
    banner.appendChild(closeBtn);
    header.parentNode.insertBefore(banner, header.nextSibling);
  }

  function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function injectSnow() {
    if (prefersReducedMotion()) return;
    if (document.getElementById('xmasSnow')) return;

    var wrap = document.createElement('div');
    wrap.id = 'xmasSnow';
    wrap.className = 'xmas-snow';
    wrap.setAttribute('aria-hidden', 'true');

    for (var i = 0; i < SNOW_COUNT; i++) {
      var flake = document.createElement('span');
      flake.className = 'xmas-flake';
      flake.textContent = '❄';
      flake.style.left = (Math.random() * 100) + '%';
      flake.style.animationDuration = (8 + Math.random() * 10) + 's';
      flake.style.animationDelay = (-Math.random() * 12) + 's';
      flake.style.opacity = String(0.35 + Math.random() * 0.45);
      flake.style.fontSize = (8 + Math.random() * 10) + 'px';
      wrap.appendChild(flake);
    }

    document.body.appendChild(wrap);
  }

  function applyTheme() {
    if (!isActive()) return;
    document.documentElement.classList.add('xmas-theme');
    if (document.body) document.body.classList.add('xmas-theme');
    var themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) themeMeta.setAttribute('content', '#B3202A');
    injectBanner();
    injectSnow();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyTheme);
  } else {
    applyTheme();
  }

  window.IHT_XMAS = {
    inChristmasWindow: inChristmasWindow,
    isActive: isActive,
    malaysiaYmd: function () { return malaysiaYmd(malaysiaDate()); }
  };
})();
