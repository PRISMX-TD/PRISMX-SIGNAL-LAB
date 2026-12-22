// @ts-nocheck
/* 首页影片的引擎：样稿 03 页面样稿/assets/home-film.js（立体行情的渲染器，WebGL2，没有就退成平面 2D）
   和 home-story.js（滚动条就是时间：行情、镜头、价位线）原样搬过来，只改了四处：
   不再挂到 window 上、加了 destroy()（React 卸载时解绑监听、还掉 GL 上下文）、可以直接要平面版、减少动态时也能进收尾镜头。
   之后又在这里直接改过：分辨率慢了自动降、着色器在后台一起编、按真实时间走（见 glPace.ts）。再从样稿生成会盖掉这些。
   Home page film engine, ported verbatim from the sample (home-film.js renderer, WebGL2 with a flat
   2D fallback; home-story.js scroll timeline). Only changes: no window globals, a destroy() for React
   unmount, an explicit flat option, and the closing scene under reduced motion. Edited here since: resolution that drops when slow, background shader
   compile, real-time stepping (glPace.ts). Regenerating from the sample would lose those. */
/* eslint-disable */
import { governor, programs, renderScale } from './glPace'

export interface HomeStoryApi {
  S: Record<string, number>; GO: number[]
  cv(): HTMLCanvasElement
  destroy(): void; size(): void; kick(): void
  variant(k: string, now?: boolean): void
  pos(): number
  go(i: number): void
}
export interface HomeStoryModule {
  make(cv: HTMLCanvasElement, o: Record<string, unknown>): HomeStoryApi | null
  money(v: number): string
  price(y: number): number
  GO: number[]
}
let mod: HomeStoryModule | null = null
export function homeStory(): HomeStoryModule {
  if (mod) return mod
  const H: any = {}
  const g = window
  ;(function () {

  'use strict';
  var HEAD = '#version 300 es\nprecision highp float;\n';
  var VS = HEAD + [
    'layout(location=0) in vec3 aN; layout(location=1) in vec3 aS; layout(location=2) in vec4 iA; layout(location=3) in vec2 iB;',
    'uniform mat4 M; uniform float FL, MI; centroid out vec3 vP, vN; out vec2 vB; centroid out float vH;',
    'void main(){ vec3 h = vec3(iA.w, max(iA.z, 0.002), iA.w); vec3 r = vec3(iA.w, min(iA.w * 0.82, h.y), iA.w);',
    '  vec3 P = vec3(iA.x, iA.y, 0.) + aS * (h - r) + aN * r; vP = P; vN = normalize(aN / r); vB = iB; vH = (P.y - iA.y) / h.y; vec3 Q = P; if (MI < 0.) Q.y = 2. * FL - P.y; gl_Position = M * vec4(Q, 1.); }'
  ].join('\n');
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
    'void main(){ vec3 N = normalize(vN), V = normalize(C - vP), R = reflect(-V, N), T = refract(-V, N, 0.66); float nv = max(dot(N, V), 0.), fr = pow(1. - nv, 5.), dn = vB.x, q = vB.y; vec3 k = near(vP); float d2 = dot(k, k); vec3 L = k / sqrt(d2 + 1e-4), c = vec3(0.), p = vec3(0.);',
    '  if (q < 0.999) { if (dn < 0.5) { c = vec3(0.80, 0.80, 0.82) * (env(vP, R, 0.07) * 0.62 + env(vP, R, 0.5) * 0.46) + fr * 0.15 * env(vP, R, 0.2); c += VIO * LIT * 1.1 * max(dot(N, L), 0.) / (1. + d2 * 0.35); }',
    '    else { c = env(vP, R, 0.02) * (0.085 + 0.9 * fr) + env(vP, T, 0.35) * 0.018 + vec3(0.004, 0.004, 0.006); c += VIO * LIT * 0.5 * pow(max(dot(R, L), 0.), 6.) / (1. + d2 * 0.4); } }',
    '  if (q > 0.001) { float up = dn < 0.5 ? 1. : 0.16, y = smoothstep(-1.1, 1.1, vH); vec3 deep = vec3(0.060, 0.016, 0.50), hot = vec3(0.46, 0.33, 1.55); float rim = pow(1. - nv, 1.7);',
    '    p = mix(deep * 0.55, deep * 1.5, y) + hot * rim * (0.30 + 0.35 * y); p += mix(VIO, hot, 0.5) * env(vP, T, 0.55) * 0.20; p *= LIT * up * mix(0.82, 1.4, clamp((vP.x - A0.x) / max(3., A1.x - A0.x), 0., 1.)); p += env(vP, R, 0.035) * (0.16 + 0.8 * fr); }',
    '  c = mix(c, p, q); c *= fog(vP); c = mix(c, vec3(dot(c, vec3(0.3, 0.5, 0.2))), GY); o = vec4(c, MI < 0. ? vP.y - FL : coc(vP)); }'
  ].join('\n');
  var FV = HEAD + 'layout(location=0) in vec2 p; uniform mat4 M; uniform float FL; uniform vec3 DF; out vec3 vP; void main(){ vP = vec3(p.x * 130. + DF.x, FL, p.y * 60. - 20.); gl_Position = M * vec4(vP, 1.); }';
  var FF = HEAD + LIGHT + [
    '', 'in vec3 vP; uniform sampler2D RA, RB; uniform vec2 R2; out vec4 o;',
    'void main(){ vec2 uv = gl_FragCoord.xy / R2; vec4 a = texture(RA, uv), b = texture(RB, uv); vec3 V = normalize(C - vP); float fr = 0.10 + 0.9 * pow(1. - max(V.y, 0.), 5.), h = b.a; vec3 m = mix(a.rgb, b.rgb, clamp(h * 0.16 + 0.18, 0., 1.)) * exp(-h * 0.085);',
    '  vec3 c = m * fr * 0.85; vec3 q = near(vP); c += mix(VIO, vec3(0.3), GY) * LIT * 0.022 / (1. + dot(q, q) * 0.03); o = vec4(c, 0.); }'
  ].join('\n');
  /* 一条光线：两点之间，亮芯一个多像素宽，外面很淡的一圈；两头可以淡出 */
  var LV = HEAD + 'layout(location=0) in vec2 p; uniform mat4 M; uniform vec4 Q; out vec2 u; void main(){ vec2 d = Q.zw - Q.xy; float l = max(1e-4, length(d)); d /= l; vec2 n = vec2(-d.y, d.x); float t = p.x * 0.5 + 0.5; vec2 P = mix(Q.xy, Q.zw, t) + n * p.y * 0.5; u = vec2(t * l, p.y * 0.5); gl_Position = M * vec4(P, -0.5, 1.); }';
  var LF = HEAD + 'in vec2 u; uniform vec4 K, Q; uniform vec3 E; out vec4 o; void main(){ float e = fwidth(u.y) * 0.75, y = abs(u.y), l = length(Q.zw - Q.xy); float a = 1. - smoothstep(e, e * 2., y); a += exp(-y * 16.) * 0.05 * E.z; a *= smoothstep(0., max(0.001, E.x), u.x) * (1. - smoothstep(l - max(0.001, E.y), l, u.x)); o = vec4(K.rgb * a * K.a, 0.); }';
  /* 一块区域：越靠近目标那一边越亮，很淡 */
  var ZV = HEAD + 'layout(location=0) in vec2 p; uniform mat4 M; uniform vec4 Q; out vec2 u; void main(){ u = p * 0.5 + 0.5; gl_Position = M * vec4(mix(Q.x, Q.z, u.x), mix(Q.y, Q.w, u.y), -0.52, 1.); }';
  var ZF = HEAD + 'in vec2 u; uniform vec4 K; out vec4 o; void main(){ float f = smoothstep(0., 0.2, u.x) * (1. - smoothstep(0.55, 1., u.x)); o = vec4(K.rgb * K.a * u.y * u.y * f, 0.); }';
  var QV = HEAD + 'layout(location=0) in vec2 p; out vec2 u; void main(){ u = p * 0.5 + 0.5; gl_Position = vec4(p, 0., 1.); }';
  var BLUR = HEAD + 'in vec2 u; uniform sampler2D T; uniform vec2 D; out vec4 o; void main(){ vec4 s = texture(T, u) * 0.1964; s += (texture(T, u + D * 1.41) + texture(T, u - D * 1.41)) * 0.2969; s += (texture(T, u + D * 3.29) + texture(T, u - D * 3.29)) * 0.0945; s += (texture(T, u + D * 5.18) + texture(T, u - D * 5.18)) * 0.0104; o = s; }';
  /* 景深：按黄金角撒点，糊的东西才会散到旁边去；清楚的前景不被后面的糊光吃掉 */
  var DOF = HEAD + [
    'in vec2 u; uniform sampler2D T; uniform vec2 PX; uniform float RAD; out vec4 o;',
    'void main(){ vec4 c = texture(T, u); vec3 a = c.rgb; float w = 1., nc = 0., cc = abs(c.a), rot = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) * 6.2831853; for (int i = 0; i < 48; i++) { float f = float(i) + 0.5, r = sqrt(f / 48.) * RAD, t = f * 2.39996323 + rot; vec4 s = textureLod(T, u + vec2(cos(t), sin(t)) * r * PX, 0.); float k = abs(s.a); if (s.a > c.a) k = min(k, cc * 1.6); float m = smoothstep(r - 1.2, r + 1.2, k * RAD); vec3 sc = min(s.rgb, vec3(3.)); a += mix(a / w, sc, m); w += 1.; if (s.a < -0.02) nc += m; }',
    '  o = vec4(a / w, max(cc, min(1., nc / 48. * 2.2))); }'
  ].join('\n');
  /* 第二遍小半径：把撒点留下的圈纹抹平 */
  var DOF2 = HEAD + 'in vec2 u; uniform sampler2D T; uniform vec2 PX; uniform float RAD; out vec4 o; void main(){ vec4 c = texture(T, u), a = c; float r = clamp(c.a, 0., 1.) * RAD * 0.34, w = 1.; for (int i = 0; i < 12; i++) { float f = float(i) + 0.5, q = sqrt(f / 12.) * max(r, 0.01), t = f * 2.39996323; vec4 s = texture(T, u + vec2(cos(t), sin(t)) * q * PX); float m = smoothstep(0.02, 0.1, abs(s.a)); a += mix(c, s, m); w += 1.; } o = vec4(a.rgb / w, c.a); }';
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


  function make(cv, opt) {
    opt = opt || {}; if (opt.flat || /[#&]gl=0/.test(g.location.hash)) return flat(cv);
    var gl = cv.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'high-performance' }); if (!gl) return flat(cv);
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) return null; gl.getExtension('OES_texture_float_linear');
    var P = null, t0 = 0, fadeT = 0, compiled = programs(gl, { s: [VS, FS], f: [FV, FF], l: [LV, LF], z: [ZV, ZF], b: [QV, BLUR], d: [QV, DOF], g: [QV, DOF2], h: [QV, BRI], a: [QV, HALF], e: [QV, FIN] });
    /* 着色器在后台编，编好之前页面照常能用；真的等过就淡入，不突然跳出来。编译失败走 lost()，换成平面版
       Shaders compile in the background; if that took a while the film fades in. A failure goes through lost(), i.e. the flat version */
    function ready() {
      if (P) return true; if (dead) return false; if (!t0) t0 = performance.now();
      try { P = compiled(); } catch (e) { console.warn(e.message); dead = true; if (opt.lost) opt.lost(); return false; }
      if (P && !opt.calm && performance.now() - t0 > 120) fadeT = performance.now(); return !!P;
    }
    var MAXN = 160, ms = mesh(6), vao = gl.createVertexArray(), vb = gl.createBuffer(), ib = gl.createBuffer(), nb = gl.createBuffer(), I = new Float32Array(MAXN * 12), cnt = 0;
    gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, ms.v, gl.STATIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    gl.bindBuffer(gl.ARRAY_BUFFER, nb); gl.bufferData(gl.ARRAY_BUFFER, I.byteLength, gl.DYNAMIC_DRAW); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 24, 0); gl.vertexAttribDivisor(2, 1); gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 24, 16); gl.vertexAttribDivisor(3, 1);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ms.i, gl.STATIC_DRAW); gl.bindVertexArray(null);
    var qa = gl.createVertexArray(), qb = gl.createBuffer(); gl.bindVertexArray(qa); gl.bindBuffer(gl.ARRAY_BUFFER, qb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0); gl.bindVertexArray(null);
    var RT = {}, w = 0, h = 0, W = 0, H = 0, dpr = 1, MS = Math.min(4, gl.getParameter(gl.MAX_SAMPLES)), cam = null, slow = 1, dead = false;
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
      var r = cv.getBoundingClientRect(); w = Math.max(2, Math.round(r.width)); h = Math.max(2, Math.round(r.height)); dpr = renderScale(w, h, slow); W = Math.round(w * dpr); H = Math.round(h * dpr); cv.width = W; cv.height = H;
      for (var k in RT) drop(RT[k]); var a = W >> 1, b = H >> 1, c = W >> 2, d = H >> 2; RT = { m: multi(W, H), c: target(W, H), r: target(a, b, true), r1: target(c, d), r2: target(c, d), f: target(a, b), f1: target(a, b), hf: target(a, b), b1: target(c, d), b2: target(c, d) };
    }
    function camera(F, mir) {
      var v = F.cam, ya = v.yaw + F.px * 0.022 + Math.sin(F.t * 0.11) * 0.016, pi = v.pitch - F.py * 0.010 + Math.sin(F.t * 0.083) * 0.005, T = v.at, ds = v.dist, e = [T[0] - Math.sin(ya) * Math.cos(pi) * ds, T[1] + Math.sin(pi) * ds, T[2] + Math.cos(ya) * Math.cos(pi) * ds];
      var f = norm(sub(T, e)), s = norm(cross(f, [0, 1, 0])), u = cross(s, f), V = new Float32Array([s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0, -dot(s, e), -dot(u, e), dot(f, e), 1]);
      var k = v.unit * ds, zn = 1.2, zf = 190, Pj = new Float32Array([2 * k / w, 0, 0, 0, 0, 2 * k / h, 0, 0, 1 - 2 * v.x, 2 * v.y - 1, -(zf + zn) / (zf - zn), -1, 0, 0, -2 * zf * zn / (zf - zn), 0]), M = mul(Pj, V);
      return { M: M, e: mir ? [e[0], 2 * F.fl - e[1], e[2]] : e, f: f, d: ds };
    }
    function common(p, c, F, m) {
      gl.useProgram(p.p); var u = p.u, at = F.cam.at; if (u.M) gl.uniformMatrix4fv(u.M, false, c.M); if (u.C) gl.uniform3fv(u.C, m ? m.e : c.e); if (u.FL) gl.uniform1f(u.FL, F.fl); if (u.MI) gl.uniform1f(u.MI, m ? -1 : 1); if (u.SW) gl.uniform1f(u.SW, Math.sin(F.t * 0.21) + F.px * 0.35);
      if (u.LIT) gl.uniform1f(u.LIT, F.lit); if (u.GY) gl.uniform1f(u.GY, F.grey || 0); if (u.A0) gl.uniform3fv(u.A0, F.a0); if (u.A1) gl.uniform3fv(u.A1, F.a1); if (u.DF) gl.uniform3fv(u.DF, at); if (u.ZD) gl.uniform3fv(u.ZD, c.f); if (u.CZ) gl.uniform1f(u.CZ, c.d); if (u.AZ) gl.uniform1f(u.AZ, Math.atan2(c.e[0] - at[0], c.e[2] - at[2]));
    }
    function quad(p, to, tx, fn) { gl.bindFramebuffer(gl.FRAMEBUFFER, to ? to.f : null); gl.viewport(0, 0, to ? to.w : W, to ? to.h : H); gl.useProgram(p.p); tx.forEach(function (t, i) { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t[1]); gl.uniform1i(p.u[t[0]], i); }); if (fn) fn(p.u); gl.bindVertexArray(qa); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); }
    function upload(F) {
      var n = Math.min(F.n, MAXN), b = F.bars, i, j = 0; for (i = 0; i < n; i++) { var k = i * 6, o = b[k + 1], c = b[k + 2], hi = b[k + 3], lo = b[k + 4], dn = c < o ? 1 : 0, bh = Math.max(0.12, Math.abs(c - o) / 2); I[j++] = b[k]; I[j++] = (o + c) / 2; I[j++] = bh; I[j++] = 0.29; I[j++] = dn; I[j++] = b[k + 5]; I[j++] = b[k]; I[j++] = (hi + lo) / 2; I[j++] = (hi - lo) / 2; I[j++] = 0.036; I[j++] = dn; I[j++] = b[k + 5]; }
      cnt = n * 2; gl.bindBuffer(gl.ARRAY_BUFFER, nb); gl.bufferSubData(gl.ARRAY_BUFFER, 0, I.subarray(0, j));
    }
    function draw(F) {
      cam = camera(F); if (dead || !P) return; upload(F); var c = cam, m = camera(F, true), fd = 1; if (fadeT) { fd = Math.min(1, (performance.now() - fadeT) / 400); if (fd >= 1) fadeT = 0; } gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true); gl.enable(gl.CULL_FACE); gl.clearColor(0, 0, 0, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, RT.r.f); gl.viewport(0, 0, RT.r.w, RT.r.h); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT); gl.frontFace(gl.CW); common(P.s, c, F, m); gl.bindVertexArray(vao); if (cnt) gl.drawElementsInstanced(gl.TRIANGLES, ms.i.length, gl.UNSIGNED_SHORT, 0, cnt); gl.frontFace(gl.CCW); gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
      quad(P.b, RT.r1, [['T', RT.r.t]], function (u) { gl.uniform2f(u.D, 1.5 / RT.r1.w, 0); }); quad(P.b, RT.r2, [['T', RT.r1.t]], function (u) { gl.uniform2f(u.D, 0, 2.4 / RT.r1.h); }); quad(P.b, RT.r1, [['T', RT.r2.t]], function (u) { gl.uniform2f(u.D, 1.1 / RT.r1.w, 0); }); quad(P.b, RT.r2, [['T', RT.r1.t]], function (u) { gl.uniform2f(u.D, 0, 3.4 / RT.r1.h); });
      gl.bindFramebuffer(gl.FRAMEBUFFER, RT.m.f); gl.viewport(0, 0, W, H); gl.enable(gl.DEPTH_TEST); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      common(P.f, c, F); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, RT.r.t); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, RT.r2.t); gl.uniform1i(P.f.u.RA, 0); gl.uniform1i(P.f.u.RB, 1); gl.uniform2f(P.f.u.R2, W, H); gl.bindVertexArray(qa); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.enable(gl.CULL_FACE); common(P.s, c, F); gl.bindVertexArray(vao); if (cnt) gl.drawElementsInstanced(gl.TRIANGLES, ms.i.length, gl.UNSIGNED_SHORT, 0, cnt); gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND); gl.depthMask(false); gl.blendEquationSeparate(gl.FUNC_ADD, gl.MIN); gl.blendFunc(gl.ONE, gl.ONE); gl.bindVertexArray(qa);
      if (F.zones.length) { common(P.z, c, F); F.zones.forEach(function (z) { if (z.a < 0.002) return; gl.uniform4f(P.z.u.Q, z.x0, z.y0, z.x1, z.y1); gl.uniform4f(P.z.u.K, z.c[0], z.c[1], z.c[2], z.a); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); }); }
      if (F.lines.length) { common(P.l, c, F); F.lines.forEach(function (l) { if (l.a < 0.004) return; gl.uniform4f(P.l.u.Q, l.x0, l.y0, l.x1, l.y1); gl.uniform4f(P.l.u.K, l.c[0], l.c[1], l.c[2], l.a); gl.uniform3f(P.l.u.E, l.f0 || 0, l.f1 || 0, l.g || 0); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); }); }
      gl.depthMask(true); gl.disable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD); gl.disable(gl.DEPTH_TEST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, RT.m.f); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, RT.c.f); gl.blitFramebuffer(0, 0, W, H, 0, 0, W, H, gl.COLOR_BUFFER_BIT, gl.NEAREST); gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_ATTACHMENT]);
      quad(P.a, RT.hf, [['T', RT.c.t]], function (u) { gl.uniform2f(u.PX, 1 / W, 1 / H); });
      quad(P.d, RT.f1, [['T', RT.hf.t]], function (u) { gl.uniform2f(u.PX, 1 / RT.f.w, 1 / RT.f.h); gl.uniform1f(u.RAD, F.cam.blur * dpr / 2); });
      quad(P.g, RT.f, [['T', RT.f1.t]], function (u) { gl.uniform2f(u.PX, 1 / RT.f.w, 1 / RT.f.h); gl.uniform1f(u.RAD, F.cam.blur * dpr / 2); });
      quad(P.h, RT.b1, [['T', RT.f.t]]); quad(P.b, RT.b2, [['T', RT.b1.t]], function (u) { gl.uniform2f(u.D, 1 / RT.b1.w, 0); }); quad(P.b, RT.b1, [['T', RT.b2.t]], function (u) { gl.uniform2f(u.D, 0, 1 / RT.b1.h); });
      [2, 4].forEach(function (k) { quad(P.b, RT.b2, [['T', RT.b1.t]], function (u) { gl.uniform2f(u.D, k / RT.b1.w, 0); }); quad(P.b, RT.b1, [['T', RT.b2.t]], function (u) { gl.uniform2f(u.D, 0, k / RT.b1.h); }); });
      quad(P.e, null, [['T', RT.c.t], ['D', RT.f.t], ['B', RT.b1.t]], function (u) { var s = F.cam.sh; gl.uniform2f(u.PX, 1 / RT.f.w, 1 / RT.f.h); gl.uniform4f(u.SH, s[0], s[1], s[2], 1); gl.uniform1f(u.EX, 1.15 * F.ex); gl.uniform1f(u.AL, (F.al == null ? 1 : F.al) * fd); if (u.TM) gl.uniform1f(u.TM, F.t); });
    }
    function project(x, y, z) { var M = cam.M, q = [0, 0, 0, 0], i; for (i = 0; i < 4; i++) q[i] = M[i] * x + M[4 + i] * y + M[8 + i] * z + M[12 + i]; return [(q[0] / q[3] * 0.5 + 0.5) * w, (0.5 - q[1] / q[3] * 0.5) * h]; }
    cv.addEventListener('webglcontextlost', function (e) { e.preventDefault(); dead = true; if (opt.lost) opt.lost(); });
    size();
    return { gl: true, ready: ready, dispose: function () { dead = true; var x = gl.getExtension('WEBGL_lose_context'); if (x) x.loseContext(); }, draw: draw, project: project, size: size, info: function () { return [W, H, slow]; }, dim: function () { return [w, h]; }, scale: function (k) { slow = k; size(); } };
  }

  /* ══════════ 平面版：没有 WebGL2 的浏览器、地址里带 gl=0 ══════════ */
  function flat(cv) {
    var x = cv.getContext('2d'), w = 0, h = 0, dpr = 1, C = null; if (!x) return null;
    function size() { var r = cv.getBoundingClientRect(); w = Math.max(2, Math.round(r.width)); h = Math.max(2, Math.round(r.height)); dpr = Math.min(2, g.devicePixelRatio || 1); cv.width = w * dpr; cv.height = h * dpr; }
    function px(a) { return C.x * w + (a - C.at[0]) * C.unit; } function py(b) { return C.y * h - (b - C.at[1]) * C.unit; }
    function rgb(c, a) { var m = Math.max(c[0], c[1], c[2], 1e-3); return 'rgba(' + c.map(function (v) { return Math.round(255 * Math.min(1, v / m)); }).join(',') + ',' + Math.min(1, a * Math.min(1, m)).toFixed(3) + ')'; }
    function draw(F) {
      C = F.cam; x.setTransform(dpr, 0, 0, dpr, 0, 0); x.fillStyle = '#000'; x.fillRect(0, 0, w, h); var b = F.bars, i, al = F.ex;
      F.zones.forEach(function (z) { var za = Math.min(0.16, z.a * 5), zg = x.createLinearGradient(0, Math.min(py(z.y0), py(z.y1)), 0, Math.max(py(z.y0), py(z.y1))); zg.addColorStop(0, rgb(z.c, za)); zg.addColorStop(1, rgb(z.c, 0)); x.fillStyle = zg; x.fillRect(px(z.x0), Math.min(py(z.y0), py(z.y1)), px(z.x1) - px(z.x0), Math.abs(py(z.y1) - py(z.y0))); });
      F.lines.forEach(function (l) { x.strokeStyle = rgb(l.c, l.a); x.lineWidth = 1.5; x.beginPath(); x.moveTo(px(l.x0), py(l.y0)); x.lineTo(px(l.x1), py(l.y1)); x.stroke(); });
      for (i = 0; i < F.n; i++) { var k = i * 6, X = px(b[k]); if (X < -30 || X > w + 30) continue; var o = b[k + 1], c = b[k + 2], up = c >= o, v = b[k + 5] > 0.5, bw = C.unit * 0.58, t = py(Math.max(o, c)), hh = Math.max(2, Math.abs(o - c) * C.unit); x.fillStyle = v ? (up ? 'rgba(146,124,255,' + (0.35 + 0.65 * Math.min(1, F.lit)) * al + ')' : 'rgba(75,58,158,' + al + ')') : 'rgba(255,255,255,' + (up ? 0.8 : 0.26) * al + ')'; x.fillRect(X - 0.75, py(b[k + 3]), 1.5, (b[k + 3] - b[k + 4]) * C.unit); x.beginPath(); if (x.roundRect) x.roundRect(X - bw / 2, t, bw, hh, Math.min(bw / 2, hh / 2)); else x.rect(X - bw / 2, t, bw, hh); x.fill(); }
    }
    size(); return { gl: false, ready: function () { return true; }, draw: draw, size: size, project: function (a, b) { return [px(a), py(b)]; }, info: function () { return [w, h, 0]; }, dim: function () { return [w, h]; }, scale: function () {} };
  }
  H.HomeFilm = { make: make };

  })()
  ;(function () {

  'use strict';
  var doc = document;
  function cl(v, a, b) { return v < a ? a : v > b ? b : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function sm(a, b, t) { t = cl((t - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
  function price(y) { return 4196.5 + y; }
  function money(v) { return v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

  /* ───────── 行情：1 个单位 = 1 美元。入场 4,205.50，止损 4,198.50，止盈 4,219.50，盈亏比 1 : 2 ───────── */
  var A = 26, Z = 40, N = 108, EN = 9, SL = 2, TP = 23, FL = 0.1;
  var RUN = { win: [11.2, 10.2, 12.5, 13.7, 12.8, 15.1, 16.4, 15.3, 17.4, 19.1, 18.1, 20.2, 21.6, 20.7, 22.6], loss: [10.6, 9.8, 11.4, 12.1, 10.9, 11.6, 9.7, 8.6, 9.3, 7.4, 6.1, 6.9, 4.6, 3.6, 2.6],
    both: [9.8, 8.9, 10.4, 10.9, 9.7, 8.8, 9.9, 11.0, 10.2, 9.1, 10.0, 9.4, 10.5, 10.1, 7.4], 'void': [10.2, 9.5, 11.1, 12.0, 11.2, 12.6, 13.1, 12.2] };
  var STOPS = [{ at: 6.85, y: EN }, { at: 9.85, y: 13.4 }, { at: 12.85, y: 17 }];   // 走到第几根时止损搬到哪里
  function build() {
    var P = [[0, 20], [5, 14.5], [9, 16.6], [15, 10.4], [19, 11.4], [23, 5.9], [25, 8]], Q = [[41, 22.6], [45, 26.8], [50, 22.4], [55, 25.4], [62, 18.6], [68, 20.4], [76, 27.4], [84, 23.8], [94, 30.4], [108, 26.5]], K = [], seed = 77, i, pv = 20, V = {};
    function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
    function at(R, u) { for (var j = 1; j < R.length; j++) if (u <= R[j][0]) { var a = R[j - 1], b = R[j], t = (u - a[0]) / (b[0] - a[0]); t = t * t * (3 - 2 * t); return a[1] + (b[1] - a[1]) * t; } return R[R.length - 1][1]; }
    function bar(o, c) { if (Math.abs(c - o) < 0.35) c = o + (c < o ? -0.35 : 0.35); return [o, c, Math.max(o, c) + 0.2 + rnd() * 0.8, Math.min(o, c) - 0.2 - rnd() * 0.8]; }
    for (i = 0; i < N; i++) { var c = i === A - 1 ? EN : i < A ? at(P, i + 1) + (rnd() - 0.5) * 1.9 : i <= Z ? RUN.win[i - A] : at(Q, i + 1) + (rnd() - 0.5) * 2.1, b = bar(pv, c); K.push(b); pv = b[1]; }
    K[A - 1][1] = EN; Object.keys(RUN).forEach(function (k) { var p = EN; V[k] = RUN[k].map(function (c) { var b = bar(p, c); p = b[1]; return b; }); });
    V.win[14][2] = TP + 0.35; V.loss[14][3] = SL - 0.4; V.both[14][2] = TP + 0.8; V.both[14][3] = SL - 0.8;
    for (i = 0; i <= Z - A; i++) K[A + i] = V.win[i].slice(); K[Z + 1][0] = K[Z][1];
    return { K: K, V: V };
  }
  /* 一根 K 线走到一半的样子：先探一头，再走另一头，最后收在收盘价 */
  function live(b, f, out) { var o = b[0], c = b[1], h = b[2], l = b[3], up = c >= o, x = up ? l : h, y = up ? h : l, p = f < 0.22 ? lerp(o, x, sm(0, 0.22, f)) : f < 0.78 ? lerp(x, y, sm(0.22, 0.78, f)) : lerp(y, c, sm(0.78, 1, f)); out[0] = o; out[1] = p; out[2] = Math.max(o, p, up ? (f > 0.78 ? h : o) : f > 0.22 ? h : o); out[3] = Math.min(o, p, up ? (f > 0.22 ? l : o) : f > 0.78 ? l : o); return out; }

  /* ───────── 每一段停在哪（单位：屏高） ───────── */
  var S = { sig: 1.35, buy: 2.28, hold: 3.15, shut: 5.2, rule: 6.25, end: 7.35 }, GO = [0, 1.62, 2.5, 3.6, 5.62, 6.75];
  function chap(s) { return s < 0.42 ? 0 : s < 0.98 ? -1 : s < 2.12 ? 1 : s < 3.02 ? 2 : s < 5.16 ? 3 : s < 6.04 ? 4 : 5; }

  /* ───────── 镜头 ───────── */
  function shots(w, h, vh, m) {
    var f = function (o) { return Object.assign({ blur: vh * 0.022, dist: 42, pitch: 0.055, sh: [0.08, 0.93, 0.55] }, o); }, u = vh / 100;
    if (m) {
      var k = Math.min(w / 390, 1.5), y0 = 0.30 * vh / h, o = function (x) { return f(Object.assign({ blur: 10, dist: 48, sh: [0.06, 1.2, 0] }, x)); };
      return { hero: o({ at: [34, 13, 0], x: 0.5, y: 0.66 * vh / h, unit: 11.5 * k, yaw: 0.62 }), sig: o({ at: [31, 11, 0], x: 0.36, y: y0, unit: 10.6 * k, yaw: 0.5 }), buy: o({ at: [32, 12, 0], x: 0.42, y: y0, unit: 11.2 * k, yaw: 0.28 }), hold0: o({ at: [30, 11.5, 0], x: 0.44, y: y0, unit: 11.6 * k, yaw: 0.46 }), hold1: o({ at: [37, 14, 0], x: 0.5, y: y0, unit: 11 * k, yaw: 0.62 }),
        shut: o({ at: [38, 17.5, 0], x: 0.58, y: 0.215 * vh / h, unit: 12.4 * k, yaw: 0.7, dist: 38 }), rule: o({ at: [33, 12.5, 0], x: 0.44, y: y0 * 0.96, unit: 10.4 * k, yaw: 0.16 }), end: o({ at: [N, 25, 0], x: 0.5, y: 0.52 * vh / h, unit: 13.5 * k, yaw: 0.66 }) };
    }
    var wide = w / vh > 1.75, X = w < 1100 ? 0.66 : 0.645;
    return {
      hero: f({ at: [33, 12.6, 0], x: 0.63, y: 0.56, unit: Math.min(3.05 * u, w * 0.0192), yaw: 0.64, sh: [0.08, 0.95, 0.5] }),
      sig: f({ at: [32, 11.2, 0], x: X, y: 0.48, unit: Math.min(2.9 * u, w * 0.0185), yaw: 0.52 }),
      buy: f({ at: [31, 12, 0], x: X - 0.01, y: 0.49, unit: Math.min(3.1 * u, w * 0.0198), yaw: 0.24, pitch: 0.04 }),
      hold0: f({ at: [30, 11.6, 0], x: X - 0.04, y: 0.5, unit: Math.min(3.3 * u, w * 0.021), yaw: 0.5 }),
      hold1: f({ at: [36, 13.6, 0], x: X, y: 0.5, unit: Math.min(3.1 * u, w * 0.0198), yaw: 0.66 }),
      shut: f({ at: [38.4, 18.6, 0], x: X - 0.01, y: 0.44, unit: Math.min(4.4 * u, w * 0.028), yaw: 0.8, dist: 30, pitch: 0.02 }),
      rule: f({ at: [33.5, 12.5, 0], x: X, y: 0.49, unit: Math.min(3.0 * u, w * 0.0192), yaw: 0.12, pitch: 0.03, dist: 46 }),
      end: f({ at: [N - 1, 25.5, 0], x: wide ? 0.68 : 0.66, y: 0.56, unit: Math.min(3.1 * u, w * 0.0198), yaw: 0.66 })
    };
  }
  function mixCam(a, b, t) { var o = {}; ['x', 'y', 'unit', 'yaw', 'pitch', 'dist', 'blur'].forEach(function (k) { o[k] = k === 'unit' || k === 'dist' ? Math.exp(lerp(Math.log(a[k]), Math.log(b[k]), t)) : lerp(a[k], b[k], t); }); o.at = [lerp(a.at[0], b.at[0], t), lerp(a.at[1], b.at[1], t), 0]; o.sh = [lerp(a.sh[0], b.sh[0], t), lerp(a.sh[1], b.sh[1], t), lerp(a.sh[2], b.sh[2], t)]; return o; }

  function make(cv, o) {
    var B = H.HomeFilm.make(cv, { flat: o.flat, calm: o.calm, lost: function () { if (o.lost) o.lost(); } }); if (!B) { var c2 = cv.cloneNode(false); cv.parentNode.replaceChild(c2, cv); cv = c2; B = H.HomeFilm.make(cv, { flat: true }); if (!B) return null; }
    var D = build(), CALM = o.calm, film = o.film, end = o.end, C = null, vh = 0, fw = 0, fh = 0, top = 0, etop = 0, s = 0, sT = 0, e = 0, t = 0, px = 0, py = 0, gx = 0, gy = 0, raf = 0, last = 0, seen = true, ch = null, vk = 'win', cur = D.V.win.map(function (b) { return b.slice().concat(1); }), tw = null, age = 0, gov = B.gl ? governor() : null, warmed = B.ready(), drawn = 0, bars = new Float32Array(160 * 6), tmp = [0, 0, 0, 0], stopAt = -1, stopT = 9, F = { bars: bars, n: 0, lines: [], zones: [], cam: null, lit: 1, a0: [A, EN, 0], a1: [Z, TP - 0.8, 0], fl: FL, t: 0, px: 0, py: 0, ex: 1, al: 1 }, VIO = [0.70, 0.58, 1.7], WHT = [1, 1, 1];
    function isM() { return g.innerWidth <= 760; }
    function size() { B.size(); var d = B.dim(); fw = d[0]; fh = d[1]; vh = o.stage.getBoundingClientRect().height || g.innerHeight; C = shots(fw, fh, vh, isM()); measure(); last = 0; kick(); }
    function measure() { var y = g.pageYOffset; top = film.getBoundingClientRect().top + y; etop = end.getBoundingClientRect().top + y; }
    function read() { var y = g.pageYOffset; sT = cl((y - top) / vh, 0, S.end + 1); e = cl((y + g.innerHeight - etop) / g.innerHeight, 0, 1); }

    /* 判定那一段：换一种结局，同一条信号的 K 线重新走成那个样子 */
    function variant(k, now) {
      if (k === vk) return; vk = k; var to = D.V[k], from = cur.map(function (b) { return b.slice(); }), lastB = to[to.length - 1];
      var goal = cur.map(function (b, i) { return i < to.length ? to[i].concat(1) : [lastB[1], lastB[1], lastB[1], lastB[1], 0]; }); tw = { t: now || CALM ? 1 : 0, from: from, to: goal }; kick();
    }
    function tween(dt) {
      if (!tw) return; tw.t = Math.min(1, tw.t + dt / 1.15); for (var i = 0; i < cur.length; i++) { var k = sm(i * 0.032, i * 0.032 + 0.52, tw.t); for (var j = 0; j < 5; j++) cur[i][j] = lerp(tw.from[i][j], tw.to[i][j], k); } if (tw.t >= 1) tw = null;
    }
    function put(i, b, lit) { var k = F.n * 6; bars[k] = i; bars[k + 1] = b[0]; bars[k + 2] = b[1]; bars[k + 3] = b[2]; bars[k + 4] = b[3]; bars[k + 5] = lit; F.n++; }
    function line(x0, y0, x1, y1, c, a, f0, f1, gl) { F.lines.push({ x0: x0, y0: y0, x1: x1, y1: y1, c: c, a: a, f0: f0 || 0, f1: f1 || 0, g: gl || 0 }); }

    function scene(dt) {
      var i, T, ext, zl, cam, inEnd = e > 0.001 && s >= S.end - 0.2, m = isM();
      F.n = 0; F.lines.length = 0; F.zones.length = 0; F.ex = 1; F.grey = 0; F.al = 1;
      if (inEnd) return last_(dt);
      /* 时间：先倒回去，再往前走 */
      var back = sm(0.14, 0.92, s); back = 1 - Math.pow(1 - back, 1.6); T = s < 1 ? lerp(N, A, back) : lerp(A, Z + 1, cl((s - 3.3) / (S.shut - 0.06 - 3.3), 0, 1));
      var rule = s > 5.9, w = T >= Z + 1 || rule, tr = T - A, pr = EN;
      for (i = 0; i < N; i++) { if (i >= T) break; var b = i >= A && i <= Z ? cur[i - A] : D.K[i]; if (i >= A && i <= Z && b[4] < 0.02) continue; if (T - i < 1) b = live(b, T - i, tmp); if (i > Z && (s > 1 || rule)) break; put(i, b, i >= A && i <= Z ? 1 : 0); if (i >= A && i <= Z) pr = b[1]; }
      /* 价位线：信号一发出，从入场那一根往右长出去 */
      var fire = sm(1.0, 1.34, s), old = 1 - sm(0.1, 0.5, s), xe = m ? Z + 1 : Z + 1.2, x0 = A - 0.55, live_ = s > 3.02 && s < 5.9, done = sm(S.shut - 0.1, S.shut + 0.05, s) * (1 - sm(5.9, 6.2, s));
      ext = s < 1 ? Math.min(Z + 0.5, T + 0.1) : lerp(x0, xe, 1 - Math.pow(1 - fire, 2.2)); var al = s < 1 ? (T > A + 0.5 ? 1 : 0) : Math.min(1, fire * 3), set = sm(2.86, 3.0, s);
      var dim = s > 5.9 ? sm(5.95, 6.25, s) : 0, stp = SL, hot = 0;
      if (al > 0) {
        line(x0, TP, ext, TP, VIO, al * (s < 1 ? 1 : 0.95), s < 1 ? 0 : 0.6, 0, 1); line(x0, EN, ext, EN, WHT, al * (0.46 + 0.3 * set * (1 - dim)), 0, 0);
        F.zones.push({ x0: x0, y0: EN, x1: ext, y1: TP, c: [0.30, 0.17, 1.0], a: 0.016 * al });
        if (live_ || (s >= 5.2 && s <= 5.9)) {   // 止损一级一级往上搬，走过的那几级留着淡淡的痕迹
          var k = -1; for (i = 0; i < STOPS.length; i++) if (tr >= STOPS[i].at) k = i; if (k !== stopAt) { stopAt = k; stopT = 0; } stopT += dt; var pv = k > 0 ? STOPS[k - 1].y : SL, mv = k < 0 ? 1 : CALM ? 1 : 1 - Math.pow(1 - cl(stopT / 0.6, 0, 1), 3); stp = k < 0 ? SL : lerp(pv, STOPS[k].y, mv); hot = k < 0 ? 0 : Math.max(0, 1 - stopT / 1.6);
          var xs = x0; for (i = 0; i <= k; i++) { var yy = i ? STOPS[i - 1].y : SL, xk = A + STOPS[i].at - 0.35; line(xs, yy, xk, yy, WHT, 0.16); line(xk, yy, xk, i === k ? stp : STOPS[i].y, WHT, 0.16); xs = xk; }
          line(xs, stp, ext, stp, WHT, 0.42 + hot * 0.9, 0, 0, hot);
        } else { stopAt = -1; line(x0, SL, ext, SL, WHT, al * 0.3); }
      }
      /* 判定：赢的亮着，输的把灯关掉，但还站在那里 */
      var tone = rule ? { win: 1.15, loss: 0.16, both: 0.16, 'void': 0.3 }[vk] : 1, base = s < 1 ? lerp(1, 0.0, sm(0.5, 0.95, s)) : Math.max(fire * 0.9, 0); F.lit = lerp(F.lit, s < 1 ? Math.max(base, 0) : Math.max(0, base) * (rule ? tone : 1 + done * 0.5), CALM ? 1 : 1 - Math.exp(-dt * 7));
      if (rule) { F.lines.forEach(function (l) { l.a *= vk === 'win' && l.y0 === TP ? 1.1 : 0.75; }); if (vk === 'void' && !tw) line(A + 7.6, RUN.void[7], ext, RUN.void[7], WHT, 0.2, 0, 3); }
      var last2 = s < 1 ? Math.min(T, Z + 1) : T; F.a0 = [A, EN, 0]; F.a1 = [Math.max(A, last2 - 1), s < 1 || w ? (rule ? cur[14][1] : TP - 0.8) : Math.max(EN, pr), 0];
      /* 镜头 */
      var q = [[0.04, C.hero], [0.98, C.sig], [2.0, C.sig], [2.4, C.buy], [3.05, C.buy], [3.5, C.hold0], [4.9, C.hold1], [5.22, C.shut], [5.84, C.shut], [6.2, C.rule], [9, C.rule]]; cam = q[0][1]; for (i = 1; i < q.length; i++) if (s >= q[i - 1][0]) cam = mixCam(q[i - 1][1], q[i][1], sm(q[i - 1][0], q[i][0], s)); F.cam = cam;
      F.px = px; F.py = py; F.t = t; return { T: T, tr: tr, pr: pr, stp: stp, k: stopAt, ext: ext, al: al, set: set, rule: rule, fire: fire, s: s };
    }
    /* 收尾：行情的最右边，三条线已经在等下一根 */
    function last_(dt) {
      var i, p = CALM ? 1 : sm(0.25, 1, e), y = D.K[N - 1][1], x0 = N - 0.55, xe = lerp(x0, N + (isM() ? 9 : 15), 1 - Math.pow(1 - p, 2)); for (i = 62; i < N; i++) put(i, D.K[i], 0);
      var a = 0.5 + 0.5 * p; line(x0, y + 10, xe, y + 10, VIO, a, 0.6, 4, 1); line(x0, y, xe, y, WHT, 0.6 * a, 0, 4); line(x0, y - 5, xe, y - 5, WHT, 0.3 * a, 0, 4); F.zones.push({ x0: x0, y0: y, x1: xe, y1: y + 10, c: [0.30, 0.17, 1.0], a: 0.018 * a });
      F.lit = lerp(F.lit, p, 1 - Math.exp(-dt * 5)); F.a0 = [N, y, 0]; F.a1 = [N + 3, y + 5, 0]; F.cam = mixCam(Object.assign({}, C.end, { at: [C.end.at[0] - 9, C.end.at[1], 0] }), C.end, p); F.px = px; F.py = py; F.t = t; return null;
    }

    function tick(ts) {
      raf = 0; if (gone || !seen || doc.hidden) return; if (!warmed) warmed = B.ready(); var gap = ts - last, dt = Math.min(drawn < 3 ? 0.05 : 0.25, (ts - (last || ts)) / 1000); read();   // 按真实时间走，慢设备也不变成慢动作；头几帧除外 / real time, so slow devices aren't in slow motion; the first frames excepted
      var mv = Math.abs(sT - s) > 0.0006 || !!tw || Math.abs(gx - px) > 0.002 || Math.abs(gy - py) > 0.002 || stopT < 1.7 || age < 1.2 || e > 0.001 && e < 1; if (last && gap < (mv ? 7 : 30)) { raf = g.requestAnimationFrame(tick); return; } 
      if (gov && warmed && mv && last && gap < 400) { var k = gov(gap / 22); if (k) B.scale(k); } last = ts; if (warmed) drawn++;
      if (CALM) s = [0, 0, 1.75, 2.95, 4.75, 5.6, 6.8][[0, 1, 2, 3, 4, 5].indexOf(Math.max(0, chap(sT))) + 1]; else { s += (sT - s) * (1 - Math.exp(-dt * 9)); if (Math.abs(sT - s) < 0.0006) s = sT; }
      if (CALM && sT < 0.7) s = 0; if (CALM && sT >= S.end) s = sT; if (!CALM) t += dt; age += dt; px += (gx - px) * (1 - Math.exp(-dt * 2.6)); py += (gy - py) * (1 - Math.exp(-dt * 2.6)); tween(dt);
      var c = chap(sT), R = scene(dt); B.draw(F); if (o.on) o.on(c, R, B.project, { en: EN, sl: SL, tp: TP, a: A, z: Z, price: price, vk: vk, tw: !!tw, e: e });
      if (!CALM || mv || !warmed) raf = g.requestAnimationFrame(tick);
    }
    function kick() { if (!gone && !raf && seen) raf = g.requestAnimationFrame(tick); }
    function see() { var y = g.pageYOffset, f = film.offsetHeight; measure(); var on = y < top + f + 40 || y + g.innerHeight > etop - 40; if (on !== seen) { seen = on; cv.style.visibility = on ? 'visible' : 'hidden'; last = 0; } kick(); }
    var gone = false, onVis = function () { last = 0; kick(); }, onPtr = function (ev) { if (ev.pointerType && ev.pointerType !== 'mouse') return; gx = ev.clientX / g.innerWidth * 2 - 1; gy = ev.clientY / g.innerHeight * 2 - 1; }, ptr = !CALM && g.matchMedia('(hover: hover)').matches;
    g.addEventListener('scroll', see, { passive: true }); doc.addEventListener('visibilitychange', onVis);
    if (ptr) g.addEventListener('pointermove', onPtr, { passive: true });
    size(); read(); s = sT; see();
    return { B: B, S: S, GO: GO, cv: function () { return cv; }, destroy: function () { gone = true; if (raf) g.cancelAnimationFrame(raf); raf = 0; g.removeEventListener('scroll', see); doc.removeEventListener('visibilitychange', onVis); if (ptr) g.removeEventListener('pointermove', onPtr); if (B.dispose) B.dispose(); }, size: size, kick: kick, variant: variant, pos: function () { return s; }, info: B.info,
      go: function (i) { measure(); g.scrollTo({ top: top + GO[i] * vh, behavior: CALM ? 'auto' : 'smooth' }); } };
  }
  H.HomeStory = { make: make, money: money, price: price, GO: GO };

  })()
  mod = H.HomeStory
  return mod
}
