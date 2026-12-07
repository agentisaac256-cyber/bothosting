(function () {
  var bell = document.getElementById('notifBell');
  var panel = document.getElementById('notifPanel');
  var badge = document.getElementById('notifBadge');
  var list = document.getElementById('notifList');
  var markAllBtn = document.getElementById('notifMarkAll');
  if (!bell || !panel || !list) return; // no bell on this page

  var POLL_MS = 30000;
  var SEEN_KEY = 'jexNotifSeenIds';

  function getSeenIds() {
    try {
      var raw = localStorage.getItem(SEEN_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (e) {
      return [];
    }
  }
  function saveSeenIds(ids) {
    try {
      // Cap it so this never grows without bound across months of use.
      localStorage.setItem(SEEN_KEY, JSON.stringify(ids.slice(-200)));
    } catch (e) {
      /* localStorage unavailable (private mode, quota) — read state just won't persist */
    }
  }
  function markSeen(id) {
    var ids = getSeenIds();
    if (ids.indexOf(id) === -1) {
      ids.push(id);
      saveSeenIds(ids);
    }
  }

  function timeAgo(iso) {
    var ms = Date.now() - Number(iso);
    if (!isFinite(ms) || ms < 0) return '';
    var mins = Math.floor(ms / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    var hours = Math.floor(mins / 60);
    if (hours < 24) return hours + 'h ago';
    var days = Math.floor(hours / 24);
    if (days < 7) return days + 'd ago';
    return new Date(Number(iso)).toLocaleDateString();
  }

  function escapeHtml(str) {
    var div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    return div.innerHTML;
  }

  var knownIds = null; // null until the first successful poll, so we never
                        // treat "everything on first load" as "brand new"

  function render(items) {
    var seen = getSeenIds();
    var unread = items.filter(function (item) {
      return seen.indexOf(item.id) === -1;
    });

    if (badge) {
      if (unread.length > 0) {
        badge.textContent = unread.length > 9 ? '9+' : String(unread.length);
        badge.classList.add('show');
      } else {
        badge.classList.remove('show');
      }
    }

    if (!items.length) {
      list.innerHTML = '<div class="notif-empty">You\u2019re all caught up.</div>';
      return;
    }

    list.innerHTML = items
      .map(function (item) {
        var isUnread = seen.indexOf(item.id) === -1;
        return (
          '<div class="notif-item' + (isUnread ? ' unread' : '') + '" data-id="' + escapeHtml(item.id) + '">' +
          '<div class="notif-item-dot"></div>' +
          '<div class="notif-item-body">' +
          '<div class="notif-item-title">' + escapeHtml(item.title) + '</div>' +
          '<div class="notif-item-message">' + escapeHtml(item.message) + '</div>' +
          '<div class="notif-item-time">' + timeAgo(item.created_at) + '</div>' +
          '</div>' +
          '</div>'
        );
      })
      .join('');
  }

  function notifyNatively(item) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      new Notification(item.title, { body: item.message, tag: item.id });
    } catch (e) {
      /* some browsers restrict constructing Notification directly — safe to skip */
    }
  }

  var lastItems = [];

  function poll() {
    fetch('/api/notifications', { credentials: 'same-origin' })
      .then(function (res) {
        return res.ok ? res.json() : { items: [] };
      })
      .then(function (data) {
        var items = data.items || [];
        lastItems = items;

        if (knownIds) {
          var freshlyNew = items.filter(function (item) {
            return knownIds.indexOf(item.id) === -1 && getSeenIds().indexOf(item.id) === -1;
          });
          freshlyNew.forEach(notifyNatively);
        }
        knownIds = items.map(function (item) {
          return item.id;
        });

        render(items);
      })
      .catch(function () {
        /* transient network hiccup — next poll will retry */
      });
  }

  function togglePanel(open) {
    var willOpen = typeof open === 'boolean' ? open : !panel.classList.contains('open');
    panel.classList.toggle('open', willOpen);
    bell.setAttribute('aria-expanded', String(willOpen));
    if (willOpen && 'Notification' in window && Notification.permission === 'default') {
      // Ask on a real user gesture (this click) rather than unprompted on
      // page load, and only ever once per browser — Notification.permission
      // itself remembers the answer, denied or granted, after this.
      Notification.requestPermission();
    }
  }

  bell.addEventListener('click', function (event) {
    event.stopPropagation();
    togglePanel();
  });
  document.addEventListener('click', function (event) {
    if (panel.classList.contains('open') && !panel.contains(event.target) && event.target !== bell) {
      togglePanel(false);
    }
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') togglePanel(false);
  });

  list.addEventListener('click', function (event) {
    var item = event.target.closest ? event.target.closest('.notif-item') : null;
    if (!item) return;
    markSeen(item.getAttribute('data-id'));
    render(lastItems);
  });

  if (markAllBtn) {
    markAllBtn.addEventListener('click', function () {
      var ids = getSeenIds();
      lastItems.forEach(function (item) {
        if (ids.indexOf(item.id) === -1) ids.push(item.id);
      });
      saveSeenIds(ids);
      render(lastItems);
    });
  }

  poll();
  setInterval(poll, POLL_MS);
})();
