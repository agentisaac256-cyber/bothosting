// Car dodge race — the client half of "Play & Earn" (see routes/game.ts).
// Reach GOAL metres with at least one life left. The server issues the
// race token and decides whether a finish counts; nothing here is trusted.
(function () {
  var canvas = document.getElementById('gameCanvas');
  if (!canvas) return;
  var ctx = canvas.getContext('2d');
  var W = 360, H = 600;
  var dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = W * dpr; canvas.height = H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  var GOAL = window.GAME_GOAL || 2000;
  var PX = 8;                        // pixels per metre
  var ROAD_L = 30, ROAD_W = 300;
  var LANE_X = [80, 180, 280];
  var LANE_V = [10.5, 10.5, 10.5];   // traffic moves as one convoy (m/s), so rows keep their spacing
  var CAR_Y = 470, CAR_W = 34, CAR_H = 60;
  var COLORS = ['#ef4444', '#f59e0b', '#22c55e', '#a855f7', '#06b6d4', '#ec4899'];

  var overlay = document.getElementById('gameOverlay');
  var ovEmoji = document.getElementById('gOvEmoji');
  var ovTitle = document.getElementById('gOvTitle');
  var ovText = document.getElementById('gOvText');
  var startBtn = document.getElementById('gStart');

  var state = 'ready';               // ready | playing | over
  var token = null, rewardable = false;
  var g = null, last = 0, raf = 0;

  function reset() {
    g = {
      dist: 0, speed: 22, lane: 1, x: LANE_X[1], lives: 3, inv: 0, shake: 0, flash: 0,
      obs: [], nextSpawn: 60, free: 1, t: 0
    };
  }

  // ---- input ---------------------------------------------------------
  function steer(d) {
    if (state !== 'playing') return;
    g.lane = Math.max(0, Math.min(2, g.lane + d));
  }
  canvas.addEventListener('pointerdown', function (e) {
    var r = canvas.getBoundingClientRect();
    steer((e.clientX - r.left) < r.width / 2 ? -1 : 1);
    e.preventDefault();
  });
  document.getElementById('gLeft').addEventListener('pointerdown', function (e) { steer(-1); e.preventDefault(); });
  document.getElementById('gRight').addEventListener('pointerdown', function (e) { steer(1); e.preventDefault(); });
  window.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowLeft' || e.key === 'a' || e.key === 'A') { steer(-1); e.preventDefault(); }
    if (e.key === 'ArrowRight' || e.key === 'd' || e.key === 'D') { steer(1); e.preventDefault(); }
  });

  // ---- simulation ----------------------------------------------------
  // Traffic comes in rows. Every row leaves a gap lane that is at most one
  // lane away from the previous row's gap, and rows are spaced so a lane
  // change always fits in between — so every race can be finished by
  // steering sensibly, no unavoidable crashes.
  function spawnRow() {
    var free = Math.max(0, Math.min(2, g.free + ((Math.random() * 3) | 0) - 1));
    var others = [0, 1, 2].filter(function (l) { return l !== free; });
    var n = Math.random() < 0.35 ? 2 : 1;                 // 1 or 2 cars; the free lane is never used
    others.sort(function () { return Math.random() - 0.5; });
    for (var i = 0; i < n; i++) {
      g.obs.push({ lane: others[i], z: g.nextSpawn, c: COLORS[(Math.random() * COLORS.length) | 0] });
    }
    g.free = free;
    g.nextSpawn += Math.max(30, 58 - g.speed * 0.6 + Math.random() * 12);
  }

  function crash() {
    g.lives--;
    g.inv = 1.4; g.shake = 0.35; g.flash = 0.35;
    g.speed = Math.max(14, g.speed * 0.55);
    if (g.lives <= 0) finish(false);
  }

  function update(dt) {
    g.t += dt;
    var target = 22 + 20 * Math.min(1, g.dist / GOAL);
    g.speed += (target - g.speed) * Math.min(1, dt * 1.4);
    g.dist += g.speed * dt;
    g.x += (LANE_X[g.lane] - g.x) * Math.min(1, dt * 14);
    if (g.inv > 0) g.inv -= dt;
    if (g.shake > 0) g.shake -= dt;
    if (g.flash > 0) g.flash -= dt;

    while (g.dist + 75 >= g.nextSpawn && g.nextSpawn < GOAL - 15) spawnRow();
    for (var i = g.obs.length - 1; i >= 0; i--) {
      var o = g.obs[i];
      o.z += LANE_V[o.lane] * dt;
      var dy = (o.z - g.dist) * PX;
      if (dy < -120) { g.obs.splice(i, 1); continue; }
      if (g.inv <= 0 && Math.abs(dy) < CAR_H - 8 && Math.abs(LANE_X[o.lane] - g.x) < CAR_W - 4) {
        g.obs.splice(i, 1);
        crash();
        if (state !== 'playing') return;
      }
    }
    if (g.dist >= GOAL) finish(true);
  }

  // ---- drawing -------------------------------------------------------
  function rr(x, y, w, h, r, fill) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
    ctx.fillStyle = fill; ctx.fill();
  }

  function car(cx, cy, color, player) {
    if (player) {                                       // headlight glow
      var gr = ctx.createLinearGradient(0, cy - CAR_H / 2, 0, cy - CAR_H / 2 - 150);
      gr.addColorStop(0, 'rgba(255,245,200,.28)'); gr.addColorStop(1, 'rgba(255,245,200,0)');
      ctx.fillStyle = gr;
      ctx.beginPath(); ctx.moveTo(cx - 12, cy - CAR_H / 2); ctx.lineTo(cx - 46, cy - CAR_H / 2 - 150);
      ctx.lineTo(cx + 46, cy - CAR_H / 2 - 150); ctx.lineTo(cx + 12, cy - CAR_H / 2); ctx.fill();
    }
    ctx.fillStyle = '#0a0a0c';                          // wheels
    ctx.fillRect(cx - CAR_W / 2 - 3, cy - 22, 5, 14); ctx.fillRect(cx + CAR_W / 2 - 2, cy - 22, 5, 14);
    ctx.fillRect(cx - CAR_W / 2 - 3, cy + 10, 5, 14); ctx.fillRect(cx + CAR_W / 2 - 2, cy + 10, 5, 14);
    rr(cx - CAR_W / 2, cy - CAR_H / 2, CAR_W, CAR_H, 9, color);
    rr(cx - CAR_W / 2 + 5, cy - 14, CAR_W - 10, 16, 4, 'rgba(10,14,30,.85)');      // windshield
    rr(cx - CAR_W / 2 + 6, cy + 8, CAR_W - 12, 10, 3, 'rgba(10,14,30,.55)');       // rear window
    ctx.fillStyle = player ? '#fff7cf' : '#ffd9d9';
    ctx.fillRect(cx - CAR_W / 2 + 3, cy - CAR_H / 2 + 2, 7, 4); ctx.fillRect(cx + CAR_W / 2 - 10, cy - CAR_H / 2 + 2, 7, 4);
    ctx.fillStyle = '#ff3b3b';
    ctx.fillRect(cx - CAR_W / 2 + 3, cy + CAR_H / 2 - 5, 7, 3); ctx.fillRect(cx + CAR_W / 2 - 10, cy + CAR_H / 2 - 5, 7, 3);
  }

  function draw() {
    var sx = g && g.shake > 0 ? (Math.random() - 0.5) * 8 : 0;
    ctx.save(); ctx.translate(sx, 0);
    ctx.fillStyle = '#0d1a12'; ctx.fillRect(-10, 0, W + 20, H);               // grass
    var off = (g.dist * PX) % 60;
    ctx.fillStyle = '#12301d';
    for (var y = -60 + off; y < H; y += 60) { ctx.fillRect(8, y, 10, 22); ctx.fillRect(W - 18, y + 30, 10, 22); }
    ctx.fillStyle = '#1b1e27'; ctx.fillRect(ROAD_L, 0, ROAD_W, H);            // road
    ctx.fillStyle = '#e5e7eb'; ctx.fillRect(ROAD_L, 0, 4, H); ctx.fillRect(ROAD_L + ROAD_W - 4, 0, 4, H);
    ctx.fillStyle = 'rgba(229,231,235,.6)';
    for (var l = 1; l < 3; l++) for (var d = -60 + off; d < H; d += 60) ctx.fillRect(ROAD_L + l * 100 - 2, d, 4, 30);

    var toFinish = GOAL - g.dist;                                             // finish line
    if (toFinish < 80) {
      var fy = CAR_Y - toFinish * PX;
      for (var k = 0; k < 15; k++) { ctx.fillStyle = k % 2 ? '#fff' : '#111'; ctx.fillRect(ROAD_L + k * 20, fy, 20, 10); ctx.fillStyle = k % 2 ? '#111' : '#fff'; ctx.fillRect(ROAD_L + k * 20, fy + 10, 20, 10); }
    }
    for (var i = 0; i < g.obs.length; i++) {
      var o = g.obs[i], oy = CAR_Y - (o.z - g.dist) * PX;
      if (oy > -80 && oy < H + 80) car(LANE_X[o.lane], oy, o.c, false);
    }
    if (g.inv <= 0 || Math.floor(g.inv * 12) % 2 === 0) car(g.x, CAR_Y, '#3b82f6', true);
    ctx.restore();

    if (g.flash > 0) { ctx.fillStyle = 'rgba(239,68,68,' + Math.min(.35, g.flash) + ')'; ctx.fillRect(0, 0, W, H); }

    // HUD
    ctx.fillStyle = 'rgba(0,0,0,.45)'; ctx.fillRect(0, 0, W, 38);
    ctx.fillStyle = '#334155'; ctx.fillRect(12, 14, 170, 8);
    ctx.fillStyle = '#22c55e'; ctx.fillRect(12, 14, 170 * Math.min(1, g.dist / GOAL), 8);
    ctx.fillStyle = '#e5e7eb'; ctx.font = '600 12px sans-serif'; ctx.textBaseline = 'middle';
    ctx.fillText(Math.min(GOAL, Math.floor(g.dist)) + ' / ' + GOAL + ' m', 190, 18);
    ctx.textAlign = 'right';
    ctx.fillText(Math.round(g.speed * 3.6) + ' km/h', W - 80, 18);
    ctx.fillStyle = '#ef4444'; ctx.font = '16px sans-serif';
    ctx.fillText(new Array(g.lives + 1).join('♥ ').trim() || '', W - 10, 18);
    ctx.textAlign = 'left';
  }

  function loop(now) {
    if (state !== 'playing') return;
    var dt = Math.min(0.05, (now - last) / 1000); last = now;
    update(dt);
    if (state === 'playing') { draw(); raf = requestAnimationFrame(loop); }
  }

  // ---- flow ----------------------------------------------------------
  function showOverlay(emoji, title, text, btn) {
    ovEmoji.textContent = emoji; ovTitle.textContent = title; ovText.textContent = text;
    startBtn.textContent = btn; startBtn.disabled = false; overlay.style.display = 'flex';
  }

  function post(url, body) {
    return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().then(function (d) { d._ok = r.ok; return d; }); });
  }

  function finish(won) {
    state = 'over';
    cancelAnimationFrame(raf);
    draw();
    var t = token; token = null;
    showOverlay(won ? '🏁' : '💥', won ? 'You made it!' : 'Wrecked!', won ? 'Checking your finish…' : 'Out of lives. Give it another go.', 'Race again');
    startBtn.disabled = true;
    post('/api/game/finish', { token: t, won: won }).then(function (d) {
      startBtn.disabled = false;
      if (!won) return;
      if (!d.won) { ovEmoji.textContent = '⚠️'; ovTitle.textContent = 'Finish not accepted'; ovText.textContent = d.error || 'Something looked off with that race.'; return; }
      if (d.reward > 0) {
        ovTitle.textContent = 'You won +' + d.reward + ' JC!';
        ovText.textContent = 'Time ' + (d.timeMs / 1000).toFixed(1) + 's · paid wins today ' + d.paidToday + '/' + d.cap + '.';
        var chip = document.querySelector('.app-topbar-balance');
        if (chip) chip.lastChild.textContent = ' ' + d.balance + ' JC';
      } else {
        ovTitle.textContent = 'Great drive!';
        ovText.textContent = 'Time ' + (d.timeMs / 1000).toFixed(1) + 's. You\'ve hit today\'s ' + d.cap + ' paid wins — keep playing for fun, rewards reset within 24h.';
      }
      var paid = document.getElementById('gPaid'); if (paid) paid.innerHTML = d.paidToday + '<small> / ' + d.cap + '</small>';
      var best = document.getElementById('gBest');
      if (best) { var cur = parseFloat(best.textContent); var nt = d.timeMs / 1000; if (isNaN(cur) || nt < cur) best.textContent = nt.toFixed(1) + 's'; }
    }).catch(function () { startBtn.disabled = false; if (won) ovText.textContent = 'Could not reach the server to record that win.'; });
  }

  startBtn.addEventListener('click', function () {
    startBtn.disabled = true;
    post('/api/game/start').then(function (d) {
      if (!d._ok) { startBtn.disabled = false; ovText.textContent = d.error || 'Could not start a race.'; return; }
      token = d.token; rewardable = d.rewardable;
      reset(); state = 'playing'; overlay.style.display = 'none';
      last = performance.now(); raf = requestAnimationFrame(loop);
    }).catch(function () { startBtn.disabled = false; ovText.textContent = 'Connection problem — try again.'; });
  });

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { cancelAnimationFrame(raf); }
    else if (state === 'playing') { last = performance.now(); raf = requestAnimationFrame(loop); }
  });

  reset(); draw();
})();
