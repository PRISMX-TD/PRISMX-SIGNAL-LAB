// @ts-nocheck
// 节日特效：midautumn。从样稿 02 仪表盘样稿/assets/fx/fx-midautumn.js 移植，样稿用 SLFX.register 注册，这里接住它、作为默认导出。
// Festival effect: midautumn, ported from the design sample; the sample registers through SLFX.register, caught here.
import type { FxDef } from './core'
import { pacer } from './pace'
import { veil, warmUp } from './warm'

const w = window as any
const prev = w.SLFX
let DEF: FxDef = {}
w.SLFX = { register: (_k: string, d: FxDef) => { DEF = d } };

/* 中秋 · 月圆人团圆
   开场：WebGL2。一轮满月（烘焙的月面贴图：真实位置的月海、多尺度撞击坑、第谷/哥白尼辐射纹、Lommel-Seeliger 光照 + 临边昏暗）
   从薄云后升起；三层体积感云被月光从侧面照亮出银边；22° 月晕；桂花带景深飘过；镜头缓推；月海里隐约现出玉兔；
   「月圆人团圆」金色衬线字逐字显影；最后月亮收成一枚小月，划弧飞到 Logo，变成那里的挂饰。
   常驻：右上角一轮低亮度的月亮 + 月晕，几缕被月光照亮的薄云慢慢飘，偶尔几朵桂花落下（30 fps）。
   挂饰：Logo 角上的小月、铃铛上的桂花枝、头像旁的月饼纹小印、页脚顶上的一线祥云、手机底栏当前页上的一朵桂花。 */
