// @ts-nocheck
// 新年常驻：底边城市剪影、金尘、远处的小烟花
// New Year ambient: a skyline along the bottom, gold dust, small distant fireworks
// 只经 ctx 跟页面打交道（见 env.ts），所以同一份代码能在 Worker 里跑，也能在页面里跑。
// Reaches the page only through ctx (see env.ts), so the same code runs in the worker or on the page.

function sat(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
function rng(seed) {
  return function () {
    seed = (seed + 0x6D2B79F5) | 0; var t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function ambient(ctx) {
  var c = ctx.canvas, x = c.getContext('2d'), W = ctx.w, H = ctx.h, D = ctx.dpr;
  var R = rng(1231), raf = 0, stopped = false, last = 0, acc = 0, t = 0;
  var mobile = W < 760;
  var band = ctx.mk(), bandH = 0;
  /* 小光点精灵 */
  function sprite(sz, stops) {
    var s = ctx.mk(); s.width = s.height = sz; var y = s.getContext('2d');
    var gr = y.createRadialGradient(sz / 2, sz / 2, 0, sz / 2, sz / 2, sz / 2);
    stops.forEach(function (st) { gr.addColorStop(st[0], st[1]); });
    y.fillStyle = gr; y.fillRect(0, 0, sz, sz); return s;
  }
  var dotGold = sprite(32, [[0, 'rgba(255,236,200,1)'], [0.18, 'rgba(255,200,120,0.85)'], [0.45, 'rgba(255,160,60,0.18)'], [1, 'rgba(255,140,40,0)']]);
  var dotRed = sprite(32, [[0, 'rgba(255,220,210,1)'], [0.18, 'rgba(255,90,70,0.8)'], [0.45, 'rgba(220,40,30,0.16)'], [1, 'rgba(200,30,20,0)']]);
  var dotViolet = sprite(32, [[0, 'rgba(235,230,255,1)'], [0.18, 'rgba(160,145,255,0.8)'], [0.45, 'rgba(110,80,240,0.16)'], [1, 'rgba(92,40,240,0)']]);
  var halo = sprite(128, [[0, 'rgba(255,190,110,0.5)'], [0.35, 'rgba(255,160,80,0.12)'], [1, 'rgba(255,140,60,0)']]);

  /* 底边城市剪影：先铺一层暖色天光，再用纯黑楼群挖出剪影，点几粒窗灯 */
  function buildBand() {
    bandH = Math.round(H * (mobile ? 0.13 : 0.16));
    band.width = Math.round(W * D); band.height = Math.round(bandH * D);
    var y = band.getContext('2d'); y.setTransform(D, 0, 0, D, 0, 0); y.clearRect(0, 0, W, bandH);
    var gr = y.createLinearGradient(0, 0, 0, bandH);
    gr.addColorStop(0, 'rgba(120,70,40,0)'); gr.addColorStop(0.55, 'rgba(120,70,40,0.05)'); gr.addColorStop(1, 'rgba(150,90,50,0.11)');
    y.fillStyle = gr; y.fillRect(0, 0, W, bandH);
    var vg = y.createLinearGradient(0, 0, 0, bandH);
    vg.addColorStop(0, 'rgba(92,40,240,0)'); vg.addColorStop(1, 'rgba(92,40,240,0.04)');
    y.fillStyle = vg; y.fillRect(0, 0, W, bandH);
    var r = rng(77);
    [[0.55, 9, 0.5], [0.85, 14, 1]].forEach(function (Lr, li) {
      var xx = -5;
      while (xx < W) {
        var bw = Lr[1] * (0.7 + r() * 1.2), side = Math.min(1, Math.abs(xx / W - 0.5) * 2.4);
        var bh = bandH * Lr[0] * (0.25 + 0.75 * Math.pow(r(), 1.4)) * (0.55 + 0.45 * side);
        y.fillStyle = li ? '#000' : 'rgba(3,3,6,1)';
        y.fillRect(xx, bandH - bh, bw, bh + 1);
        /* 窗灯 */
        for (var wy = bandH - bh + 3; wy < bandH - 2; wy += 3.2) for (var wx = xx + 1.6; wx < xx + bw - 1.2; wx += 2.6) {
          if (r() < (li ? 0.12 : 0.08)) {
            var wc = r() < 0.85 ? '255,190,120' : '190,210,255';
            y.fillStyle = 'rgba(' + wc + ',' + (li ? 0.10 + r() * 0.18 : 0.06 + r() * 0.08).toFixed(3) + ')';
            y.fillRect(wx, wy, li ? 1 : 0.8, li ? 1 : 0.8);
          }
        }
        xx += bw + (r() < 0.2 ? r() * 6 : 0.6);
      }
    });
  }
  /* 金尘 */
  var dust = [];
  function makeDust() {
    dust = []; var cnt = mobile ? 16 : 34;
    for (var i = 0; i < cnt; i++) dust.push({ x: R() * W, y: R() * H, vy: -(2 + R() * 4), ph: R() * 6.28, sp: 0.3 + R() * 0.5, s: 0.6 + R() * 1.1, a: 0.1 + R() * 0.2 });
  }
  /* 远处的小烟花 */
  var shows = [], nextAt = 2.2;
  /* 位置由页面来挑（要看那一点有没有露出背景），见 env.ts 的 spot；页面里跑时当场就有答案
     The page picks the place (it must look at the DOM), see spot in env.ts; on the page the answer is immediate */
  function newShow(force, then) {
    ctx.spot(function () {
      var side = R() < 0.5;
      return [side ? W * R() * 0.3 : W * (1 - R() * 0.3), H * (0.42 + R() * 0.5)];
    }, 24, function (x0, y0, ok) {
      if (stopped || (!ok && !force)) { then(false); return; }
      var pal = R(), spr = pal < 0.7 ? dotGold : pal < 0.86 ? dotRed : dotViolet;
      var rad = (mobile ? 24 : 30) + R() * (mobile ? 14 : 22), cnt = 34 + (R() * 22 | 0), st = [];
      for (var i = 0; i < cnt; i++) { var a = i / cnt * 6.283 + R() * 0.2, u = 0.82 + R() * 0.18; st.push([Math.cos(a) * u, Math.sin(a) * u * (0.9 + R() * 0.1)]); }
      shows.push({ x: x0, y: y0, r: rad, t0: force ? -0.75 : t, dur: 2.8, st: st, spr: spr, k: 1 });
      then(true);
    });
  }
  function drawShow(s, now) {
    var a = now - s.t0, q = a / s.dur; if (q < 0 || q > 1) return;
    var env = sat(a / 0.08) * Math.pow(1 - q, 1.7) * s.k;
    x.globalAlpha = 0.14 * env * (1 - sat(a / 0.6)) + 0.04 * env;
    var hs = s.r * 3.2; x.drawImage(halo, s.x - hs / 2, s.y - hs / 2, hs, hs);
    var ex = 1 - Math.exp(-a * 2.6), droop = 6 * a * a;
    for (var i = 0; i < s.st.length; i++) {
      var p = s.st[i];
      for (var tr = 0; tr < 3; tr++) {
        var aa = Math.max(0, a - tr * 0.06), ee = 1 - Math.exp(-aa * 2.6), dd = 6 * aa * aa;
        var px = s.x + p[0] * s.r * ee, py = s.y - p[1] * s.r * ee + dd;
        var sz = (tr ? 4 - tr * 0.8 : 5.2) * (1 - q * 0.4);
        x.globalAlpha = env * (tr ? 0.3 / tr : 0.8) * (0.75 + 0.25 * Math.sin(a * 18 + i));
        x.drawImage(s.spr, px - sz / 2, py - sz / 2, sz, sz);
      }
    }
  }
  function draw(now, still) {
    x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, c.width, c.height);
    x.setTransform(D, 0, 0, D, 0, 0);
    x.globalCompositeOperation = 'source-over'; x.globalAlpha = 1;
    x.drawImage(band, 0, 0, band.width, band.height, 0, H - bandH, W, bandH);
    x.globalCompositeOperation = 'lighter';
    for (var i = 0; i < shows.length; i++) drawShow(shows[i], now);
    for (i = 0; i < dust.length; i++) {
      var d = dust[i], tw = 0.55 + 0.45 * Math.sin(now * d.sp * 2 + d.ph);
      var sx = d.x + Math.sin(now * 0.21 + d.ph) * 12, sz = d.s * 4.2;
      x.globalAlpha = d.a * tw; x.drawImage(dotGold, sx - sz / 2, d.y - sz / 2, sz, sz);
    }
    x.globalAlpha = 1; x.globalCompositeOperation = 'source-over';
  }
  function step(dt) {
    t += dt;
    for (var i = 0; i < dust.length; i++) { var d = dust[i]; d.y += d.vy * dt; if (d.y < -10) { d.y = H + 10; d.x = R() * W; } }
    if (t >= nextAt) { nextAt = Infinity; newShow(false, function (ok) { nextAt = ok ? t + 7 + R() * 7 : t + 1.5; }); }
    shows = shows.filter(function (s) { return t - s.t0 < s.dur; });
  }
  function loop(now) {
    if (stopped) return;
    pace.next();
    if (ctx.busy()) { last = now; return; }   /* 弹窗正在长大时先停 / hold while a popup animates */
    if (ctx.covered() && t > 1.2) { last = now; return; }   /* 开场整屏盖着，画了也看不见，把显卡让给它 / fully covered by the intro */
    if (!last) last = now;
    var dt = Math.min(0.1, (now - last) / 1000); last = now; acc += dt;
    if (acc < 1 / 31) return;
    step(acc); acc = 0; draw(t, false);
  }
  var pace = ctx.pacer(loop);
  buildBand(); makeDust();
  if (ctx.calm) {
    newShow(true, function () { draw(0, true); });
  } else pace.next();
  ctx.resize(function (m) {
    W = m.w; H = m.h; D = m.dpr; mobile = W < 760; buildBand(); makeDust();
    if (ctx.calm) { shows = []; newShow(true, function () { draw(0, true); }); }
  });
  function onVis() { last = 0; }
  ctx.onVisible(onVis);
  return function () { stopped = true; pace.stop(); };
}
