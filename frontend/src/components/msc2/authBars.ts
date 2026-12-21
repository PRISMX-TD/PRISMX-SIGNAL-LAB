// @ts-nocheck
// 登录页背景：立体的 K 线（WebGL2）。原样搬自样稿 03 页面样稿/assets/auth-bars.js，只把外面那层 IIFE 换成导出函数。
// 没有 WebGL2（Safari 12、老安卓）时 make() 返回 null，由 AuthStage 换成平面版。
// Login backdrop: the 3D candlesticks (WebGL2), ported verbatim from the sample; only the IIFE wrapper became an export.
// Without WebGL2 make() returns null and AuthStage falls back to the flat canvas.
/* ══════════════════════════════════════════════════════════════════════════
   登录注册 · 背景「行情」
   一段真的立体的 K 线：涨是缎面的银，跌是抛光的黑，走到止盈的那一段从里面透出紫光。
   摄影棚的打法：头顶一块柔光箱、侧面一条轮廓光、前面一块大的反光板，灯会很慢地移。
   步骤：地面倒影 → 主画面（抗锯齿）→ 景深 → 一点点辉光 → 调色和细颗粒（压掉暗部色带）。
   没有 WebGL2 的浏览器返回 null，由 auth-stage.js 换成平面的那一版。
   ══════════════════════════════════════════════════════════════════════════ */