(function (g) {
  'use strict';
  if (!g.SLFX) return;
  var doc = g.document, P = 'fxmidautumn-';

  /* ───────────────────────── 公共 GLSL ───────────────────────── */
  /* 循环次数都乘 uK（恒为 1）：次数写死的话，Windows 的着色器编译器会把循环全部展开，月面这段第一次要编译十几秒。
     Every loop count is multiplied by uK (always 1): with constant counts the Windows shader compiler unrolls
     everything, and the moon shader's first compile takes well over ten seconds. */
  var NOISE = [
    'float h13(vec3 p){p=fract(p*.1031);p+=dot(p,p.zyx+31.32);return fract((p.x+p.y)*p.z);}',
    'vec3 h33(vec3 p){p=fract(p*vec3(.1031,.1030,.0973));p+=dot(p,p.yxz+33.33);return fract((p.xxy+p.yxx)*p.zyx);}',
    'float vn(vec3 p){vec3 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);',
    ' return mix(mix(mix(h13(i),h13(i+vec3(1,0,0)),f.x),mix(h13(i+vec3(0,1,0)),h13(i+vec3(1,1,0)),f.x),f.y),',
    '  mix(mix(h13(i+vec3(0,0,1)),h13(i+vec3(1,0,1)),f.x),mix(h13(i+vec3(0,1,1)),h13(i+vec3(1,1,1)),f.x),f.y),f.z);}',
    'float fbm(vec3 p,int oc){float a=.5,s=0.;for(int i=0;i<oc*uK;i++){s+=a*vn(p);p=p*2.07+vec3(3.1,1.7,5.3);a*=.5;}return s;}'
  ].join('\n');

  var VS_QUAD = '#version 300 es\nlayout(location=0) in vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';

  /* 月面贴图：R 反照率，G 高度，B 玉兔遮罩。坐标 q ∈ [-1,1]²，y 朝上（北在上） */
  var FS_MOONMAP = '#version 300 es\nprecision highp float;out vec4 o;uniform float uN;uniform int uK;\n' + NOISE + '\n' + [
    'vec2 crat(vec3 p,float sc,float dens,float sd){vec3 q=p*sc,i=floor(q),f=fract(q);float h=0.,a=0.;',
    ' for(int z=-uK;z<=uK;z++)for(int y=-uK;y<=uK;y++)for(int x=-uK;x<=uK;x++){',
    '  vec3 c=i+vec3(x,y,z);vec3 r=h33(c+sd*17.31);if(r.x>dens)continue;',
    '  vec3 fp=vec3(x,y,z)+h33(c*1.37+sd*5.1);float rad=.14+.32*r.y*r.y;float d=length(f-fp)/rad;if(d>2.6)continue;',
    '  float bowl=d<1.?(d*d-1.):0.;float rim=exp(-pow((d-1.)/.24,2.))*.5;float ej=d>1.?exp(-(d-1.)*2.4)*.12:0.;',
    '  h+=(bowl*.85+rim+ej)*rad/sc;float fresh=step(.84,r.z);',
    '  a+=fresh*(d<1.15?.16*(1.-d*.35):exp(-(d-1.15)*2.2)*.10)-(1.-fresh)*(d<.85?.035:0.);}',
    ' return vec2(h,a);}',
    'float rays(vec3 n,vec2 cq,float sz,float len,float sd){vec3 c=vec3(cq,sqrt(max(0.,1.-dot(cq,cq))));',
    ' float cd=clamp(dot(n,c),-1.,1.);float d=acos(cd);vec3 t=n-c*cd;',
    ' vec3 u=normalize(cross(c,vec3(0.,1.,0.)));vec3 v=cross(c,u);float an=atan(dot(t,v),dot(t,u));vec3 dir=vec3(cos(an),sin(an),sd);',
    ' float st=smoothstep(.55,.98,vn(dir*vec3(19.,19.,1.)))*.6+smoothstep(.6,1.,vn(dir*vec3(47.,47.,1.)+3.))*.45;',
    ' float fall=exp(-d/len)*smoothstep(sz*.7,sz*1.7,d);float br=smoothstep(.25,.85,fbm(n*18.+sd,3));',
    ' float core=exp(-pow(d/(sz*1.25),2.));float dark=exp(-pow(d/(sz*.55),2.));',
    ' return st*fall*br+core*.9-dark*.25;}',
    'float sdE(vec2 p,vec2 c,vec2 r,float a){p-=c;float cs=cos(a),sn=sin(a);p=mat2(cs,sn,-sn,cs)*p;float k=length(p/r);return (k-1.)*min(r.x,r.y);}',
    'float sdC(vec2 p,vec2 a,vec2 b,float r){vec2 pa=p-a,ba=b-a;float h=clamp(dot(pa,ba)/dot(ba,ba),0.,1.);return length(pa-ba*h)-r;}',
    'float smin(float a,float b,float k){float h=clamp(.5+.5*(b-a)/k,0.,1.);return mix(b,a,h)-k*h*(1.-h);}',
    'float rabbit(vec2 p){',
    ' float d=sdE(p,vec2(.28,-.08),vec2(.15,.22),-.35);',
    ' d=smin(d,length(p-vec2(.33,-.25))-.14,.05);',
    ' d=smin(d,sdE(p,vec2(.22,-.38),vec2(.12,.035),0.),.04);',
    ' d=smin(d,sdE(p,vec2(.17,.20),vec2(.095,.08),-.3),.05);',
    ' d=smin(d,length(p-vec2(.09,.17))-.05,.03);',
    ' d=smin(d,sdE(p,vec2(.29,.40),vec2(.034,.18),.55),.03);',
    ' d=smin(d,sdE(p,vec2(.20,.42),vec2(.03,.17),.22),.03);',
    ' d=smin(d,length(p-vec2(.44,-.18))-.045,.02);',
    ' d=smin(d,sdC(p,vec2(.20,.02),vec2(.04,-.02),.035),.03);',
    ' d=min(d,sdC(p,vec2(.02,.14),vec2(0.,-.27),.02));',
    ' vec2 m=p-vec2(-.02,-.36);m.x/=1.+m.y*2.;vec2 mq=abs(m)-vec2(.09,.065);d=min(d,length(max(mq,0.))+min(max(mq.x,mq.y),0.)-.012);',
    ' d=min(d,sdE(p,vec2(-.02,-.29),vec2(.12,.025),0.));',
    ' return d;}',
    'void main(){vec2 q=gl_FragCoord.xy/uN*2.-1.;float r2=dot(q,q);',
    ' vec3 n=r2<1.?vec3(q,sqrt(1.-r2)):vec3(normalize(q)*.999,.04);',
    ' const int NB=16;vec4 B[NB]=vec4[NB](',
    '  vec4(-.62,.12,.26,.48),vec4(-.47,-.13,.21,.25),vec4(-.30,.46,.28,.22),vec4(-.05,.74,.42,.075),',
    '  vec4(.22,.72,.22,.06),vec4(.20,.42,.16,.15),vec4(.36,.14,.20,.17),vec4(.27,.01,.12,.10),',
    '  vec4(.72,.30,.11,.10),vec4(.62,-.12,.12,.17),vec4(.40,-.27,.08,.08),vec4(-.20,-.38,.18,.15),',
    '  vec4(-.52,-.38,.09,.09),vec4(.02,.24,.07,.06),vec4(-.28,-.05,.14,.12),vec4(.0,.04,.06,.05));',
    ' float T[NB]=float[NB](.20,.23,.18,.22,.22,.24,.14,.16,.15,.19,.20,.21,.19,.23,.24,.22);float tw=0.,ts=0.;\n float wob=fbm(n*3.2,5)-.5;float wob2=fbm(n*11.,4)-.5;float mar=0.;',
    ' vec2 qw=q+(vec2(fbm(n*2.3+1.,5),fbm(n*2.3+9.,5))-.5)*.30+(vec2(fbm(n*7.+3.,3),fbm(n*7.+13.,3))-.5)*.08;\n for(int i=0;i<NB*uK;i++){vec2 d=(qw-B[i].xy)/B[i].zw;float e=length(d)+wob*.35+wob2*.30+(fbm(n*26.,3)-.5)*.16;float w=smoothstep(1.0,.84,e)*(.82+.18*smoothstep(.84,.4,e));mar=max(mar,w);tw+=w;ts+=w*T[i];}',
    ' float hi=.66+(fbm(n*3.5,6)-.5)*.95+(fbm(n*13.+4.,4)-.5)*.38+(fbm(n*40.,3)-.5)*.14;float ma=ts/max(tw,1e-3)*.92+(fbm(n*7.+7.,5)-.5)*.34+(fbm(n*26.,3)-.5)*.06;',
    ' float alb=mix(hi,ma,mar*.93);float hgt=(fbm(n*12.,6)-.5)*.018*(1.-.7*mar);',
    ' vec2 c;float cm=1.-.62*mar;',
    ' const vec4 CR[5]=vec4[5](vec4(4.,.32,1.,1.),vec4(9.,.36,2.,1.),vec4(20.,.30,3.,.8),vec4(44.,.26,4.,.6),vec4(95.,.3,5.,.4));',
    ' for(int i=0;i<5*uK;i++){c=crat(n,CR[i].x,CR[i].y,CR[i].z);hgt+=c.x*(i==4?cm*.8+.2:cm);alb+=c.y*(i==4?1.:cm)*CR[i].w;}',
    ' const vec4 RA[6]=vec4[6](vec4(-.13,-.72,.028,.55),vec4(-.33,.18,.032,.22),vec4(-.62,.14,.018,.14),vec4(-.73,.40,.013,.06),vec4(.66,.27,.012,.10),vec4(.05,-.42,.014,.09));',
    ' const float RW[6]=float[6](1.,.8,.7,1.,.6,.5);float ry=0.;',
    ' for(int i=0;i<6*uK;i++)ry+=rays(n,RA[i].xy,RA[i].z,RA[i].w,float(i+1))*RW[i];',
    ' alb+=ry*.34;',
    ' float rb=smoothstep(.02,-.02,rabbit(q));',
    ' o=vec4(clamp(alb,0.,1.),clamp(hgt*4.+.5,0.,1.),rb,1.);}'
  ].join('\n');

  /* 可平铺的云噪声：四个通道四种 fbm */
  var FS_CLOUDMAP = '#version 300 es\nprecision highp float;out vec4 o;uniform float uN;\n' + [
    'float hp(vec2 i,float P,float s){i=mod(i,P);vec3 p=fract(vec3(i,s)*.1031);p+=dot(p,p.zyx+31.32);return fract((p.x+p.y)*p.z);}',
    'float pn(vec2 x,float P,float s){vec2 i=floor(x),f=fract(x);f=f*f*f*(f*(f*6.-15.)+10.);',
    ' return mix(mix(hp(i,P,s),hp(i+vec2(1,0),P,s),f.x),mix(hp(i+vec2(0,1),P,s),hp(i+vec2(1,1),P,s),f.x),f.y);}',
    'float pf(vec2 uv,float P,float s,int oc){float a=.5,t=0.,n=0.;for(int i=0;i<7;i++){if(i>=oc)break;t+=a*pn(uv*P,P,s+float(i)*7.);n+=a;a*=.52;P*=2.;}return t/n;}',
    'void main(){vec2 uv=gl_FragCoord.xy/uN;',
    ' o=vec4(pf(uv,4.,1.,7),pf(uv,8.,11.,6),pf(uv,3.,23.,5),pf(uv,6.,37.,5));}'
  ].join('\n');

  function mkProg(gl, vs, fs, async) {
    function sh(t, s) { var x = gl.createShader(t); gl.shaderSource(x, s); gl.compileShader(x); return x; }
    var p = gl.createProgram(), a = sh(gl.VERTEX_SHADER, vs), b = sh(gl.FRAGMENT_SHADER, fs);
    gl.attachShader(p, a); gl.attachShader(p, b); gl.linkProgram(p);
    p.sh = [a, b];
    return async ? p : finProg(gl, p);
  }
  function finProg(gl, p) {
    if (p.u) return p;
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) + ' ' + p.sh.map(function (x) { return gl.getShaderInfoLog(x); }).join(' '));
    p.sh.forEach(function (x) { gl.deleteShader(x); });
    var u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (var i = 0; i < n; i++) { var info = gl.getActiveUniform(p, i); u[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, info.name); }
    p.u = u; return p;
  }
  function quad(gl) {
    var vao = gl.createVertexArray(), b = gl.createBuffer();
    gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return { vao: vao, buf: b };
  }
  /* 在当前 gl 上把 fs 渲染进 n×n 的 RGBA8 纹理（带 mipmap） */
  function bakeTex(gl, fs, n, wrap) {
    var prog = typeof fs === 'string' ? mkProg(gl, VS_QUAD, fs) : finProg(gl, fs), q = quad(gl);
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, Math.floor(Math.log2(n)) + 1, gl.RGBA8, n, n);
    var fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.viewport(0, 0, n, n); gl.disable(gl.BLEND);
    gl.useProgram(prog); gl.uniform1f(prog.u.uN, n); if (prog.u.uK) gl.uniform1i(prog.u.uK, 1);
    gl.bindVertexArray(q.vao); gl.drawArrays(gl.TRIANGLES, 0, 3);
    var px = null, pbo = null;
    if (wrap === 'pbo') { /* 像素先放在显卡那边，画完了再取，不卡页面 / leave the pixels on the GPU, collect them once drawn */
      pbo = gl.createBuffer(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo); gl.bufferData(gl.PIXEL_PACK_BUFFER, n * n * 4, gl.STREAM_READ);
      gl.readPixels(0, 0, n, n, gl.RGBA, gl.UNSIGNED_BYTE, 0); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    }
    if (wrap === 'read') { px = new Uint8Array(n * n * 4); gl.readPixels(0, 0, n, n, gl.RGBA, gl.UNSIGNED_BYTE, px); }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(fb);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    var w = wrap === 'repeat' ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, w); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, w);
    gl.bindVertexArray(null); gl.deleteVertexArray(q.vao); gl.deleteBuffer(q.buf); gl.deleteProgram(prog);
    return { tex: tex, px: px, pbo: pbo };
  }
  function loseGL(gl) { try { var x = gl && gl.getExtension('WEBGL_lose_context'); if (x) x.loseContext(); } catch (e) {} }

  /* 重活（烘焙月面、着色小月亮）不在开场播放时做：开场期间排队，结束后再做 */
  var busy = false, queue = [];
  function later(fn) { setTimeout(function () { if (busy) queue.push(fn); else fn(); }, 40); }
  function idle() { busy = false; var q = queue; queue = []; if (q.length) setTimeout(function () { q.forEach(function (f) { try { f(); } catch (e) {} }); }, 500); }

  /* 月面贴图在 CPU 上留一份（常驻层和挂饰用 JS 着色小月亮） */
  var MAP = null;
  function moonMap() {
    if (MAP) return MAP;
    var n = g.innerWidth < 760 ? 512 : 768;
    try {
      var c = doc.createElement('canvas'); c.width = c.height = 4;
      var gl = c.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false });
      if (!gl) return null;
      var r = bakeTex(gl, FS_MOONMAP, n, 'read');
      gl.deleteTexture(r.tex); loseGL(gl);
      MAP = { n: n, d: r.px };
    } catch (e) { MAP = null; }
    return MAP;
  }

  /* 用 CPU 给小月亮着色（和开场着色器同一套光照），返回 2R+2 大小的 canvas；R 为设备像素 */
  function aces(x) { return Math.max(0, Math.min(1, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14))); }
  function moonSprite(R, gain) {
    var m = moonMap(), S = Math.ceil(R * 2) + 2, cv = doc.createElement('canvas');
    cv.width = cv.height = S;
    var cx = cv.getContext('2d'), img = cx.createImageData(S, S), o = img.data;
    var G = Math.max(16, Math.min(m ? m.n : 16, Math.ceil(R * 2.2))), A = new Float32Array(G * G), H = new Float32Array(G * G), B = new Float32Array(G * G);
    if (m) {
      var k = m.n / G;
      for (var gy = 0; gy < G; gy++) for (var gx = 0; gx < G; gx++) {
        var x0 = Math.floor(gx * k), y0 = Math.floor(gy * k), x1 = Math.max(x0 + 1, Math.floor((gx + 1) * k)), y1 = Math.max(y0 + 1, Math.floor((gy + 1) * k)), sa = 0, sh = 0, sb = 0, cnt = 0;
        for (var yy = y0; yy < y1; yy++) for (var xx = x0; xx < x1; xx++) { var id = (yy * m.n + xx) * 4; sa += m.d[id]; sh += m.d[id + 1]; sb += m.d[id + 2]; cnt++; }
        A[gy * G + gx] = sa / cnt / 255; H[gy * G + gx] = (sh / cnt / 255 - 0.5) / 4; B[gy * G + gx] = sb / cnt / 255;
      }
    } else { for (var z = 0; z < G * G; z++) A[z] = 0.62; }
    function smp(arr, fx, fy) {
      fx = Math.max(0, Math.min(G - 1.001, fx)); fy = Math.max(0, Math.min(G - 1.001, fy));
      var ix = fx | 0, iy = fy | 0, tx = fx - ix, ty = fy - iy, i0 = iy * G + ix;
      return (arr[i0] * (1 - tx) + arr[i0 + 1] * tx) * (1 - ty) + (arr[i0 + G] * (1 - tx) + arr[i0 + G + 1] * tx) * ty;
    }
    var L = [-0.29, 0.12, 0.95], ll = Math.hypot(L[0], L[1], L[2]); L = [L[0] / ll, L[1] / ll, L[2] / ll];
    var c0 = S / 2, step = 2 / G;
    for (var j = 0; j < S; j++) for (var i = 0; i < S; i++) {
      var qx = (i + 0.5 - c0) / R, qy = (c0 - (j + 0.5)) / R, r = Math.sqrt(qx * qx + qy * qy), p = (j * S + i) * 4;
      var aa = Math.max(0, Math.min(1, (1 - r) * R + 0.5));
      if (aa <= 0) { o[p + 3] = 0; continue; }
      var fx = (qx * 0.5 + 0.5) * G - 0.5, fy = (qy * 0.5 + 0.5) * G - 0.5;
      var al = smp(A, fx, fy), sx = (smp(H, fx + 1, fy) - smp(H, fx - 1, fy)) / (2 * step), sy = (smp(H, fx, fy + 1) - smp(H, fx, fy - 1)) / (2 * step);
      var mu = Math.sqrt(Math.max(0, 1 - r * r)), rl = Math.max(0, Math.min(1, (1 - r) / 0.12)), nx = qx - sx * 1.3 * rl, ny = qy - sy * 1.3 * rl, nz = mu, nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      var mu0 = Math.max(0, nx * L[0] + ny * L[1] + nz * L[2]);
      var ls = 2 * mu0 / (mu0 + mu + 0.05), sh2 = (ls * 0.62 + mu0 * 1.25 * 0.38) * (0.8 + 0.2 * Math.pow(mu, 0.4));
      var cool = Math.max(0, Math.min(1, (0.62 - al) * 2.2));
      var e = al * sh2 * 2.05 * (gain || 1);
      o[p] = 255 * Math.pow(aces(e * (1.0 - 0.06 * cool)), 1 / 2.2);
      o[p + 1] = 255 * Math.pow(aces(e * (0.92 - 0.0 * cool)), 1 / 2.2);
      o[p + 2] = 255 * Math.pow(aces(e * (0.78 + 0.1 * cool)), 1 / 2.2);
      o[p + 3] = 255 * aa;
    }
    cx.putImageData(img, 0, 0);
    return cv;
  }

  /* 桂花小花：2D 预渲染（常驻层用），返回 canvas */
  function floretSprite(px, blur, petal) {
    var pad = Math.ceil(blur * 2.5) + Math.ceil(px * 0.4) + 2, S = Math.ceil(px) + pad * 2, c = doc.createElement('canvas');
    c.width = c.height = S;
    var x = c.getContext('2d'), r = px / 2;
    x.translate(S / 2, S / 2);
    if (blur > 0.3) x.filter = 'blur(' + blur.toFixed(2) + 'px)';
    var gr = x.createRadialGradient(0, 0, 0, 0, 0, r);
    var gw = x.createRadialGradient(0, 0, 0, 0, 0, r * 1.7); gw.addColorStop(0, 'rgba(255,214,150,0.28)'); gw.addColorStop(1, 'rgba(255,214,150,0)');
    x.fillStyle = gw; x.beginPath(); x.arc(0, 0, r * 1.7, 0, Math.PI * 2); x.fill();
    gr.addColorStop(0, '#eea044'); gr.addColorStop(0.4, '#fbc767'); gr.addColorStop(1, '#fff0c6');
    x.fillStyle = gr;
    if (petal) { x.beginPath(); x.ellipse(0, 0, r * 0.55, r, 0, 0, Math.PI * 2); x.fill(); }
    else for (var k = 0; k < 4; k++) { var a = k * Math.PI / 2 + 0.3; x.beginPath(); x.arc(Math.cos(a) * r * 0.46, Math.sin(a) * r * 0.46, r * 0.47, 0, Math.PI * 2); x.fill(); }
    x.filter = 'none';
    if (!petal) { x.fillStyle = 'rgba(200,112,34,0.8)'; x.beginPath(); x.arc(0, 0, r * 0.16, 0, Math.PI * 2); x.fill(); }
    return c;
  }

  /* 2D 值噪声（常驻层的云条） */
  function vnoise2(seed) {
    function h(x, y) { var n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453; return n - Math.floor(n); }
    return function (x, y) {
      var ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
      fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
      var a = h(ix, iy), b = h(ix + 1, iy), c = h(ix, iy + 1), d = h(ix + 1, iy + 1);
      return (a + (b - a) * fx) + ((c + (d - c) * fx) - (a + (b - a) * fx)) * fy;
    };
  }
  function cloudStrip(wc, hc, seed) {
    var c = doc.createElement('canvas'); c.width = wc; c.height = hc;
    var x = c.getContext('2d'), im = x.createImageData(wc, hc), d = im.data, n = vnoise2(seed);
    for (var j = 0; j < hc; j++) for (var i = 0; i < wc; i++) {
      var u = i / wc, v = j / hc, f = 0, a = 0.5, fr = 1;
      for (var o = 0; o < 5; o++) { f += a * n(u * 7 * fr + o * 13, v * 2.2 * fr + o * 7); a *= 0.5; fr *= 2.1; }
      var env = Math.sin(Math.PI * u) * Math.pow(Math.sin(Math.PI * v), 1.6);
      var den = Math.max(0, Math.min(1, (f * env * 1.15 - 0.22) / 0.4));
      var p = (j * wc + i) * 4; d[p] = d[p + 1] = d[p + 2] = 255; d[p + 3] = 255 * den * den * (3 - 2 * den);
    }
    x.putImageData(im, 0, 0);
    return c;
  }

  var ease = {
    out3: function (t) { t = Math.min(1, Math.max(0, t)); return 1 - Math.pow(1 - t, 3); },
    outE: function (t) { t = Math.min(1, Math.max(0, t)); return t >= 1 ? 1 : 1 - Math.pow(2, -10 * t); },
    io: function (t) { t = Math.min(1, Math.max(0, t)); return t * t * t * (t * (t * 6 - 15) + 10); },
    io3: function (t) { t = Math.min(1, Math.max(0, t)); return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
  };
  function seg(t, a, b) { return Math.min(1, Math.max(0, (t - a) / (b - a))); }
  function rnd(a, b) { return a + Math.random() * (b - a); }

  /* ───────────────────────── 样式（挂饰） ───────────────────────── */
  var C = '.' + P;
  var CSS = [
    /* 进场：开场期间藏着，开场亮起后依次浮现 */
    C + 'pc{position:absolute!important;pointer-events:none!important;opacity:.001;transform:translateY(-4px) scale(.94);transition:opacity .8s cubic-bezier(.3,.7,.4,1) var(--d,0ms),transform 1s cubic-bezier(.2,.9,.25,1) var(--d,0ms)}',
    'html.' + P + 'show ' + C + 'pc{opacity:1;transform:none}',
    'html.' + P + 'await ' + C + 'logo{opacity:.001!important}', /* 不用 0：先在底下画好 / not 0, so it is already painted when revealed */
    'html.fx-intro-on ' + C + 'pc *{animation-play-state:paused!important}',
    C + 'layer{left:0;top:0;width:0;height:0;overflow:visible;z-index:2}',
    C + 'layer > span{position:absolute;pointer-events:none;display:block}',
    C + 'layer svg,' + C + 'pc svg{display:block;width:100%;height:100%;overflow:visible}',
    /* Logo 小月 */
    C + 'logo{width:16px;height:16px;z-index:3}',
    C + 'logo ' + C + 'halo{transform-origin:50% 50%;animation:' + P + 'breath 5.5s ease-in-out infinite}',
    C + 'logo.is-arrive{animation:' + P + 'arrive 1.1s cubic-bezier(.2,.8,.2,1) both}',
    '@keyframes ' + P + 'arrive{0%{opacity:0;transform:scale(1.9);filter:brightness(2.2)}45%{opacity:1}100%{opacity:1;transform:scale(1);filter:brightness(1)}}',
    '@keyframes ' + P + 'breath{0%,100%{opacity:.55;transform:scale(.92)}50%{opacity:1;transform:scale(1.06)}}',
    /* 铃铛桂花枝、头像月饼印 */
    C + 'sprig{left:-12px;top:-14px;width:33px;height:36px}',
    C + 'sprig svg{transform-origin:5px 4px;animation:' + P + 'sway 6.5s ease-in-out infinite}',
    '@keyframes ' + P + 'sway{0%,100%{transform:rotate(-3deg)}50%{transform:rotate(3.5deg)}}',
    C + 'seal{right:-6px;bottom:-6px;width:20px;height:20px;filter:drop-shadow(0 1px 2px rgba(0,0,0,.6))}',
    C + 'gl{animation:' + P + 'glint 7s cubic-bezier(.4,0,.2,1) infinite}',
    '@keyframes ' + P + 'glint{0%,72%{transform:translateX(-30px)}92%,100%{transform:translateX(30px)}}',
    /* 导航两侧的祥云 */
    C + 'navcloud{left:-84px;right:-84px;top:50%;height:34px;margin-top:-17px}',
    C + 'drift{animation:' + P + 'drift 9s ease-in-out infinite}',
    C + 'drift.r{animation-delay:-4.5s}',
    '@keyframes ' + P + 'drift{0%,100%{transform:translateX(0)}50%{transform:translateX(2.5px)}}',
    /* 宫灯 */
    C + 'lantern svg g.sw{transform-origin:15px 0;animation:' + P + 'lsway 5.6s ease-in-out infinite}',
    C + 'lantern.b svg g.sw{animation-duration:6.7s;animation-delay:-2s}',
    '@keyframes ' + P + 'lsway{0%,100%{transform:rotate(-3.2deg)}50%{transform:rotate(3.2deg)}}',
    C + 'lantern .gw{animation:' + P + 'flick 3.1s ease-in-out infinite}',
    '@keyframes ' + P + 'flick{0%,100%{opacity:.85}40%{opacity:1}55%{opacity:.78}70%{opacity:.95}}',
    /* 玉兔 */
    C + 'rabbit .ear{transform-origin:28px 10px;animation:' + P + 'ear 8s ease-in-out infinite}',
    '@keyframes ' + P + 'ear{0%,88%,100%{transform:rotate(0)}91%{transform:rotate(-7deg)}94%{transform:rotate(2deg)}}',
    /* 面板描金角 */
    C + 'frame .tw{animation:' + P + 'tw 4.8s ease-in-out infinite}',
    '@keyframes ' + P + 'tw{0%,100%{opacity:.55}50%{opacity:1}}',
    /* 选中行情块 */
    C + 'chipdec{left:0;top:0;right:0;height:22px;border-radius:22px 22px 0 0;overflow:hidden}',
    /* 下单按钮的月光 */
    C + 'btnglint{inset:0;border-radius:inherit;overflow:hidden;mix-blend-mode:screen}',
    C + 'btnglint i{position:absolute;top:-20%;bottom:-20%;left:0;width:34%;background:linear-gradient(100deg,rgba(255,240,210,0) 0%,rgba(255,240,210,.32) 50%,rgba(255,240,210,0) 100%);transform:translateX(-120%) skewX(-18deg);animation:' + P + 'sweep 7.5s cubic-bezier(.45,0,.3,1) infinite}',
    '@keyframes ' + P + 'sweep{0%,70%{transform:translateX(-120%) skewX(-18deg)}92%,100%{transform:translateX(340%) skewX(-18deg)}}',
    C + 'btnglint b{position:absolute;left:14%;right:14%;top:0;height:1px;background:linear-gradient(90deg,rgba(255,232,190,0),rgba(255,232,190,.55),rgba(255,232,190,0))}',
    /* 页脚：云托月 */
    C + 'band{left:0;right:0;top:-27px;height:54px}',
    C + 'band .run{position:absolute;top:26px;left:0;width:180px;height:2px;border-radius:2px;background:radial-gradient(closest-side,rgba(255,238,200,.85),rgba(255,226,170,0));animation:' + P + 'run 12s cubic-bezier(.45,0,.55,1) infinite;opacity:0}',
    '@keyframes ' + P + 'run{0%{transform:translateX(-200px);opacity:0}8%{opacity:1}55%{opacity:1}65%,100%{transform:translateX(var(--fxma-w,1400px));opacity:0}}',
    C + 'band .mh{animation:' + P + 'mh 6s ease-in-out infinite}',
    '@keyframes ' + P + 'mh{0%,100%{opacity:.6}50%{opacity:1}}',
    /* 其他页面：标题旁小月、分段选中桂花 */
    C + 'title .mh{animation:' + P + 'mh 6s ease-in-out infinite}',
    C + 'segsp svg{transform-origin:5px 4px;animation:' + P + 'sway 7.2s ease-in-out infinite}',
    C + 'segfl svg{animation:' + P + 'spin 9s ease-in-out infinite}',
    /* 手机：底栏祥云、搜索钮小月、当前页桂花 */
    C + 'tabline{left:26px;right:26px;top:-11px;height:22px}',
    'html.v2-tb-min ' + C + 'tabline,html.v2-tb-min ' + C + 'tab{opacity:0!important;transition-delay:0ms!important;transition-duration:.2s!important}',
    C + 'fab{right:-3px;top:-3px;width:16px;height:16px}',
    C + 'tab{top:2px;left:calc(50% + 7px);width:11px;height:11px}',
    C + 'tab svg{animation:' + P + 'spin 9s ease-in-out infinite}',
    '@keyframes ' + P + 'spin{0%,100%{transform:rotate(0)}50%{transform:rotate(28deg)}}',
    'html.lq-calm [class*="' + P + '"],html.lq-calm [class*="' + P + '"] *{animation:none!important;transition:none!important}',
    'html.lq-calm ' + C + 'band .run,html.lq-calm ' + C + 'btnglint i{display:none}'
  ].join('\n');
  var styleEl = null;
  function ensureStyle() { if (styleEl && styleEl.isConnected) return; styleEl = doc.createElement('style'); styleEl.id = P + 'css'; styleEl.textContent = CSS; doc.head.appendChild(styleEl); }

  /* ───────────────────────── 挂饰 ───────────────────────── */
  var LOGO_URL = null;
  function logoMoonURL() {
    if (LOGO_URL) return LOGO_URL;
    try { LOGO_URL = moonSprite(22, 1.15).toDataURL('image/png'); } catch (e) { LOGO_URL = ''; }
    return LOGO_URL;
  }
  function f2(x) { return (+x).toFixed(2); }
  /* 小月亮（贴真实月面图，图稍后填进 image[data-moon]） */
  function moonG(cx, cy, r, haloR, id) {
    return '<g>'
      + (haloR ? '<circle class="' + P + 'halo" cx="' + cx + '" cy="' + cy + '" r="' + haloR + '" fill="url(#' + P + 'mhalo)"/>' : '')
      + '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="url(#' + P + 'mfill)"/>'
      + '<clipPath id="' + id + '"><circle cx="' + cx + '" cy="' + cy + '" r="' + r + '"/></clipPath>'
      + '<image data-moon="1" x="' + f2(cx - r * 1.02) + '" y="' + f2(cy - r * 1.02) + '" width="' + f2(r * 2.04) + '" height="' + f2(r * 2.04) + '" clip-path="url(#' + id + ')"/>'
      + '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="url(#' + P + 'mlimb)"/>'
      + '<circle cx="' + cx + '" cy="' + cy + '" r="' + f2(r - 0.15) + '" fill="none" stroke="#fff7e2" stroke-opacity=".45" stroke-width=".35"/></g>';
  }
  var MOON_DEFS = '<radialGradient id="' + P + 'mhalo"><stop offset=".3" stop-color="#ffe9bf" stop-opacity=".5"/><stop offset=".6" stop-color="#ffdca0" stop-opacity=".14"/><stop offset="1" stop-color="#ffd590" stop-opacity="0"/></radialGradient>'
    + '<radialGradient id="' + P + 'mfill" cx=".4" cy=".36" r=".7"><stop offset="0" stop-color="#fff6de"/><stop offset=".7" stop-color="#ead2a0"/><stop offset="1" stop-color="#b8975e"/></radialGradient>'
    + '<radialGradient id="' + P + 'mlimb" cx=".5" cy=".5" r=".5"><stop offset=".7" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#3a2a10" stop-opacity=".38"/></radialGradient>';
  var GOLD_DEFS = '<linearGradient id="' + P + 'gold" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff0c8"/><stop offset=".45" stop-color="#e6c27a"/><stop offset="1" stop-color="#a77a3a"/></linearGradient>'
    + '<radialGradient id="' + P + 'fl" cx=".5" cy=".5" r=".6"><stop offset="0" stop-color="#ffe6ad"/><stop offset=".55" stop-color="#f7b54e"/><stop offset="1" stop-color="#d9822a"/></radialGradient>';
  var LEAF_DEFS = '<linearGradient id="' + P + 'lf1" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5a9c7e"/><stop offset=".55" stop-color="#245a45"/><stop offset="1" stop-color="#12301f"/></linearGradient>';
  function svgLogo() {
    return '<svg viewBox="0 0 24 24"><defs>' + MOON_DEFS + '</defs>' + moonG(12, 12, 5.8, 12, P + 'lc') + '</svg>';
  }
  function floretSVG(cx, cy, r, rot, id) {
    var s = '<g transform="translate(' + cx + ' ' + cy + ') rotate(' + rot + ')">';
    for (var k = 0; k < 4; k++) { var a = k * Math.PI / 2, x = f2(Math.cos(a) * r * 0.5), y = f2(Math.sin(a) * r * 0.5); s += '<ellipse cx="' + x + '" cy="' + y + '" rx="' + f2(r * 0.52) + '" ry="' + f2(r * 0.44) + '" transform="rotate(' + (k * 90) + ' ' + x + ' ' + y + ')" fill="url(#' + (id || P + 'fl') + ')"/>'; }
    return s + '<circle r="' + f2(r * 0.2) + '" fill="#b5601a"/><circle cx="' + f2(-r * 0.06) + '" cy="' + f2(-r * 0.06) + '" r="' + f2(r * 0.07) + '" fill="#ffe7b0" opacity=".8"/></g>';
  }
  function svgSprig() {
    return '<svg viewBox="0 0 48 52">'
      + '<defs>' + GOLD_DEFS + LEAF_DEFS
      + '<linearGradient id="' + P + 'tw" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#c99a5a"/><stop offset="1" stop-color="#6d4a26"/></linearGradient></defs>'
      + '<path d="M6 5 C 12 12, 15 20, 20 30 S 27 42, 30 47" fill="none" stroke="url(#' + P + 'tw)" stroke-width="1.5" stroke-linecap="round"/>'
      + '<path d="M17 24 C 22 20, 31 19, 40 21 C 33 27, 24 29, 17 24 Z" fill="url(#' + P + 'lf1)"/>'
      + '<path d="M17.5 24 C 24 22.5, 31 22, 38.5 21.4" fill="none" stroke="#9fd0b6" stroke-opacity=".55" stroke-width=".55"/>'
      + '<path d="M22 33 C 17 35, 11 40, 8 47 C 15 45, 20 40, 22 33 Z" fill="url(#' + P + 'lf1)"/>'
      + '<path d="M21.6 33.6 C 17 37.5, 12 42, 9 46" fill="none" stroke="#9fd0b6" stroke-opacity=".5" stroke-width=".5"/>'
      + floretSVG(14.5, 17, 5.2, 12) + floretSVG(20.5, 14, 4.4, 40) + floretSVG(11, 23, 4.2, 70)
      + floretSVG(25, 33, 4.6, 20) + floretSVG(29.5, 38, 3.8, 55)
      + '</svg>';
  }
  function svgSeal() {
    var d = '', N = 160;
    for (var i = 0; i <= N; i++) { var a = i / N * Math.PI * 2, r = 12.6 + 0.95 * Math.cos(a * 14); d += (i ? 'L' : 'M') + f2(14 + Math.cos(a) * r) + ' ' + f2(14 + Math.sin(a) * r); }
    var pet = '', sp = '';
    for (var k = 0; k < 4; k++) pet += '<path d="M14 14 C 12 10.6, 12.4 8.2, 14 7.2 C 15.6 8.2, 16 10.6, 14 14 Z" transform="rotate(' + (k * 90 + 45) + ' 14 14)"/>';
    for (var m = 0; m < 4; m++) sp += '<path d="M14 9.4 L14 6.4" transform="rotate(' + (m * 90) + ' 14 14)"/>';
    return '<svg viewBox="0 0 28 28">'
      + '<defs><radialGradient id="' + P + 'sc" cx=".38" cy=".32" r=".8"><stop offset="0" stop-color="#ffe0a0"/><stop offset=".45" stop-color="#d89a48"/><stop offset=".85" stop-color="#9b5f24"/><stop offset="1" stop-color="#6a3c14"/></radialGradient>'
      + '<linearGradient id="' + P + 'sg" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff5d8" stop-opacity=".75"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>'
      + '<clipPath id="' + P + 'sk"><path d="' + d + 'Z"/></clipPath></defs>'
      + '<path d="' + d + 'Z" fill="url(#' + P + 'sc)"/>'
      + '<circle cx="14" cy="14" r="9.4" fill="none" stroke="#5a300f" stroke-opacity=".75" stroke-width=".9"/>'
      + '<circle cx="13.6" cy="13.6" r="9.4" fill="none" stroke="#ffe7b6" stroke-opacity=".45" stroke-width=".45"/>'
      + '<g fill="none" stroke="#5a300f" stroke-opacity=".8" stroke-width=".8" stroke-linecap="round">' + pet + sp + '</g>'
      + '<g fill="none" stroke="#ffe9bd" stroke-opacity=".38" stroke-width=".4" stroke-linecap="round" transform="translate(-.4 -.4)">' + pet + '</g>'
      + '<circle cx="14" cy="14" r="1.5" fill="#5a300f" fill-opacity=".8"/>'
      + '<ellipse cx="10" cy="8.4" rx="4.6" ry="2" fill="#fff4d6" opacity=".35" transform="rotate(-30 10 8.4)"/>'
      + '<g clip-path="url(#' + P + 'sk)"><rect class="' + P + 'gl" x="4" y="-6" width="7" height="40" fill="url(#' + P + 'sg)" transform="rotate(25 14 14)" opacity=".8"/></g>'
      + '</svg>';
  }
  /* 螺旋卷云 */
  function spiral(cx, cy, r0, r1, a0, turns, dir) {
    var n = Math.ceil(turns * 30), d = '';
    for (var i = 0; i <= n; i++) { var t = i / n, a = a0 + dir * t * turns * Math.PI * 2, r = r0 + (r1 - r0) * Math.pow(t, 0.85); d += (i ? 'L' : 'M') + f2(cx + Math.cos(a) * r) + ' ' + f2(cy + Math.sin(a) * r); }
    return d;
  }
  /* 一朵祥云（朝右，云头在 0..36，尾巴拖到 len） */
  function xiangyun(len, gid) {
    return '<g>'
      + '<ellipse cx="14" cy="15" rx="12" ry="10" fill="url(#' + P + 'cglow)"/><ellipse cx="28" cy="11" rx="8" ry="7" fill="url(#' + P + 'cglow)"/>'
      + '<g fill="none" stroke="url(#' + gid + ')" stroke-linecap="round" stroke-linejoin="round">'
      + '<path stroke-width="1.15" d="' + spiral(13, 15, 8.6, 1.3, Math.PI / 2, 1.45, 1) + '"/>'
      + '<path stroke-width=".95" d="' + spiral(27.5, 10.5, 5.6, 1, Math.PI / 2, 1.3, 1) + '"/>'
      + '<path stroke-width="1" d="M13 23.6 C 24 23.8, 32 22.6, 38 21.8 S ' + f2(len * 0.7) + ' 20.6, ' + len + ' 21"/>'
      + '<path stroke-width=".85" d="M27.5 16.1 C 29.5 19.5, 33 21.6, 38 21.8"/>'
      + '</g></g>';
  }
  var CLOUD_DEFS = '<radialGradient id="' + P + 'cglow"><stop offset="0" stop-color="#ffe3b0" stop-opacity=".16"/><stop offset="1" stop-color="#ffe3b0" stop-opacity="0"/></radialGradient>';
  function cloudGrad(gid, a0, a1) {
    return '<linearGradient id="' + gid + '" x1="0" x2="74" y1="0" y2="0" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fbe7bd" stop-opacity="' + a0 + '"/><stop offset=".55" stop-color="#e2bf7d" stop-opacity=".7"/><stop offset="1" stop-color="#d9b36c" stop-opacity="' + a1 + '"/></linearGradient>';
  }
  function svgNavCloud() {
    var gid = P + 'ncg';
    var one = xiangyun(72, gid) + floretSVG(36, 27, 3.4, 20) + floretSVG(43, 28.5, 2.6, 60);
    return '<svg width="100%" height="34"><defs>' + CLOUD_DEFS + GOLD_DEFS + cloudGrad(gid, '.95', '0') + '</defs>'
      + '<svg x="100%" y="0" overflow="visible"><g transform="translate(-80 0)"><g class="' + P + 'drift r">' + one + '</g></g></svg>'
      + '<svg x="0" y="0" overflow="visible"><g transform="translate(80 0) scale(-1 1)"><g class="' + P + 'drift">' + one + '</g></g></svg>'
      + '</svg>';
  }
  /* 宫灯：绳长 L */
  function svgLantern(L, k) {
    var id = P + 'ln' + k;
    return '<svg viewBox="0 0 30 ' + (L + 48) + '"><defs>' + GOLD_DEFS
      + '<radialGradient id="' + id + 'b" cx=".42" cy=".4" r=".66"><stop offset="0" stop-color="#ffd08a"/><stop offset=".28" stop-color="#ff8a3d"/><stop offset=".7" stop-color="#c23119"/><stop offset="1" stop-color="#6b130c"/></radialGradient>'
      + '<radialGradient id="' + id + 'g"><stop offset="0" stop-color="#ff9a4a" stop-opacity=".34"/><stop offset=".5" stop-color="#ff8040" stop-opacity=".1"/><stop offset="1" stop-color="#ff8040" stop-opacity="0"/></radialGradient>'
      + '<linearGradient id="' + id + 't" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e8c37a"/><stop offset="1" stop-color="#b22a18" stop-opacity=".2"/></linearGradient></defs>'
      + '<g class="sw"><line x1="15" y1="0" x2="15" y2="' + L + '" stroke="#d8b77a" stroke-opacity=".7" stroke-width=".6"/>'
      + '<g transform="translate(0 ' + L + ')">'
      + '<circle class="gw" cx="15" cy="17" r="24" fill="url(#' + id + 'g)"/>'
      + '<rect x="10" y="0" width="10" height="3.2" rx="1" fill="url(#' + P + 'gold)"/>'
      + '<ellipse cx="15" cy="17" rx="12" ry="13" fill="url(#' + id + 'b)"/>'
      + '<g fill="none" stroke="#5a1009" stroke-opacity=".45" stroke-width=".55"><ellipse cx="15" cy="17" rx="6.5" ry="13"/><line x1="15" y1="4" x2="15" y2="30"/><ellipse cx="15" cy="17" rx="10" ry="13"/></g>'
      + '<path d="M5.5 10 C 8 6, 11 4.6, 13 4.4" fill="none" stroke="#fff3dc" stroke-opacity=".45" stroke-width=".9" stroke-linecap="round"/>'
      + '<ellipse cx="10.5" cy="12" rx="2.4" ry="4.5" fill="#fff2d6" opacity=".18" transform="rotate(20 10.5 12)"/>'
      + '<rect x="10.5" y="29.2" width="9" height="3" rx="1" fill="url(#' + P + 'gold)"/>'
      + '<circle cx="15" cy="34.2" r="1.3" fill="#e6c27a"/>'
      + '<g stroke="url(#' + id + 't)" stroke-width=".55"><line x1="15" y1="35" x2="15" y2="47"/><line x1="14" y1="35" x2="13.2" y2="46"/><line x1="16" y1="35" x2="16.8" y2="46"/><line x1="14.5" y1="35" x2="14" y2="46.5"/><line x1="15.5" y1="35" x2="16" y2="46.5"/></g>'
      + '</g></g></svg>';
  }
  /* 玉兔（坐着，望向右上的月亮） */
  function svgRabbit() {
    return '<svg viewBox="0 0 40 34"><defs>'
      + '<linearGradient id="' + P + 'jd" x1=".2" y1="0" x2=".8" y2="1"><stop offset="0" stop-color="#e4fff2"/><stop offset=".35" stop-color="#a8dcc4"/><stop offset=".75" stop-color="#4f8f76"/><stop offset="1" stop-color="#24503f"/></linearGradient>'
      + '<radialGradient id="' + P + 'jg"><stop offset="0" stop-color="#bfffe4" stop-opacity=".22"/><stop offset="1" stop-color="#bfffe4" stop-opacity="0"/></radialGradient></defs>'
      + '<ellipse cx="20" cy="22" rx="22" ry="14" fill="url(#' + P + 'jg)"/>'
      + '<ellipse cx="18" cy="32.6" rx="15" ry="1.3" fill="#000" opacity=".45"/>'
      + '<g class="ear"><path d="M27 10.4 C 24 4, 22.2 0.6, 23.6 0.3 C 25.6 0.4, 28.2 5, 29.6 9.6 Z" fill="url(#' + P + 'jd)"/>'
      + '<path d="M29.6 9.8 C 28.6 4.2, 28.8 1.1, 30.2 1.1 C 31.8 1.4, 32.2 6, 31.7 10 Z" fill="url(#' + P + 'jd)"/>'
      + '<path d="M24.6 2.4 C 26 4.6, 27.2 7, 28 9.2" fill="none" stroke="#f0c9c0" stroke-opacity=".5" stroke-width=".6" stroke-linecap="round"/></g>'
      + '<path d="M4 31 C 2 24, 6 16.5, 14 14.4 C 18 13.4, 21 14, 23.2 15.2 C 24 11.4, 27 9.2, 30.2 9.2 C 34.2 9.2, 37.2 12, 37.2 15.2 C 37.2 18.2, 35.2 20.2, 32.4 20.6 C 31.2 23, 30.4 26, 31.2 29 C 31.6 30.6, 30.2 31.6, 28.2 31.6 L 8 31.6 C 6 31.6, 4.6 31.6, 4 31 Z" fill="url(#' + P + 'jd)"/>'
      + '<circle cx="4.6" cy="25" r="2.6" fill="#d6f5e6"/>'
      + '<path d="M9.5 31 C 8.5 25, 12.5 20.6, 19.5 21.6" fill="none" stroke="#eafff5" stroke-opacity=".55" stroke-width=".8" stroke-linecap="round"/>' + '<path d="M27.4 31.6 C 26.6 29.2, 28.6 27.6, 31.6 28.4 C 33.4 28.9, 33.6 31.2, 31.8 31.6 Z" fill="#c9efdc"/>'
      + '<path d="M7 19.5 C 10 16, 15 14.6, 20 15" fill="none" stroke="#ffffff" stroke-opacity=".5" stroke-width=".8" stroke-linecap="round"/>'
      + '<path d="M30.6 9.6 C 34 9.6, 36.6 11.8, 36.9 14.6" fill="none" stroke="#fffbe8" stroke-opacity=".75" stroke-width=".7" stroke-linecap="round"/>'
      + '<circle cx="32.6" cy="13.6" r=".95" fill="#c8462e"/><circle cx="32.85" cy="13.35" r=".3" fill="#fff"/>'
      + '</svg>';
  }
  /* 面板：两上角描金弧 + 卷云收尾 + 角上一朵桂花，顶边一道暖色月光 */
  function svgFrame(r) {
    var a = r - 1.2, arm = 30, gid = P + 'fg', c = f2(r - a * 0.7071);
    var corner = '<path d="M1.2 ' + (r + arm) + ' L1.2 ' + r + ' A' + a + ' ' + a + ' 0 0 1 ' + r + ' 1.2 L' + (r + arm) + ' 1.2" fill="none" stroke="url(#' + gid + ')" stroke-width="1.1" stroke-linecap="round"/>'
      + '<path d="' + spiral(r + arm + 4, 4.6, 3.4, 0.6, -Math.PI / 2 - 1.2, 1.15, -1) + '" fill="none" stroke="#e6c88c" stroke-opacity=".7" stroke-width=".8" stroke-linecap="round"/>'
      + '<path d="' + spiral(4.6, r + arm + 4, 3.4, 0.6, Math.PI + 1.2, 1.15, 1) + '" fill="none" stroke="#e6c88c" stroke-opacity=".7" stroke-width=".8" stroke-linecap="round"/>'
      + '<circle cx="' + c + '" cy="' + c + '" r="7" fill="url(#' + P + 'cglow)"/>'
      + '<g class="tw">' + floretSVG(c, c, 4.4, 45) + floretSVG(f2(+c + 7.5), f2(+c - 4.2), 2.6, 15) + '</g>';
    return '<svg width="100%" height="' + (r + arm + 10) + '"><defs>' + CLOUD_DEFS + GOLD_DEFS
      + '<linearGradient id="' + gid + '" x1="0" y1="0" x2="' + (r + arm) + '" y2="' + (r + arm) + '" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff0c8" stop-opacity=".95"/><stop offset=".35" stop-color="#e2bf7d" stop-opacity=".85"/><stop offset="1" stop-color="#b8904e" stop-opacity=".15"/></linearGradient>'
      + '<linearGradient id="' + P + 'rim" x1="0" x2="1"><stop offset="0" stop-color="#ffe2b0" stop-opacity="0"/><stop offset=".5" stop-color="#ffe9c4" stop-opacity=".42"/><stop offset="1" stop-color="#ffe2b0" stop-opacity="0"/></linearGradient></defs>'
      + '<rect x="14%" y=".4" width="72%" height=".9" fill="url(#' + P + 'rim)"/>'
      + corner
      + '<svg x="100%" y="0" overflow="visible"><g transform="scale(-1 1)">' + corner + '</g></svg>'
      + '</svg>';
  }
  /* 选中行情块：顶边月光金线 + 右上两朵桂花 */
  function svgChip() {
    return '<svg width="100%" height="22"><defs>' + GOLD_DEFS + '<linearGradient id="' + P + 'crim" x1="0" x2="1"><stop offset="0" stop-color="#ffe2b0" stop-opacity="0"/><stop offset=".5" stop-color="#ffe7bd" stop-opacity=".75"/><stop offset="1" stop-color="#ffe2b0" stop-opacity="0"/></linearGradient>'
      + '<radialGradient id="' + P + 'cgl" cx=".5" cy="0" r=".9"><stop offset="0" stop-color="#ffdca0" stop-opacity=".16"/><stop offset="1" stop-color="#ffdca0" stop-opacity="0"/></radialGradient></defs>'
      + '<rect x="0" y="0" width="100%" height="22" fill="url(#' + P + 'cgl)"/>'
      + '<rect x="18%" y="1.2" width="64%" height=".9" fill="url(#' + P + 'crim)"/>'
      + '<svg x="100%" y="0" overflow="visible"><g transform="translate(-13 8)">' + floretSVG(0, 0, 4.2, 18) + floretSVG(-6.5, -2.6, 2.6, 50) + '</g></svg>'
      + '</svg>';
  }
  /* 页脚：地平线上升起半轮月，两侧祥云托着，再接桂枝；远处两枚小卷云 */
  function svgBand() {
    var gid = P + 'bcg';
    var cloud = '<g transform="translate(10 6)">' + xiangyun(64, gid) + '</g>';
    var twig = '<g transform="translate(70 18)"><path d="M0 7 C 14 6, 26 2, 44 4" fill="none" stroke="#8a6436" stroke-width="1" stroke-linecap="round"/>'
      + '<path d="M16 5 C 20 0, 27 -1, 32 0 C 27 4, 21 6, 16 5 Z" fill="url(#' + P + 'lf1)"/>'
      + '<path d="M30 3.4 C 35 6.8, 39 10, 41 13 C 36 12, 32 8, 30 3.4 Z" fill="url(#' + P + 'lf1)"/>'
      + floretSVG(8, 5.4, 3.4, 10) + floretSVG(13, 8.4, 2.8, 40) + floretSVG(24, 6.4, 3, 70) + floretSVG(38, 2.2, 2.8, 25) + floretSVG(44, 4.4, 2.2, 5) + '</g>';
    var side = cloud + twig;
    var small = '<g fill="none" stroke="#e9cf98" stroke-opacity=".5" stroke-width=".8" stroke-linecap="round"><path d="' + spiral(0, 22.4, 4.2, 0.7, Math.PI / 2, 1.2, 1) + '"/><path d="M0 26.6 C 6 26.6, 10 26.8, 16 26.8"/></g>';
    return '<svg width="100%" height="54"><defs>' + MOON_DEFS + CLOUD_DEFS + GOLD_DEFS + LEAF_DEFS + cloudGrad(gid, '.95', '.1')
      + '<linearGradient id="' + P + 'bhl" x1="0" x2="1"><stop offset="0" stop-color="#e8cc94" stop-opacity="0"/><stop offset=".22" stop-color="#e8cc94" stop-opacity=".25"/><stop offset=".5" stop-color="#f3dcaa" stop-opacity=".55"/><stop offset=".78" stop-color="#e8cc94" stop-opacity=".25"/><stop offset="1" stop-color="#e8cc94" stop-opacity="0"/></linearGradient>'
      + '<radialGradient id="' + P + 'bwash" cx=".5" cy="1" r=".5" gradientTransform="translate(.5 1) scale(1 2.2) translate(-.5 -1)"><stop offset="0" stop-color="#ffd99a" stop-opacity=".1"/><stop offset="1" stop-color="#ffd99a" stop-opacity="0"/></radialGradient>' + '<clipPath id="' + P + 'hz"><rect x="-40" y="-20" width="80" height="46.6"/></clipPath></defs>'
      + '<rect x="0" y="26.5" width="100%" height=".7" fill="url(#' + P + 'bhl)"/>' + '<rect x="0" y="6" width="100%" height="21" fill="url(#' + P + 'bwash)"/>' + '<svg x="30%" y="0" overflow="visible">' + floretSVG(0, 25, 3, 20) + floretSVG(6, 26.4, 2.2, 60) + '</svg>' + '<svg x="70%" y="0" overflow="visible">' + floretSVG(0, 25, 3, 50) + floretSVG(-6, 26.4, 2.2, 10) + '</svg>'
      + '<svg x="8%" y="0" overflow="visible">' + small + '</svg>'
      + '<svg x="92%" y="0" overflow="visible"><g transform="scale(-1 1)">' + small + '</g></svg>'
      + '<svg x="50%" y="0" overflow="visible">'
      + '<g clip-path="url(#' + P + 'hz)"><g class="mh"><circle cx="0" cy="22" r="30" fill="url(#' + P + 'mhalo)" opacity=".7"/></g>'
      + moonG(0, 22, 12.5, 0, P + 'bmc') + '</g>'
      + '<g transform="translate(-2 0)">' + side + '</g><g transform="translate(2 0) scale(-1 1)">' + side + '</g>'
      + '</svg>'
      + '</svg>';
  }
  function svgTabLine() {
    var gid = P + 'tcg';
    return '<svg width="100%" height="22"><defs>' + CLOUD_DEFS + GOLD_DEFS + cloudGrad(gid, '.9', '.05')
      + '<linearGradient id="' + P + 'thl" x1="0" x2="1"><stop offset="0" stop-color="#e8cc94" stop-opacity="0"/><stop offset=".5" stop-color="#f3dcaa" stop-opacity=".5"/><stop offset="1" stop-color="#e8cc94" stop-opacity="0"/></linearGradient></defs>'
      + '<rect x="0" y="11" width="100%" height=".7" fill="url(#' + P + 'thl)"/>'
      + '<svg x="50%" y="0" overflow="visible"><g transform="translate(2 -4.5) scale(.62)">' + xiangyun(60, gid) + '</g><g transform="translate(-2 -4.5) scale(-.62 .62)">' + xiangyun(60, gid) + '</g></svg>'
      + '<svg x="18%" y="0" overflow="visible">' + floretSVG(0, 11.4, 3.2, 20) + '</svg>'
      + '<svg x="82%" y="0" overflow="visible">' + floretSVG(0, 11.4, 3.2, 60) + '</svg>'
      + '</svg>';
  }
  /* 标题旁：一枚小月，下托一缕祥云，旁边一朵桂花 */
  function svgTitle() {
    var gid = P + 'ttg';
    return '<svg viewBox="0 0 38 22"><defs>' + MOON_DEFS + CLOUD_DEFS + GOLD_DEFS + cloudGrad(gid, '.95', '.15') + '</defs>'
      + '<g class="mh"><circle cx="11" cy="10" r="10" fill="url(#' + P + 'mhalo)"/></g>'
      + moonG(11, 10, 6.2, 0, P + 'tmc')
      + '<g transform="translate(4 5.5) scale(.5)">' + xiangyun(56, gid) + '</g>'
      + floretSVG(31.5, 8, 3.2, 20) + floretSVG(35.5, 12.5, 2, 60)
      + '</svg>';
  }
  function svgTabFloret() {
    return '<svg viewBox="-10 -10 20 20"><defs>' + GOLD_DEFS + '</defs>' + floretSVG(0, 0, 8.6, 15) + '</svg>';
  }

  function decor(api) {
    ensureStyle();
    var root = doc.documentElement, main = api.main || doc.querySelector('main'), pcs = [], offs = [], idx = 0, dead = false;
    var hostStyles = [];
    function mark(n) { if (n) { n.classList.add(P + 'pc'); n.style.setProperty('--d', (idx++ * 70) + 'ms'); pcs.push(n); } return n; }
    function rawAdd(h, s, c, list) {
      if (!h) return null;
      var before = h.style.position;
      var n = api.add(h, s, c);
      if (n && h.style.position !== before) (list || hostStyles).push([h, before]);
      return n;
    }
    function add(h, s, c) { return mark(rawAdd(h, s, c)); }
    function on(t, ev, fn) { t.addEventListener(ev, fn); offs.push(function () { t.removeEventListener(ev, fn); }); }
    function q(s) { return main ? main.querySelector(s) : null; }
    function vis(e) { if (!e || !e.isConnected) return false; var r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }

    /* ── 外壳：Logo 小月、铃铛桂花枝、头像月饼印、导航祥云 ── */
    var lg = null, mk = api.logo, br = api.brand;
    if (br && mk) {
      lg = add(br, svgLogo(), P + 'logo');
      var place = function () {
        if (!lg) return;
        var a = mk.getBoundingClientRect(), b = br.getBoundingClientRect();
        lg.style.left = (a.right - b.left - 12) + 'px'; lg.style.top = (a.top - b.top - 4) + 'px';
      };
      place(); on(g, 'resize', place);
    } else if (mk) lg = add(mk, svgLogo(), P + 'logo');
    add(api.bell, svgSprig(), P + 'sprig');
    add(api.avatar, svgSeal(), P + 'seal');
    var nav = api.header && api.header.querySelector('nav');
    if (nav) add(nav, svgNavCloud(), P + 'navcloud');

    /* 页脚 */
    var band = add(api.footer, svgBand() + '<span class="run"></span>', P + 'band');
    var setW = function () { if (band) band.style.setProperty('--fxma-w', (band.getBoundingClientRect().width + 40) + 'px'); };
    setW(); on(g, 'resize', setW);

    /* 手机底栏、搜索钮、当前页 */
    var tabIn = doc.querySelector('.lg-tabbar-inner');
    if (tabIn) add(tabIn, svgTabLine(), P + 'tabline');
    var fab = doc.querySelector('.v2-sfab');
    if (fab) add(fab, svgLogo().replace(/fxmidautumn-lc/g, P + 'fc'), P + 'fab');
    var tab = null;
    for (var i = 0; i < api.tabs.length; i++) if (api.tabs[i].classList.contains('on')) { tab = api.tabs[i]; break; }
    if (tab) add(tab, svgTabFloret(), P + 'tab');

    /* ── 页面内容上的一层。页面是异步画出来的、页内还会切换：内容一变就重新找一遍，找到的东西变了才重挂 ──
       Page content renders async and changes in place: re-collect targets on mutation, rebuild only when they change. */
    var layer = main ? rawAdd(main, '', P + 'layer') : null, items = [], mainPieces = [], mainHosts = [], base = idx;
    var ro = g.ResizeObserver ? new ResizeObserver(function () { layout(); }) : null;
    function item(html, cls, pos) { var s = doc.createElement('span'); s.className = cls; s.innerHTML = html; layer.appendChild(s); mark(s); items.push({ el: s, pos: pos }); }
    function layout() {
      if (dead || !layer) return;
      var mr = main.getBoundingClientRect(), W = g.innerWidth;
      items.forEach(function (it) {
        var p = it.pos(mr, W), s = it.el.style;
        if (!p) { s.display = 'none'; return; }
        s.display = 'block'; s.left = p.l + 'px'; s.top = p.t + 'px'; s.width = p.w + 'px'; s.height = p.h + 'px';
      });
    }
    function isSel(e) { return e.classList.contains('dsh-is-sel') || e.classList.contains('is-sel'); }
    /* 行情图：宽、扁的画布（勋章、插画那种方的不算）/ a chart = a wide, flat canvas */
    function charts() {
      var out = [];
      Array.prototype.forEach.call(main.querySelectorAll('canvas'), function (c) { var r = c.getBoundingClientRect(); if (r.width > 500 && r.width > r.height * 1.5) out.push(r); });
      return out;
    }
    function pickPanels() {
      var out = [], lim = Math.max(900, g.innerHeight * 1.25), ch = charts(), max = ch.length ? 1 : 2;
      var skip = /^(SVG|CANVAS|SCRIPT|STYLE|IMG|VIDEO|BUTTON|INPUT|SELECT|TEXTAREA|svg)$/;
      var walk = function (el, depth) {
        for (var c = el.firstElementChild; c && out.length < max; c = c.nextElementSibling) {
          if (skip.test(c.tagName) || c === layer || c.classList.contains('fx-piece') || /(^|\s)(dsh-)?(ac-side|ic-|idc|ph)(\s|$)/.test(c.className)) continue;
          var r = c.getBoundingClientRect();
          if (r.width < 260 || r.height < 110 || r.top > lim) continue;
          var li = c.tagName === 'LI';
          if (!li || isSel(c)) {
            var brr = parseFloat(getComputedStyle(c).borderTopLeftRadius);
            if (brr >= 20 && brr <= 40) {
              var near = ch.some(function (k) { return k.left >= r.left - 1 && k.right <= r.right + 1 && k.top >= r.top && k.top - r.top < 72; });
              if (!near) { out.push(c); continue; }
            }
          }
          if (!li && depth < 9) walk(c, depth + 1);
        }
      };
      walk(main, 0);
      return out;
    }
    function heading() {
      var hs = main.querySelectorAll('h1, h2');
      for (var k = 0; k < hs.length; k++) {
        var hr = hs[k].getBoundingClientRect();
        if (hr.width > 40 && hr.height > 20 && hr.top < g.innerHeight && (hs[k].tagName === 'H1' || parseFloat(getComputedStyle(hs[k]).fontSize) >= 26)) return hs[k];
      }
      return null;
    }
    var selQ = '[aria-pressed="true"],[aria-selected="true"],.is-on';
    /* 收集这一页要挂的东西 / collect this page's targets */
    function collect() {
      var T = { pro: !!(main && main.querySelector('.term-shell.pt')) };
      if (!main || T.pro) return T; /* 专业版终端：只留外壳上的挂饰 / pro terminal: shell pieces only */
      T.dash = !!q('.dsh-hero');
      if (T.dash) {
        var hint = q('.dsh-hints');
        T.hint = vis(hint) && hint.getBoundingClientRect().width > 600 ? hint : null;
        T.acct = q('.dsh-acct');
        T.chipA = q('.dsh-acct-chip');
        T.panels = Array.prototype.slice.call(main.querySelectorAll('.dsh-hero, .dsh-grid > .dsh-tile'));
        T.railSel = q('.dsh-rail [aria-pressed="true"]');
        T.btn = q('.dsh-hero-sig .dsh-btn.dsh-primary');
        return T;
      }
      T.h = heading();
      T.seg = q('.dsh-sgm.dsh-lg') || q('.dsh-sgm');
      if (!T.seg) {
        var c = main.querySelectorAll(selQ);
        for (var k = 0; k < c.length; k++) { if (!/^(BUTTON|A)$/.test(c[k].tagName)) continue; var cr = c[k].getBoundingClientRect(); if (cr.width >= 50 && cr.height >= 24 && cr.top < g.innerHeight) { T.sel = c[k]; break; } }
      }
      T.panels = pickPanels();
      var bs = main.querySelectorAll('.dsh-btn.dsh-primary');
      for (var b = 0; b < bs.length; b++) if (vis(bs[b]) && !bs[b].closest('li')) { T.btn = bs[b]; break; }
      return T;
    }
    function flat(T) { return [T.pro, T.dash, T.hint, T.acct, T.chipA, T.railSel, T.btn, T.h, T.seg, T.sel].concat(T.panels || []); }
    var cur = null;
    function clearMain() {
      items.forEach(function (it) { it.el.remove(); });
      mainPieces.forEach(function (n) { n.remove(); });
      pcs = pcs.filter(function (n) { return n.isConnected; });
      mainHosts.forEach(function (p) { p[0].style.position = p[1]; });
      items = []; mainPieces = []; mainHosts = []; idx = base;
      if (ro) ro.disconnect();
    }
    function mainPiece(h, s, c) { var n = mark(rawAdd(h, s, c, mainHosts)); if (n) mainPieces.push(n); return n; }
    function frame(el) {
      var rad = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 28;
      item(svgFrame(rad), P + 'frame', function (mr) {
        var r = el.getBoundingClientRect(); if (!r.width) return null;
        return { l: r.left - mr.left, t: r.top - mr.top, w: r.width, h: rad + 40 };
      });
      if (ro) ro.observe(el);
    }
    function build(T) {
      clearMain();
      cur = T;
      if (!layer || T.pro) return;
      if (ro) ro.observe(main);
      if (T.dash) {
        /* 仪表盘：宫灯（有提示条挂在条下，没有就从账户区顶上垂下来）、玉兔、面板描金角、选中行情块、下单按钮月光 */
        var from = T.hint || T.acct;
        if (from) [[0.385, 18, 'a'], [0.44, 34, 'b']].forEach(function (c, k) {
          item(svgLantern(c[1], k), P + 'lantern ' + c[2], function (mr, W) {
            var r = from.getBoundingClientRect(); if (W < 900 || !r.width) return null;
            var top = T.hint ? r.bottom - 1 : r.top - 4;
            return { l: r.left - mr.left + r.width * c[0] - 19, t: top - mr.top, w: 38, h: (c[1] + 48) * 38 / 30 };
          });
        });
        if (T.chipA) item(svgRabbit(), P + 'rabbit', function (mr) {
          var r = T.chipA.getBoundingClientRect(); if (!r.width) return null;
          return { l: r.left - mr.left + 16, t: r.top - mr.top - 22, w: 27, h: 23 };
        });
        T.panels.forEach(frame);
        if (T.railSel) mainPiece(T.railSel, svgChip(), P + 'chipdec');
        if (T.btn) mainPiece(T.btn, '<i></i><b></b>', P + 'btnglint');
      } else {
        /* 其他页面（稍微加点）：标题旁小月、分段选中桂花 + 一小枝、一两块面板描金角、主按钮月光 */
        var h1 = T.h;
        if (h1) item(svgTitle(), P + 'title', function (mr) {
          var rg = doc.createRange(); rg.selectNodeContents(h1); var rs = rg.getClientRects(); if (!rs.length) return null;
          var a = rs[0], right = 0;
          for (var k = 0; k < rs.length; k++) if (rs[k].top < a.bottom - 4 && rs[k].bottom > a.top + 4 && rs[k].width > 0) right = Math.max(right, rs[k].right);
          if (!right || right + 40 > doc.documentElement.clientWidth) return null;
          var fs = parseFloat(getComputedStyle(h1).fontSize) || 32, w = Math.max(34, Math.min(56, fs * 1.05)), hh = w * 22 / 38;
          return { l: right - mr.left + 6, t: a.top - mr.top - hh * 0.3, w: w, h: hh };
        });
        var seg = T.seg, sel0 = T.sel;
        if (seg || sel0) item(svgTabFloret(), P + 'segfl', function (mr) {
          var a = seg ? seg.querySelector(selQ) : sel0;
          if (!vis(a)) return null;
          /* 桂花别在胶囊右肩的弧线上：右端圆弧 46° 那一点当花心，稍往外 1.5px */
          var r = a.getBoundingClientRect(), r0 = Math.min(parseFloat(getComputedStyle(a).borderTopLeftRadius) || 0, r.height / 2, r.width / 2), an = 0.8;
          var cx = r.right - r0 + (r0 + 1.5) * Math.sin(an), cy = r.top + r0 - (r0 + 1.5) * Math.cos(an);
          return { l: cx - mr.left - 6.5, t: cy - mr.top - 6.5, w: 13, h: 13 };
        });
        if (seg && !seg.classList.contains('dsh-sm')) item(svgSprig(), P + 'segsp', function (mr) {
          var r = seg.getBoundingClientRect(); if (!r.width || r.right + 28 > doc.documentElement.clientWidth) return null;
          return { l: r.right - mr.left - 4, t: r.top - mr.top - 12, w: 30, h: 33 };
        });
        T.panels.forEach(frame);
        if (T.btn) mainPiece(T.btn, '<i></i><b></b>', P + 'btnglint');
      }
      layout();
    }
    function same(a, b) { if (!a || !b) return false; var x = flat(a), y = flat(b); if (x.length !== y.length) return false; for (var k = 0; k < x.length; k++) if (x[k] !== y[k]) return false; return true; }
    var ctimer = 0, lastC = 0, ltimer = 0;
    function check() {
      ctimer = 0; if (dead) return;
      lastC = Date.now();
      var T = collect();
      if (!same(T, cur)) build(T); else layout();
    }
    function onMut(ms) {
      for (var k = 0; k < ms.length; k++) {
        var t = ms[k].target;
        if ((layer && layer.contains(t)) || (t.closest && t.closest('.fx-piece'))) continue;
        if (!ltimer) ltimer = setTimeout(function () { ltimer = 0; layout(); }, 120);
        if (!ctimer) ctimer = setTimeout(check, Math.max(250, 600 - (Date.now() - lastC)));
        return;
      }
    }
    var pmo = main && g.MutationObserver ? new MutationObserver(onMut) : null;
    if (pmo) pmo.observe(main, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-pressed', 'aria-selected', 'hidden'] });
    check();
    on(g, 'resize', layout);

    /* 真实月面图稍后再填（不在开场里做重活）/ fill the real moon texture later */
    function fillMoon() { var u = logoMoonURL(); if (!u) return; Array.prototype.forEach.call(doc.querySelectorAll('.' + P + 'pc image[data-moon]'), function (im) { if (!im.getAttribute('href')) im.setAttribute('href', u); }); }
    var moonReady = false;
    later(function () { if (dead) return; moonReady = true; fillMoon(); });
    var _build = build; build = function (T) { _build(T); if (moonReady) fillMoon(); };

    /* 开场期间藏着，开场亮起（reveal / done）后依次浮现；没有开场就直接浮现 */
    var cmo = null, st = 0, t0 = setTimeout(function () {
      if (dead) return;
      var show = function () { if (!dead) root.classList.add(P + 'show'); };
      if (!root.classList.contains('fx-intro-on')) { st = setTimeout(show, 30); return; }
      cmo = new MutationObserver(function () { if (!root.classList.contains('fx-intro-on')) { cmo.disconnect(); cmo = null; show(); } });
      cmo.observe(root, { attributes: true, attributeFilter: ['class'] });
    }, 0);

    return function () {
      dead = true; clearTimeout(t0); clearTimeout(st); clearTimeout(ctimer); clearTimeout(ltimer);
      if (cmo) cmo.disconnect(); if (pmo) pmo.disconnect(); if (ro) ro.disconnect();
      root.classList.remove(P + 'show');
      offs.forEach(function (f) { f(); });
      clearMain();
      pcs.forEach(function (n) { n.remove(); });
      if (layer) layer.remove();
      hostStyles.forEach(function (p) { p[0].style.position = p[1]; });
      if (styleEl) { styleEl.remove(); styleEl = null; }
    };
  }

  /* ───────────────────────── 开场 ───────────────────────── */
  var FS_MAIN = '#version 300 es\nprecision highp float;out vec4 o;\n' + [
    'uniform vec2 uRes;uniform float uT,uDpr,uMoonA,uHalo,uRab,uZoom,uFade,uHaze,uGlint;',
    'uniform vec3 uMoon;uniform vec4 uFly,uFlash,uTR;uniform vec2 uTxt;',
    'uniform sampler2D uMap,uCl,uTx;',
    'vec3 h33(vec3 p){p=fract(p*vec3(.1031,.1030,.0973));p+=dot(p,p.yxz+33.33);return fract((p.xxy+p.yxx)*p.zyx);}',
    'vec3 aces(vec3 x){return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.);}',
    'const vec3 MLC=vec3(1.,.90,.75);',
    'float gRab=0.,gRim=0.;',
    'vec3 moonCol(vec2 q,float pxq,float rab){',
    ' float N=float(textureSize(uMap,0).x);vec2 tu=q*.5+.5;float lod=max(0.,log2(pxq*N*.5));',
    ' float e=max(1./N,pxq*.5);vec4 m=textureLod(uMap,tu,lod);',
    ' vec4 sx=textureLod(uMap,tu+vec2(e,0.),lod)-textureLod(uMap,tu-vec2(e,0.),lod);',
    ' vec4 sy=textureLod(uMap,tu+vec2(0.,e),lod)-textureLod(uMap,tu-vec2(0.,e),lod);',
    ' float hx=sx.g,hy=sy.g,bx=sx.b,by=sy.b;',
    ' float r2=dot(q,q);float mu=sqrt(max(1.-r2,0.));vec2 sl=vec2(hx,hy)/(16.*e)*.16*smoothstep(1.,.88,sqrt(r2));',
    ' vec3 n=normalize(vec3(q-sl*3.,mu));vec3 L=normalize(vec3(-.29,.12,.95));',
    ' float mu0=max(dot(n,L),0.);float ls=2.*mu0/(mu0+mu+.05);',
    ' float sh=(ls*.62+mu0*1.25*.38)*(.8+.2*pow(mu,.4));',
    ' float al=m.r;float cool=clamp((.62-al)*2.2,0.,1.);',
    ' al*=1.-.20*m.b*rab;',
    ' vec3 c=MLC*vec3(1.-.035*cool,1.-.01*cool,1.+.06*cool)*al*sh*.85;',
    ' float rim=clamp(length(vec2(bx,by))/(e*2.)*.035,0.,1.);',
    ' gRab=m.b*rab;gRim=rim*rab*(.4+.6*mu);',
    ' return c;}',
    'vec2 cden(vec2 p,float cov,vec2 off){vec2 w=texture(uCl,p*.37+vec2(.13,.71)).ba-.5;',
    ' float g2=texture(uCl,p*2.6-w*.6).g*.34;float d=texture(uCl,p+w*.42).r*.66+g2;float dl=texture(uCl,p+off+w*.42).r*.66+g2;',
    ' return vec2(smoothstep(cov,cov+.3,d),smoothstep(cov,cov+.3,dl));}',
    'void main(){vec2 fc=gl_FragCoord.xy;float S=min(uRes.x,uRes.y);vec2 mc=uMoon.xy;float R=uMoon.z;',
    ' float dm=length(fc-mc);float rn=dm/R;float yy=fc.y/uRes.y;',
    ' vec3 col=mix(vec3(.011,.012,.022),vec3(.002,.003,.008),yy);',
    /* 星 */
    ' float cs=uDpr*64.;vec2 ce=floor(fc/cs),cf=fc/cs-ce;vec3 hr=h33(vec3(ce,3.));',
    ' if(hr.z<.5){vec2 sp=hr.xy*.8+.1;float d=length(cf-sp)*64.;float tw=.55+.45*sin(uT*(1.3+hr.y*2.)+hr.z*40.);',
    '  col+=vec3(.78,.82,1.)*exp(-d*d*1.3)*(.25+.75*hr.x*hr.x)*tw*.5*smoothstep(1.6,4.5,rn)*uHaze;}',
    /* 月晕 */
    ' float o1=max(rn-1.,0.);float hal=(.40*exp(-o1*4.6)+.05*exp(-o1*1.2)+.012*exp(-o1*.3))*mix(1.,smoothstep(0.,1.,rn)*.7+.3,1.-uMoonA);',
    ' vec3 ring=vec3(exp(-pow((rn-2.66)/.15,2.)),exp(-pow((rn-2.76)/.17,2.)),exp(-pow((rn-2.88)/.2,2.)));',
    ' col+=(MLC*hal*.85+ring*vec3(.010,.009,.010))*uHalo;',
    /* 月面 */
    ' if(rn<1.02){vec2 q=(fc-mc)/R;vec3 mcl=moonCol(q*1.0005,1./R,uRab);float aa=smoothstep(1.,1.-1.6/R,rn);col=mix(col,mcl*uMoonA+col*.12,aa*uMoonA);gRab*=aa*uMoonA;gRim*=aa*uMoonA;}',
    /* 云：远、中、近三层，越近推镜越明显 */
    ' vec2 Pp=(fc-uRes*.5)/S;float by=(fc.y-mc.y)/R;vec2 tm=normalize(mc-fc+1e-3);',
    ' float gm=exp(-max(rn-.9,0.)*2.1);float gm2=exp(-max(rn-.7,0.)*3.4);',
    ' for(int i=0;i<3;i++){float fi=float(i);',
    '  float zk=mix(.5,2.2,fi*.5);vec2 p=Pp/(1.+(uZoom-1.)*zk);',
    '  vec2 sc=i==0?vec2(.55,2.6):i==1?vec2(.6,1.9):vec2(.42,1.15);',
    '  float sp=i==0?.006:i==1?.012:.022;float cov=i==0?.50:i==1?.47:.45;float op=i==0?.55:i==1?.8:.92;',
    '  float band=i==0?exp(-pow((by-.62)/.55,2.)):i==1?exp(-pow((by+.42)/.42,2.)):(smoothstep(-.55,-1.7,by)+.28*exp(-pow((by-.05)/.75,2.)));',
    '  if(band<.004)continue;vec2 uv=p*sc+vec2(uT*sp+fi*.37,fi*.29);',
    '  vec2 dd=cden(uv,cov,tm*sc*.045)*band;float d=dd.x;if(d<.002)continue;',
    '  float dl=dd.y;float lit=exp(-dl*2.4);',
    '  vec3 cc=vec3(.014,.016,.026)+MLC*uHalo*((.014+.42*gm)*lit*(.5+.5*(1.-d))+.38*gm2*(1.-d)*(1.-d));',
    '  col=mix(col,cc,d*op);}',
    ' col+=vec3(.014,.016,.026)*smoothstep(.45,0.,yy)*uHaze;',
    ' col=aces(col*1.02);col=pow(col,vec3(1./2.2));',
    ' col=mix(col,col*vec3(.80,.99,.93)+vec3(0.,.02,.015),gRab*.28)+vec3(.45,.85,.72)*gRim*.08;',
    /* 字 */
    ' if(uTxt.y>0.){vec2 tp=(fc-uTR.xy)/uTR.zw;',
    '  if(tp.x>-.05&&tp.x<1.05&&tp.y>-.2&&tp.y<1.2){float rv=uTxt.x;float mk=smoothstep(tp.x-.22,tp.x,rv*1.25-.02);',
    '   vec2 tq=tp+vec2(0.,(1.-mk)*-.05);float a=textureLod(uTx,tq,(1.-mk)*4.5).a*mk;float glw=textureLod(uTx,tq,4.6).a;',
    '   vec3 gold=mix(vec3(.80,.60,.31),vec3(1.,.94,.80),smoothstep(.15,.95,tp.y));',
    '   float gli=exp(-pow((tp.x-uGlint-(tp.y-.5)*.3)/.05,2.));',
    '   col=mix(col,gold+gli*vec3(.55,.48,.34),a*uTxt.y)+vec3(.95,.72,.38)*glw*.16*mk*uTxt.y;}}',
    /* 暗角 + 颗粒 */
    ' vec2 uv0=fc/uRes-.5;col*=1.-.42*pow(length(uv0*vec2(uRes.x/S,uRes.y/S)*.9),2.4);',
    ' col+=(h33(vec3(fc,floor(uT*30.))).x-.5)*.03;',
    ' vec3 rgb=col*uFade;float al=uFade;',
    /* 飞往 Logo 的小月亮 */
    ' if(uFly.w>0.){float fr=length(fc-uFly.xy)/uFly.z;',
    '  float g1=exp(-max(fr-1.,0.)*1.5)*.45+exp(-max(fr-1.,0.)*.35)*.12;vec3 gc=vec3(1.,.88,.66)*g1*uFly.w;',
    '  rgb=rgb+gc*(1.-min(al,1.)*.3);al=max(al,clamp(g1*uFly.w,0.,1.));',
    '  if(fr<1.03){vec2 q=(fc-uFly.xy)/uFly.z;vec3 m=aces(moonCol(q,1./uFly.z,0.)*1.02);m=pow(m,vec3(1./2.2));',
    '   float aa=smoothstep(1.,1.-1.5/uFly.z,fr)*uFly.w;rgb=mix(rgb,m,aa);al=max(al,aa);}}',
    ' if(uFlash.w>0.){float d=length(fc-uFlash.xy)/uDpr;float rr=uFlash.z*46.;',
    '  float ri=exp(-pow((d-rr)/(2.+uFlash.z*5.),2.))*(1.-uFlash.z)+exp(-d/9.)*(1.-uFlash.z)*.8;',
    '  rgb+=vec3(1.,.9,.7)*ri*uFlash.w;al=max(al,clamp(ri*uFlash.w,0.,1.));}',
    ' o=vec4(rgb,clamp(al,0.,1.));}'
  ].join('\n');

  var VS_PT = '#version 300 es\nlayout(location=0) in vec4 a0;layout(location=1) in vec4 a1;uniform vec2 uRes;out vec4 v1;out float vR;\n'
    + 'void main(){gl_Position=vec4(a0.xy/uRes*2.-1.,0.,1.);gl_PointSize=a0.z;v1=a1;vR=a0.w;}';
  var FS_PT = '#version 300 es\nprecision highp float;in vec4 v1;in float vR;out vec4 o;\n' + [
    'void main(){vec2 p=gl_PointCoord*2.-1.;p.y=-p.y;float c=cos(vR),s=sin(vR);p=mat2(c,-s,s,c)*p;',
    ' float bl=v1.x;p*=1.+bl*1.5;float fl=v1.z;p.x/=max(abs(fl),.22);float k=v1.w;float sd;',
    ' if(k<.5){sd=1e3;for(int i=0;i<4;i++){float a=float(i)*1.5708;vec2 dd=vec2(cos(a),sin(a));vec2 pp=p-dd*.44;',
    '   vec2 pr=vec2(dot(pp,dd),dot(pp,vec2(-dd.y,dd.x)));sd=min(sd,length(pr/vec2(.46,.39))*.39-.39);}}',
    ' else if(k<1.5){sd=length(p*vec2(1.65,1.))-.82;}',
    ' if(k<1.5)sd=mix(sd,length(p)-.7,smoothstep(.25,.75,bl));',
    ' else{sd=length(p)-.18;}',
    ' float bw=.035+bl*.95;float a=smoothstep(bw,-bw,sd);',
    ' float r=length(p);vec3 col=mix(vec3(.86,.45,.12),vec3(1.,.87,.58),smoothstep(.08,.75,r));',
    ' if(k<.5)col=mix(vec3(.62,.30,.08),col,max(smoothstep(.05,.2,r),bl));',
    ' col*=.82+.3*(.5+.5*fl);',
    ' col+=smoothstep(-.4,0.,sd)*bl*.25;',
    ' float al=v1.y/(1.+bl*1.4);',
    ' if(k>1.5){col=vec3(1.,.9,.7);a=exp(-r*r*9.)+exp(-r*2.5)*.25;al=v1.y;}',
    ' o=vec4(col*a*al,a*al*(k>1.5?.4:1.));}'
  ].join('\n');

  /* 问候字：中日文逐字排、字距拉开；其他语言整句排（泰文的上下标不能拆开）。用系统字体兜底，量过宽度，放不下就缩小。
     Greeting: CJK set glyph by glyph with wide tracking; other scripts as whole runs (Thai marks must not be split).
     System font stacks only; measured and shrunk to fit the screen. */
  var CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
  var FAM_CJK = '"Songti SC","STSong","Noto Serif SC","Source Han Serif SC","Source Han Serif CN","Noto Serif CJK SC","Noto Serif JP","Hiragino Mincho ProN","Yu Mincho","SimSun",serif';
  var FAM_LAT = 'Georgia,"Times New Roman","Noto Serif","Noto Serif Thai","Thonburi","Leelawadee UI","Tahoma",serif';
  function runW(x, str, sp, cjk) {
    if (!cjk) return x.measureText(str).width;
    var w = 0; for (var i = 0; i < str.length; i++) w += x.measureText(str[i]).width; return w + sp * (str.length - 1);
  }
  function runDraw(x, str, cx, y, sp, cjk) {
    if (!cjk) { x.fillText(str, cx, y); return; }
    for (var i = 0; i < str.length; i++) { x.fillText(str[i], cx, y); cx += x.measureText(str[i]).width + sp; }
  }
  function textCanvas(w, dpr, phone, title, subT) {
    title = String(title || ''); subT = String(subT || '');
    var cjk1 = CJK.test(title), cjk2 = CJK.test(subT);
    var fam1 = cjk1 ? FAM_CJK : FAM_LAT, fam2 = cjk2 ? FAM_CJK : FAM_LAT;
    var fs = phone ? Math.round(Math.min(36, w * 0.095)) : Math.round(Math.max(44, Math.min(66, w * 0.044))), sub = phone ? 12 : 14;
    if (!cjk1) fs = Math.round(fs * 0.86);
    if (!cjk2) sub += 1;
    var c = doc.createElement('canvas'), x = c.getContext('2d');
    var maxW = Math.min(w - (phone ? 36 : 120), 1100);
    var sp1 = cjk1 ? fs * 0.34 : 0, sp2 = cjk2 ? sub * 0.9 : 0;
    x.font = '400 ' + fs + 'px ' + fam1;
    var w1 = runW(x, title, sp1, cjk1);
    if (w1 > maxW) { var k = maxW / w1; fs = Math.max(16, Math.floor(fs * k)); sp1 = cjk1 ? fs * 0.34 : 0; x.font = '400 ' + fs + 'px ' + fam1; w1 = runW(x, title, sp1, cjk1); }
    x.font = '400 ' + sub + 'px ' + fam2;
    var w2 = runW(x, subT, sp2, cjk2), lines = w2 + 120 <= maxW;
    if (w2 > maxW) { sub = Math.max(10, Math.floor(sub * maxW / w2)); sp2 = cjk2 ? sub * 0.9 : 0; x.font = '400 ' + sub + 'px ' + fam2; w2 = runW(x, subT, sp2, cjk2); }
    var asc = cjk1 ? 1.2 : 1.5, pad = fs * 0.5, W = Math.min(w, Math.max(w1, lines ? w2 + 120 : w2) + pad * 2), H = fs * asc + sub * 3.4 + pad * 2;
    c.width = Math.ceil(W * dpr); c.height = Math.ceil(H * dpr);
    x = c.getContext('2d'); x.scale(dpr, dpr);
    x.fillStyle = '#fff'; x.textBaseline = 'alphabetic';
    x.font = '400 ' + fs + 'px ' + fam1;
    var by = pad + fs * (cjk1 ? 0.95 : 1.1);
    runDraw(x, title, (W - w1) / 2, by, sp1, cjk1);
    x.font = '400 ' + sub + 'px ' + fam2; x.globalAlpha = 0.86;
    var sy = by + fs * (cjk1 ? 0.38 : 0.45) + sub * 1.9;
    runDraw(x, subT, (W - w2) / 2, sy, sp2, cjk2);
    if (lines) {
      x.globalAlpha = 0.5;
      var ly = sy - sub * 0.36, gap = 14, L = 44;
      var gr = x.createLinearGradient((W - w2) / 2 - gap - L, 0, (W - w2) / 2 - gap, 0); gr.addColorStop(0, 'rgba(255,255,255,0)'); gr.addColorStop(1, '#fff');
      x.fillStyle = gr; x.fillRect((W - w2) / 2 - gap - L, ly, L, 0.8);
      var gr2 = x.createLinearGradient((W + w2) / 2 + gap, 0, (W + w2) / 2 + gap + L, 0); gr2.addColorStop(0, '#fff'); gr2.addColorStop(1, 'rgba(255,255,255,0)');
      x.fillStyle = gr2; x.fillRect((W + w2) / 2 + gap, ly, L, 0.8);
    }
    return { c: c, w: W, h: H, mainY: by };
  }

  function intro(ctx) {
    var canvas = ctx.canvas, W = ctx.w, H = ctx.h, phone = W < 760;
    var dpr = Math.min(ctx.dpr, phone ? 2 : 1.75);
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    var gl = canvas.getContext('webgl2', { premultipliedAlpha: true, alpha: true, antialias: false });
    var raf = 0, timers = [], dead = false, root = doc.documentElement;
    function bail() { var t = setTimeout(ctx.done, 300); return function () { clearTimeout(t); }; }
    if (!gl) return bail();
    var prMain, prPt, prCl, prMoon, q, mapT, clT, txT, vao, buf, text, ready = false, pbo = null;
    var KPC = gl.getExtension('KHR_parallel_shader_compile');
    try {
      prMain = mkProg(gl, VS_QUAD, FS_MAIN, true);
      prPt = mkProg(gl, VS_PT, FS_PT, true);
      prCl = mkProg(gl, VS_QUAD, FS_CLOUDMAP, true);
      if (!MAP) prMoon = mkProg(gl, VS_QUAD, FS_MOONMAP, true);
    } catch (e) { loseGL(gl); return bail(); }
    busy = true;
    /* 取回月面像素；预热没走到这一步也没关系，moonMap() 会自己再烘一次 / collect the moon pixels; moonMap() bakes its own if this never runs */
    function takeMap() {
      if (!pbo) return;
      var d = new Uint8Array(pbo.n * pbo.n * 4);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo.b); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, d); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.deleteBuffer(pbo.b); MAP = { n: pbo.n, d: d }; pbo = null;
    }
    /* 着色器并行编译完再烘焙贴图、开始计时（不卡主线程） */
    function setup() {
      finProg(gl, prMain); finProg(gl, prPt);
      q = quad(gl);
      if (MAP) {
        mapT = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, mapT);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, MAP.n, MAP.n, 0, gl.RGBA, gl.UNSIGNED_BYTE, MAP.d);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      } else {
        var n = phone ? 512 : 768, r = bakeTex(gl, prMoon, n, 'pbo');
        mapT = r.tex; pbo = { b: r.pbo, n: n }; prMoon = null;
      }
      clT = bakeTex(gl, prCl, 512, 'repeat').tex; prCl = null;
      text = textCanvas(W, dpr, phone, ctx.text && ctx.text.title || '月圆人团圆', ctx.text && ctx.text.sub || '中秋快乐');
      txT = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, txT);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, text.c);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    function compiled() {
      if (!KPC) return true;
      return [prMain, prPt, prCl, prMoon].every(function (p) { return !p || gl.getProgramParameter(p, KPC.COMPLETION_STATUS_KHR); });
    }

    /* 桂花粒子 */
    var NP = phone ? 34 : 68, parts = [], TR = [];
    function spawn(p, initial) {
      var fg = Math.random() < 0.14;
      p.z = fg ? rnd(0.32, 0.5) : rnd(0.75, 2.0);
      p.x = rnd(-0.1, 1.05) * W; p.y = initial ? rnd(-0.15, 1.0) * H : rnd(-0.25, -0.05) * H;
      p.s = rnd(13, 19) * (phone ? 0.8 : 1); p.ph = Math.random() * 6.28; p.rot = Math.random() * 6.28;
      p.vr = rnd(-1.2, 1.2); p.fw = rnd(0.6, 1.4); p.kind = Math.random() < 0.22 ? 1 : 0;
      p.vy = rnd(16, 30); p.vx = rnd(10, 24); p.a0 = rnd(0.55, 0.95); p.delay = initial ? rnd(0.2, 1.6) : 0;
    }
    for (var i = 0; i < NP; i++) { var pp = {}; spawn(pp, true); parts.push(pp); }
    var MAXP = NP + 24, arr = new Float32Array(MAXP * 8);
    vao = gl.createVertexArray(); buf = gl.createBuffer();
    gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferData(gl.ARRAY_BUFFER, arr.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16);
    gl.bindVertexArray(null);

    /* 构图 */
    var R0 = phone ? Math.min(W * 0.36, H * 0.2) : Math.min(H * 0.27, W * 0.2);
    var MY = phone ? H * 0.37 : H * 0.41, MX = W * 0.5;
    var FOC = { x: W * 0.5, y: MY };
    var textY = Math.min(H * 0.88, MY + R0 * 1.0 + (phone ? 56 : 74));
    var an = ctx.anchors(), logo = an.logo || { x: 34, y: 30, w: 32 };
    var target = { x: logo.x + (logo.w || 32) * 0.5 - 4, y: logo.y - (logo.h || 32) * 0.5 + 4 };
    var END = 4.75, FLY0 = 3.55, FLY1 = 4.35;
    root.classList.add(P + 'await');
    var arrived = false, revealed = false;

    var t = 0, last = performance.now();
    /* 预热：画布先藏着，反复画 3.0 秒那一帧（月、兔、字、花瓣都在），稳了把时间拨回 0 开演（见 warm.ts）
       Warm-up: with the canvas hidden, paint the 3.0 s frame (moon, rabbit, text, petals), then rewind and start */
    var warmed = false, unveil = veil(canvas);
    var warm = warmUp(gl, function () { t = 3; paint(0); t = 0; }, takeMap);
    function frame(now) {
      raf = requestAnimationFrame(frame);
      if (!ready) {
        if (!compiled()) return;
        try { setup(); } catch (e) { if (g.console) console.warn('[fx-midautumn]', e); stopAll(true); ctx.done(); return; }
        ready = true; last = now; return;
      }
      if (!warmed) {
        if (!warm(now)) return;
        warmed = true; last = now; paint(0); unveil(); if (ctx.ready) ctx.ready(); return;
      }
      var dt = Math.min(0.05, (now - last) / 1000); last = now;
      if (doc.hidden) return;
      t += dt;
      paint(dt);
    }
    function paint(dt) {
      /* 时间线 */
      var rise = ease.out3(seg(t, 0.0, 2.7));
      var zoom = 1 + 0.085 * ease.io(seg(t, 0, END));
      var moonIn = ease.io(seg(t, 0.15, 1.7)), moonA = moonIn * (1 - ease.io(seg(t, FLY0, FLY0 + 0.1))), haloA = moonIn * (1 - ease.io(seg(t, FLY0, FLY0 + 0.4)));
      var my = MY + (1 - rise) * H * 0.62;
      var mxz = FOC.x + (MX - FOC.x) * zoom, myz = FOC.y + (my - FOC.y) * zoom, R = R0 * zoom * (0.92 + 0.08 * rise);
      var rab = ease.io(seg(t, 1.7, 2.6)) * (1 - ease.io(seg(t, 3.05, 3.5)));
      var tr = seg(t, 1.75, 3.0), ta = Math.min(1, seg(t, 1.7, 2.0) * 1) * (1 - ease.io(seg(t, 3.35, 3.85)));
      var fade = 1 - ease.io(seg(t, 3.7, 4.5));
      var haze = ease.io(seg(t, 0, 1.2));
      /* 小月亮：从月心生出，沿弧线飞到 Logo */
      var fl = seg(t, FLY0, FLY1), fe = ease.io3(fl), fly = [0, 0, 1, 0];
      if (t >= FLY0 - 0.2 && !revealed) { revealed = true; if (ctx.reveal) ctx.reveal(); }
      if (t >= FLY0 - 0.15 && t < END) {
        var x0 = mxz, y0 = myz, x2 = target.x, y2 = target.y, x1 = (x0 + x2) * 0.5 - W * 0.05, y1 = Math.min(y0, y2) - H * 0.18;
        var u = 1 - fe, fx = u * u * x0 + 2 * u * fe * x1 + fe * fe * x2, fy = u * u * y0 + 2 * u * fe * y1 + fe * fe * y2;
        var r0 = R, r1 = 4.0;
        var fr = r0 * Math.pow(r1 / r0, ease.io(fl));
        var fa = ease.io(seg(t, FLY0 - 0.06, FLY0 + 0.06)) * (1 - seg(t, FLY1 + 0.02, FLY1 + 0.18));
        fly = [fx, fy, Math.max(fr, 2.5), fa];
        if (fl > 0 && fl < 1 && TR.length < 24 && Math.random() < 0.75) TR.push({ x: fx + rnd(-3, 3), y: fy + rnd(-3, 3), vx: rnd(-20, 20), vy: rnd(-10, 25), life: 0, max: rnd(0.4, 0.8), s: rnd(5, 11) });
      }
      var flash = [0, 0, 0, 0];
      if (t >= FLY1) {
        var fp = seg(t, FLY1, FLY1 + 0.55); flash = [target.x, target.y, ease.out3(fp), 1 - fp * 0.2];
        if (!arrived) {
          arrived = true; root.classList.remove(P + 'await');
          var el = doc.querySelector('.' + P + 'logo'); if (el) { el.classList.remove('is-arrive'); void el.offsetWidth; el.classList.add('is-arrive'); }
        }
      }
      if (t >= END) { stopAll(false); ctx.done(); return; }

      var cw = canvas.width, ch = canvas.height;
      gl.viewport(0, 0, cw, ch);
      gl.disable(gl.BLEND);
      gl.useProgram(prMain);
      var U = prMain.u;
      gl.uniform2f(U.uRes, cw, ch); gl.uniform1f(U.uT, t); gl.uniform1f(U.uDpr, dpr);
      gl.uniform3f(U.uMoon, mxz * dpr, (H - myz) * dpr, R * dpr);
      gl.uniform1f(U.uMoonA, moonA); gl.uniform1f(U.uHalo, haloA); gl.uniform1f(U.uRab, rab); gl.uniform1f(U.uZoom, zoom); gl.uniform1f(U.uFade, fade); gl.uniform1f(U.uHaze, haze);
      gl.uniform1f(U.uGlint, -0.3 + 1.6 * ease.io(seg(t, 2.75, 3.45)));
      gl.uniform4f(U.uFly, fly[0] * dpr, (H - fly[1]) * dpr, fly[2] * dpr, fly[3]);
      gl.uniform4f(U.uFlash, flash[0] * dpr, (H - flash[1]) * dpr, flash[2], flash[3] * (1 - seg(t, FLY1 + 0.25, END)));
      var tyc = textY + (FOC.y - textY) * 0 + (textY - FOC.y) * (zoom - 1) * 0.5;
      gl.uniform4f(U.uTR, (MX - text.w / 2) * dpr, (H - tyc - text.h / 2) * dpr, text.w * dpr, text.h * dpr);
      gl.uniform2f(U.uTxt, ease.io(tr), ta);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, mapT); gl.uniform1i(U.uMap, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, clT); gl.uniform1i(U.uCl, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, txT); gl.uniform1i(U.uTx, 2);
      gl.bindVertexArray(q.vao); gl.drawArrays(gl.TRIANGLES, 0, 3);

      /* 粒子 */
      var n = 0, cx0 = FOC.x, cy0 = FOC.y;
      for (var k = 0; k < parts.length; k++) {
        var p = parts[k];
        var sway = Math.sin(t * p.fw + p.ph);
        p.x += (p.vx * (0.6 + 0.4 * Math.sin(t * 0.7 + p.ph)) + sway * 14) / p.z * dt;
        p.y += (p.vy + Math.cos(t * p.fw * 1.3 + p.ph) * 6) / p.z * dt;
        p.rot += p.vr * dt;
        if (p.y > H * 1.15 || p.x > W * 1.15) spawn(p, false);
        var par = 1 + (zoom - 1) * (1 / p.z) * 1.6;
        var sx = cx0 + (p.x - cx0) * par, sy = cy0 + (p.y - cy0) * par;
        var bl = Math.min(1, Math.abs(1 / p.z - 1 / 1.15) * 0.75);
        var size = p.s / p.z * zoom;
        var al = p.a0 * ease.io(seg(t, p.delay, p.delay + 0.9)) * fade;
        if (al <= 0.003) continue;
        var o = n * 8;
        arr[o] = sx * dpr; arr[o + 1] = (H - sy) * dpr; arr[o + 2] = Math.min(400, size * (1 + bl * 1.5) * dpr); arr[o + 3] = p.rot;
        arr[o + 4] = bl; arr[o + 5] = al; arr[o + 6] = Math.cos(t * p.fw * 1.7 + p.ph); arr[o + 7] = p.kind;
        n++;
      }
      for (k = TR.length - 1; k >= 0; k--) {
        var s = TR[k]; s.life += dt; if (s.life > s.max) { TR.splice(k, 1); continue; }
        s.vy += 30 * dt; s.x += s.vx * dt; s.y += s.vy * dt; s.vx *= 0.97;
        if (n >= MAXP) continue;
        var lf = 1 - s.life / s.max, oo = n * 8;
        arr[oo] = s.x * dpr; arr[oo + 1] = (H - s.y) * dpr; arr[oo + 2] = s.s * dpr; arr[oo + 3] = 0;
        arr[oo + 4] = 0; arr[oo + 5] = lf * lf; arr[oo + 6] = 1; arr[oo + 7] = 2;
        n++;
      }
      if (n) {
        gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.useProgram(prPt); gl.uniform2f(prPt.u.uRes, cw, ch);
        gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, arr, 0, n * 8);
        gl.bindVertexArray(vao); gl.drawArrays(gl.POINTS, 0, n);
        gl.bindVertexArray(null);
      }
    }
    function stopAll(lose) {
      if (dead) return; dead = true;
      cancelAnimationFrame(raf); timers.forEach(clearTimeout);
      root.classList.remove(P + 'await');
      idle();
      function clean() {
        try {
          [mapT, clT, txT].forEach(function (x) { if (x) gl.deleteTexture(x); });
          gl.deleteBuffer(buf); gl.deleteVertexArray(vao); if (q) { gl.deleteBuffer(q.buf); gl.deleteVertexArray(q.vao); }
          [prMain, prPt, prCl, prMoon].forEach(function (x) { if (x) gl.deleteProgram(x); });
        } catch (e) {}
        loseGL(gl);
      }
      /* 还在后台编译时立刻删会卡住主线程：等编译完再清理 */
      var tries = 0;
      (function wait() { if (ready || compiled() || ++tries > 300) setTimeout(clean, lose ? 0 : 1000); else setTimeout(wait, 100); })();
    }
    raf = requestAnimationFrame(function (n0) { last = n0; frame(n0); });
    return function () { stopAll(true); };
  }

  /* ───────────────────────── 常驻场景 ───────────────────────── */
  function ambient(ctx) {
    var c = ctx.canvas, x = c.getContext('2d'), W, H, D, phone, L = {}, raf = 0, dead = false, pend = false;
    var clouds = [], petals = [], sprMoon = null, sprites = [], layer = doc.createElement('canvas'), lx = layer.getContext('2d');
    /* 重活（月亮、云、桂花贴图）不在切换那一帧做：空闲时分几步做完，做好之前只画月光底和光晕 */
    var idleIds = [];
    function idleRun(fn) {
      var id;
      if (g.requestIdleCallback) { id = g.requestIdleCallback(function () { if (!dead) fn(); }, { timeout: 400 }); idleIds.push(['i', id]); }
      else { id = setTimeout(function () { if (!dead) fn(); }, 60); idleIds.push(['t', id]); }
    }
    function calmDraw() { if (ctx.calm && sprites.length) draw(7.3); }
    function needMoon() {
      if (MAP) idleRun(function () { buildMoon(); calmDraw(); });
      else if (!pend) { pend = true; later(function () { if (dead) return; buildMoon(); calmDraw(); }); }
    }
    function layout(m) {
      W = m.w; H = m.h; D = m.dpr; phone = W < 760;
      L.R = phone ? 40 : 74; L.x = W - (phone ? 34 : 64); L.y = phone ? 58 : 40;
      layer.width = Math.ceil(W * D / 2); layer.height = Math.ceil(H * D / 2);
      if (sprites.length) { needMoon(); return; }
      if (pend) return;
      pend = true;
      idleRun(function () {
        for (var b = 0; b < 3; b++) { sprites.push(floretSprite(10 * D, [0, 1.2, 2.6][b] * D, false)); sprites.push(floretSprite(8 * D, [0, 1.2, 2.6][b] * D, true)); }
        var NPt = phone ? 4 : 7;
        for (var i = 0; i < NPt; i++) petals.push(newPetal(true));
        idleRun(function () {
          for (var s = 0; s < 4; s++) clouds.push({ img: cloudStrip(260, 46, s * 3.7 + 1), u: Math.random(), sp: rnd(0.0035, 0.007) * (s % 2 ? 1 : 0.8), dy: [-0.55, 0.35, 0.9, -1.4][s], w: [5.2, 4.2, 6, 3.6][s], h: [0.9, 0.7, 1.1, 0.55][s], a: [0.75, 0.6, 0.5, 0.45][s] });
          pend = false; needMoon(); calmDraw();
        });
      });
    }
    function buildMoon() {
      var raw = moonSprite(L.R * D, 1.0), m = doc.createElement('canvas'); m.width = raw.width + 8; m.height = raw.height + 8;
      var sx = m.getContext('2d'); sx.filter = 'blur(' + (0.5 * D).toFixed(2) + 'px)'; sx.drawImage(raw, 4, 4); sprMoon = m;
    }
    function newPetal(init) {
      var bl = Math.random() < 0.6 ? 2 : 1;
      return { x: rnd(0, W), y: init ? rnd(0, H) : -20, vy: rnd(7, 13), vx: rnd(3, 8), ph: Math.random() * 6.28, fw: rnd(0.3, 0.6), rot: Math.random() * 6.28, vr: rnd(-0.5, 0.5), kind: Math.random() < 0.3 ? 1 : 0, bl: bl, a: bl === 2 ? rnd(0.4, 0.55) : rnd(0.45, 0.6), s: bl === 2 ? rnd(1.2, 1.6) : rnd(0.85, 1.1) };
    }
    layout(ctx);
    ctx.resize(function (m) { layout(m); calmDraw(); });

    function draw(t) {
      var R = L.R * D, mx = L.x * D, my = L.y * D;
      x.setTransform(1, 0, 0, 1, 0, 0);
      x.clearRect(0, 0, c.width, c.height);
      /* 月光铺在顶部的一层极淡的光 */
      var wash = x.createRadialGradient(mx, my, R, mx, my, R * 9);
      wash.addColorStop(0, 'rgba(255,228,180,0.075)'); wash.addColorStop(0.35, 'rgba(200,190,220,0.025)'); wash.addColorStop(1, 'rgba(0,0,0,0)');
      x.fillStyle = wash; x.fillRect(0, 0, c.width, Math.min(c.height, my + R * 9));
      var halo = x.createRadialGradient(mx, my, R * 0.95, mx, my, R * 3.2);
      halo.addColorStop(0, 'rgba(255,232,190,0.30)'); halo.addColorStop(0.25, 'rgba(255,225,180,0.10)'); halo.addColorStop(1, 'rgba(255,220,170,0)');
      x.fillStyle = halo; x.beginPath(); x.arc(mx, my, R * 3.2, 0, 6.2832); x.fill();
      if (sprMoon) { x.globalAlpha = 0.44; x.drawImage(sprMoon, mx - sprMoon.width / 2, my - sprMoon.height / 2); x.globalAlpha = 1; }
      /* 云：先画进半分辨率的层，再按离月亮的距离上色（近处被照亮，远处是暗灰） */
      lx.setTransform(1, 0, 0, 1, 0, 0); lx.globalCompositeOperation = 'source-over'; lx.clearRect(0, 0, layer.width, layer.height);
      var hs = 0.5;
      for (var i = 0; i < clouds.length; i++) {
        var cl = clouds[i], cw = cl.w * R * hs * 2.2, chh = cl.h * R * hs * 2.2, span = cw + layer.width * 0.35;
        var u = (cl.u + t * cl.sp) % 1, cx = mx * hs - span * 0.55 + u * span, cy = my * hs + cl.dy * R * hs - chh / 2;
        lx.globalAlpha = cl.a * Math.sin(Math.PI * u);
        lx.drawImage(cl.img, cx - cw / 2, cy, cw, chh);
      }
      lx.globalAlpha = 1; lx.globalCompositeOperation = 'source-in';
      var lg = lx.createRadialGradient(mx * hs, my * hs, 0, mx * hs, my * hs, R * hs * 6);
      lg.addColorStop(0, 'rgba(255,244,222,0.95)'); lg.addColorStop(0.22, 'rgba(236,226,214,0.55)'); lg.addColorStop(0.55, 'rgba(150,156,180,0.22)'); lg.addColorStop(1, 'rgba(90,96,120,0.10)');
      lx.fillStyle = lg; lx.fillRect(0, 0, layer.width, layer.height);
      x.drawImage(layer, 0, 0, c.width, c.height);
      /* 桂花 */
      for (var k = 0; k < petals.length; k++) {
        var p = petals[k], spr = sprites[p.bl * 2 + p.kind];
        var px = (p.x + Math.sin(t * p.fw + p.ph) * 18) * D, py = p.y * D, fl = Math.cos(t * p.fw * 1.4 + p.ph);
        x.setTransform(Math.cos(p.rot + t * p.vr) * p.s * Math.max(0.25, Math.abs(fl)), Math.sin(p.rot + t * p.vr) * p.s * Math.max(0.25, Math.abs(fl)), -Math.sin(p.rot + t * p.vr) * p.s, Math.cos(p.rot + t * p.vr) * p.s, px, py);
        x.globalAlpha = p.a * Math.min(1, py / (60 * D) + 0.2);
        x.drawImage(spr, -spr.width / 2, -spr.height / 2);
      }
      x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1;
    }
    var stopIdle = function () { idleIds.forEach(function (p) { if (p[0] === 'i') g.cancelIdleCallback(p[1]); else clearTimeout(p[1]); }); };
    if (ctx.calm) { return function () { dead = true; stopIdle(); }; }
    var t0 = performance.now(), lastDraw = 0, prev = t0;
    function loop(now) {
      if (dead) return;
      pace.next();
      if (doc.hidden || (g.LQ && g.LQ.busy && g.LQ.busy())) { prev = now; return; }   /* 弹窗正在长大时先停 / hold while a popup animates */
      var dt = Math.min(0.1, (now - prev) / 1000); prev = now;
      for (var k = 0; k < petals.length; k++) { var p = petals[k]; p.y += p.vy * dt; p.x += p.vx * dt * (0.6 + 0.4 * Math.sin(now / 3000 + p.ph)); if (p.y > H + 24 || p.x > W + 30) petals[k] = newPetal(false); }
      if (now - lastDraw < 32) return;
      lastDraw = now;
      draw((now - t0) / 1000 + 4);
    }
    var pace = pacer(loop);
    pace.next();
    return function () { dead = true; pace.stop(); stopIdle(); };
  }

  g.SLFX.register('midautumn', { name: '中秋', warm: true, intro: intro, ambient: ambient, decor: decor });
})(window);


w.SLFX = prev
export default DEF
