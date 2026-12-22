// @ts-nocheck
// 春节常驻：慢慢上升的灯笼和金尘
// Spring Festival ambient: slowly rising lanterns and gold motes
// 只经 ctx 跟页面打交道（见 env.ts），所以同一份代码能在 Worker 里跑，也能在页面里跑。
// Reaches the page only through ctx (see env.ts), so the same code runs in the worker or on the page.

function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
function sat(x) { return clamp(x, 0, 1); }
function mix(a, b, t) { return a + (b - a) * t; }
function sstep(a, b, x) { var t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); }
function rng(seed) { var a = seed >>> 0; return function () { a = (a + 0x6D2B79F5) >>> 0; var t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

export function drawLantern2D(c, x, y, R, light, halo) {
  var ry = R * 0.86;
  if (halo) {
    var hg = c.createRadialGradient(x, y + R * 0.1, 0, x, y + R * 0.1, R * 3.2);
    hg.addColorStop(0, 'rgba(255,120,50,' + (0.42 * light) + ')'); hg.addColorStop(0.35, 'rgba(255,80,30,' + (0.12 * light) + ')'); hg.addColorStop(1, 'rgba(255,60,20,0)');
    c.fillStyle = hg; c.fillRect(x - R * 3.2, y - R * 3.1, R * 6.4, R * 6.4);
  }
  /* 流苏 */
  var tg = c.createLinearGradient(0, y + ry, 0, y + ry + R * 1.0);
  tg.addColorStop(0, 'rgba(210,40,40,0.95)'); tg.addColorStop(1, 'rgba(110,8,16,0)');
  c.fillStyle = tg; c.beginPath(); c.moveTo(x - R * 0.06, y + ry + R * 0.12); c.lineTo(x + R * 0.06, y + ry + R * 0.12); c.lineTo(x + R * 0.17, y + ry + R * 0.95); c.lineTo(x - R * 0.17, y + ry + R * 0.95); c.fill();
  /* 绸身 */
  var bg = c.createRadialGradient(x - R * 0.05, y + R * 0.12, 0, x, y + R * 0.05, R * 1.08);
  bg.addColorStop(0, 'rgb(255,226,160)'); bg.addColorStop(0.22, 'rgb(255,150,70)'); bg.addColorStop(0.5, 'rgb(225,50,28)'); bg.addColorStop(0.8, 'rgb(150,12,22)'); bg.addColorStop(1, 'rgb(70,4,10)');
  c.fillStyle = bg; c.beginPath(); c.ellipse(x, y, R, ry, 0, 0, Math.PI * 2); c.fill();
  c.strokeStyle = 'rgba(70,4,12,0.35)'; c.lineWidth = Math.max(0.5, R * 0.035);
  [0.38, 0.72].forEach(function (k) { c.beginPath(); c.ellipse(x, y, R * k, ry, 0, 0, Math.PI * 2); c.stroke(); });
  c.beginPath(); c.moveTo(x, y - ry); c.lineTo(x, y + ry); c.stroke();
  var sh = c.createRadialGradient(x - R * 0.42, y - ry * 0.4, 0, x - R * 0.42, y - ry * 0.4, R * 0.4);
  sh.addColorStop(0, 'rgba(255,240,210,0.22)'); sh.addColorStop(1, 'rgba(255,240,210,0)');
  c.fillStyle = sh; c.fillRect(x - R, y - ry, R, ry);
  /* 金色灯头、灯底 */
  var gg = c.createLinearGradient(x - R * 0.46, 0, x + R * 0.46, 0);
  gg.addColorStop(0, '#5e3e12'); gg.addColorStop(0.3, '#ffe4a0'); gg.addColorStop(0.55, '#d4a046'); gg.addColorStop(1, '#3e2808');
  c.fillStyle = gg;
  c.fillRect(x - R * 0.46, y - ry - R * 0.1, R * 0.92, R * 0.18);
  c.fillRect(x - R * 0.46, y + ry - R * 0.08, R * 0.92, R * 0.18);
}

/* 静态的暖色底雾放到 canvas 的 CSS 背景里，零开销 / the static warm haze is the canvas's CSS background: free */
export const background = 'radial-gradient(60% 38% at 0% 100%, rgba(120,14,18,.16), rgba(120,14,18,0) 70%),'
  + 'radial-gradient(55% 34% at 100% 100%, rgba(120,14,18,.13), rgba(120,14,18,0) 70%),'
  + 'radial-gradient(40% 30% at 50% 110%, rgba(170,90,30,.07), rgba(170,90,30,0) 70%)'

export function ambient(ctx) {
  var cv = ctx.canvas, c = cv.getContext('2d'), W = ctx.w, H = ctx.h, D = ctx.dpr;
  /* 预渲染一盏灯（清晰 + 远处柔焦两种） */
  var SR = 40, sp = ctx.mk(), spb = ctx.mk();
  sp.width = sp.height = spb.width = spb.height = SR * 7;
  drawLantern2D(sp.getContext('2d'), SR * 3.5, SR * 3.2, SR, 1, false);
  var bc = spb.getContext('2d');
  if ('filter' in bc) { bc.filter = 'blur(' + (SR * 0.09).toFixed(1) + 'px)'; bc.drawImage(sp, 0, 0); bc.filter = 'none'; } else bc.drawImage(sp, 0, 0);
  var glow = ctx.mk(); glow.width = glow.height = 128;
  var gc = glow.getContext('2d'), gr = gc.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, 'rgba(255,140,60,0.9)'); gr.addColorStop(0.25, 'rgba(255,90,35,0.32)'); gr.addColorStop(0.6, 'rgba(220,50,20,0.07)'); gr.addColorStop(1, 'rgba(200,40,20,0)');
  gc.fillStyle = gr; gc.fillRect(0, 0, 128, 128);
  var dot = ctx.mk(); dot.width = dot.height = 32;
  var dc = dot.getContext('2d'), dg = dc.createRadialGradient(16, 16, 0, 16, 16, 16);
  dg.addColorStop(0, 'rgba(255,236,190,1)'); dg.addColorStop(0.25, 'rgba(255,200,120,0.55)'); dg.addColorStop(1, 'rgba(255,180,90,0)');
  dc.fillStyle = dg; dc.fillRect(0, 0, 32, 32);

  var R = rng(20270206), lan = [], motes = [];
  function build() {
    lan = []; motes = [];
    var phone = W < 760, nL = phone ? 5 : 9, nM = phone ? 20 : 42;
    for (var i = 0; i < nL; i++) {
      var side = i % 2 ? 1 : 0, far = R();
      /* 主要放在页边；第五、六盏放在中间很远很小，透过玻璃看到一点光 */
      var x = (i === 4 || i === 5) && !phone ? mix(0.3, 0.7, R()) : side ? mix(0.88, 0.985, R()) : mix(0.015, 0.12, R());
      var mid = (i === 4 || i === 5) && !phone;
      lan.push({ x: x * W, y: R() * H * 1.1, r: mid ? mix(4, 6, far) : mix(phone ? 6 : 8, phone ? 11 : 17, far), a: mid ? 0.4 : mix(0.5, 0.78, far),
        v: mix(3.2, 7.5, far) * (mid ? 0.6 : 1), ph: R() * 6.28, sw: mix(0.08, 0.14, R()), amp: mix(4, 10, R()), blur: mid || far < 0.45, s: R() });
    }
    for (var j = 0; j < nM; j++) motes.push({ x: R() * W, y: R() * H, r: mix(0.5, 1.5, R()), v: mix(2, 7, R()), ph: R() * 6.28, a: mix(0.12, 0.42, R()), dr: mix(-3, 3, R()) });
  }
  build();
  var t = 0, last = 0, acc = 0, raf = 0, stopped = false;
  function frame(dt) {
    t += dt;
    c.setTransform(D, 0, 0, D, 0, 0);
    c.clearRect(0, 0, W, H);
    for (var i = 0; i < lan.length; i++) {
      var L = lan[i];
      L.y -= L.v * dt; if (L.y < -L.r * 4) { L.y = H + L.r * 4 + R() * 60; }
      var x = L.x + Math.sin(t * L.sw + L.ph) * L.amp, y = L.y;
      var fl = 0.86 + 0.07 * Math.sin(t * 2.3 + L.ph) + 0.05 * Math.sin(t * 5.1 + L.ph * 2) + 0.03 * Math.sin(t * 9.7 + L.s * 9);
      /* 出入屏幕时淡入淡出 */
      var edge = sstep(-L.r * 3, H * 0.12, y) * (1 - sstep(H * 0.86, H + L.r * 3, y));
      var al = L.a * edge;
      if (al < 0.004) continue;
      c.globalCompositeOperation = 'lighter';
      c.globalAlpha = al * 0.55 * fl;
      var gs = L.r * 7.5; c.drawImage(glow, x - gs / 2, y - gs / 2 + L.r * 0.1, gs, gs);
      c.globalCompositeOperation = 'source-over';
      c.globalAlpha = al * (0.82 + 0.18 * fl);
      var k = L.r / SR, s = SR * 7 * k;
      var rot = Math.sin(t * L.sw * 1.7 + L.ph) * 0.05;
      c.save(); c.translate(x, y - L.r * 0.86); c.rotate(rot); c.translate(-x, -(y - L.r * 0.86));
      c.drawImage(L.blur ? spb : sp, x - SR * 3.5 * k, y - SR * 3.2 * k, s, s);
      c.restore();
    }
    c.globalCompositeOperation = 'lighter';
    for (var j = 0; j < motes.length; j++) {
      var m = motes[j];
      m.y -= m.v * dt; m.x += (m.dr + Math.sin(t * 0.3 + m.ph) * 2) * dt;
      if (m.y < -4) { m.y = H + 4; m.x = R() * W; }
      if (m.x < -4) m.x = W + 4; else if (m.x > W + 4) m.x = -4;
      var tw = 0.55 + 0.45 * Math.sin(t * (0.8 + m.r) + m.ph);
      c.globalAlpha = m.a * tw * (0.35 + 0.65 * sstep(H * 0.05, H * 0.9, m.y));
      var ds = m.r * 5; c.drawImage(dot, m.x - ds / 2, m.y - ds / 2, ds, ds);
    }
    c.globalAlpha = 1; c.globalCompositeOperation = 'source-over';
  }
  function loop(now) {
    if (stopped) return;
    pace.next();
    if (ctx.busy()) { last = now; return; }   /* 弹窗正在长大时先停 / hold while a popup animates */
    var dt = last ? Math.min(0.1, (now - last) / 1000) : 0; last = now;
    acc += dt;
    if (acc < 1 / 31) return;          /* 30 fps 就够了 */
    frame(acc); acc = 0;
  }
  ctx.resize(function (m) { W = m.w; H = m.h; D = m.dpr; build(); frame(0); });
  var pace = ctx.pacer(loop);
  if (ctx.calm) { frame(0); }
  else {
    frame(0);
    pace.next();
  }
  function vis() { last = 0; }
  ctx.onVisible(vis);
  return function () { stopped = true; pace.stop(); };
}
