// Live availability feedback for the app-name field on the deploy form.
// The server re-checks everything on submit — this is only for UX, so it
// fails open: if the check can't run, the user can still submit.
(function () {
  var input = document.getElementById('app_name');
  var status = document.getElementById('appNameStatus');
  if (!input || !status) return;

  var form = input.form;
  var submit = form ? form.querySelector('button[type="submit"]') : null;
  // The button may already be disabled for another reason (not enough coins).
  var lockedElsewhere = submit ? submit.disabled : false;

  var NAME_RE = /^[a-z][a-z0-9-]{1,28}[a-z0-9]$/;
  var ICONS = {
    ok: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    bad: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    wait: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 3a9 9 0 1 0 9 9" class="name-status-spin"/></svg>',
    info: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.01"/></svg>'
  };

  var timer = null;
  var seq = 0;
  var controller = null;

  function setSubmit(allowed) {
    if (!submit) return;
    submit.disabled = lockedElsewhere || !allowed;
  }

  function show(state, message) {
    status.className = 'name-status name-status--' + state;
    status.innerHTML = (ICONS[state] || '') + '<span></span>';
    status.lastChild.textContent = message;
  }

  function clear() {
    status.className = 'name-status';
    status.innerHTML = '';
  }

  function localProblem(name) {
    if (name.length < 3) return 'At least 3 characters.';
    if (name.length > 30) return 'At most 30 characters.';
    if (!/^[a-z]/.test(name)) return 'Must start with a letter.';
    if (!/^[a-z0-9-]+$/.test(name)) return 'Lowercase letters, numbers and dashes only.';
    if (/-$/.test(name)) return 'Cannot end with a dash.';
    return null;
  }

  function check() {
    var name = input.value.trim().toLowerCase();
    var mine = ++seq;
    if (controller) controller.abort();

    if (!name) { clear(); setSubmit(false); return; }

    var problem = NAME_RE.test(name) ? null : localProblem(name);
    if (problem) { show('bad', problem); setSubmit(false); return; }

    show('wait', 'Checking...');
    setSubmit(false);
    controller = typeof AbortController !== 'undefined' ? new AbortController() : null;

    fetch('/api/apps/check-name?name=' + encodeURIComponent(name), {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
      signal: controller ? controller.signal : undefined
    })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (mine !== seq) return; // a newer keystroke superseded this one
        if (data && data.available) {
          show('ok', 'Available');
          setSubmit(true);
        } else if (data && (data.reason === 'taken' || data.reason === 'invalid')) {
          show('bad', data.message || 'That name is not available.');
          setSubmit(false);
        } else {
          // rate limited / logged out / server error — don't block the user
          show('info', (data && data.message) || "Couldn't verify this name — it will be checked when you deploy.");
          setSubmit(true);
        }
      })
      .catch(function (err) {
        if (mine !== seq || (err && err.name === 'AbortError')) return;
        show('info', "Couldn't verify this name — it will be checked when you deploy.");
        setSubmit(true);
      });
  }

  input.addEventListener('input', function () {
    var lower = input.value.toLowerCase();
    if (lower !== input.value) input.value = lower;
    clearTimeout(timer);
    clear();
    setSubmit(false);
    timer = setTimeout(check, 400);
  });

  // Block a submit that slipped through (e.g. Enter key while checking).
  if (form) {
    form.addEventListener('submit', function (e) {
      if (submit && submit.disabled) e.preventDefault();
    });
  }

  if (input.value) check(); else setSubmit(false);
})();
