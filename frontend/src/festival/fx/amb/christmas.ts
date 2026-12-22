// @ts-nocheck
// 圣诞常驻：三层雪 + 顶上一层暖光
// Christmas ambient: three depths of snow under a warm top glow
// 只经 ctx 跟页面打交道（见 env.ts），所以同一份代码能在 Worker 里跑，也能在页面里跑。
// Reaches the page only through ctx (see env.ts), so the same code runs in the worker or on the page.

function mix(a, b, t) { return a + (b - a) * t; }
function rnd(seed) { var s = seed >>> 0; return function () { s = (s + 0x6D2B79F5) >>> 0; var t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

export function ambient(ctx) {
  var c = ctx.canvas, x2 = c.getContext('2d'), W, H, RS, raf = 0, last = 0, t = 0, acc = 0;
  var flakes = [], glow = null, spr = {};
  function sprite(r, kind, col) {
    var s = ctx.mk(), d = Math.ceil(r * 2 + 4); s.width = s.height = d;
    var q = s.getContext('2d'), cx = d / 2;
    if (kind === 'bok') {
      var gr = q.createRadialGradient(cx, cx, 0, cx, cx, r);
      gr.addColorStop(0, 'rgba(' + col + ',.55)'); gr.addColorStop(0.7, 'rgba(' + col + ',.68)'); gr.addColorStop(0.93, 'rgba(' + col + ',.95)'); gr.addColorStop(1, 'rgba(' + col + ',0)');
      q.fillStyle = gr; q.beginPath(); q.arc(cx, cx, r, 0, 6.283); q.fill();
    } else {
      var g2 = q.createRadialGradient(cx, cx, 0, cx, cx, r);
      g2.addColorStop(0, 'rgba(' + col + ',1)'); g2.addColorStop(0.35, 'rgba(' + col + ',.75)'); g2.addColorStop(1, 'rgba(' + col + ',0)');
      q.fillStyle = g2; q.fillRect(0, 0, d, d);
    }
    return s;
  }
  spr.dot = sprite(8, 'dot', '236,241,255'); spr.bc = sprite(48, 'bok', '226,234,255'); spr.bw = sprite(48, 'bok', '255,214,168');
  function seed() {
    var r = rnd(2512), phone = W < 760; flakes = [];
    var L = [
      { n: phone ? 26 : 60, r0: 0.6, r1: 1.2, a0: 0.22, a1: 0.42, v0: 7, v1: 12, par: 0.06, k: 'dot' },
      { n: phone ? 12 : 26, r0: 1.4, r1: 2.3, a0: 0.17, a1: 0.3, v0: 13, v1: 20, par: 0.16, k: 'dot' },
      { n: phone ? 4 : 8, r0: 16, r1: 40, a0: 0.03, a1: 0.06, v0: 18, v1: 27, par: 0.34, k: 'bok' }
    ];
    L.forEach(function (l) {
      for (var i = 0; i < l.n; i++) flakes.push({ x: r() * W, y: r() * H, rad: mix(l.r0, l.r1, r()), a: mix(l.a0, l.a1, r()), vy: mix(l.v0, l.v1, r()), par: l.par, k: l.k, ph: r() * 6.283, warm: l.k === 'bok' && r() < 0.35 });
    });
  }
  function setup(m) {
    W = m.w; H = m.h; RS = Math.min(m.dpr, 1.5);
    c.width = Math.round(W * RS); c.height = Math.round(H * RS);
    glow = ctx.mk(); var gh = Math.min(300, H * 0.4); glow.width = Math.max(2, Math.round(W * RS * 0.5)); glow.height = Math.max(2, Math.round(gh * RS * 0.5));
    var q = glow.getContext('2d'); q.setTransform(glow.width / W, 0, 0, glow.height / gh, 0, 0);
    q.save(); q.translate(W / 2, -gh * 0.12); q.scale(W * 0.62 / gh, 1);
    var gr = q.createRadialGradient(0, 0, 0, 0, 0, gh);
    gr.addColorStop(0, 'rgba(255,186,120,.1)'); gr.addColorStop(0.45, 'rgba(255,160,100,.035)'); gr.addColorStop(1, 'rgba(255,150,90,0)');
    q.fillStyle = gr; q.fillRect(-gh * 2, -gh, gh * 4, gh * 3); q.restore();
    glow.h = gh;
    seed();
  }
  function draw() {
    x2.setTransform(1, 0, 0, 1, 0, 0); x2.clearRect(0, 0, c.width, c.height);
    x2.setTransform(RS, 0, 0, RS, 0, 0);
    x2.globalAlpha = 0.88 + 0.12 * Math.sin(t * 0.45); x2.drawImage(glow, 0, 0, W, glow.h);
    var sy = ctx.scroll();
    for (var i = 0; i < flakes.length; i++) {
      var f = flakes[i], y = ((f.y - sy * f.par) % (H + 100) + H + 100) % (H + 100) - 50, x = f.x + Math.sin(t * 0.23 + f.ph) * (6 + f.rad * 0.8);
      x2.globalAlpha = f.a;
      if (f.k === 'dot') { var d = f.rad * 2.6; x2.drawImage(spr.dot, x - d, y - d, d * 2, d * 2); }
      else { var b = f.rad; x2.drawImage(f.warm ? spr.bw : spr.bc, x - b, y - b, b * 2, b * 2); }
    }
    x2.globalAlpha = 1;
  }
  function step(dt) {
    for (var i = 0; i < flakes.length; i++) { var f = flakes[i]; f.y += f.vy * dt; f.x += (Math.sin(t * 0.17 + f.ph) * 0.4 + 0.3) * f.vy * 0.25 * dt; if (f.x > W + 50) f.x -= W + 100; }
  }
  var pace = ctx.pacer(loop);
  function loop(now) {
    pace.next();
    if (ctx.busy()) { last = now; return; }   /* 弹窗正在长大：先停一下，见 liquid.js hold / a popup is animating: hold */
    var dt = last ? Math.min(0.1, (now - last) / 1000) : 0; last = now; acc += dt;
    if (acc < 1 / 31) return;
    t += acc; step(acc); acc = 0; draw();
  }
  setup(ctx);
  ctx.resize(function (m) { setup(m); draw(); });
      if (ctx.calm) { draw(); ctx.onScroll(draw); }
  else pace.next();
  return function stop() { pace.stop(); };
}
