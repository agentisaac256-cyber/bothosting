(function () {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function (err) {
        console.warn('[pwa] service worker registration failed:', err);
      });
    });
  }

  var installBtn = document.getElementById('installAppBtn');
  if (!installBtn) return; // this page has no install button (see partials/sidebar.ejs)

  // Already running as an installed app — nothing to offer.
  var isStandalone =
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (isStandalone) return;

  var isIOS = /iphone|ipad|ipod/i.test(window.navigator.userAgent);
  var deferredPrompt = null;

  // Chrome / Edge / Android fire this when the page qualifies as
  // installable — capture it so we can trigger the native prompt
  // ourselves from our own button instead of waiting on the browser's.
  window.addEventListener('beforeinstallprompt', function (event) {
    event.preventDefault();
    deferredPrompt = event;
    installBtn.classList.add('show');
  });

  window.addEventListener('appinstalled', function () {
    installBtn.classList.remove('show');
    deferredPrompt = null;
  });

  // iOS Safari never fires beforeinstallprompt — there's no native
  // prompt to trigger, only the manual Share -> Add to Home Screen
  // steps, so show the button right away and point to the sheet.
  if (isIOS) {
    installBtn.classList.add('show');
  }

  installBtn.addEventListener('click', function () {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      deferredPrompt.userChoice.finally(function () {
        deferredPrompt = null;
      });
      return;
    }
    openInstallSheet();
  });

  var backdrop = document.getElementById('installSheetBackdrop');
  var closeBtn = document.getElementById('installSheetClose');
  var stepsEl = document.getElementById('installSheetSteps');

  function openInstallSheet() {
    if (!backdrop) return;
    if (stepsEl) {
      stepsEl.innerHTML = isIOS
        ? 'Tap the <strong>Share</strong> icon in Safari\u2019s toolbar, then choose <strong>Add to Home Screen</strong>.'
        : 'Open your browser\u2019s menu and look for <strong>Install app</strong> or <strong>Add to Home screen</strong>.';
    }
    backdrop.classList.add('open');
  }
  function closeInstallSheet() {
    if (backdrop) backdrop.classList.remove('open');
  }

  if (closeBtn) closeBtn.addEventListener('click', closeInstallSheet);
  if (backdrop) {
    backdrop.addEventListener('click', function (event) {
      if (event.target === backdrop) closeInstallSheet();
    });
  }
})();
