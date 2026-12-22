// @ts-nocheck
// 万圣节常驻：底边慢雾、偶尔远处的蝙蝠、右上角极淡的月晕
// Halloween ambient: slow ground fog, the odd distant bat, a faint moon glow top right
// 只经 ctx 跟页面打交道（见 env.ts），所以同一份代码能在 Worker 里跑，也能在页面里跑。
// Reaches the page only through ctx (see env.ts), so the same code runs in the worker or on the page.

var TAU = Math.PI * 2;
function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
function sat(x) { return clamp(x, 0, 1); }
function lerp(a, b, t) { return a + (b - a) * t; }
function sstep(a, b, x) { var t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); }
function rngOf(seed) { var a = seed >>> 0; return function () { a = (a + 0x6D2B79F5) >>> 0; var t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/* 蝙蝠剪影（2D，单位：半翼展 = 1），开场和挂饰也用 / bat outline (unit = half a wingspan), shared with the intro and ornaments */
export function batWing(sp, f) {
  var ty = -0.52 * f + 0.02, wy = -0.2 - 0.3 * f;
  return [
    [0.05, -0.08], [0.22 * sp, wy - 0.07], [0.46 * sp, wy], [0.76 * sp, (wy + ty) / 2 - 0.08], [1.0 * sp, ty],
    [0.75 * sp, ty * 0.55 + 0.17], [0.5 * sp, ty * 0.3 + 0.18], [0.27 * sp, ty * 0.12 + 0.2], [0.06, 0.13]
  ];
}
export function batPath(c, f, spread) {
  var w = batWing(spread * (0.86 + 0.14 * Math.cos(f * 1.4)), f), i;
  c.beginPath();
  c.moveTo(w[0][0], w[0][1]);
  c.quadraticCurveTo(w[1][0], w[1][1], w[2][0], w[2][1]);
  c.quadraticCurveTo(w[3][0], w[3][1], w[4][0], w[4][1]);
  for (i = 5; i <= 8; i++) { var a = w[i - 1], b = w[i]; c.quadraticCurveTo((a[0] + b[0]) / 2 - 0.02, (a[1] + b[1]) / 2 - 0.09, b[0], b[1]); }
  c.quadraticCurveTo(0, 0.26, -w[8][0], w[8][1]);
  for (i = 7; i >= 4; i--) { var a2 = w[i + 1], b2 = w[i]; c.quadraticCurveTo(-((a2[0] + b2[0]) / 2 - 0.02), (a2[1] + b2[1]) / 2 - 0.09, -b2[0], b2[1]); }
  c.quadraticCurveTo(-w[3][0], w[3][1], -w[2][0], w[2][1]);
  c.quadraticCurveTo(-w[1][0], w[1][1], -w[0][0], w[0][1]);
  c.lineTo(-0.055, -0.19); c.lineTo(-0.085, -0.3); c.lineTo(-0.03, -0.215); c.lineTo(0.03, -0.215); c.lineTo(0.085, -0.3); c.lineTo(0.055, -0.19);
  c.closePath();
}

function fogTile(mk, w, h, seed, period) {
  var c = mk(); c.width = w; c.height = h;
  var x = c.getContext('2d'), img = x.createImageData(w, h), d = img.data, rnd = rngOf(seed);
  var grids = [], oct = [[period, 0.5], [period * 2, 0.25], [period * 4, 0.15], [period * 8, 0.1]];
  oct.forEach(function (o) { var gw = o[0], gh = Math.max(2, Math.round(gw * h / w)) + 1, a = new Float32Array(gw * gh); for (var i = 0; i < a.length; i++) a[i] = rnd(); grids.push({ gw: gw, gh: gh, a: a, amp: o[1] }); });
  for (var py = 0; py < h; py++) for (var px = 0; px < w; px++) {
    var s = 0;
    for (var k = 0; k < grids.length; k++) {
      var G = grids[k], fx = px / w * G.gw, fy = py / h * (G.gh - 1), ix = Math.floor(fx), iy = Math.floor(fy), ux = fx - ix, uy = fy - iy;
      ux = ux * ux * (3 - 2 * ux); uy = uy * uy * (3 - 2 * uy);
      var x0 = ix % G.gw, x1 = (ix + 1) % G.gw, y1 = Math.min(iy + 1, G.gh - 1);
      var v = lerp(lerp(G.a[iy * G.gw + x0], G.a[iy * G.gw + x1], ux), lerp(G.a[y1 * G.gw + x0], G.a[y1 * G.gw + x1], ux), uy);
      s += v * G.amp;
    }
    var dens = sstep(0.42, 0.85, s), o = (py * w + px) * 4;
    d[o] = 168; d[o + 1] = 166; d[o + 2] = 198; d[o + 3] = Math.round(dens * 255);
  }
  x.putImageData(img, 0, 0);
  return c;
}

export function ambient(ctx) {
  var cv = ctx.canvas, c = cv.getContext('2d'), W = ctx.w, H = ctx.h, DPR = ctx.dpr, small = W < 760;
  var tiles = [fogTile(ctx.mk, 256, 64, 11, 4), fogTile(ctx.mk, 256, 64, 29, 3)], fb = ctx.mk(), fx = fb.getContext('2d');
  var stopped = false, raf = 0, last = 0, acc = 0, t = 0, bats = [], nextBat = 4 + Math.random() * 5;
  function fogH() { return Math.min(H * 0.3, small ? 170 : 250); }
  function sizeFB() { fb.width = Math.max(64, Math.round(W / 3)); fb.height = Math.max(16, Math.round(fogH() / 3)); }
  sizeFB();
  function drawFog() {
    var fw = fb.width, fh = fb.height;
    fx.globalCompositeOperation = 'source-over'; fx.clearRect(0, 0, fw, fh);
    var lay = [[tiles[0], 6, 0.75, 1.0], [tiles[1], -4, 0.6, 1.4]];
    for (var i = 0; i < lay.length; i++) {
      var tl = lay[i], tw = fh * 4 * tl[3], off = ((t * tl[1] / 3) % tw + tw) % tw;
      fx.globalAlpha = tl[2];
      for (var x = -off - tw; x < fw + tw; x += tw) fx.drawImage(tl[0], x, fh * (1 - tl[3]) * 0.5, tw, fh * tl[3]);
    }
    fx.globalAlpha = 1; fx.globalCompositeOperation = 'destination-in';
    var gr = fx.createLinearGradient(0, 0, 0, fh); gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(0.55, 'rgba(0,0,0,.55)'); gr.addColorStop(1, 'rgba(0,0,0,1)');
    fx.fillStyle = gr; fx.fillRect(0, 0, fw, fh);
    var h = fogH();
    c.globalAlpha = 0.26;
    c.drawImage(fb, 0, H - h, W, h);
    c.globalAlpha = 1;
  }
  var glowC = ctx.mk();
  function makeGlow() {
    var r = Math.max(W, H) * 0.32; glowC.width = 256; glowC.height = 256;
    var x = glowC.getContext('2d'), gr = x.createRadialGradient(128, 128, 0, 128, 128, 128);
    gr.addColorStop(0, 'rgba(176,180,220,.045)'); gr.addColorStop(0.4, 'rgba(146,132,255,.018)'); gr.addColorStop(1, 'rgba(146,132,255,0)');
    x.fillStyle = gr; x.fillRect(0, 0, 256, 256);
    glowC.r = r;
  }
  makeGlow();
  function drawGlow() {
    var mx = W * (small ? 0.86 : 0.9), my = H * 0.06, r = glowC.r;
    c.drawImage(glowC, mx - r, my - r, r * 2, r * 2);
  }
  function spawn() {
    var n = Math.random() < 0.35 ? 2 : 1, dir = Math.random() < 0.5 ? 1 : -1, y = H * (0.05 + Math.random() * 0.16), sp = (small ? 110 : 150) + Math.random() * 60;
    for (var i = 0; i < n; i++) bats.push({ x: dir > 0 ? -30 - i * 40 : W + 30 + i * 40, y: y + (Math.random() - 0.5) * 30, vx: dir * sp * (0.9 + Math.random() * 0.2), ph: Math.random() * TAU, s: (small ? 4 : 5) + Math.random() * 2.5, wob: Math.random() * TAU });
  }
  function drawBats(dt) {
    for (var i = bats.length - 1; i >= 0; i--) {
      var b = bats[i];
      b.x += b.vx * dt; b.ph += dt * TAU * 6.5; b.wob += dt;
      var y = b.y + Math.sin(b.wob * 1.3) * 10 + Math.sin(b.wob * 0.5) * 6;
      if (b.x < -60 || b.x > W + 60) { bats.splice(i, 1); continue; }
      c.setTransform(DPR * b.s, 0, 0, DPR * b.s, b.x * DPR, y * DPR);
      c.rotate(Math.cos(b.wob * 1.3) * 0.12);
      c.fillStyle = 'rgba(150,146,190,.22)';
      batPath(c, Math.sin(b.ph), 1); c.fill();
    }
    c.setTransform(DPR, 0, 0, DPR, 0, 0);
  }
  function paint(dt) {
    c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, cv.width, cv.height);
    c.setTransform(DPR, 0, 0, DPR, 0, 0);
    drawGlow(); drawFog(); drawBats(dt);
  }
  ctx.resize(function (m) { W = m.w; H = m.h; DPR = m.dpr; small = W < 760; sizeFB(); makeGlow(); paint(0); });
  if (ctx.calm) { paint(0); return function () { stopped = true; }; }
  function frame(now) {
    if (stopped) return;
    pace.next();
    if (ctx.hidden() || ctx.busy()) { last = 0; return; }   /* 弹窗正在长大时先停 / hold while a popup animates */
    var dt = last ? Math.min(0.1, (now - last) / 1000) : 0; last = now;
    acc += dt; if (acc < (bats.length ? 1 / 30 : 1 / 12)) return;
    var step = acc; acc = 0; t += step;
    nextBat -= step; if (nextBat <= 0) { spawn(); nextBat = 22 + Math.random() * 22; }
    paint(step);
  }
  var pace = ctx.pacer(frame);
  paint(0);
  pace.next();
  return function () { stopped = true; pace.stop(); bats.length = 0; };
}