export function authBars(g: Window) {
  'use strict';
  var HEAD = '#version 300 es\nprecision highp float;\n';
  /* 胶囊柱：位置 = 角的方向 ×（半边长 − 圆角）+ 法线 × 圆角；横向是整圆，两头的弧固定，怎么拉长都不变形 */
  var VS = HEAD + [
    'layout(location=0) in vec3 aN; layout(location=1) in vec3 aS; layout(location=2) in vec4 iA; layout(location=3) in vec2 iB;',
    'uniform mat4 M; uniform float FL, GR, MI; centroid out vec3 vP, vN; out vec2 vB; centroid out float vH;',
    'void main(){ float g = clamp(GR * 1.9 - iB.y * 0.9, 0., 1.); g = 1. - pow(1. - g, 4.); vec3 h = vec3(iA.w, max(iA.z * g, 0.002), iA.w); vec3 r = vec3(iA.w, min(iA.w * 0.82, h.y), iA.w);',
    '  float yc = mix(FL + h.y, iA.y, g); vec3 P = vec3(iA.x, yc, 0.) + aS * (h - r) + aN * r; vP = P; vN = normalize(aN / r); vB = iB; vH = (P.y - yc) / h.y; vec3 Q = P; if (MI < 0.) Q.y = 2. * FL - P.y; gl_Position = M * vec4(Q, 1.); }'
  ].join('\n');
  /* 灯：按「从镜头看过去的方位」摆。左边一块高的柔光箱是主光，右后方一条细的轮廓光，前面很弱的补光，头顶一块 */
  var LIGHT = [
    'uniform vec3 C, A0, A1, ZD, DF; uniform float FL, SW, LIT, GY, CZ, AZ;',
    'const vec3 VIO = vec3(0.30, 0.17, 1.0);',
    'float bar(float a, float c, float w, float e){ float d = abs(mod(a - c + 3.14159265, 6.2831853) - 3.14159265); return (1. - smoothstep(w - e, w + e, d)) * min(1., w / e); }',
    'vec3 env(vec3 P, vec3 R, float ro){ float a = atan(R.x, R.z) - AZ, k = length(R.xz), sh = SW * 0.16 + (P.x - DF.x) * 0.011, e = 0.05 + ro * 1.5;',
    '  float el = R.y + (P.y - 7.) * 0.020, up = 0.30 + 0.70 * smoothstep(-0.45, 0.35, el);',
    '  vec3 c = vec3(1., 0.985, 0.965) * bar(a, -1.42 + sh, 0.40, e) * 2.5 * up + vec3(0.85, 0.89, 1.) * bar(a, 2.45 + sh * 0.6, 0.20, e) * 2.0 * up + vec3(0.9, 0.92, 1.) * bar(a, 0.95 + sh, 0.30, e + 0.25) * 0.20;',
    '  c *= smoothstep(0.02, 0.35, k); c += vec3(1., 0.99, 0.98) * smoothstep(0.62 - ro * 0.4, 0.86 + ro * 0.2, R.y) * 1.15; return c + vec3(0.011, 0.011, 0.016); }',
    'vec3 near(vec3 P){ vec3 ab = A1 - A0; float t = clamp(dot(P - A0, ab) / dot(ab, ab), 0., 1.); return A0 + ab * t - P; }',
    'float coc(vec3 P){ float z = dot(P - DF, ZD), k = z / max(4., CZ + z); return sign(k) * min(1., max(0., abs(k) - 0.085) * 2.6); }',
    'float fog(vec3 P){ return exp(-max(0., dot(P - DF, ZD) - 6.) * 0.024); }'
  ].join('\n');
  var FS = HEAD + LIGHT + [
    '', 'centroid in vec3 vP, vN; in vec2 vB; centroid in float vH; uniform float MI; out vec4 o;',
    'void main(){ vec3 N = normalize(vN), V = normalize(C - vP), R = reflect(-V, N), T = refract(-V, N, 0.66); float m = vB.x, nv = max(dot(N, V), 0.), fr = pow(1. - nv, 5.); vec3 q = near(vP); float d2 = dot(q, q); vec3 L = q / sqrt(d2 + 1e-4), c;',
    '  if (m < 0.5) { c = vec3(0.80, 0.80, 0.82) * (env(vP, R, 0.07) * 0.62 + env(vP, R, 0.5) * 0.46) + fr * 0.15 * env(vP, R, 0.2); c += VIO * LIT * 1.1 * max(dot(N, L), 0.) / (1. + d2 * 0.35); }',
    '  else if (m < 1.5) { c = env(vP, R, 0.02) * (0.085 + 0.9 * fr) + env(vP, T, 0.35) * 0.018 + vec3(0.004, 0.004, 0.006); c += VIO * LIT * 0.5 * pow(max(dot(R, L), 0.), 6.) / (1. + d2 * 0.4); }',
    '  else { float up = m < 2.5 ? 1. : 0.16, y = smoothstep(-1.1, 1.1, vH); vec3 deep = vec3(0.060, 0.016, 0.50), hot = vec3(0.46, 0.33, 1.55); float rim = pow(1. - nv, 1.7);',
    '    c = mix(deep * 0.55, deep * 1.5, y) + hot * rim * (0.30 + 0.35 * y); c += mix(VIO, hot, 0.5) * env(vP, T, 0.55) * 0.20; c *= LIT * up * mix(0.72, 1.45, clamp((vP.x - A0.x) / (A1.x - A0.x), 0., 1.)); c += env(vP, R, 0.035) * (0.16 + 0.8 * fr); }',
    '  c *= fog(vP); c = mix(c, vec3(dot(c, vec3(0.3, 0.5, 0.2))), GY); o = vec4(c, MI < 0. ? vP.y - FL : coc(vP)); }'
  ].join('\n');
  /* 地面：黑镜面。离地越远的倒影越糊、越暗；紫色那段把光洒在地上 */
  var FV = HEAD + 'layout(location=0) in vec2 p; uniform mat4 M; uniform float FL; out vec3 vP; void main(){ vP = vec3(p.x * 130. + 34., FL, p.y * 60. - 20.); gl_Position = M * vec4(vP, 1.); }';
  var FF = HEAD + LIGHT + [
    '', 'in vec3 vP; uniform sampler2D RA, RB; uniform vec2 R2; out vec4 o;',
    'void main(){ vec2 uv = gl_FragCoord.xy / R2; vec4 a = texture(RA, uv), b = texture(RB, uv); vec3 V = normalize(C - vP); float fr = 0.10 + 0.9 * pow(1. - max(V.y, 0.), 5.), h = b.a; vec3 m = mix(a.rgb, b.rgb, clamp(h * 0.16 + 0.18, 0., 1.)) * exp(-h * 0.085);',
    '  vec3 c = m * fr * 0.85; vec3 q = near(vP); c += mix(VIO, vec3(0.3), GY) * LIT * 0.022 / (1. + dot(q, q) * 0.03); o = vec4(c, 0.); }'
  ].join('\n');
  /* 目标区：入场到止盈之间只有三条细光线：止盈最亮，入场白色，止损最淡；中间一层几乎看不见的紫 */
  var PV = HEAD + 'layout(location=0) in vec2 p; uniform mat4 M; uniform vec4 Q; uniform float Z, GR, FL; out vec2 u; out vec3 vP; void main(){ u = p * 0.5 + 0.5; float g = smoothstep(0.62, 1., GR); vP = vec3(mix(Q.x, Q.z, u.x * g), mix(Q.y, Q.w, u.y), Z); gl_Position = M * vec4(vP, 1.); }';
  var PF = HEAD + LIGHT + [
    '', 'in vec2 u; in vec3 vP; uniform vec4 Q; uniform float KD, GR; out vec4 o;',
    'void main(){ float y = abs(vP.y - Q.y), T = abs(Q.w - Q.y), e = fwidth(vP.y) * 0.75, s = smoothstep(0.62, 1., GR); float top = 1. - smoothstep(e, e * 2., abs(y - T)), bot = 1. - smoothstep(e, e * 2., y), fa = smoothstep(0., 0.45, u.x) * (1. - smoothstep(0.6, 1., u.x));',
    '  vec3 c = KD < 0.5 ? VIO * 0.016 * pow(u.y, 2.) * LIT * fa + vec3(0.70, 0.58, 1.7) * top * LIT + vec3(0.50) * bot : vec3(0.16) * top; c = mix(c, vec3(dot(c, vec3(0.333))), GY); o = vec4(c * s, 0.); }'
  ].join('\n');
  var QV = HEAD + 'layout(location=0) in vec2 p; out vec2 u; void main(){ u = p * 0.5 + 0.5; gl_Position = vec4(p, 0., 1.); }';
  var BLUR = HEAD + 'in vec2 u; uniform sampler2D T; uniform vec2 D; out vec4 o; void main(){ vec4 s = texture(T, u) * 0.1964; s += (texture(T, u + D * 1.41) + texture(T, u - D * 1.41)) * 0.2969; s += (texture(T, u + D * 3.29) + texture(T, u - D * 3.29)) * 0.0945; s += (texture(T, u + D * 5.18) + texture(T, u - D * 5.18)) * 0.0104; o = s; }';
  /* 景深：按黄金角撒点，糊的东西才会散到旁边去；清楚的前景不被后面的糊光吃掉 */
  var DOF = HEAD + [
    'in vec2 u; uniform sampler2D T; uniform vec2 PX; uniform float RAD; out vec4 o;',
    'void main(){ vec4 c = texture(T, u); vec3 a = c.rgb; float w = 1., nc = 0., cc = abs(c.a); for (int i = 0; i < 48; i++) { float f = float(i) + 0.5, r = sqrt(f / 48.) * RAD, t = f * 2.39996323; vec4 s = textureLod(T, u + vec2(cos(t), sin(t)) * r * PX, 0.); float k = abs(s.a); if (s.a > c.a) k = min(k, cc * 1.6); float m = smoothstep(r - 1.2, r + 1.2, k * RAD); vec3 sc = min(s.rgb, vec3(3.)); a += mix(a / w, sc, m); w += 1.; if (s.a < -0.02) nc += m; }',
    '  o = vec4(a / w, max(cc, min(1., nc / 48. * 2.2))); }'
  ].join('\n');
  var HALF = HEAD + 'in vec2 u; uniform sampler2D T; uniform vec2 PX; out vec4 o; void main(){ vec4 a = texture(T, u + PX * vec2(-.5, -.5)), b = texture(T, u + PX * vec2(.5, -.5)), c = texture(T, u + PX * vec2(-.5, .5)), d = texture(T, u + PX * vec2(.5, .5)); vec4 w = 1. / (1. + vec4(max(a.r, a.b), max(b.r, b.b), max(c.r, c.b), max(d.r, d.b))); o = vec4((a.rgb * w.x + b.rgb * w.y + c.rgb * w.z + d.rgb * w.w) / dot(w, vec4(1.)), (a.a + b.a + c.a + d.a) * 0.25); }';
  var BRI = HEAD + 'in vec2 u; uniform sampler2D T; out vec4 o; void main(){ vec3 c = texture(T, u).rgb; float l = max(c.r, max(c.g, c.b)); o = vec4(min(c, vec3(3.)) * smoothstep(0.55, 1.5, l), 1.); }';
  var FIN = HEAD + [
    'in vec2 u; uniform sampler2D T, D, B; uniform vec2 R2, PX; uniform vec4 SH; uniform float EX, AL, TM; out vec4 o;',
    'float h(vec2 p){ vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }',
    'void main(){ vec4 a = texture(T, u), b = (texture(D, u + PX * vec2(-.8, .3)) + texture(D, u + PX * vec2(.8, -.3)) + texture(D, u + PX * vec2(.3, .8)) + texture(D, u + PX * vec2(-.3, -.8))) * 0.25; vec3 c = mix(a.rgb, b.rgb, smoothstep(0.02, 0.16, b.a)); c += texture(B, u).rgb * 0.16; c *= EX;',
    '  c = c * (1. + c / 5.) / (1. + c); c = pow(c, vec3(1. / 2.2)); c = mix(c, c * c * (3. - 2. * c), 0.35);',
    '  vec2 p = vec2(u.x, 1. - u.y); float v = smoothstep(0., SH.x, p.y * SH.w) * (1. - SH.z * smoothstep(SH.y - 0.18, SH.y + 0.1, p.y * SH.w)); c *= mix(0.25, 1., v);',
    '  c += (h(gl_FragCoord.xy + fract(TM) * 61.) + h(gl_FragCoord.yx + 17.) - 1.) * 1.4 / 255.; o = vec4(max(c, 0.) * AL, 1.); }'
  ].join('\n');

  function prog(gl, v, f) {
    var p = gl.createProgram(); [[gl.VERTEX_SHADER, v], [gl.FRAGMENT_SHADER, f]].forEach(function (a) { var s = gl.createShader(a[0]); gl.shaderSource(s, a[1]); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); gl.attachShader(p, s); });
    gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p)); var u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); for (var i = 0; i < n; i++) { var k = gl.getActiveUniform(p, i).name; u[k] = gl.getUniformLocation(p, k); } return { p: p, u: u };
  }
  function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function norm(a) { var l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function mul(a, b) { var o = new Float32Array(16), i, j, k; for (i = 0; i < 4; i++) for (j = 0; j < 4; j++) { var s = 0; for (k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k]; o[i * 4 + j] = s; } return o; }

  /* 六个面，每个面两头各一段圆弧，中间是平的 */
  function mesh(n) {
    var v = [], ix = [], ax = [[0, 1, 2], [1, 2, 0], [2, 0, 1]], L = [], i; for (i = 0; i <= n; i++) L.push([Math.tan(-Math.PI / 4 + Math.PI / 4 * i / n), -1]); for (i = 0; i <= n; i++) L.push([Math.tan(Math.PI / 4 * i / n), 1]);
    ax.forEach(function (a) { [1, -1].forEach(function (sg) { var b0 = v.length / 6, m = L.length; L.forEach(function (p) { L.forEach(function (q) { var d = [0, 0, 0], s = [0, 0, 0]; d[a[0]] = p[0]; d[a[1]] = q[0]; d[a[2]] = sg; s[a[0]] = p[1]; s[a[1]] = q[1]; s[a[2]] = sg; d = norm(d); v.push(d[0], d[1], d[2], s[0], s[1], s[2]); }); });
      for (var y = 0; y < m - 1; y++) for (var x = 0; x < m - 1; x++) { var k = b0 + y * m + x; if (sg > 0) ix.push(k, k + m, k + 1, k + 1, k + m, k + m + 1); else ix.push(k, k + 1, k + m, k + 1, k + m + 1, k + m); } }); });
    return { v: new Float32Array(v), i: new Uint16Array(ix) };
  }

  /* data：{ k:[{o,c,h,l}], a, z, en, tp, sl, fl }，都是画面里的单位；view(w,h) 给出焦点落在哪、每个单位多少像素 */
  function make(cv, data, view, calm, onframe) {
    
    var gl = cv.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'high-performance' }); if (!gl) return null;
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) return null; gl.getExtension('OES_texture_float_linear');
    var P = {}; try { P.s = prog(gl, VS, FS); P.f = prog(gl, FV, FF); P.p = prog(gl, PV, PF); P.b = prog(gl, QV, BLUR); P.d = prog(gl, QV, DOF); P.h = prog(gl, QV, BRI); P.a = prog(gl, QV, HALF); P.e = prog(gl, QV, FIN); } catch (e) { console.warn(e.message); return null; }

    /* 几何 */
    var ms = mesh(6), vao = gl.createVertexArray(), vb = gl.createBuffer(), ib = gl.createBuffer(), nb = gl.createBuffer(), n = data.k.length, I = [];
    data.k.forEach(function (k, i) { var up = k.c >= k.o, m = (i >= data.a && i <= data.z ? 2 : 0) + (up ? 0 : 1), bh = Math.max(0.12, Math.abs(k.c - k.o) / 2), q = i / n; I.push(i, (k.o + k.c) / 2, bh, 0.29, m, q, i, (k.h + k.l) / 2, (k.h - k.l) / 2, 0.036, m, q); });
    gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, ms.v, gl.STATIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    gl.bindBuffer(gl.ARRAY_BUFFER, nb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(I), gl.STATIC_DRAW); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 24, 0); gl.vertexAttribDivisor(2, 1); gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 24, 16); gl.vertexAttribDivisor(3, 1);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ms.i, gl.STATIC_DRAW); gl.bindVertexArray(null);
    var qa = gl.createVertexArray(), qb = gl.createBuffer(); gl.bindVertexArray(qa); gl.bindBuffer(gl.ARRAY_BUFFER, qb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0); gl.bindVertexArray(null);

    var RT = {}, w = 0, h = 0, W = 0, H = 0, MS = Math.min(4, gl.getParameter(gl.MAX_SAMPLES)), vw = null, raf = 0, last = 0, on = !document.hidden, dead = false, dip = 0, cam = null, slow = 1, fr = [];
    var S = { t: 0, gr: calm ? 1 : 0, lit: calm ? 1 : 0, grey: 0, al: calm ? 1 : 0, yaw: 0, zoom: 0, px: 0, py: 0 }, G = { lit: 1, grey: 0, al: 1, yaw: 0, zoom: 0, px: 0, py: 0 };
    function target(ww, hh, depth) {
      var t = gl.createTexture(), f = gl.createFramebuffer(), d = null; gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, ww, hh); [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER].forEach(function (k) { gl.texParameteri(gl.TEXTURE_2D, k, gl.LINEAR); }); [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T].forEach(function (k) { gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE); });
      gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); if (depth) { d = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, d); gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, ww, hh); gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, d); } return { t: t, f: f, d: d, w: ww, h: hh };
    }
    function multi(ww, hh) {
      var f = gl.createFramebuffer(), c = gl.createRenderbuffer(), d = gl.createRenderbuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.bindRenderbuffer(gl.RENDERBUFFER, c); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, MS, gl.RGBA16F, ww, hh); gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, c);
      gl.bindRenderbuffer(gl.RENDERBUFFER, d); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, MS, gl.DEPTH_COMPONENT24, ww, hh); gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, d); return { f: f, c: c, d: d, w: ww, h: hh };
    }
    function drop(o) { if (!o) return; if (o.t) gl.deleteTexture(o.t); if (o.c) gl.deleteRenderbuffer(o.c); if (o.d) gl.deleteRenderbuffer(o.d); gl.deleteFramebuffer(o.f); }
    function size() {
      var r = cv.parentNode.getBoundingClientRect(); w = Math.round(r.width); h = Math.round(r.height); var dpr = Math.min(2, Math.sqrt(3.6e6 * slow / (w * h)));   // 普通屏也按两倍画再缩下来，细线才干净；跑不动就自己降
       W = Math.round(w * dpr); H = Math.round(h * dpr); cv.width = W; cv.height = H; cv.style.height = h + 'px';
      for (var k in RT) drop(RT[k]); var a = W >> 1, b = H >> 1, c = W >> 2, d = H >> 2; RT = { m: multi(W, H), c: target(W, H), r: target(a, b, true), r1: target(c, d), r2: target(c, d), f: target(a, b), hf: target(a, b), b1: target(c, d), b2: target(c, d) };
      vw = view(w, h); vw.dpr = dpr; wake();
    }
    /* 镜头：焦点固定落在画面的某一点上（移轴），所以换屏幕只是换构图，不会变形 */
    function camera(mir) {
      var ya = (vw.yaw + S.yaw + S.px * 0.022 + Math.sin(S.t * 0.11) * 0.018), pi = vw.pitch - S.py * 0.010 + Math.sin(S.t * 0.083) * 0.006, T = vw.at.slice(), ds = vw.dist * (1 - S.zoom * 0.62), e = [T[0] - Math.sin(ya) * Math.cos(pi) * ds, T[1] + Math.sin(pi) * ds, T[2] + Math.cos(ya) * Math.cos(pi) * ds];
      var f = norm(sub(T, e)), s = norm(cross(f, [0, 1, 0])), u = cross(s, f), V = new Float32Array([s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0, -dot(s, e), -dot(u, e), dot(f, e), 1]);
      var k = vw.unit * vw.dist, zn = 1.2, zf = 170, sx = vw.x + (0.5 - vw.x) * S.zoom * 0.6, sy = vw.y + (0.5 - vw.y) * S.zoom * 0.6, Pj = new Float32Array([2 * k / w, 0, 0, 0, 0, 2 * k / h, 0, 0, 1 - 2 * sx, 2 * sy - 1, -(zf + zn) / (zf - zn), -1, 0, 0, -2 * zf * zn / (zf - zn), 0]), M = mul(Pj, V);
      if (mir) return { M: M, e: [e[0], 2 * data.fl - e[1], e[2]] }; return { M: M, e: e, f: f, d: ds };
    }
    function common(p, c, m) {
      gl.useProgram(p.p); var u = p.u; if (u.M) gl.uniformMatrix4fv(u.M, false, c.M); if (u.C) gl.uniform3fv(u.C, m ? m.e : c.e); if (u.FL) gl.uniform1f(u.FL, data.fl); if (u.GR) gl.uniform1f(u.GR, S.gr); if (u.MI) gl.uniform1f(u.MI, m ? -1 : 1); if (u.SW) gl.uniform1f(u.SW, Math.sin(S.t * 0.21) + S.px * 0.35);
      if (u.LIT) gl.uniform1f(u.LIT, S.lit * (1 - 0.75 * S.grey) * (1 - 0.5 * dip)); if (u.GY) gl.uniform1f(u.GY, S.grey); if (u.A0) gl.uniform3f(u.A0, data.a, data.en, 0); if (u.A1) gl.uniform3f(u.A1, data.z, data.tp - 0.8, 0); if (u.DF) gl.uniform3fv(u.DF, vw.at); if (u.ZD) gl.uniform3fv(u.ZD, c.f); if (u.CZ) gl.uniform1f(u.CZ, c.d); if (u.AZ) gl.uniform1f(u.AZ, Math.atan2(c.e[0] - vw.at[0], c.e[2] - vw.at[2]));
    }
    function quad(p, to, tx, fn) { gl.bindFramebuffer(gl.FRAMEBUFFER, to ? to.f : null); gl.viewport(0, 0, to ? to.w : W, to ? to.h : H); gl.useProgram(p.p); tx.forEach(function (t, i) { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t[1]); gl.uniform1i(p.u[t[0]], i); }); if (fn) fn(p.u); gl.bindVertexArray(qa); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); }
    function draw() {
      var c = cam = camera(), m = camera(true), cnt = n * 2; gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.enable(gl.CULL_FACE); gl.clearColor(0, 0, 0, 0);
      /* 倒影 */
      gl.bindFramebuffer(gl.FRAMEBUFFER, RT.r.f); gl.viewport(0, 0, RT.r.w, RT.r.h); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT); gl.frontFace(gl.CW); common(P.s, c, m); gl.bindVertexArray(vao); gl.drawElementsInstanced(gl.TRIANGLES, ms.i.length, gl.UNSIGNED_SHORT, 0, cnt); gl.frontFace(gl.CCW); gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
      quad(P.b, RT.r1, [['T', RT.r.t]], function (u) { gl.uniform2f(u.D, 1.5 / RT.r1.w, 0); }); quad(P.b, RT.r2, [['T', RT.r1.t]], function (u) { gl.uniform2f(u.D, 0, 2.4 / RT.r1.h); }); quad(P.b, RT.r1, [['T', RT.r2.t]], function (u) { gl.uniform2f(u.D, 1.1 / RT.r1.w, 0); }); quad(P.b, RT.r2, [['T', RT.r1.t]], function (u) { gl.uniform2f(u.D, 0, 3.4 / RT.r1.h); });
      /* 主画面 */
      gl.bindFramebuffer(gl.FRAMEBUFFER, RT.m.f); gl.viewport(0, 0, W, H); gl.enable(gl.DEPTH_TEST); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      common(P.f, c); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, RT.r.t); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, RT.r2.t); gl.uniform1i(P.f.u.RA, 0); gl.uniform1i(P.f.u.RB, 1); gl.uniform2f(P.f.u.R2, W, H); gl.bindVertexArray(qa); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.enable(gl.CULL_FACE); common(P.s, c); gl.bindVertexArray(vao); gl.drawElementsInstanced(gl.TRIANGLES, ms.i.length, gl.UNSIGNED_SHORT, 0, cnt); gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND); gl.depthMask(false); gl.blendEquationSeparate(gl.FUNC_ADD, gl.MIN); gl.blendFunc(gl.ONE, gl.ONE); gl.bindVertexArray(qa); [[data.tp, 0], [data.sl, 1]].forEach(function (a) { common(P.p, c); gl.uniform4f(P.p.u.Q, data.a - 0.5, data.en, data.z + 0.5, a[0]); gl.uniform1f(P.p.u.Z, -0.5); gl.uniform1f(P.p.u.KD, a[1]); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); }); gl.depthMask(true); gl.disable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD); gl.disable(gl.DEPTH_TEST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, RT.m.f); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, RT.c.f); gl.blitFramebuffer(0, 0, W, H, 0, 0, W, H, gl.COLOR_BUFFER_BIT, gl.NEAREST); gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_ATTACHMENT]);
      /* 后期 */
      quad(P.a, RT.hf, [['T', RT.c.t]], function (u) { gl.uniform2f(u.PX, 1 / W, 1 / H); });
      quad(P.d, RT.f, [['T', RT.hf.t]], function (u) { gl.uniform2f(u.PX, 1 / RT.f.w, 1 / RT.f.h); gl.uniform1f(u.RAD, vw.blur * vw.dpr / 2 * (1 + S.zoom * 1.6)); });
      quad(P.h, RT.b1, [['T', RT.f.t]]); quad(P.b, RT.b2, [['T', RT.b1.t]], function (u) { gl.uniform2f(u.D, 1 / RT.b1.w, 0); }); quad(P.b, RT.b1, [['T', RT.b2.t]], function (u) { gl.uniform2f(u.D, 0, 1 / RT.b1.h); });
      [2, 4].forEach(function (k) { quad(P.b, RT.b2, [['T', RT.b1.t]], function (u) { gl.uniform2f(u.D, k / RT.b1.w, 0); }); quad(P.b, RT.b1, [['T', RT.b2.t]], function (u) { gl.uniform2f(u.D, 0, k / RT.b1.h); }); });
      quad(P.e, null, [['T', RT.c.t], ['D', RT.f.t], ['B', RT.b1.t]], function (u) { gl.uniform2f(u.PX, 1 / RT.f.w, 1 / RT.f.h); gl.uniform4f(u.SH, vw.sh[0], vw.sh[1], vw.sh[2], h / Math.min(h, g.innerHeight)); gl.uniform1f(u.EX, 1.15 * (1 - 0.45 * S.grey) * (1 - 0.35 * dip)); gl.uniform1f(u.AL, S.al); if (u.TM) gl.uniform1f(u.TM, calm ? 0 : S.t); });
      if (onframe) onframe(project);
    }
    function project(x, y, z) { var M = cam.M, q = [0, 0, 0, 0], i; for (i = 0; i < 4; i++) q[i] = M[i] * x + M[4 + i] * y + M[8 + i] * z + M[12 + i]; return [(q[0] / q[3] * 0.5 + 0.5) * w, (0.5 - q[1] / q[3] * 0.5) * h]; }
    function tick(ts) {
      raf = 0; if (!on || dead) return; var dt = Math.min(0.05, (ts - (last || ts)) / 1000), hot = S.gr < 1 || G.zoom !== S.zoom || dip > 0; if (last && ts - last < (hot ? 12 : 28)) { raf = g.requestAnimationFrame(tick); return; } last = ts;   // 平时 30 帧就够，动的时候才跑满
      if (fr && !calm) { fr.push(dt); if (fr.length === 45) { var av = fr.slice(15).reduce(function (a, b) { return a + b; }, 0) / 30; fr = []; if (av > 0.038 && slow > 0.3) { slow *= 0.55; size(); } else if (S.gr >= 1) fr = null; } }
      var busy = false; [['lit', 2.2], ['grey', 4], ['al', 2.6], ['yaw', 2.2], ['zoom', 3.4], ['px', 2.4], ['py', 2.4]].forEach(function (a) { var k = a[0], d = G[k] - S[k]; if (k === 'lit' && S.gr < 0.8 && d > 0) return; if (Math.abs(d) > 0.0015) { S[k] += d * (calm ? 1 : 1 - Math.exp(-dt * a[1])); busy = true; } else S[k] = G[k]; });
      if (S.gr < 1) S.gr = Math.min(1, S.gr + dt / 2.4); if (dip > 0) dip = Math.max(0, dip - dt * 2.6); if (!calm) S.t += dt; draw(); if (!calm || busy) raf = g.requestAnimationFrame(tick);
    }
    function wake() { if (!raf && on && !dead) raf = g.requestAnimationFrame(tick); }
    cv.addEventListener('webglcontextlost', function (e) { e.preventDefault(); dead = true; });
    function vis() { on = !document.hidden; last = 0; wake(); } document.addEventListener('visibilitychange', vis);
    size(); gl.depthFunc(gl.LEQUAL);
    return { S: S, size: size, info: function () { return [W, H, slow]; }, set: function (o) { for (var k in o) if (k in G) G[k] = o[k]; wake(); }, aim: function (x, y) { if (calm) return; G.px = x; G.py = y; wake(); }, jolt: function () { if (!calm) { dip = 1; wake(); } }, snap: function (o) { for (var k in o) { if (k in S) S[k] = o[k]; if (k in G) G[k] = o[k]; } wake(); }, dim: function () { return [w, h]; }, kill: function () { dead = true; document.removeEventListener('visibilitychange', vis); for (var k in RT) drop(RT[k]); var x = gl.getExtension('WEBGL_lose_context'); if (x) x.loseContext(); } };
  }
  return { make: make };
}
