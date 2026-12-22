// @ts-nocheck
// 节日特效：halloween。从样稿 02 仪表盘样稿/assets/fx/fx-halloween.js 移植，样稿用 SLFX.register 注册，这里接住它、作为默认导出。
// Festival effect: halloween, ported from the design sample; the sample registers through SLFX.register, caught here.
import type { FxDef } from './core'
import { pacer } from './pace'
import { linker, veil, warmUp } from './warm'

const w = window as any
const prev = w.SLFX
let DEF: FxDef = {}
w.SLFX = { register: (_k: string, d: FxDef) => { DEF = d } };

/* 万圣节 · 哥特夜（样稿）
   开场：苍白满月下浓雾漫上来；一群蝙蝠（boids 群飞 + 动态模糊）掠过月面；雕花南瓜从里面被烛火点亮（皮下透光、切口断面、火苗）；
         屏幕角上一张挂露水的蛛网一根丝一根丝织出来，丝线按月光方向闪；「万圣节快乐」先描笔画再上银色；最后一只蝙蝠离群，
         飞到 Logo 下面倒挂住——就是挂饰里那只。背景是 WebGL2 着色器（天空、月面、远山教堂剪影、枯树、四层体积雾、南瓜），
         前景蝙蝠 / 蛛网 / 字用 2D 画在上面。
   常驻：页面底边低低的一层慢雾，右上角极淡的月晕，偶尔一两只远处的蝙蝠从页边飞过。
   挂饰：Logo 下倒挂的小蝙蝠、页眉角上的露水蛛网和挂着南瓜/蝙蝠/弯月的蛛丝花环、铃铛旁的南瓜、头像上的女巫帽、选中行情卡的烛光边和站着的蝙蝠、
         各面板顶边的月光、持仓卡下角的蛛网、卡缝里吊下来的蜘蛛、下单按钮掠过的暖光、页脚的雾和整条墓园夜景、
         手机底栏顶边的蛛丝和搜索钮上的蝙蝠、当前页签的弯月。开场时全部藏着，开场结束后依次浮现。 */
(function (g) {
  'use strict';
  if (!g.SLFX) return;
  var doc = g.document, root = doc.documentElement, K = 'fxhalloween';
  var PI = Math.PI, TAU = PI * 2;

  /* ───────── 小工具 ───────── */
  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function sat(x) { return clamp(x, 0, 1); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function sstep(a, b, x) { var t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); }
  function eOut(t) { t = sat(t); return 1 - Math.pow(1 - t, 3); }
  function eInOut(t) { t = sat(t); return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
  function rngOf(seed) { var a = seed >>> 0; return function () { a = (a + 0x6D2B79F5) >>> 0; var t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  function n1(x) { var i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f); function h(n) { n = Math.sin(n * 127.1) * 43758.5453; return n - Math.floor(n); } return lerp(h(i), h(i + 1), u); }
  function calmNow() { return !!(g.LQ && g.LQ.calm); }

  /* 页面在开场时被框架缩到 0.985，这里把元素位置换回缩放前，蝙蝠才能落在挂饰的真实位置上 */
  function unscaledRect(el) {
    var r = el.getBoundingClientRect(), a = el.parentElement;
    while (a && a !== doc.body) {
      var tf = getComputedStyle(a).transform;
      if (tf && tf !== 'none') {
        var ar = a.getBoundingClientRect(), s = ar.width / (a.offsetWidth || ar.width);
        if (s > 0 && Math.abs(s - 1) > 1e-3) {
          var cx = ar.left + ar.width / 2, cy = ar.top + ar.height / 2;
          return { left: cx + (r.left - cx) / s, top: cy + (r.top - cy) / s, width: r.width / s, height: r.height / s };
        }
      }
      a = a.parentElement;
    }
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }

  /* ───────── 共用的造型 ───────── */
  /* 倒挂的蝙蝠（14×20，脚在上），挂饰和开场最后一帧共用同一条路径，交接时严丝合缝 */
  var HANG_D = 'M7 1.7C8.9 1.75 10.5 2.4 11.5 3.5L12.4 2.4L12.25 4.5C12.7 6.7 12.1 9.6 10.3 12.2C9.75 13 9.3 13.6 9 14.2C9.5 15 9.5 16.3 8.85 17.1L9 19.6L7.75 17.85Q7 18.05 6.25 17.85L5 19.6L5.15 17.1C4.5 16.3 4.5 15 5 14.2C4.7 13.6 4.25 13 3.7 12.2C1.9 9.6 1.3 6.7 1.75 4.5L1.6 2.4L2.5 3.5C3.5 2.4 5.1 1.75 7 1.7Z';
  var HANG_FOLD = 'M7 2.3C5.4 5.2 4.8 8.8 5.3 13.6M7 2.3C8.6 5.2 9.2 8.8 8.7 13.6M2.6 4.6C2.8 7.6 3.7 10.2 5.1 12.7M11.4 4.6C11.2 7.6 10.3 10.2 8.9 12.7';

  /* 角落蛛网的几何：直角三角形角落（屏幕/页眉的左上角），中心偏角落；辐射线、螺旋（有下垂）、中心小网、露珠位置 */
  function makeWeb(Lw, Lh, seed, o) {
    o = o || {};
    var rnd = rngOf(seed), hub = { x: Lw * 0.37, y: Lh * 0.37 };
    var n = o.radials || 15, rad = [], i, k;
    function hit(dx, dy) {
      var ts = [];
      if (dx < 0) ts.push(-hub.x / dx);
      if (dy < 0) ts.push(-hub.y / dy);
      var den = dx / Lw + dy / Lh; if (den > 0) ts.push((1 - hub.x / Lw - hub.y / Lh) / den);
      return Math.min.apply(null, ts);
    }
    var a0 = rnd() * TAU;
    for (i = 0; i < n; i++) {
      var a = a0 + (i + (rnd() - 0.5) * 0.45) * TAU / n, dx = Math.cos(a), dy = Math.sin(a), t = hit(dx, dy);
      rad.push({ a: a, dx: dx, dy: dy, len: t, x1: hub.x + dx * t, y1: hub.y + dy * t });
    }
    rad.sort(function (p, q) { return p.a - q.a; });
    var turns = o.turns || 16, spiral = [], f0 = 0.9, f1 = 0.17, step = (f0 - f1) / turns;
    for (k = 0; k < turns; k++) {
      for (i = 0; i < n; i++) {
        var A = rad[i], B = rad[(i + 1) % n];
        var fa = f0 - k * step - (i / n) * step, fb = f0 - k * step - ((i + 1) / n) * step;
        if (fb < f1) break;
        var ja = 1 + (rnd() - 0.5) * 0.03, jb = 1 + (rnd() - 0.5) * 0.03;
        var p0 = { x: hub.x + A.dx * A.len * fa * ja, y: hub.y + A.dy * A.len * fa * ja };
        var p1 = { x: hub.x + B.dx * B.len * fb * jb, y: hub.y + B.dy * B.len * fb * jb };
        var mx = (p0.x + p1.x) / 2, my = (p0.y + p1.y) / 2;
        /* 丝在两根辐射线之间往中心微微下垂，再带一点重力 */
        var c = { x: mx + (hub.x - mx) * 0.07, y: my + (hub.y - my) * 0.07 + Math.hypot(p1.x - p0.x, p1.y - p0.y) * 0.05 };
        var tx = p1.x - p0.x, ty = p1.y - p0.y, tl = Math.hypot(tx, ty) || 1;
        spiral.push({ p0: p0, c: c, p1: p1, tx: tx / tl, ty: ty / tl, len: tl });
      }
    }
    var hubLoops = [];
    for (k = 0; k < 4; k++) {
      var rr = Math.min(Lw, Lh) * (0.018 + k * 0.012), pts = [];
      for (i = 0; i <= n; i++) { var r0 = rad[i % n]; pts.push({ x: hub.x + r0.dx * rr * (1 + (rnd() - 0.5) * 0.4), y: hub.y + r0.dy * rr * (1 + (rnd() - 0.5) * 0.4) }); }
      hubLoops.push(pts);
    }
    var dews = [], nd = o.dews || 40;
    for (i = 0; i < nd; i++) {
      var si = Math.floor(Math.pow(rnd(), 0.8) * spiral.length), s = spiral[si], tt = 0.15 + rnd() * 0.7, u = 1 - tt;
      var big = rnd();
      dews.push({ si: si, x: u * u * s.p0.x + 2 * u * tt * s.c.x + tt * tt * s.p1.x, y: u * u * s.p0.y + 2 * u * tt * s.c.y + tt * tt * s.p1.y, r: big > 0.9 ? 2.2 + rnd() * 0.9 : big > 0.6 ? 1.3 + rnd() * 0.6 : 0.6 + rnd() * 0.5, ph: rnd() * TAU });
    }
    return { hub: hub, rad: rad, spiral: spiral, hubLoops: hubLoops, dews: dews, Lw: Lw, Lh: Lh };
  }

  /* ───────── 蝙蝠剪影（2D，单位：半翼展 = 1） ───────── */
  function batWing(sp, f) {
    var ty = -0.52 * f + 0.02, wy = -0.2 - 0.3 * f;
    return [
      [0.05, -0.08], [0.22 * sp, wy - 0.07], [0.46 * sp, wy], [0.76 * sp, (wy + ty) / 2 - 0.08], [1.0 * sp, ty],
      [0.75 * sp, ty * 0.55 + 0.17], [0.5 * sp, ty * 0.3 + 0.18], [0.27 * sp, ty * 0.12 + 0.2], [0.06, 0.13]
    ];
  }
  function batPath(c, f, spread) {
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

  /* ───────── 开场着色器 ───────── */
  var VS = '#version 300 es\nin vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';
  var FS = [
    '#version 300 es',
    'precision highp float;',
    'uniform vec2 uRes;uniform float uPx;uniform float uTime;uniform float uFade;uniform float uFog;uniform float uRise;',
    'uniform vec3 uMoon;uniform float uMoonA;uniform vec3 uPump;uniform vec3 uPump2;uniform float uIgn;uniform float uIgn2;uniform float uFlick;uniform vec2 uFlame;',
    'uniform float uHor;uniform float uRoll;uniform float uZoom;uniform vec2 uPan;uniform sampler2D uTree;uniform float uPortrait;',
    /* 恒为 1，只为不让 Windows 的编译器把循环全展开（第一次编译 6 秒 → 2 秒）/ always 1: keeps the Windows compiler from unrolling every loop */
    'uniform int uK;',
    'out vec4 o;',
    'float h21(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}',
    'float vn(vec2 p){vec2 i=floor(p),f=fract(p);vec2 u=f*f*(3.-2.*f);return mix(mix(h21(i),h21(i+vec2(1,0)),u.x),mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),u.x),u.y);}',
    'const mat2 M=mat2(1.6,1.2,-1.2,1.6);',
    'float fbm(vec2 p){float a=.5,s=0.;for(int i=0;i<5*uK;i++){s+=a*vn(p);p=M*p;a*=.5;}return s;}',
    'float fbm4(vec2 p){float a=.5,s=0.;for(int i=0;i<4*uK;i++){s+=a*vn(p);p=M*p;a*=.5;}return s;}',
    'float fbm3(vec2 p){float a=.5,s=0.;for(int i=0;i<3*uK;i++){s+=a*vn(p);p=M*p;a*=.5;}return s;}',
    'vec2 cam(vec2 p,float d){vec2 c=uRes*vec2(.5,.45);return c+(p-c)/mix(1.,uZoom,d)-uPan*d;}',
    'float sdSeg(vec2 p,vec2 a,vec2 b){vec2 pa=p-a,ba=b-a;float h=clamp(dot(pa,ba)/dot(ba,ba),0.,1.);return length(pa-ba*h);}',
    'float sdTri(vec2 p,vec2 p0,vec2 p1,vec2 p2){vec2 e0=p1-p0,e1=p2-p1,e2=p0-p2;vec2 v0=p-p0,v1=p-p1,v2=p-p2;',
    ' vec2 pq0=v0-e0*clamp(dot(v0,e0)/dot(e0,e0),0.,1.);vec2 pq1=v1-e1*clamp(dot(v1,e1)/dot(e1,e1),0.,1.);vec2 pq2=v2-e2*clamp(dot(v2,e2)/dot(e2,e2),0.,1.);',
    ' float s=sign(e0.x*e2.y-e0.y*e2.x);vec2 d=min(min(vec2(dot(pq0,pq0),s*(v0.x*e0.y-v0.y*e0.x)),vec2(dot(pq1,pq1),s*(v1.x*e1.y-v1.y*e1.x))),vec2(dot(pq2,pq2),s*(v2.x*e2.y-v2.y*e2.x)));',
    ' return -sqrt(d.x)*sign(d.y);}',
    /* 雕刻：细长斜眼、小鼻、带两颗牙的弯月笑 —— 在南瓜表面坐标（经度 u，纬度 v）里 */
    'float carve(vec2 uv){',
    ' vec2 m=vec2(abs(uv.x),uv.y);',
    ' float eye=sdTri(m,vec2(.17,-.07),vec2(.62,-.11),vec2(.50,-.36));',
    ' float nose=sdTri(uv,vec2(-.075,.10),vec2(.075,.10),vec2(0.,-.03));',
    ' float mo=max(length(uv-vec2(0.,-.30))-.66,-(length(uv-vec2(0.,-.55))-.78));',
    ' vec2 tq=vec2(abs(uv.x)-.2,uv.y-.24);float tooth=max(abs(tq.x)-.045,abs(tq.y)-.06);',
    ' float tq2=max(abs(uv.x)-.05,abs(uv.y-.37)-.05);',
    ' mo=max(mo,-tooth);mo=max(mo,-tq2);',
    ' return min(min(eye,nose),mo);}',
    'float tower(float x,float cx,float hw,float h,float sp){float ax=abs(x-cx);return ax>hw?0.:h+sp*(1.-ax/hw);}',
    'vec3 fogLight(vec2 q,float n){',
    ' float dm=length(q-uMoon.xy)/uMoon.z;',
    ' vec3 c=vec3(.085,.085,.118)+vec3(.60,.63,.78)*(.32*exp(-dm*.16)+.42*exp(-dm*.65))*uMoonA;',
    ' vec2 pq=(q-uPump.xy)/uPump.z;float dp=length(pq*vec2(.75,1.2));',
    ' c+=vec3(1.,.40,.08)*uIgn*uFlick*(1.1*exp(-dp*.8)+.25*exp(-dp*.28));',
    ' vec2 pq2=(q-uPump2.xy)/uPump2.z;float dp2=length(pq2*vec2(.75,1.2));',
    ' c+=vec3(1.,.40,.08)*uIgn2*uFlick*.8*exp(-dp2*.9);',
    ' return c*n;}',
    /* 体积雾：横向拉长的 fbm + 域扭曲；再取上方一点的密度，做「顶面受光、底面自阴影」 */
    'float fogD(vec2 q,float base,float thick,float sc,float seed,float sp,float rise,out float sh){',
    ' float y=q.y+rise;float hm=smoothstep(base-thick,base+thick*.5,y);',
    ' sh=1.;if(hm<.002)return 0.;',
    ' vec2 np=q*vec2(sc*.45,sc*1.3)+vec2(seed,seed*.7)+vec2(uTime*sp-uRoll*(1.+sp*20.),0.);',
    ' vec2 w=vec2(fbm3(np*vec2(.5,.9)+vec2(uTime*.05,0.)),fbm3(np*.7+vec2(5.2,1.3)-vec2(uTime*.04,0.)));',
    ' vec2 wp=np+w*vec2(1.8,.9);float n=fbm4(wp);',
    ' float na=fbm3(wp-vec2(0.,.35));',
    ' sh=clamp(.75+(n-na)*2.4,.35,1.5);',
    ' return smoothstep(.36,.80,n)*hm*uFog;}',
    'vec4 pumpkin(vec2 pp,vec3 P,float lit,float ign,vec2 fl,out float dCo,out float pr2o){',
    ' float R=P.z;vec2 q=(pp-P.xy)/R;',
    ' vec2 e=q/vec2(1.,.80);float pr2=length(e);pr2o=pr2;dCo=9.;',
    ' if(pr2>1.35)return vec4(0.);',
    ' float ny=clamp(e.y,-.999,.999);float row=sqrt(1.-ny*ny);',
    ' float lam=asin(clamp(e.x/row,-1.,1.));',
    ' float spc=6.2832/13.;float gg=fract(lam/spc+.5)-.5;float rib=sqrt(max(0.,1.-4.*gg*gg));',
    ' float edgeR=1.-.05*(1.-rib)*row-.07*smoothstep(-.45,-1.,e.y)*smoothstep(.4,0.,abs(e.x));',
    ' float body=smoothstep(edgeR+1.3/R,edgeR-1.3/R,pr2);',
    ' float nz=sqrt(max(0.,1.-min(pr2*pr2,1.)));',
    ' vec3 n=normalize(vec3(e.x,e.y*1.1,nz));',
    ' vec3 tg=vec3(cos(lam),0.,-sin(lam));',
    ' n=normalize(n+tg*(4.*gg/max(rib,.22))*.14*row);',
    ' vec2 ldir=normalize(uMoon.xy-P.xy);vec3 L=normalize(vec3(ldir,.75));',
    ' float diff=max(dot(n,L),0.);',
    ' vec3 skin=vec3(.80,.30,.055);vec3 mC=vec3(.58,.64,.82);',
    ' vec3 ext=skin*(mC*diff*.46+vec3(.028,.022,.036))*(.42+.58*rib);',
    ' float spec=pow(max(dot(n,normalize(L+vec3(0,0,1))),0.),40.);',
    ' ext+=mC*spec*.30*(.35+.65*rib);',
    ' ext+=mC*pow(1.-n.z,3.)*.14*diff;',
    ' vec2 uv=vec2(lam/1.5708,e.y);',
    ' float dC=carve(uv);dCo=dC;',
    ' float dIn=carve(uv+n.xy*.08+vec2(0.,.04));',
    ' float near=exp(-max(dC,0.)*13.);',
    ' float sss=lit*(.02+.13*(1.-rib)*row+.62*near)*(.55+.65*smoothstep(-.8,.8,e.y));',
    ' ext+=vec3(1.,.34,.05)*sss;',
    ' ext*=1.-.6*exp(-length(q-vec2(0.,-.74))*5.);',
    ' ext*=1.-.35*smoothstep(.55,1.,e.y);',
    ' float caa=1.6/(R*max(row,.3));',
    ' float hole=smoothstep(caa,-caa,dC);float inner=smoothstep(caa,-caa,dIn);',
    ' vec2 fp=vec2(0.,.30)+fl;',
    ' vec3 ins=vec3(1.,.50,.11)*1.35*lit+vec3(1.,.84,.52)*exp(-length(q-fp)*2.)*2.6*lit;',
    ' vec2 fq=(q-fp-vec2(0.,-.07))/vec2(.055,.15);float fdd=length(vec2(fq.x*(1.+.6*fq.y),fq.y));',
    ' ins+=vec3(1.,.95,.8)*smoothstep(1.,.2,fdd)*3.*ign;',
    ' vec3 wall=vec3(1.,.70,.34)*lit*(.8+.8*smoothstep(-.5,.5,uv.y));',
    ' vec3 hc=mix(wall,ins,inner)+vec3(.012,.008,.006);',
    ' vec3 pc=mix(ext,hc,hole);',
    ' vec2 s0=vec2(0.,-.70),s1=vec2(.05,-.97),s2=vec2(.19,-1.05);',
    ' float ds=min(sdSeg(q,s0,s1)-.075,sdSeg(q,s1,s2)-.048);',
    ' float sm=smoothstep(1.3/R,-1.3/R,ds);',
    ' float side=q.x-mix(0.,.05,clamp((-.70-q.y)/.27,0.,1.));',
    ' vec3 stc=mix(vec3(.04,.036,.016),vec3(.19,.18,.10),smoothstep(-.06,.07,side));',
    ' stc+=vec3(1.,.4,.1)*lit*.04;',
    ' pc=mix(pc,stc,sm);',
    ' return vec4(pc,max(body,sm));}',
    'void main(){',
    ' vec2 p=vec2(gl_FragCoord.x,uRes.y*uPx-gl_FragCoord.y)/uPx;',
    ' float H=uRes.y;',
    /* 天空 */
    ' vec2 ps=cam(p,.12);float yn=ps.y/H;',
    ' vec3 col=mix(vec3(.006,.006,.015),vec3(.040,.036,.072),smoothstep(.0,.74,yn));',
    ' col+=vec3(.030,.016,.060)*smoothstep(.45,.73,yn)+vec3(.05,.05,.07)*exp(-abs(ps.y-uHor)/(H*.05))*.8;',
    /* 星 */
    ' vec2 sc=ps/22.;vec2 si=floor(sc);float sh=h21(si);',
    ' if(sh>.72){vec2 sp=si+vec2(h21(si+3.1),h21(si+7.7));float d=length(sc-sp)*22.;float tw=.55+.45*sin(uTime*(1.+sh*3.)+sh*40.);',
    '  col+=vec3(.75,.78,.95)*exp(-d*d*1.6)*(sh-.72)*2.2*tw*(1.-smoothstep(.35,.7,yn));}',
    /* 月 */
    ' vec2 pm=cam(p,.18);vec2 dm=(pm-uMoon.xy)/uMoon.z;float r=length(dm);',
    ' float aa=1.4/uMoon.z;float disk=smoothstep(1.,1.-aa,r);',
    ' float mz=sqrt(max(0.,1.-r*r));',
    ' if(r<1.02){float mar=smoothstep(.42,.78,fbm(dm*1.9+vec2(3.1,1.7)));float cr=fbm(dm*7.+11.);',
    '  vec3 mc=vec3(1.,.98,.92)*(.68+.32*pow(mz,.45))*(1.-.36*mar)*(.86+.24*cr);mc=mix(mc,mc*vec3(.93,.95,1.04),mar);',
    '  mc*=1.-.06*smoothstep(.3,.95,dm.x+dm.y*.2);',
    '  col=mix(col,mc*1.05*uMoonA,disk);}',
    ' float rr=max(r-1.,0.);',
    ' col+=vec3(.60,.64,.80)*(exp(-rr*3.2)*.32+exp(-rr*.7)*.13+exp(-rr*.18)*.07)*uMoonA*(1.-disk);',
    ' float ang=atan(dm.y,dm.x);float ray=vn(vec2(ang*7.,uTime*.12))*vn(vec2(ang*17.+3.,-uTime*.09));',
    ' col+=vec3(.55,.58,.72)*ray*ray*.12*exp(-rr*.9)*smoothstep(0.,.5,rr)*uMoonA;',
    /* 月前的薄云 */
    ' vec2 pc=cam(p,.2);float cb=exp(-pow((pc.y-uMoon.y-uMoon.z*.25)/(uMoon.z*1.15),2.));',
    ' if(cb>.01){vec2 cp=pc*vec2(1./260.,1./70.)+vec2(uTime*.045,0.);float cn=fbm(cp+vec2(fbm3(cp*1.3),0.));',
    '  float cd=smoothstep(.5,.85,cn)*cb*.85*uMoonA;',
    '  float cl=exp(-length(pc-uMoon.xy)/(uMoon.z*1.4));',
    '  col=mix(col,vec3(.10,.10,.14)+vec3(.85,.86,.95)*cl*.55,cd*(.35+.5*cl));}',
    /* 远山 + 哥特教堂剪影 + 一盏窗 */
    ' vec2 pr=cam(p,.35);float W=uRes.x;float k=H/900.;',
    ' float hills=(22.+26.*fbm3(vec2(pr.x*.0035,1.7)))*k;',
    ' float cx=mix(.80,.78,uPortrait)*W;',
    ' float tw=max(max(tower(pr.x,cx,9.*k,90.*k,60.*k),tower(pr.x,cx-26.*k,6.*k,58.*k,30.*k)),max(tower(pr.x,cx+24.*k,6.*k,62.*k,32.*k),tower(pr.x,cx,30.*k,40.*k,10.*k)));',
    ' tw=max(tw,max(tower(pr.x,cx-60.*k,4.*k,32.*k,18.*k),tower(pr.x,cx+70.*k,14.*k,28.*k,6.*k)));',
    ' float top=uHor-max(hills,tw);',
    ' float rm=smoothstep(top-.8,top+.8,pr.y);',
    ' vec3 rc=vec3(.014,.014,.024)+vec3(.05,.05,.08)*exp(-(pr.y-top)/(60.*k))*.6;',
    ' col=mix(col,rc,rm);',
    ' vec2 wq=(pr-vec2(cx,uHor-58.*k))/k;float win=exp(-dot(wq*vec2(1.6,.9),wq*vec2(1.6,.9))*.5);',
    ' col+=vec3(1.,.62,.25)*win*.9*smoothstep(.6,1.6,uTime);',
    ' col+=vec3(1.,.55,.2)*exp(-length(wq)*.12)*.035*smoothstep(.6,1.6,uTime);',
    /* 地平线的薄霭，让山脚化开 */
    ' float hz=exp(-abs(pr.y-uHor+8.*k)/(H*.03));',
    ' col=mix(col,vec3(.10,.10,.14)+vec3(.30,.32,.42)*exp(-abs(p.x-uMoon.x)/(W*.3))*uMoonA,hz*.55*uFog);',
    /* 枯树 */
    ' vec2 pt=cam(p,.5);float ta=texture(uTree,pt/uRes).a;',
    ' col=mix(col,vec3(.004,.004,.008),ta);',
    /* 远雾两层 */
    ' float s1,s2,s3;',
    ' vec2 q1=cam(p,.3);float d1=fogD(q1,uHor-.02*H,.10*H,1./250.,2.,.020,uRise*.6,s1);',
    ' if(d1>0.)col=mix(col,fogLight(q1,s1),d1*.7);',
    ' vec2 q2=cam(p,.6);float d2=fogD(q2,uHor+.10*H,.14*H,1./190.,9.,.034,uRise*.8,s2);',
    ' if(d2>0.)col=mix(col,fogLight(q2,s2),d2*.74);',
    /* 南瓜（大的在后，小的在前） */
    ' vec2 pp=cam(p,1.);float lit=uIgn*uFlick,lit2=uIgn2*(uFlick*.9+.1);',
    ' for(int i=0;i<2*uK;i++){vec3 P=i==0?uPump:uPump2;float l=i==0?lit:lit2;',
    '  vec2 gq=(pp-vec2(P.x,P.y+.74*P.z))/vec2(P.z*2.8,P.z*.45);float gd=dot(gq,gq);',
    '  col*=1.-.6*exp(-gd*3.);col+=vec3(1.,.38,.07)*exp(-gd*.9)*l*.34;}',
    ' float dC,pr2,dC2,pr22;',
    ' vec4 pk=pumpkin(pp,uPump,lit,uIgn,uFlame,dC,pr2);',
    ' col=mix(col,pk.rgb,pk.a);',
    ' vec4 pk2=pumpkin(pp,uPump2,lit2,uIgn2,-uFlame*.8,dC2,pr22);',
    ' col=mix(col,pk2.rgb,pk2.a);',
    /* 近雾，盖住南瓜底 */
    ' vec2 q3=cam(p,1.15);float d3=fogD(q3,H*.93,.17*H,1./170.,17.,.05,uRise,s3);',
    ' if(d3>0.)col=mix(col,fogLight(q3,s3),d3*.8);',
    /* 光晕（bloom 近似） */
    ' col+=vec3(1.,.42,.09)*exp(-max(pr2-1.,0.)*2.4)*lit*.22*(1.-pk.a*.6);',
    ' col+=vec3(1.,.42,.09)*exp(-max(pr22-1.,0.)*2.8)*lit2*.16*(1.-pk2.a*.6);',
    ' col+=vec3(1.,.62,.24)*exp(-max(dC,0.)*10.)*lit*.35*pk.a*(1.-pk2.a);',
    ' col+=vec3(1.,.62,.24)*exp(-max(dC2,0.)*10.)*lit2*.3*pk2.a;',
    ' col+=vec3(.6,.64,.8)*exp(-rr*1.6)*.08*uMoonA;',
    /* 影调：柔肩 + 暗部偏冷 + 暗角 + 颗粒 */
    ' col=1.-exp(-col*1.15);',
    ' col=mix(col,col*vec3(.92,.94,1.06),.5);',
    ' vec2 vq=p/uRes-.5;col*=1.-.55*dot(vq,vq)*1.6;',
    ' col+=(h21(p*uPx+fract(uTime*7.)*91.)-.5)*.022;',
    ' o=vec4(max(col,0.)*uFade,1.);}'
  ].join('\n');

  function makeTree(W, H, portrait) {
    var c = doc.createElement('canvas'); c.width = W; c.height = H;
    var x = c.getContext('2d'), rnd = rngOf(1031), S = H / 900;
    x.strokeStyle = '#000'; x.lineCap = 'round'; x.lineJoin = 'round';
    function br(px, py, a, len, wid, depth) {
      var segs = 5, cx = px, cy = py, i;
      for (i = 0; i < segs; i++) {
        a += (rnd() - 0.5) * 0.42 + (-PI / 2 - 0.55 - a) * 0.03;
        var nx = cx + Math.cos(a) * len / segs, ny = cy + Math.sin(a) * len / segs;
        x.lineWidth = Math.max(0.55, wid * (1 - (i / segs) * 0.4));
        x.beginPath(); x.moveTo(cx, cy); x.lineTo(nx, ny); x.stroke();
        cx = nx; cy = ny;
        if (depth > 1 && depth < 6 && rnd() < 0.22) br(cx, cy, a + (rnd() < 0.5 ? -1 : 1) * (0.8 + rnd() * 0.5), len * 0.3, wid * 0.4, 1);
      }
      if (depth <= 0) return;
      var kids = depth > 6 ? 2 : (rnd() < 0.55 ? 2 : 3);
      for (i = 0; i < kids; i++) {
        var spread = (i - (kids - 1) / 2) * (0.5 + rnd() * 0.45);
        br(cx, cy, a + spread + (rnd() - 0.5) * 0.3, len * (0.64 + rnd() * 0.16), wid * 0.64, depth - 1);
      }
    }
    var tx = portrait ? W * 0.98 : W * 0.955;
    x.lineWidth = 30 * S;
    /* 树根 */
    x.beginPath(); x.moveTo(tx - 46 * S, H + 4); x.quadraticCurveTo(tx - 8 * S, H - 40 * S, tx, H - 90 * S); x.lineTo(tx + 20 * S, H - 90 * S); x.quadraticCurveTo(tx + 30 * S, H - 30 * S, tx + 70 * S, H + 4); x.fill();
    br(tx + 8 * S, H + 4, -PI / 2 - 0.12, H * (portrait ? 0.26 : 0.3), 26 * S, portrait ? 8 : 9);
    /* 一根伸向月亮的长枝 */
    br(tx, H * 0.62, -PI + 0.5, H * (portrait ? 0.18 : 0.22), 9 * S, 6);
    return c;
  }

  function intro(ctx) {
    var cv = ctx.canvas, c2 = cv.getContext('2d'), W = ctx.w, H = ctx.h, DPR = ctx.dpr;
    var portrait = W / H < 0.9, small = W < 760, S = Math.max(0.62, Math.min(W, H) / 900);
    var stopped = false, raf = 0, t = 0, last = 0, doneCalled = false;

    /* 构图 */
    var L = portrait ? {
      moon: [W * 0.64, H * 0.2, W * 0.15], pump: [W * 0.56, H * 0.75, W * 0.165], pump2: [W * 0.3, H * 0.79, W * 0.1], hor: H * 0.67,
      text: [W * 0.5, H * 0.43, Math.min(W * 0.125, 56)], web: [W * 0.56, H * 0.25]
    } : {
      moon: [W * 0.665, H * 0.27, H * 0.105], pump: [W * 0.25, H * 0.79, H * 0.09], pump2: [W * 0.25 + H * 0.15, H * 0.83, H * 0.056], hor: H * 0.73,
      text: [W * 0.5, H * 0.5, Math.min(W * 0.062, H * 0.1, 92)], web: [Math.min(W * 0.28, H * 0.46), H * 0.42]
    };

    /* WebGL 背景（离屏），每帧贴到 2D 画布上，前景 2D 再画在上面 */
    var gc = doc.createElement('canvas'), gl = null, prog = null, U = {}, glScale = Math.min(DPR, small ? 1.25 : 1.5), tex = null, vbo = null, vao = null;
    try { gl = gc.getContext('webgl2', { antialias: false, alpha: false, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' }); } catch (e) { gl = null; }
    function sizeGL() { gc.width = Math.round(W * glScale); gc.height = Math.round(H * glScale); if (gl) gl.viewport(0, 0, gc.width, gc.height); }
    /* 先把着色器交给驱动编译，编好了再取变量、传贴图 / start compiling now; look up uniforms and upload once it is done */
    var LK = gl ? linker(gl) : null;
    if (gl) prog = LK.add(VS, FS, 'a');
    function setupGL() {
      gl.useProgram(prog); gl.uniform1i(gl.getUniformLocation(prog, 'uK'), 1);
      ['uRes', 'uPx', 'uTime', 'uFade', 'uFog', 'uRise', 'uMoon', 'uMoonA', 'uPump', 'uPump2', 'uIgn', 'uIgn2', 'uFlick', 'uFlame', 'uHor', 'uRoll', 'uZoom', 'uPan', 'uTree', 'uPortrait'].forEach(function (n) { U[n] = gl.getUniformLocation(prog, n); });
      vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vbo); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      tex = gl.createTexture(); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, makeTree(Math.round(W), Math.round(H), portrait));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.uniform1i(U.uTree, 0);
    }
    sizeGL();

    /* 蝙蝠群 */
    var NB = small ? 16 : 26, bats = [], rnd = rngOf(77 + Math.floor(Math.random() * 1000));
    var P0 = portrait ? [-0.15 * W, H * 0.36] : [-0.08 * W, H * 0.5], P1 = portrait ? [W * 0.2, H * 0.1] : [W * 0.36, H * 0.16],
      P2 = [L.moon[0] - L.moon[2] * 0.2, L.moon[1] + L.moon[2] * 0.15], P3 = portrait ? [W * 1.25, H * 0.02] : [W * 1.12, H * 0.0];
    function bez(u) { var v = 1 - u; return [v * v * v * P0[0] + 3 * v * v * u * P1[0] + 3 * v * u * u * P2[0] + u * u * u * P3[0], v * v * v * P0[1] + 3 * v * v * u * P1[1] + 3 * v * u * u * P2[1] + u * u * u * P3[1]]; }
    for (var i = 0; i < NB; i++) {
      var z = 0.5 + Math.pow(rnd(), 1.6) * 1.0, ang = rnd() * TAU, rad = (20 + Math.sqrt(rnd()) * 95) * S;
      var st = bez(0);
      bats.push({
        z: z, offA: ang, offR: rad, offW: (rnd() - 0.5) * 0.9, delay: rnd() * 0.45, k: 5 + rnd() * 5,
        x: st[0] - rnd() * 120 * S, y: st[1] + (rnd() - 0.5) * 120 * S, vx: 300 * S, vy: -100 * S,
        ph: rnd() * TAU, fq: 8.5 + rnd() * 3.5, hist: []
      });
    }
    bats.sort(function (a, b) { return a.z - b.z; });
    /* 交接的那只：落在后面，之后离群飞去 Logo */
    var hb = { z: 1, offA: 0, offR: 0, offW: 0, delay: 0.55, k: 6, x: P0[0] - 60 * S, y: P0[1], vx: 280 * S, vy: -90 * S, ph: 0, fq: 9.5, hist: [] };
    var hand = null, T_PEEL = 2.95, T_LAND = 4.4, T_DONE = 4.85;
    function hangTarget() {
      var el = doc.querySelector('.' + K + '-bat'), r;
      if (el && el.getBoundingClientRect().width) { r = unscaledRect(el); return { x: r.left + r.width / 2, y: r.top, s: r.width / 14 }; }
      var a = ctx.anchors().logo; if (a) return { x: a.x + a.w * 0.1, y: a.y + a.h / 2 - 2, s: 1 };
      return { x: 40, y: 50, s: 1 };
    }

    function stepBat(b, dt) {
      var u = clamp((t - 0.25 - b.delay) / 2.1, 0, 1.15), tg = bez(Math.min(u, 1));
      if (u > 1) { tg[0] += (u - 1) * 900 * S; tg[1] -= (u - 1) * 300 * S; }
      var oa = b.offA + t * b.offW;
      tg[0] += Math.cos(oa) * b.offR; tg[1] += Math.sin(oa) * b.offR * 0.6;
      var ax = (tg[0] - b.x) * b.k - b.vx * 2.2, ay = (tg[1] - b.y) * b.k - b.vy * 2.2;
      b.vx += ax * dt; b.vy += ay * dt;
      return b;
    }
    function separate(dt) {
      var R2 = 26 * S, j;
      for (var a = 0; a < bats.length; a++) for (j = a + 1; j < bats.length; j++) {
        var A = bats[a], B = bats[j], dx = B.x - A.x, dy = B.y - A.y, d2 = dx * dx + dy * dy, lim = R2 * (A.z + B.z) * 0.6;
        if (d2 < lim * lim && d2 > 0.01) { var d = Math.sqrt(d2), f = (lim - d) / lim * 520 * S * dt / d; A.vx -= dx * f; A.vy -= dy * f; B.vx += dx * f; B.vy += dy * f; }
      }
    }
    function integrate(b, dt) {
      var sp = Math.hypot(b.vx, b.vy), mx = 1100 * S;
      if (sp > mx) { b.vx *= mx / sp; b.vy *= mx / sp; }
      if (dt > 0) { b.hist.unshift([b.x, b.y, b.ph]); if (b.hist.length > 3) b.hist.pop(); }
      b.x += b.vx * dt; b.y += b.vy * dt;
      /* 飞得快时扇得更勤，向上爬升时也更勤 */
      b.ph += dt * TAU * b.fq * (0.85 + 0.25 * sat(-b.vy / (400 * S)));
    }
    /* 远的蝙蝠被雾气冲淡一点，近的纯黑 */
    var batFill = function (z) { var k = sat((z - 0.5) / 0.9); return 'rgb(' + Math.round(lerp(26, 2, k)) + ',' + Math.round(lerp(25, 2, k)) + ',' + Math.round(lerp(40, 5, k)) + ')'; };
    function drawBat(b, alpha, cx, sc) {
      cx = cx || c2; sc = sc || DPR;
      var s = (b.size || 17) * S * b.z, bank = clamp(b.vy / (900 * S), -0.5, 0.5) * 0.6 + clamp(b.vx / (2000 * S), -0.3, 0.3) * 0.2;
      cx.fillStyle = batFill(b.z);
      for (var k = b.hist.length; k >= 0; k--) {
        var hx = k ? b.hist[k - 1] : [b.x, b.y, b.ph];
        cx.globalAlpha = alpha * (k ? 0.3 / (k + 0.5) : 1);
        cx.setTransform(sc * s, 0, 0, sc * s, hx[0] * sc, hx[1] * sc);
        cx.rotate(bank);
        batPath(cx, Math.sin(hx[2]), 1); cx.fill();
      }
      cx.globalAlpha = 1;
    }
    /* 镜头前一掠而过的三只：大、快、失焦 */
    var fgBats = [];
    for (i = 0; i < (small ? 2 : 3); i++) fgBats.push({ t0: 0.95 + i * 0.16, z: 1, size: (46 + i * 16) * (small ? 0.8 : 1), ph: i * 2.1, fq: 7 + i, hist: [],
      a: portrait ? [-0.2 * W, H * (0.62 - i * 0.07)] : [-0.12 * W, H * (0.72 - i * 0.1)], b: portrait ? [W * 1.3, H * (0.05 + i * 0.06)] : [W * 1.15, H * (0.12 + i * 0.07)], dur: 0.75 + i * 0.12 });
    /* 失焦：画在 1/5 分辨率的缓冲里再放大，天然就是柔的 */
    var fgC = doc.createElement('canvas'), fgX = fgC.getContext('2d'), FGS = 0.2;
    fgC.width = Math.ceil(W * FGS); fgC.height = Math.ceil(H * FGS);
    function drawFg(dt) {
      var any = false;
      for (var j = 0; j < fgBats.length; j++) {
        var f0 = fgBats[j], u0 = (t - f0.t0) / f0.dur; if (u0 >= 0 && u0 <= 1.05) any = true;
      }
      if (!any) return;
      fgX.setTransform(1, 0, 0, 1, 0, 0); fgX.clearRect(0, 0, fgC.width, fgC.height);
      for (j = 0; j < fgBats.length; j++) {
        var f = fgBats[j], u = (t - f.t0) / f.dur;
        if (u < 0 || u > 1.05) continue;
        var e = eInOut(u * 0.9 + 0.05), x = lerp(f.a[0], f.b[0], e), y = lerp(f.a[1], f.b[1], e) - Math.sin(e * PI) * H * 0.08;
        f.vx = (x - (f.x == null ? x : f.x)) / Math.max(dt, 1e-3); f.vy = (y - (f.y == null ? y : f.y)) / Math.max(dt, 1e-3);
        if (f.x != null) { f.hist.unshift([f.x, f.y, f.ph]); if (f.hist.length > 4) f.hist.pop(); }
        f.x = x; f.y = y; f.ph += dt * TAU * f.fq;
        drawBat(f, 0.95, fgX, FGS);
      }
      c2.setTransform(1, 0, 0, 1, 0, 0); c2.imageSmoothingEnabled = true; c2.imageSmoothingQuality = 'high';
      c2.drawImage(fgC, 0, 0, cv.width, cv.height);
    }

    /* 蛛网（左上角） */
    var web = makeWeb(L.web[0], L.web[1], 4242, { radials: small ? 13 : 16, turns: small ? 13 : 18, dews: small ? 26 : 46 });
    var webOrder = [], wt = 0;
    webOrder.push({ k: 'f', a: [0, web.Lh + 1], b: [web.Lw * 0.5, web.Lh * 0.5 + 6 * S], c: [web.Lw + 1, 0], t0: 0, t1: 0.14 });
    web.rad.forEach(function (r, i) { webOrder.push({ k: 'r', r: r, t0: 0.1 + i * 0.016, t1: 0.1 + i * 0.016 + 0.1 }); });
    wt = 0.1 + web.rad.length * 0.016 + 0.08;
    var spN = web.spiral.length;
    web.spiral.forEach(function (s, i) { s.t0 = wt + (i / spN) * (0.98 - wt); s.t1 = s.t0 + 0.02; });
    web.dews.forEach(function (d) { d.t0 = web.spiral[d.si].t1 + 0.01; });
    var dewSp = doc.createElement('canvas'); dewSp.width = dewSp.height = 64;
    (function () {
      var x = dewSp.getContext('2d'), gr = x.createRadialGradient(32, 32, 0, 32, 32, 32);
      gr.addColorStop(0, 'rgba(190,196,235,.18)'); gr.addColorStop(0.45, 'rgba(160,165,215,.10)'); gr.addColorStop(0.5, 'rgba(225,228,255,.55)'); gr.addColorStop(0.56, 'rgba(160,165,215,.06)'); gr.addColorStop(1, 'rgba(150,150,210,0)');
      x.fillStyle = gr; x.beginPath(); x.arc(32, 32, 32, 0, TAU); x.fill();
      var lo = x.createRadialGradient(30, 40, 0, 30, 40, 12); lo.addColorStop(0, 'rgba(235,238,255,.55)'); lo.addColorStop(1, 'rgba(235,238,255,0)');
      x.fillStyle = lo; x.beginPath(); x.arc(32, 32, 15, 0, TAU); x.fill();
      x.fillStyle = 'rgba(255,255,255,.95)'; x.beginPath(); x.arc(37, 26, 3.4, 0, TAU); x.fill();
    })();
    /* 丝的反光：丝的走向和月光方向垂直的地方最亮（真蛛网那道「亮弧」就是这么来的） */
    (function () {
      var md = [L.moon[0] - web.hub.x, L.moon[1] - web.hub.y], ml = Math.hypot(md[0], md[1]); md[0] /= ml; md[1] /= ml;
      var gl1 = function (tx, ty) { return Math.pow(1 - Math.abs(tx * md[0] + ty * md[1]), 5); };
      web.rad.forEach(function (r) { var b = gl1(r.dx, r.dy); r.st = 'rgba(' + Math.round(lerp(150, 236, b)) + ',' + Math.round(lerp(155, 236, b)) + ',' + Math.round(lerp(200, 255, b)) + ',' + (0.26 + 0.5 * b).toFixed(3) + ')'; });
      web.spiral.forEach(function (s) { var b = gl1(s.tx, s.ty); s.st = 'rgba(' + Math.round(lerp(140, 240, b)) + ',' + Math.round(lerp(145, 238, b)) + ',' + Math.round(lerp(195, 255, b)) + ',' + (0.2 + 0.55 * b).toFixed(3) + ')'; });
    })();
    var webCache = null;
    function webThreads(c, p) {
      var head = null;
      c.lineCap = 'round';
      for (var oi = 0; oi < webOrder.length; oi++) {
        var o = webOrder[oi], u = sat((p - o.t0) / (o.t1 - o.t0)); if (u <= 0) continue;
        if (o.k === 'f') {
          var A = o.a, C = o.b, B = o.c, q0 = [lerp(A[0], C[0], u), lerp(A[1], C[1], u)], q1 = [lerp(C[0], B[0], u), lerp(C[1], B[1], u)], e = [lerp(q0[0], q1[0], u), lerp(q0[1], q1[1], u)];
          c.strokeStyle = 'rgba(200,205,235,.42)'; c.lineWidth = 0.9;
          c.beginPath(); c.moveTo(A[0], A[1]); c.quadraticCurveTo(q0[0], q0[1], e[0], e[1]); c.stroke();
          if (u < 1) head = e;
        } else {
          var r = o.r, hx = lerp(web.hub.x, r.x1, u), hy = lerp(web.hub.y, r.y1, u);
          c.strokeStyle = r.st; c.lineWidth = 0.75;
          c.beginPath(); c.moveTo(web.hub.x, web.hub.y); c.lineTo(hx, hy); c.stroke();
          if (u < 1) head = [hx, hy];
        }
      }
      if (p > wt - 0.05) {
        c.lineWidth = 0.55; c.strokeStyle = 'rgba(200,205,240,' + (0.3 * sat((p - wt + 0.05) / 0.05)).toFixed(3) + ')';
        for (var i = 0; i < web.hubLoops.length; i++) {
          var pts = web.hubLoops[i];
          c.beginPath(); for (var j = 0; j < pts.length; j++) { if (j) c.lineTo(pts[j].x, pts[j].y); else c.moveTo(pts[j].x, pts[j].y); } c.stroke();
        }
      }
      c.lineWidth = 0.55;
      for (var si = 0; si < web.spiral.length; si++) {
        var s = web.spiral[si], u2 = sat((p - s.t0) / (s.t1 - s.t0)); if (u2 <= 0) break;
        var e0x = lerp(s.p0.x, s.c.x, u2), e0y = lerp(s.p0.y, s.c.y, u2), e1x = lerp(s.c.x, s.p1.x, u2), e1y = lerp(s.c.y, s.p1.y, u2), enx = lerp(e0x, e1x, u2), eny = lerp(e0y, e1y, u2);
        c.strokeStyle = s.st;
        c.beginPath(); c.moveTo(s.p0.x, s.p0.y); c.quadraticCurveTo(e0x, e0y, enx, eny); c.stroke();
        if (u2 < 1) head = [enx, eny];
      }
      return head;
    }
    function webDraw(p) {
      /* 整张网绕屏幕角轻轻晃：角上的锚点不动，越远晃得越多 */
      var k1 = Math.sin(t * 1.25) * 0.006, k2 = Math.sin(t * 1.25 + 0.6) * 0.004;
      c2.setTransform(DPR, DPR * k2, DPR * k1, DPR, 0, 0);
      var head = null;
      if (p >= 1) {
        if (!webCache) {
          webCache = doc.createElement('canvas'); webCache.width = Math.ceil((web.Lw + 4) * DPR); webCache.height = Math.ceil((web.Lh + 4) * DPR);
          var wc = webCache.getContext('2d'); wc.setTransform(DPR, 0, 0, DPR, 0, 0); webThreads(wc, 1);
        }
        c2.drawImage(webCache, 0, 0, webCache.width / DPR, webCache.height / DPR);
      } else head = webThreads(c2, p);
      /* 露珠 */
      for (var di = 0; di < web.dews.length; di++) {
        var d = web.dews[di], gu = sat((p - d.t0) / 0.06); if (gu <= 0) continue;
        var spring = 1 + Math.sin(gu * PI * 1.5) * (1 - gu) * 0.5, px = d.x, py = d.y + 0.6 * d.r, rr = d.r * 2.1 * spring * Math.min(gu * 2, 1);
        c2.globalAlpha = 0.95;
        c2.drawImage(dewSp, px - rr, py - rr, rr * 2, rr * 2);
        var tw = Math.pow(0.5 + 0.5 * Math.sin(t * 2.2 + d.ph), 12);
        if (d.r > 1.6 && tw > 0.05) {
          c2.globalCompositeOperation = 'lighter'; c2.globalAlpha = tw * 0.8;
          var fl = d.r * 5 * tw, fx = px + rr * 0.2, fy = py - rr * 0.28;
          c2.strokeStyle = 'rgba(235,238,255,.9)'; c2.lineWidth = 0.6;
          c2.beginPath(); c2.moveTo(fx - fl, fy); c2.lineTo(fx + fl, fy); c2.moveTo(fx, fy - fl * 0.7); c2.lineTo(fx, fy + fl * 0.7); c2.stroke();
          c2.globalCompositeOperation = 'source-over';
        }
        c2.globalAlpha = 1;
      }
      /* 正在织的那一端，有一点光沿着丝跑 */
      if (head) {
        var R0 = 7 * S;
        c2.globalCompositeOperation = 'lighter'; c2.globalAlpha = 0.9;
        c2.drawImage(dewSp, head[0] - R0, head[1] - R0, R0 * 2, R0 * 2);
        c2.globalAlpha = 1; c2.globalCompositeOperation = 'source-over';
      }
    }

    /* 问候语：先描每一笔的轮廓，再填月光银，最后一道光扫过 */
    /* 问候语已按当前语言翻好（ctx.text）。按字素拆开逐个描画（泰文、越南文的附加符号跟着基字走），
       每个字的位置取「前面那段文字」的实测宽度，字距和连写都保留；中日文字间再加一点字距。太长就缩字号，375 宽也放得下。
       The greeting comes localised in ctx.text. Split into grapheme clusters (Thai / Vietnamese marks stay with their base),
       place each at the measured width of the text before it; CJK gets extra tracking. Shrinks to fit at 375 px. */
    var TXT = (ctx.text && ctx.text.title) || '', SUBT = (ctx.text && ctx.text.sub) || '';
    function graphemes(str) {
      try { if (g.Intl && Intl.Segmenter) return Array.from(new Intl.Segmenter(ctx.lang || undefined, { granularity: 'grapheme' }).segment(str), function (x) { return x.segment; }); } catch (e) {}
      return Array.from(str);
    }
    var CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(TXT);
    var FONT = CJK ? '"Songti SC","Noto Serif SC","Source Han Serif SC","Noto Serif CJK SC","STSong","SimSun","Hiragino Mincho ProN","Yu Mincho",serif'
      : 'Georgia,"Times New Roman","Noto Serif","Noto Serif Thai",Tahoma,serif';
    var GL = graphemes(TXT), NG = Math.max(1, GL.length);
    var F = L.text[2], tc = doc.createElement('canvas'), tx2 = tc.getContext('2d'), track = 0;
    var glyphX = [], tw0 = 0, maxTW = W * (small ? 0.84 : 0.8);
    function measureTitle() {
      track = CJK ? F * 0.16 : F * 0.02;
      tx2.font = '600 ' + F + 'px ' + FONT;
      glyphX = []; var acc = '';
      for (var gi = 0; gi < GL.length; gi++) { glyphX.push(tx2.measureText(acc).width + gi * track); acc += GL[gi]; }
      tw0 = tx2.measureText(acc).width + Math.max(0, GL.length - 1) * track;
    }
    measureTitle();
    if (tw0 > maxTW) { F = F * maxTW / tw0; measureTitle(); }
    tc.width = Math.ceil((tw0 + F * 1.2) * DPR); tc.height = Math.ceil(F * 1.6 * DPR);
    var glC = doc.createElement('canvas'), glX = glC.getContext('2d');
    glC.width = Math.ceil(tc.width / 10); glC.height = Math.ceil(tc.height / 10);
    /* 下面那行小字：拉丁字母拉开字距、斜体；别的文字不拉字距。放不下就缩字号。
       The subline: Latin gets wide tracking in italic; other scripts no tracking. Shrinks to fit. */
    var SUBG = graphemes(SUBT), SUBLAT = /^[\u0000-\u024f\u1e00-\u1eff\s'’.,!-]*$/.test(SUBT);
    function SUBFONT(fs) { return SUBLAT ? 'italic 400 ' + fs + 'px "Cormorant Garamond","Palatino Linotype",Palatino,Georgia,"Times New Roman",serif' : '400 ' + fs + 'px ' + FONT; }
    function subWidth(cx, spc) { var acc = SUBG.join(''); return cx.measureText(acc).width + Math.max(0, SUBG.length - 1) * spc; }
    var SUBFS = Math.max(12, L.text[2] * 0.2);
    (function () {
      c2.save(); c2.font = SUBFONT(SUBFS);
      var lim = W * 0.86 - SUBFS * 2.4 - 20, wv = subWidth(c2, (SUBLAT ? 0.46 : 0.08) * SUBFS);
      if (wv > lim) SUBFS = Math.max(10, SUBFS * lim / wv);
      c2.restore();
    })();
    function textDraw() {
      var a = sat((t - 1.75) / 1.1), b = sat((t - 2.2) / 0.85), sh = (t - 2.8) / 0.85, sub = sat((t - 2.7) / 0.6);
      if (a <= 0) return;
      var ox = F * 0.5, oy = F * 0.8;
      tx2.setTransform(DPR, 0, 0, DPR, 0, 0); tx2.clearRect(0, 0, tc.width, tc.height);
      tx2.font = '600 ' + F + 'px ' + FONT; tx2.textBaseline = 'middle';
      var grd = tx2.createLinearGradient(0, oy - F * 0.5, 0, oy + F * 0.5);
      grd.addColorStop(0, '#f6f3ff'); grd.addColorStop(0.55, '#d9d4ee'); grd.addColorStop(1, '#e8c68e');
      for (var i = 0; i < GL.length; i++) {
        var fr = NG > 1 ? i / (NG - 1) : 0, ai = sat(a * 1.8 - fr * 0.8), bi = sat(b * 1.7 - fr * 0.68);
        if (ai <= 0) continue;
        var x = ox + glyphX[i];
        if (bi < 1) {
          var Lg = F * (CJK ? 2.6 : 1.8);
          tx2.setLineDash([Lg * eOut(ai), Lg]); tx2.lineDashOffset = 0;
          tx2.strokeStyle = 'rgba(226,222,248,' + (0.85 * (1 - bi * 0.7)).toFixed(3) + ')'; tx2.lineWidth = Math.max(0.6, F / 90);
          tx2.strokeText(GL[i], x, oy);
          tx2.setLineDash([]);
        }
        if (bi > 0) { tx2.globalAlpha = eOut(bi); tx2.fillStyle = grd; tx2.fillText(GL[i], x, oy); tx2.globalAlpha = 1; }
      }
      if (sh > 0 && sh < 1) {
        tx2.globalCompositeOperation = 'source-atop';
        var sx = ox - F + (tw0 + F * 2) * eInOut(sh), sg = tx2.createLinearGradient(sx - F * 0.6, 0, sx + F * 0.6, F * 0.4);
        sg.addColorStop(0, 'rgba(255,255,255,0)'); sg.addColorStop(0.5, 'rgba(255,255,255,.85)'); sg.addColorStop(1, 'rgba(255,255,255,0)');
        tx2.fillStyle = sg; tx2.fillRect(0, 0, tc.width, tc.height);
        tx2.globalCompositeOperation = 'source-over';
      }
      var cx = L.text[0] - tw0 / 2 - ox, cy = L.text[1] - oy, lift = (1 - eOut(b)) * 6 * S;
      c2.setTransform(1, 0, 0, 1, 0, 0);
      /* 辉光：模糊一份叠在下面 */
      if (b > 0) {
        glX.setTransform(1, 0, 0, 1, 0, 0); glX.clearRect(0, 0, glC.width, glC.height);
        glX.drawImage(tc, 0, 0, glC.width, glC.height);
        c2.save(); c2.globalAlpha = 0.6 * eOut(b); c2.globalCompositeOperation = 'lighter'; c2.imageSmoothingQuality = 'high';
        c2.drawImage(glC, cx * DPR, (cy + lift) * DPR, tc.width, tc.height); c2.restore();
      }
      c2.drawImage(tc, cx * DPR, (cy + lift) * DPR);
      if (sub > 0 && SUBG.length) {
        c2.setTransform(DPR, 0, 0, DPR, 0, 0);
        var fs = SUBFS, y = L.text[1] + Math.max(F, L.text[2] * 0.7) * 0.78, spc = (SUBLAT ? lerp(0.62, 0.46, eOut(sub)) : lerp(0.16, 0.08, eOut(sub))) * fs;
        c2.font = SUBFONT(fs);
        c2.textBaseline = 'middle'; c2.fillStyle = 'rgba(226,220,246,' + (0.86 * eOut(sub)).toFixed(3) + ')';
        var tot = subWidth(c2, spc), x0 = L.text[0] - tot / 2, acc2 = '', i2;
        for (i2 = 0; i2 < SUBG.length; i2++) { c2.fillText(SUBG[i2], x0 + c2.measureText(acc2).width + i2 * spc, y); acc2 += SUBG[i2]; }
        var ln = Math.min(F * 0.75, Math.max(0, (W - tot) / 2 - fs * 1.2 - 14)) * eOut(sub), gap = tot / 2 + fs * 1.2;
        c2.strokeStyle = 'rgba(222,216,242,' + (0.4 * eOut(sub)).toFixed(3) + ')'; c2.lineWidth = 0.6;
        c2.beginPath(); c2.moveTo(L.text[0] - gap, y); c2.lineTo(L.text[0] - gap - ln, y); c2.moveTo(L.text[0] + gap, y); c2.lineTo(L.text[0] + gap + ln, y); c2.stroke();
        c2.fillStyle = 'rgba(232,198,142,' + (0.8 * eOut(sub)).toFixed(3) + ')';
        [-1, 1].forEach(function (sg2) { var dx = L.text[0] + sg2 * (gap + ln + 4); c2.beginPath(); c2.moveTo(dx, y - 2.2); c2.lineTo(dx + 2.2, y); c2.lineTo(dx, y + 2.2); c2.lineTo(dx - 2.2, y); c2.closePath(); c2.fill(); });
      }
    }

    /* 交接：离群 → 一条带转弯的 Hermite 曲线 → 翻身倒挂、收翅 */
    var hangPath = new Path2D(HANG_D), foldPath = new Path2D(HANG_FOLD);
    function handoff(dt) {
      if (!hand) {
        hand = { p0: [hb.x, hb.y], v0: [hb.vx, hb.vy], tg: hangTarget() };
        hand.p1 = [hand.tg.x, hand.tg.y + 9 * hand.tg.s];
        var D = Math.hypot(hand.p1[0] - hand.p0[0], hand.p1[1] - hand.p0[1]);
        hand.m0 = [hand.v0[0] * 0.55, hand.v0[1] * 0.55 + D * 0.5];
        hand.m1 = [-D * 0.15, -D * 0.95];
      }
      var u = sat((t - T_PEEL) / (T_LAND - T_PEEL)), e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2.6) / 2, h = hand;
      var e2 = e * e, e3 = e2 * e, a0 = 2 * e3 - 3 * e2 + 1, a1 = e3 - 2 * e2 + e, a2 = -2 * e3 + 3 * e2, a3 = e3 - e2;
      var x = a0 * h.p0[0] + a1 * h.m0[0] + a2 * h.p1[0] + a3 * h.m1[0], y = a0 * h.p0[1] + a1 * h.m0[1] + a2 * h.p1[1] + a3 * h.m1[1];
      var vx = (x - (h.lx == null ? x : h.lx)) / Math.max(dt, 1e-3), vy = (y - (h.ly == null ? y : h.ly)) / Math.max(dt, 1e-3);
      h.lx = x; h.ly = y;
      /* 身后一缕淡紫银的光，把视线带到 Logo */
      if (!h.trail) h.trail = [];
      if (dt > 0 && u < 1) h.trail.push([x, y, t]);
      while (h.trail.length && t - h.trail[0][2] > 0.42) h.trail.shift();
      if (h.trail.length > 2) {
        c2.setTransform(DPR, 0, 0, DPR, 0, 0); c2.globalCompositeOperation = 'lighter'; c2.lineCap = 'round';
        for (var ti = 1; ti < h.trail.length; ti++) {
          var A = h.trail[ti - 1], B = h.trail[ti], age = sat((t - B[2]) / 0.42), al = (1 - age) * (1 - age) * 0.5 * (1 - sstep(0.85, 1, u));
          c2.strokeStyle = 'rgba(' + Math.round(lerp(220, 146, age)) + ',' + Math.round(lerp(216, 132, age)) + ',255,' + al.toFixed(3) + ')';
          c2.lineWidth = lerp(1.6, 0.4, age) * S;
          c2.beginPath(); c2.moveTo(A[0], A[1]); c2.lineTo(B[0], B[1]); c2.stroke();
        }
        c2.globalCompositeOperation = 'source-over';
      }
      var flip = sstep(0.8, 0.97, u), fold = sstep(0.86, 1, u);
      if (u < 1) {
        hb.ph += dt * TAU * lerp(10, 4.5, sstep(0.5, 0.95, u));
        var grow = u < 0.45 ? lerp(17 * S, 24 * S, eInOut(u / 0.45)) : lerp(24 * S, 9 * h.tg.s, eInOut((u - 0.45) / 0.55));
        var s = grow, bank = clamp(Math.atan2(vy, Math.abs(vx) + 1) * 0.35, -0.5, 0.5) * (1 - flip);
        c2.fillStyle = batFill(1.4);
        c2.globalAlpha = 1 - fold;
        c2.setTransform(DPR * s, 0, 0, DPR * s, x * DPR, y * DPR); c2.rotate(bank + flip * PI);
        batPath(c2, lerp(Math.sin(hb.ph), -0.6, fold), lerp(1, 0.25, fold)); c2.fill();
        c2.strokeStyle = 'rgba(206,200,255,.55)'; c2.lineWidth = 0.9 / s; c2.stroke();
        c2.globalAlpha = 1;
      }
      if (fold > 0) {
        /* 落定后，挂饰那根弹簧摆一下就停 */
        var since = Math.max(0, t - T_LAND), sw = Math.sin(since * 9) * Math.exp(-since * 6) * 0.12;
        drawHangingRot(hand.tg, sw, fold);
      }
    }
    function drawHangingRot(tg, ang, alpha) {
      var s = tg.s, ca = Math.cos(ang), sa = Math.sin(ang);
      /* 绕挂点旋转：先平移到挂点，再旋转，再按缩放画 14×20 的盒子（盒子左上角相对挂点是 (-7,0)） */
      c2.setTransform(DPR * s * ca, DPR * s * sa, -DPR * s * sa, DPR * s * ca, tg.x * DPR, tg.y * DPR);
      c2.translate(-7, 0);
      c2.globalAlpha = alpha;
      var gr = c2.createLinearGradient(0, 0, 14, 20); gr.addColorStop(0, '#3a3450'); gr.addColorStop(0.45, '#17141f'); gr.addColorStop(1, '#08070b');
      c2.strokeStyle = '#4a4458'; c2.lineWidth = 0.8; c2.lineCap = 'round';
      c2.strokeStyle = '#5a536b'; c2.lineWidth = 0.75; c2.beginPath(); c2.moveTo(6.3, 0.3); c2.lineTo(6.3, 2.2); c2.moveTo(7.7, 0.3); c2.lineTo(7.7, 2.2); c2.stroke();
      c2.fillStyle = gr; c2.fill(hangPath);
      c2.strokeStyle = 'rgba(92,84,116,.8)'; c2.lineWidth = 0.45; c2.stroke(foldPath);
      var rg = c2.createLinearGradient(14, 0, 0, 20); rg.addColorStop(0, 'rgba(217,210,255,.85)'); rg.addColorStop(0.55, 'rgba(146,132,255,.25)'); rg.addColorStop(1, 'rgba(146,132,255,0)');
      c2.strokeStyle = rg; c2.lineWidth = 0.6; c2.stroke(hangPath);
      c2.fillStyle = '#f3c46f'; c2.beginPath(); c2.arc(6.15, 15.7, 0.5, 0, TAU); c2.moveTo(8.35, 15.7); c2.arc(7.85, 15.7, 0.5, 0, TAU); c2.fill();
      /* 刚落下时一圈很淡的光，提示「它就在这儿」 */
      var since = Math.max(0, t - T_LAND);
      if (since > 0) {
        c2.setTransform(DPR, 0, 0, DPR, 0, 0);
        var rr = 10 + since * 40, al = Math.exp(-since * 3.5) * 0.35;
        c2.strokeStyle = 'rgba(200,190,255,' + al.toFixed(3) + ')'; c2.lineWidth = 0.8;
        c2.beginPath(); c2.arc(tg.x, tg.y + 10 * s, rr, 0, TAU); c2.stroke();
      }
      c2.globalAlpha = 1;
    }

    /* 蜡烛 */
    function flick(tt) { return 0.8 + 0.1 * Math.sin(tt * 7.3) + 0.07 * Math.sin(tt * 13.7 + 1.3) + 0.12 * (n1(tt * 9) - 0.5) + 0.08 * (n1(tt * 23 + 4) - 0.5); }
    function ignite(tt) {
      if (tt < 1.3) return 0;
      var spark = sstep(1.3, 1.42, tt) * (1 - sstep(1.45, 1.7, tt)) * 0.6;
      return Math.max(spark, sstep(1.55, 2.45, tt) * (0.94 + 0.06 * Math.sin(tt * 3)));
    }

    function fallback() {
      c2.setTransform(DPR, 0, 0, DPR, 0, 0);
      var gr = c2.createLinearGradient(0, 0, 0, H); gr.addColorStop(0, '#020205'); gr.addColorStop(1, '#0b0916');
      c2.fillStyle = gr; c2.fillRect(0, 0, W, H);
      var m = L.moon, rg = c2.createRadialGradient(m[0], m[1], m[2] * 0.9, m[0], m[1], m[2] * 4);
      rg.addColorStop(0, 'rgba(200,205,230,.25)'); rg.addColorStop(1, 'rgba(200,205,230,0)');
      c2.fillStyle = rg; c2.fillRect(0, 0, W, H);
      c2.fillStyle = '#efece0'; c2.beginPath(); c2.arc(m[0], m[1], m[2], 0, TAU); c2.fill();
    }

    var perf = [], adapted = false, frameN = 0, revealed = false;
    root.classList.add(K + '-hold');
    /* 背景那一整屏着色器 / the full-screen background shader */
    function drawGL() {
      var ign = ignite(t), fl = flick(t), zoom = 1 + 0.05 * eOut(t / 5), pan = [0, -14 * S * eInOut(t / 5)];
      gl.useProgram(prog);
      gl.uniform2f(U.uRes, W, H); gl.uniform1f(U.uPx, gc.width / W); gl.uniform1f(U.uTime, t);
      gl.uniform1f(U.uFade, sstep(0, 0.9, t)); gl.uniform1f(U.uFog, sstep(0.1, 1.9, t)); gl.uniform1f(U.uRise, H * 0.32 * (1 - eOut(t / 2.6)));
      gl.uniform3f(U.uMoon, L.moon[0], L.moon[1] + H * 0.03 * (1 - eOut(t / 3)), L.moon[2]); gl.uniform1f(U.uMoonA, sstep(0.05, 1.4, t));
      gl.uniform3f(U.uPump, L.pump[0], L.pump[1], L.pump[2]); gl.uniform1f(U.uIgn, ign); gl.uniform1f(U.uIgn2, ignite(t - 0.4) * 0.85); gl.uniform3f(U.uPump2, L.pump2[0], L.pump2[1], L.pump2[2]); gl.uniform1f(U.uFlick, fl);
      gl.uniform2f(U.uFlame, (n1(t * 3.1) - 0.5) * 0.03, (n1(t * 5.3 + 2) - 0.5) * 0.02);
      gl.uniform1f(U.uHor, L.hor); gl.uniform1f(U.uRoll, 1.4 * (1 - eOut(t / 3.4))); gl.uniform1f(U.uZoom, zoom); gl.uniform2f(U.uPan, pan[0], pan[1]); gl.uniform1f(U.uPortrait, portrait ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    function copyGL() { c2.setTransform(1, 0, 0, 1, 0, 0); c2.globalAlpha = 1; c2.globalCompositeOperation = 'source-over'; c2.drawImage(gc, 0, 0, cv.width, cv.height); }
    /* 量几次着色器的真实耗时，太慢就降渲染分辨率（雾本来就软，看不出来） / time the shader; a slow GPU gets a lower resolution (the fog is soft anyway) */
    function timed(ms, n) {
      perf.push(ms); if (perf.length < n) return;
      perf.sort(function (a, b) { return a - b; }); var m = perf[n >> 1];
      if (m > 9) { glScale = Math.max(0.55, glScale * (m > 16 ? 0.6 : 0.78)); sizeGL(); }
      adapted = true;
    }
    /* 预热：画布先藏着，反复画 3.2 秒那一帧，显卡闲下来时顺便量速度；稳了把时间拨回 0 开演（见 warm.ts）
       Warm-up: with the canvas hidden, paint the 3.2 s frame, timing it once the GPU is idle; then rewind and start */
    var linked = false, warmed = !gl, unveil = gl ? veil(cv) : null, px1 = new Uint8Array(4);
    var warm = gl && warmUp(gl, function () { t = 3.2; drawGL(); copyGL(); webDraw(1); textDraw(); t = 0; }, function () {
      if (adapted) return;
      var g0 = performance.now(); t = 3.2; drawGL(); t = 0;
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px1); timed(performance.now() - g0, 3);
    });
    /* 开演：先把 0 秒那一帧画好再露出画布 / start: paint the frame at 0 s before showing the canvas */
    function begin(now) {
      warmed = true; last = now; perf = [];
      c2.setTransform(1, 0, 0, 1, 0, 0); c2.globalAlpha = 1; c2.globalCompositeOperation = 'source-over'; c2.fillStyle = '#000'; c2.fillRect(0, 0, cv.width, cv.height);
      unveil(); if (ctx.ready) ctx.ready();
    }
    function frame(now) {
      if (stopped) return;
      raf = g.requestAnimationFrame(frame);
      if (doc.hidden) { last = now; return; }
      if (!warmed) {
        if (!linked) {
          if (!LK.ready()) return;
          linked = true;
          try { LK.check(); setupGL(); } catch (e) { console.warn('[fx-halloween]', e.message); gl = null; begin(now); return; }
        }
        if (warm(now)) begin(now);
        return;
      }
      var dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 60; last = now;
      t += dt; frameN++;

      var fade = sstep(0, 0.9, t), ign = ignite(t), fl = flick(t);
      var zoom = 1 + 0.05 * eOut(t / 5), pan = [0, -14 * S * eInOut(t / 5)];
      if (gl) {
        /* 预热时没量成的，第 6–10 帧补量 / not timed during warm-up: do it on frames 6–10 */
        var probe = !adapted && frameN >= 6, g0 = probe ? performance.now() : 0;
        drawGL();
        if (probe) { gl.finish(); timed(performance.now() - g0, 5); }
        copyGL();
      } else fallback();

      /* 蝙蝠 */
      var sdt = dt;
      for (var i = 0; i < bats.length; i++) stepBat(bats[i], sdt);
      separate(sdt);
      for (i = 0; i < bats.length; i++) integrate(bats[i], sdt);
      if (t < T_PEEL) { stepBat(hb, sdt); integrate(hb, sdt); }
      var fa = sstep(0.4, 0.8, t);
      for (i = 0; i < bats.length; i++) { var b = bats[i]; if (b.x > -60 && b.x < W + 60 && b.y > -60 && b.y < H + 60) drawBat(b, fa); }
      if (t < T_PEEL) { if (hb.x > -60) drawBat(hb, fa); }

      /* 蛛网 */
      webDraw(eInOut(sat((t - 0.85) / 1.75)));
      drawFg(dt);
      if (fade < 1) { c2.setTransform(1, 0, 0, 1, 0, 0); c2.globalAlpha = 1 - fade; c2.fillStyle = '#000'; c2.fillRect(0, 0, cv.width, cv.height); c2.globalAlpha = 1; }

      textDraw();
      /* 交接：页面先亮起来，整幅夜景慢慢化开，只留那只蝙蝠飞向真实的 Logo */
      if (t >= T_PEEL + 0.1 && !revealed) { revealed = true; if (ctx.reveal) ctx.reveal(); }
      var sceneA = 1 - eInOut(sat((t - T_PEEL - 0.3) / (T_LAND - T_PEEL - 0.35)));
      if (sceneA < 1) {
        c2.setTransform(1, 0, 0, 1, 0, 0); c2.globalCompositeOperation = 'destination-out'; c2.globalAlpha = 1 - sceneA;
        c2.fillStyle = '#000'; c2.fillRect(0, 0, cv.width, cv.height);
        c2.globalCompositeOperation = 'source-over'; c2.globalAlpha = 1;
      }
      if (t >= T_PEEL) handoff(dt);

      c2.setTransform(1, 0, 0, 1, 0, 0);
      if (t >= T_DONE && !doneCalled) { doneCalled = true; ctx.done(); }
    }
    if (warmed && ctx.ready) ctx.ready(); /* 没有 WebGL：不用预热 / no WebGL, nothing to warm up */
    raf = g.requestAnimationFrame(frame);

    return function stop() {
      stopped = true; g.cancelAnimationFrame(raf); root.classList.remove(K + '-hold');
      if (gl) { try { gl.deleteTexture(tex); gl.deleteBuffer(vbo); gl.deleteVertexArray(vao); gl.deleteProgram(prog); var lc = gl.getExtension('WEBGL_lose_context'); if (lc) lc.loseContext(); } catch (e) {} gl = null; }
      gc.width = gc.height = 1;
    };
  }

  /* ───────── 常驻：底边慢雾、偶尔远处的蝙蝠、右上角极淡的月晕 ───────── */
  function fogTile(w, h, seed, period) {
    var c = doc.createElement('canvas'); c.width = w; c.height = h;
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

  function ambient(ctx) {
    var cv = ctx.canvas, c = cv.getContext('2d'), W = ctx.w, H = ctx.h, DPR = ctx.dpr, small = W < 760;
    var tiles = [fogTile(256, 64, 11, 4), fogTile(256, 64, 29, 3)], fb = doc.createElement('canvas'), fx = fb.getContext('2d');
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
    var glowC = doc.createElement('canvas');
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
      if (doc.hidden || (g.LQ && g.LQ.busy && g.LQ.busy())) { last = 0; return; }   /* 弹窗正在长大时先停 / hold while a popup animates */
      var dt = last ? Math.min(0.1, (now - last) / 1000) : 0; last = now;
      acc += dt; if (acc < (bats.length ? 1 / 30 : 1 / 12)) return;
      var step = acc; acc = 0; t += step;
      nextBat -= step; if (nextBat <= 0) { spawn(); nextBat = 22 + Math.random() * 22; }
      paint(step);
    }
    var pace = pacer(frame);
    paint(0);
    pace.next();
    return function () { stopped = true; pace.stop(); bats.length = 0; };
  }

  /* ───────── 样式（挂饰） ───────── */
  var CSS = [
    '.' + K + '-layer{position:absolute;left:0;top:0;width:0;height:0;z-index:3;pointer-events:none}',
    /* 开场期间藏着；开场结束（或不带开场打开节日）时依次浮现 */
    '.' + K + '-p{animation:' + K + '-in .9s cubic-bezier(.2,.8,.2,1) both;animation-delay:var(--d,0s)}',
    '.' + K + '-bat.' + K + '-p{animation:' + K + '-fade .6s ease-out both}',
    'html.' + K + '-hold .' + K + '-p{opacity:.001;animation:none}', /* 不用 0：先在底下画好 / not 0, so it is already painted when revealed */
    'html.' + K + '-hold .' + K + '-p *{animation-play-state:paused!important}',
    '@keyframes ' + K + '-in{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:none}}',
    '@keyframes ' + K + '-fade{from{opacity:0}to{opacity:1}}',
    '.' + K + '-bat svg,.' + K + '-sw{transform-box:fill-box;transform-origin:50% 0;animation:' + K + '-sway 5.2s cubic-bezier(.45,.05,.55,.95) infinite}',
    'html.' + K + '-hold .' + K + '-bat svg{animation:none}',
    '@keyframes ' + K + '-sway{0%,100%{transform:rotate(0)}30%{transform:rotate(3.4deg)}72%{transform:rotate(-2.8deg)}}',
    '.' + K + '-eye{animation:' + K + '-blink 7s steps(1) infinite}',
    '@keyframes ' + K + '-blink{0%,96%{opacity:1}97%,99%{opacity:0}}',
    '.' + K + '-dew{animation:' + K + '-glint 4.6s ease-in-out infinite}',
    '@keyframes ' + K + '-glint{0%,100%{opacity:.35}50%{opacity:1}}',
    '.' + K + '-fl{animation:' + K + '-flick 2.3s linear infinite}',
    '@keyframes ' + K + '-flick{0%{opacity:.86}9%{opacity:1}17%{opacity:.78}26%{opacity:.95}41%{opacity:.84}52%{opacity:1}63%{opacity:.8}71%{opacity:.92}84%{opacity:.76}100%{opacity:.86}}',
    '.' + K + '-pk{right:-7px;bottom:-6px;width:22px;height:21px}',
    '.' + K + '-hat{left:50%;top:-17px;width:32px;height:25px;margin-left:-14px}',
    '.' + K + '-hat svg{transform:rotate(12deg);transform-origin:50% 90%}',
    '.' + K + '-gl{opacity:0;animation:' + K + '-gl 6s ease-in-out infinite;transform-origin:center;transform-box:fill-box}',
    '@keyframes ' + K + '-gl{0%,82%,100%{opacity:0;transform:scale(.3)}88%{opacity:1;transform:scale(1)}94%{opacity:0;transform:scale(.5)}}',
    '.' + K + '-tw{animation:' + K + '-glint 3.8s ease-in-out infinite}',
    '.' + K + '-thr{transform-box:fill-box;transform-origin:50% 0;animation:' + K + '-thr 4.6s cubic-bezier(.45,.05,.55,.95) infinite}',
    '.' + K + '-spd{animation:' + K + '-spd 4.6s cubic-bezier(.45,.05,.55,.95) infinite}',
    '@keyframes ' + K + '-thr{0%,100%{transform:scaleY(1)}50%{transform:scaleY(1.2)}}',
    '@keyframes ' + K + '-spd{0%,100%{transform:translateY(0)}50%{transform:translateY(var(--bob,6px))}}',
    '.' + K + '-br{animation:' + K + '-breath 7s ease-in-out infinite}',
    '@keyframes ' + K + '-breath{0%,100%{opacity:.7}50%{opacity:1}}',
    '.' + K + '-drift{animation:' + K + '-drift 22s ease-in-out infinite alternate}',
    '@keyframes ' + K + '-drift{from{transform:translateX(0)}to{transform:translateX(-3%)}}',
    '.' + K + '-fog{left:-2%;right:-2%;top:-50px;height:60px;overflow:hidden}',
    '.' + K + '-fog svg{width:104%;height:100%}',
    '.' + K + '-moon{right:2px;top:-3px;width:13px;height:13px}',
    '.' + K + '-btn{left:0;top:0;width:100%;height:100%;border-radius:inherit;overflow:hidden}',
    '.' + K + '-btn i{position:absolute;top:0;bottom:0;left:-40%;width:32%;background:linear-gradient(100deg,rgba(255,206,140,0) 15%,rgba(255,206,140,.28) 50%,rgba(255,206,140,0) 85%);mix-blend-mode:screen;animation:' + K + '-sweep 8s cubic-bezier(.5,0,.3,1) infinite}',
    '@keyframes ' + K + '-sweep{0%,74%{transform:translateX(0)}100%{transform:translateX(460%)}}',
    '.' + K + '-tabs{left:0;top:-17px;width:100%;height:20px}',
    '.' + K + '-hd{transition:opacity .45s ease,visibility 0s}',
    'html.' + K + '-sc .' + K + '-hd{opacity:0!important;visibility:hidden;transition:opacity .3s ease,visibility 0s .3s}',
    '.' + K + '-fab{left:50%;top:-16px;width:13px;height:18px;margin-left:-6.5px}',
    'html.' + K + '-pro .' + K + '-hd,html.' + K + '-pro .' + K + '-bat,html.' + K + '-pro .' + K + '-tabs,html.' + K + '-pro .' + K + '-fab,html.' + K + '-pro .' + K + '-pk,html.' + K + '-pro .' + K + '-hat{visibility:hidden!important}',
    'html.lq-calm .' + K + '-p,html.lq-calm .' + K + '-p *{animation:none!important}',
    'html.lq-calm .' + K + '-gl,html.lq-calm .' + K + '-btn i{opacity:0}',
    '@media (max-width:760px){.' + K + '-hat{top:-12px;width:28px;height:22px;margin-left:-12px}.' + K + '-pk{right:-6px;bottom:-5px;width:19px;height:18px}}'
  ].join('\n');
  function ensureStyle() {
    if (doc.getElementById(K + '-css')) return;
    var s = doc.createElement('style'); s.id = K + '-css'; s.textContent = CSS; doc.head.appendChild(s);
  }

  /* ───────── 挂饰 SVG（每个实例用自己的 id 前缀，渐变 id 不会撞车） ───────── */
  var UID = 0;
  function uid() { return K + (++UID) + '-'; }
  function f2(n) { return (Math.round(n * 100) / 100).toString(); }
  /* 用开场里 batPath 的同一套几何生成 SVG 路径（远处飞着的小蝙蝠） */
  function batD(cx, cy, s, f, spread) {
    var d = '', T = function (x, y) { return f2(cx + x * s) + ' ' + f2(cy + y * s); };
    var rec = { beginPath: function () {}, closePath: function () { d += 'Z'; }, moveTo: function (x, y) { d += 'M' + T(x, y); }, lineTo: function (x, y) { d += 'L' + T(x, y); }, quadraticCurveTo: function (a, b, x, y) { d += 'Q' + T(a, b) + ' ' + T(x, y); } };
    batPath(rec, f, spread == null ? 1 : spread);
    return d;
  }
  function dewDef(id) { return '<radialGradient id="' + id + 'd" cx=".62" cy=".34" r=".7"><stop offset="0" stop-color="#fff"/><stop offset=".35" stop-color="#d9dcff" stop-opacity=".75"/><stop offset="1" stop-color="#7d78b8" stop-opacity="0"/></radialGradient>'; }
  function batDefs(id) {
    return '<linearGradient id="' + id + 'bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3a3450"/><stop offset=".45" stop-color="#17141f"/><stop offset="1" stop-color="#08070b"/></linearGradient>'
      + '<linearGradient id="' + id + 'br" x1="1" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#d9d2ff" stop-opacity=".85"/><stop offset=".55" stop-color="#9284ff" stop-opacity=".25"/><stop offset="1" stop-color="#9284ff" stop-opacity="0"/></linearGradient>';
  }
  function batHangG(id) {
    return '<path d="M6.3 0.3V2.2M7.7 0.3V2.2" stroke="#5a536b" stroke-width=".75" stroke-linecap="round"/>'
      + '<path d="' + HANG_D + '" fill="url(#' + id + 'bg)"/>'
      + '<path d="' + HANG_FOLD + '" fill="none" stroke="#5c5474" stroke-width=".45" stroke-linecap="round" opacity=".8"/>'
      + '<path d="' + HANG_D + '" fill="none" stroke="url(#' + id + 'br)" stroke-width=".6"/>'
      + '<g class="' + K + '-eye"><circle cx="6.15" cy="15.7" r=".5" fill="#f3c46f"/><circle cx="7.85" cy="15.7" r=".5" fill="#f3c46f"/></g>';
  }
  function svgBat() { var id = uid(); return '<svg viewBox="0 0 14 20"><defs>' + batDefs(id) + '</defs>' + batHangG(id) + '</svg>'; }
  /* 收着翅膀站着的蝙蝠：倒挂那只翻过来，脚踩在边上 */
  function svgPerch() { var id = uid(); return '<svg viewBox="0 0 14 20"><defs>' + batDefs(id) + '</defs><g transform="translate(0 20) scale(1 -1)">' + batHangG(id) + '</g></svg>'; }
  /* 角落蛛网（矢量版）：flip 让它挂到别的角 */
  function webSvg(size, seed, o, flip) {
    var id = uid(), W = makeWeb(size, size, seed, o), i, path = '', sp = '', lw = size > 50 ? 1 : 0.85;
    for (i = 0; i < W.rad.length; i++) path += 'M' + f2(W.hub.x) + ' ' + f2(W.hub.y) + 'L' + f2(W.rad[i].x1) + ' ' + f2(W.rad[i].y1);
    for (i = 0; i < W.spiral.length; i++) { var q = W.spiral[i]; sp += 'M' + f2(q.p0.x) + ' ' + f2(q.p0.y) + 'Q' + f2(q.c.x) + ' ' + f2(q.c.y) + ' ' + f2(q.p1.x) + ' ' + f2(q.p1.y); }
    var hl = ''; W.hubLoops.slice(0, 2).forEach(function (pts) { hl += 'M' + pts.map(function (p) { return f2(p.x) + ' ' + f2(p.y); }).join('L'); });
    var tf = flip === 'br' ? 'translate(' + size + ' ' + size + ') scale(-1 -1)' : flip === 'bl' ? 'translate(0 ' + size + ') scale(1 -1)' : flip === 'tr' ? 'translate(' + size + ' 0) scale(-1 1)' : '';
    var s = '<svg viewBox="0 0 ' + size + ' ' + size + '"><defs><linearGradient id="' + id + 'w" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ecebff" stop-opacity=".62"/><stop offset=".6" stop-color="#b8b2e6" stop-opacity=".36"/><stop offset="1" stop-color="#9284ff" stop-opacity=".12"/></linearGradient>' + dewDef(id) + '</defs><g transform="' + tf + '">'
      + '<path d="' + path + hl + '" fill="none" stroke="url(#' + id + 'w)" stroke-width="' + f2(0.6 * lw) + '"/>'
      + '<path d="' + sp + '" fill="none" stroke="url(#' + id + 'w)" stroke-width="' + f2(0.45 * lw) + '"/>';
    for (i = 0; i < W.dews.length; i++) {
      var d = W.dews[i], r = Math.max(0.6, d.r * 0.55 * lw);
      s += '<circle class="' + K + '-dew" style="animation-delay:' + f2(-i * 0.77) + 's" cx="' + f2(d.x) + '" cy="' + f2(d.y) + '" r="' + f2(r) + '" fill="url(#' + id + 'd)"/>';
    }
    return s + '</g></svg>';
  }
  /* 小南瓜（铃铛、花环、页脚共用），中心 (cx,cy)、半宽 R */
  function pumpkinDefs(id) {
    return '<radialGradient id="' + id + 'pg" cx=".5" cy=".62" r=".62"><stop offset="0" stop-color="#ffb347"/><stop offset=".45" stop-color="#e2691a"/><stop offset=".85" stop-color="#8a2f07"/><stop offset="1" stop-color="#4a1703"/></radialGradient>'
      + '<radialGradient id="' + id + 'ph" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#ff9a2e" stop-opacity=".5"/><stop offset="1" stop-color="#ff7a1a" stop-opacity="0"/></radialGradient>'
      + '<linearGradient id="' + id + 'pf" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff3c2"/><stop offset="1" stop-color="#ffb03a"/></linearGradient>';
  }
  function pumpkinG(id, cx, cy, R, glow) {
    var k = R / 6.5, T = function (x, y) { return f2(cx + x * k) + ' ' + f2(cy + y * k); }, X = function (x) { return f2(cx + x * k); };
    return (glow ? '<g class="' + K + '-fl"><ellipse cx="' + f2(cx) + '" cy="' + f2(cy + k) + '" rx="' + f2(R * 2.1) + '" ry="' + f2(R * 1.6) + '" fill="url(#' + id + 'ph)"/></g>' : '')
      + '<ellipse cx="' + X(-2.9) + '" cy="' + f2(cy) + '" rx="' + f2(3.4 * k) + '" ry="' + f2(4.4 * k) + '" fill="url(#' + id + 'pg)"/>'
      + '<ellipse cx="' + X(2.9) + '" cy="' + f2(cy) + '" rx="' + f2(3.4 * k) + '" ry="' + f2(4.4 * k) + '" fill="url(#' + id + 'pg)"/>'
      + '<ellipse cx="' + f2(cx) + '" cy="' + f2(cy - 0.1 * k) + '" rx="' + f2(3.9 * k) + '" ry="' + f2(4.8 * k) + '" fill="url(#' + id + 'pg)"/>'
      + '<path d="M' + T(-1.6, -4.4) + 'Q' + T(-2.1, 0) + ' ' + T(-1.6, 4.4) + 'M' + T(1.6, -4.4) + 'Q' + T(2.1, 0) + ' ' + T(1.6, 4.4) + '" stroke="#5a1f05" stroke-width="' + f2(0.45 * k) + '" fill="none" opacity=".7"/>'
      + '<path d="M' + T(0.1, -4.7) + 'Q' + T(-0.1, -6) + ' ' + T(1.2, -6.6) + '" stroke="#3b3a1c" stroke-width="' + f2(1.1 * k) + '" fill="none" stroke-linecap="round"/>'
      + '<g class="' + K + '-fl" fill="url(#' + id + 'pf)"><path d="M' + T(-3.6, -0.8) + 'L' + T(-1.4, -0.6) + 'L' + T(-3.1, -2.3) + 'Z"/><path d="M' + T(3.6, -0.8) + 'L' + T(1.4, -0.6) + 'L' + T(3.1, -2.3) + 'Z"/>'
      + '<path d="M' + T(-4.1, 1.5) + 'Q' + T(0, 4.8) + ' ' + T(4.1, 1.5) + 'Q' + T(2.3, 2.2) + ' ' + T(1.4, 2.2) + 'L' + T(1.2, 2.8) + 'L' + T(0.8, 2.25) + 'L' + T(-0.8, 2.25) + 'L' + T(-1.2, 2.8) + 'L' + T(-1.4, 2.2) + 'Q' + T(-2.3, 2.2) + ' ' + T(-4.1, 1.5) + 'Z"/></g>'
      + '<path d="M' + T(-5.5, -2.3) + 'Q' + T(-4.9, -3.6) + ' ' + T(-3.8, -4) + '" stroke="#ffd9a0" stroke-width="' + f2(0.4 * k) + '" fill="none" stroke-linecap="round" opacity=".45"/>';
  }
  function svgPumpkin() { var id = uid(); return '<svg viewBox="0 0 17 16"><defs>' + pumpkinDefs(id) + '</defs>' + pumpkinG(id, 8.5, 9.6, 6.6, true) + '</svg>'; }
  function svgHat() {
    var id = uid();
    return '<svg viewBox="0 0 24 19"><defs>'
      + '<linearGradient id="' + id + 'hg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#40375a"/><stop offset=".5" stop-color="#1a1624"/><stop offset="1" stop-color="#0a090e"/></linearGradient>'
      + '<linearGradient id="' + id + 'hr" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#cfc8ff" stop-opacity="0"/><stop offset=".45" stop-color="#cfc8ff" stop-opacity=".6"/><stop offset="1" stop-color="#cfc8ff" stop-opacity=".05"/></linearGradient>'
      + '<linearGradient id="' + id + 'hb" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff1c4"/><stop offset=".5" stop-color="#e0b25a"/><stop offset="1" stop-color="#9c6d22"/></linearGradient></defs>'
      + '<path d="M7 14.6C7.6 10.6 8.6 6.6 10.6 3.9C12 2 13.9 1.1 16.4 1.6C14.5 2.1 13.6 3.6 13.4 5.6C13.1 8.4 14.2 11.6 15.6 14.6Z" fill="url(#' + id + 'hg)"/>'
      + '<path d="M10.6 3.9C12 2 13.9 1.1 16.4 1.6" fill="none" stroke="#bdb4f2" stroke-width=".45" opacity=".6" stroke-linecap="round"/>'
      + '<path d="M8.2 11.2C8.5 9.4 9 7.6 9.8 6.1" fill="none" stroke="#7d72b0" stroke-width=".4" opacity=".55" stroke-linecap="round"/>'
      + '<path d="M7.2 13.2C9.6 12.6 12.6 12.6 15.3 13.2L15.6 14.6C12.8 14 9.8 14 7 14.6Z" fill="#5c28f0" opacity=".9"/>'
      + '<rect x="10.2" y="12.5" width="2.3" height="2" rx=".3" fill="none" stroke="url(#' + id + 'hb)" stroke-width=".55"/>'
      + '<path d="M1 16.2C4 14.2 8 13.6 11.6 13.6C15.6 13.6 19.8 14.3 23 16.2C19.8 17.6 15.4 18.2 11.6 18.1C7.6 18 3.8 17.6 1 16.2Z" fill="url(#' + id + 'hg)"/>'
      + '<path d="M2 16C5 14.6 8.4 14.1 11.6 14.1C15.4 14.1 19 14.7 22 16" fill="none" stroke="url(#' + id + 'hr)" stroke-width=".5"/>'
      + '<g class="' + K + '-gl"><path d="M11.35 11.4L11.6 12.95L11.85 11.4L11.6 9.9Z M10.1 12.95H13.1" stroke="#fff6da" stroke-width=".35" fill="#fff6da"/></g>'
      + '</svg>';
  }
  function svgFog() {
    var r = rngOf(31), e = '', id = uid();
    for (var i = 0; i < 20; i++) {
      var x = i * 5.4 + r() * 4, rx = 4 + r() * 7, ry = 5 + r() * 8, y = 36 + r() * 12, o = 0.06 + r() * 0.08;
      e += '<ellipse cx="' + f2(x) + '" cy="' + f2(y) + '" rx="' + f2(rx) + '" ry="' + f2(ry) + '" fill="#b9b6d8" opacity="' + f2(o) + '"/>';
    }
    return '<svg viewBox="0 0 104 60" preserveAspectRatio="none" class="' + K + '-drift"><defs><filter id="' + id + 'fb" x="-20%" y="-60%" width="140%" height="220%"><feGaussianBlur stdDeviation="1.6 4.5"/></filter>'
      + '<linearGradient id="' + id + 'fm" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".15" stop-color="#fff"/><stop offset=".85" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>'
      + '<mask id="' + id + 'fmk"><rect width="104" height="60" fill="url(#' + id + 'fm)"/></mask></defs>'
      + '<g mask="url(#' + id + 'fmk)"><g filter="url(#' + id + 'fb)">' + e + '</g></g></svg>';
  }
  /* 弯月，中心 (cx,cy)、半径 R */
  function moonDefs(id) { return '<radialGradient id="' + id + 'mg" cx=".4" cy=".35" r=".7"><stop offset="0" stop-color="#fffbea"/><stop offset="1" stop-color="#cfc6a6"/></radialGradient>'; }
  function moonG(id, cx, cy, R) {
    var a = R * 0.8;
    return '<circle cx="' + f2(cx) + '" cy="' + f2(cy) + '" r="' + f2(R * 1.6) + '" fill="#e9e3ff" opacity=".08"/>'
      + '<path d="M' + f2(cx + R * 0.4) + ' ' + f2(cy - R * 0.95) + 'A' + f2(R) + ' ' + f2(R) + ' 0 1 0 ' + f2(cx + R * 0.98) + ' ' + f2(cy + R * 0.62) + 'A' + f2(a) + ' ' + f2(a) + ' 0 1 1 ' + f2(cx + R * 0.4) + ' ' + f2(cy - R * 0.95) + 'Z" fill="url(#' + id + 'mg)"/>';
  }
  function svgMoon() {
    var id = uid();
    return '<svg viewBox="0 0 12 12"><defs>' + moonDefs(id) + '</defs>' + moonG(id, 6, 6.4, 4)
      + '<g class="' + K + '-tw"><path d="M10 0.6L10.25 1.75L11.4 2L10.25 2.25L10 3.4L9.75 2.25L8.6 2L9.75 1.75Z" fill="#fff"/></g></svg>';
  }
  /* 页面标题后的小月亮：一弯月、月晕、两只从月前飞过的小蝙蝠、一颗星 */
  function svgTitleMoon() {
    var id = uid();
    return '<svg viewBox="0 0 46 30"><defs>' + moonDefs(id) + '<radialGradient id="' + id + 'h" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#d8d4f0" stop-opacity=".22"/><stop offset="1" stop-color="#d8d4f0" stop-opacity="0"/></radialGradient></defs>'
      + '<circle cx="30" cy="14" r="14" fill="url(#' + id + 'h)"/>' + moonG(id, 30, 14, 8)
      + '<g class="' + K + '-spd" style="--bob:-1.5px"><path d="' + batD(17, 17, 5.2, 0.6, 1) + '" fill="#2e2940" stroke="#9284ff" stroke-opacity=".5" stroke-width=".4"/></g>'
      + '<g class="' + K + '-spd" style="--bob:1.5px;animation-delay:-2.1s"><path d="' + batD(7, 9, 3.4, -0.4, 1) + '" fill="#2e2940" stroke="#9284ff" stroke-opacity=".4" stroke-width=".35"/></g>'
      + '<path class="' + K + '-tw" d="M42 3.2l.35 1.3 1.3.35-1.3.35-.35 1.3-.35-1.3-1.3-.35 1.3-.35z" fill="#fff"/></svg>';
  }
  /* 吊在丝上的小蜘蛛：丝一伸一缩，蜘蛛跟着上下 */
  function svgSpider(L) {
    var id = uid(), y = L, H = L + 16, legs = '';
    for (var i = 0; i < 4; i++) {
      var dy = 2.6 + i * 1.0;
      [1, -1].forEach(function (s) { legs += 'M' + f2(12 + s * 1.2) + ' ' + f2(y + dy) + 'q' + f2(s * (3 + i * 0.5)) + ' ' + f2(-3 + i * 1.7) + ' ' + f2(s * (6 - i * 0.4)) + ' ' + f2(-0.4 + i * 2.6); });
    }
    return '<svg viewBox="0 0 24 ' + H + '" style="--bob:' + f2(L * 0.2) + 'px"><defs>'
      + '<linearGradient id="' + id + 's" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e8e6ff" stop-opacity=".1"/><stop offset="1" stop-color="#e8e6ff" stop-opacity=".6"/></linearGradient>'
      + '<radialGradient id="' + id + 'a" cx=".35" cy=".3" r=".8"><stop offset="0" stop-color="#4a4166"/><stop offset=".6" stop-color="#16131f"/><stop offset="1" stop-color="#07060a"/></radialGradient></defs>'
      + '<line class="' + K + '-thr" x1="12" y1="0" x2="12" y2="' + f2(y + 1) + '" stroke="url(#' + id + 's)" stroke-width=".55"/>'
      + '<g class="' + K + '-spd"><path d="' + legs + '" fill="none" stroke="#2c2739" stroke-width=".75" stroke-linecap="round"/>'
      + '<ellipse cx="12" cy="' + f2(y + 3.6) + '" rx="2.7" ry="3.3" fill="url(#' + id + 'a)" stroke="#9284ff" stroke-opacity=".45" stroke-width=".35"/>'
      + '<path d="M11.1 ' + f2(y + 2.7) + 'L12 ' + f2(y + 3.6) + 'L12.9 ' + f2(y + 2.7) + 'M11.1 ' + f2(y + 4.5) + 'L12 ' + f2(y + 3.6) + 'L12.9 ' + f2(y + 4.5) + '" stroke="#c0392b" stroke-width=".45" fill="none" opacity=".85"/>'
      + '<circle cx="12" cy="' + f2(y + 7.8) + '" r="1.8" fill="#100e16" stroke="#9284ff" stroke-opacity=".35" stroke-width=".3"/>'
      + '<circle cx="11.4" cy="' + f2(y + 8.6) + '" r=".38" fill="#f3c46f"/><circle cx="12.6" cy="' + f2(y + 8.6) + '" r=".38" fill="#f3c46f"/>'
      + '</g></svg>';
  }
  /* 卡片顶边的一道月光（冷）或烛光（暖）：贴着圆角描一条细线，两端渐隐，下沿也渐隐 */
  function svgRim(w, r, warm) {
    var id = uid(), h = r + 10, x0 = 0.6;
    var d = 'M' + x0 + ' ' + f2(r + 8) + 'V' + f2(r) + 'A' + f2(r - x0) + ' ' + f2(r - x0) + ' 0 0 1 ' + f2(r) + ' ' + x0 + 'H' + f2(w - r) + 'A' + f2(r - x0) + ' ' + f2(r - x0) + ' 0 0 1 ' + f2(w - x0) + ' ' + f2(r) + 'V' + f2(r + 8);
    var a = warm ? ['#ffb066', '#f0d2a6', '#b9adff'] : ['#b9adff', '#ecebff', '#ffb066'];
    return '<svg viewBox="0 0 ' + f2(w) + ' ' + h + '"><defs>'
      + '<linearGradient id="' + id + 'g" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="' + a[0] + '" stop-opacity="0"/><stop offset=".14" stop-color="' + a[0] + '" stop-opacity=".9"/><stop offset=".45" stop-color="' + a[1] + '" stop-opacity=".34"/><stop offset=".76" stop-color="' + a[2] + '" stop-opacity=".7"/><stop offset="1" stop-color="' + a[2] + '" stop-opacity="0"/></linearGradient>'
      + '<linearGradient id="' + id + 'v" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset=".55" stop-color="#fff" stop-opacity=".5"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>'
      + '<mask id="' + id + 'm"><rect width="' + f2(w) + '" height="' + h + '" fill="url(#' + id + 'v)"/></mask>'
      + '<filter id="' + id + 'f" x="-5%" y="-50%" width="110%" height="200%"><feGaussianBlur stdDeviation="2.2"/></filter></defs>'
      + '<g mask="url(#' + id + 'm)" class="' + K + '-br"><path d="' + d + '" fill="none" stroke="url(#' + id + 'g)" stroke-width="4" opacity=".8" filter="url(#' + id + 'f)"/>'
      + '<path d="' + d + '" fill="none" stroke="url(#' + id + 'g)" stroke-width=".9"/></g></svg>';
  }
  /* 页眉的蛛丝花环：几段下垂的双股丝，丝上挂露水，每段中间吊着南瓜 / 倒挂蝙蝠 / 弯月，轻轻摆 */
  function svgGarland(W, H, seed) {
    var id = uid(), r = rngOf(seed), n = Math.max(2, Math.round(W / 96)), seg = W / n, i, strands = '', orn = '', dews = '', knots = '';
    for (i = 0; i < n; i++) {
      var x0 = i * seg, x1 = (i + 1) * seg, sag = 9 + r() * 5, cx = (x0 + x1) / 2;
      strands += 'M' + f2(x0) + ' 1Q' + f2(cx) + ' ' + f2(sag * 2) + ' ' + f2(x1) + ' 1';
      strands += 'M' + f2(x0) + ' 1Q' + f2(cx + 5) + ' ' + f2(sag * 2 + 5) + ' ' + f2(x1) + ' 1';
      for (var k = 0; k < 3; k++) {
        var t = 0.12 + r() * 0.76, u = 1 - t, px = u * u * x0 + 2 * u * t * cx + t * t * x1, py = u * u + 2 * u * t * sag * 2 + t * t;
        if (Math.abs(t - 0.5) < 0.08) continue;
        dews += '<circle class="' + K + '-dew" style="animation-delay:' + f2(-r() * 4) + 's" cx="' + f2(px) + '" cy="' + f2(py + 0.6) + '" r="' + f2(0.8 + r() * 0.7) + '" fill="url(#' + id + 'd)"/>';
      }
      knots += '<circle cx="' + f2(x0) + '" cy="1" r=".9" fill="#cfcaf0" opacity=".5"/>';
      var top = sag + 0.5, L = 3 + r() * 9, typ = i % 3, oy = top + L, body;
      if (typ === 0) body = pumpkinG(id, cx, oy + 8.6, 8.6, true);
      else if (typ === 1) body = '<g transform="translate(' + f2(cx - 8.4) + ' ' + f2(oy - 0.6) + ') scale(1.2)">' + batHangG(id) + '</g>';
      else body = moonG(id, cx, oy + 6.4, 6.2) + '<path class="' + K + '-tw" d="M' + f2(cx + 7.5) + ' ' + f2(oy + 1) + 'l.3 1.1 1.1.3-1.1.3-.3 1.1-.3-1.1-1.1-.3 1.1-.3z" fill="#fff"/>';
      orn += '<g class="' + K + '-sw" style="animation-delay:' + f2(-r() * 5) + 's;animation-duration:' + f2(4.4 + r() * 1.6) + 's">'
        + '<line x1="' + f2(cx) + '" y1="' + f2(top) + '" x2="' + f2(cx) + '" y2="' + f2(oy + 0.6) + '" stroke="#cfcaf0" stroke-opacity=".45" stroke-width=".5"/>' + body + '</g>';
    }
    knots += '<circle cx="' + f2(W) + '" cy="1" r=".9" fill="#cfcaf0" opacity=".5"/>';
    return '<svg viewBox="0 0 ' + f2(W) + ' ' + H + '"><defs>' + pumpkinDefs(id) + batDefs(id) + moonDefs(id) + dewDef(id)
      + '<linearGradient id="' + id + 'w" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#cfcaf0" stop-opacity=".25"/><stop offset=".5" stop-color="#ecebff" stop-opacity=".6"/><stop offset="1" stop-color="#b9adff" stop-opacity=".3"/></linearGradient></defs>'
      + '<path d="' + strands + '" fill="none" stroke="url(#' + id + 'w)" stroke-width=".6"/>' + knots + dews + orn + '</svg>';
  }
  /* 页脚的一整条夜景：远山、小教堂（窗里有烛光）、枯树、墓碑、铁艺围栏和尖拱门、亮着的南瓜、地面雾、弯月和远处的蝙蝠 */
  function svgBand(W, H, seed) {
    var id = uid(), r = rngOf(seed), i, base = H - 10, narrow = W < 500;
    var hill = 'M0 ' + H + 'L0 ' + f2(base - 22);
    for (i = 0; i <= 24; i++) hill += 'L' + f2(W * i / 24) + ' ' + f2(base - 22 - 10 * Math.sin(i * 0.7 + 1) * Math.sin(i * 0.23) - 6 * r());
    var ridge = hill.slice(hill.indexOf('L', 2) + 1); hill += 'L' + f2(W) + ' ' + H + 'Z';
    var cx = W * (narrow ? 0.66 : 0.74), cy = base - 20, ch = '';
    ch += 'M' + f2(cx - 16) + ' ' + f2(cy + 6) + 'V' + f2(cy - 12) + 'L' + f2(cx - 6) + ' ' + f2(cy - 20) + 'L' + f2(cx + 4) + ' ' + f2(cy - 12) + 'V' + f2(cy + 6) + 'Z';
    ch += 'M' + f2(cx + 2) + ' ' + f2(cy + 6) + 'V' + f2(cy - 22) + 'L' + f2(cx + 7) + ' ' + f2(cy - 42) + 'L' + f2(cx + 12) + ' ' + f2(cy - 22) + 'V' + f2(cy + 6) + 'Z';
    ch += 'M' + f2(cx + 6.6) + ' ' + f2(cy - 42) + 'v-6h.8v6zM' + f2(cx + 5.2) + ' ' + f2(cy - 46) + 'h3.6v.8h-3.6z';
    var tr = '', tx = W * (narrow ? 0.08 : 0.1), tb = base;
    function br(x, y, a, l, w, d) { var nx = x + Math.cos(a) * l, ny = y + Math.sin(a) * l; tr += '<path d="M' + f2(x) + ' ' + f2(y) + 'L' + f2(nx) + ' ' + f2(ny) + '" stroke-width="' + f2(w) + '"/>'; if (d > 0) { br(nx, ny, a - 0.35 - r() * 0.4, l * 0.7, w * 0.62, d - 1); br(nx, ny, a + 0.3 + r() * 0.4, l * 0.68, w * 0.62, d - 1); } }
    br(tx, tb, -PI / 2 - 0.08, H * 0.24, 3, 5);
    var graves = '';
    [0.2, 0.27, 0.36, 0.58, 0.64, 0.86, 0.93].forEach(function (fx, j) {
      if (narrow && j % 2) return;
      var x = W * fx + (r() - 0.5) * 10, w = 7 + r() * 5, h = 11 + r() * 8, y = base;
      if (j % 3 === 1) graves += '<path d="M' + f2(x - 0.9) + ' ' + f2(y) + 'v' + f2(-h) + 'h1.8v' + f2(h) + 'zM' + f2(x - 4) + ' ' + f2(y - h + 3.5) + 'h8v1.7h-8z"/>';
      else graves += '<path d="M' + f2(x - w / 2) + ' ' + f2(y) + 'V' + f2(y - h + w / 2) + 'A' + f2(w / 2) + ' ' + f2(w / 2) + ' 0 0 1 ' + f2(x + w / 2) + ' ' + f2(y - h + w / 2) + 'V' + f2(y) + 'Z" transform="rotate(' + f2((r() - 0.5) * 8) + ' ' + f2(x) + ' ' + f2(y) + ')"/>';
    });
    var fence = '', fy0 = base - 24, step = 12, gC = W * 0.5, gW = 34, gL = gC - gW / 2, gR = gC + gW / 2;
    for (var fx2 = 6; fx2 < W - 4; fx2 += step) {
      if (Math.abs(fx2 - gC) < gW / 2 + 4) continue;
      fence += 'M' + f2(fx2 - 0.8) + ' ' + f2(base) + 'V' + f2(fy0) + 'h1.6V' + f2(base) + 'z';
      fence += 'M' + f2(fx2) + ' ' + f2(fy0 - 5) + 'l1.7 3.4-1.7 1.6-1.7-1.6z';
    }
    [fy0 + 5, base - 6].forEach(function (yy) { fence += 'M0 ' + f2(yy) + 'H' + f2(gL - 3) + 'v1.3H0zM' + f2(gR + 3) + ' ' + f2(yy) + 'H' + f2(W) + 'v1.3H' + f2(gR + 3) + 'z'; });
    [gL, gR].forEach(function (x) { fence += 'M' + f2(x - 1.6) + ' ' + f2(base) + 'V' + f2(fy0 - 10) + 'h3.2V' + f2(base) + 'zM' + f2(x) + ' ' + f2(fy0 - 17) + 'l2.4 4.6-2.4 2.2-2.4-2.2z'; });
    var gate = 'M' + f2(gL + 1.6) + ' ' + f2(fy0 + 2) + 'Q' + f2(gL + 3) + ' ' + f2(fy0 - 14) + ' ' + f2(gC) + ' ' + f2(fy0 - 20) + 'Q' + f2(gR - 3) + ' ' + f2(fy0 - 14) + ' ' + f2(gR - 1.6) + ' ' + f2(fy0 + 2);
    for (i = 1; i < 6; i++) gate += 'M' + f2(gL + gW * i / 6) + ' ' + f2(base) + 'V' + f2(fy0 - 12 + Math.abs(i - 3) * 3);
    gate += 'M' + f2(gL) + ' ' + f2(base - 8) + 'H' + f2(gR) + 'M' + f2(gL) + ' ' + f2(fy0 + 4) + 'H' + f2(gR);
    var pks = '';
    (narrow ? [0.3, 0.8] : [0.15, 0.31, 0.62, 0.82]).forEach(function (fx, j) { var R = (j % 2 ? 6.5 : 8.5) * (narrow ? 0.9 : 1); pks += pumpkinG(id, W * fx, base - R * 0.62, R, true); });
    var mx = W * (narrow ? 0.86 : 0.9), my = H * 0.24, bats = '';
    for (i = 0; i < (narrow ? 2 : 4); i++) bats += '<path d="' + batD(mx - 34 - i * 28 - r() * 14, my + 4 + r() * 14, 5 + r() * 2.4, r() * 2 - 1, 1) + '" fill="#3a3550"/>';
    var fog = '';
    for (i = 0; i < 9; i++) fog += '<ellipse cx="' + f2(W * (i + r() * 0.6) / 8.5) + '" cy="' + f2(base - 2 + r() * 8) + '" rx="' + f2(W / 9 + r() * 30) + '" ry="' + f2(6 + r() * 5) + '" fill="#b9b6d8" opacity="' + f2(0.07 + r() * 0.07) + '"/>';
    return '<svg viewBox="0 0 ' + f2(W) + ' ' + H + '"><defs>' + pumpkinDefs(id) + moonDefs(id)
      + '<linearGradient id="' + id + 'tm" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".3" stop-color="#fff" stop-opacity=".9"/><stop offset="1" stop-color="#fff"/></linearGradient>'
      + '<linearGradient id="' + id + 'sm" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".06" stop-color="#fff"/><stop offset=".94" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>'
      + '<mask id="' + id + 'm"><rect width="' + f2(W) + '" height="' + H + '" fill="url(#' + id + 'tm)"/></mask><mask id="' + id + 'm2"><rect width="' + f2(W) + '" height="' + H + '" fill="url(#' + id + 'sm)"/></mask>'
      + '<linearGradient id="' + id + 'h" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1c1929"/><stop offset="1" stop-color="#0c0b12"/></linearGradient>'
      + '<linearGradient id="' + id + 'f" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6a6290"/><stop offset=".2" stop-color="#2c2740"/><stop offset="1" stop-color="#121019"/></linearGradient>'
      + '<radialGradient id="' + id + 'mh" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#d8d4f0" stop-opacity=".16"/><stop offset="1" stop-color="#d8d4f0" stop-opacity="0"/></radialGradient>'
      + '<filter id="' + id + 'b" x="-10%" y="-100%" width="120%" height="300%"><feGaussianBlur stdDeviation="5 3"/></filter></defs>'
      + '<g mask="url(#' + id + 'm2)"><g mask="url(#' + id + 'm)">'
      + '<circle cx="' + f2(mx) + '" cy="' + f2(my) + '" r="' + f2(H * 0.3) + '" fill="url(#' + id + 'mh)"/>' + moonG(id, mx, my, Math.max(5, H * 0.075)) + bats
      + '<path d="' + hill + '" fill="url(#' + id + 'h)"/><path d="M' + ridge + '" fill="none" stroke="#a49be0" stroke-opacity=".38" stroke-width=".8"/>'
      + '<path d="' + ch + '" fill="#15131d"/><circle class="' + K + '-fl" cx="' + f2(cx + 7) + '" cy="' + f2(cy - 15) + '" r="6" fill="url(#' + id + 'ph)"/><path d="M' + f2(cx + 6.1) + ' ' + f2(cy - 13) + 'v-3a.9 .9 0 0 1 1.8 0v3z" fill="#ffb35a"/>'
      + '<g stroke="#15131d" stroke-linecap="round" fill="none">' + tr + '</g>'
      + '<g fill="#1a1723" stroke="#a49be0" stroke-opacity=".45" stroke-width=".6">' + graves + '</g>'
      + '<path d="' + fence + '" fill="url(#' + id + 'f)"/><path d="' + gate + '" fill="none" stroke="#2a2535" stroke-width="1.3"/>'
      + '<rect x="0" y="' + f2(base) + '" width="' + f2(W) + '" height="10" fill="#0b0a10"/>'
      + '<g filter="url(#' + id + 'b)"><g class="' + K + '-drift">' + fog + '</g></g>'
      + pks
      + '</g></g></svg>';
  }
  /* 手机底栏顶边：两只收翅站着的小蝙蝠，中间牵一根挂露水的丝，正中坐一只亮着的小南瓜 */
  function svgTabs(W) {
    var id = uid(), a = W * 0.2, b = W * 0.8, s = '';
    s += '<path d="M' + f2(a + 3) + ' 8Q' + f2((a + b) / 2) + ' 21 ' + f2(b - 3) + ' 8" fill="none" stroke="#cfcaf0" stroke-opacity=".42" stroke-width=".55"/>';
    for (var i = 1; i < 8; i++) {
      var t = i / 8, u = 1 - t, x = u * u * (a + 3) + 2 * u * t * (a + b) / 2 + t * t * (b - 3), y = u * u * 8 + 2 * u * t * 21 + t * t * 8;
      if (Math.abs(t - 0.5) < 0.1) continue;
      s += '<circle class="' + K + '-dew" style="animation-delay:' + f2(-i * 0.8) + 's" cx="' + f2(x) + '" cy="' + f2(y + 0.5) + '" r=".95" fill="url(#' + id + 'd)"/>';
    }
    [a, b].forEach(function (x) { s += '<g transform="translate(' + f2(x - 7.7) + ' 0) scale(1.1)"><g transform="translate(0 20) scale(1 -1)">' + batHangG(id) + '</g></g>'; });
    s += pumpkinG(id, W / 2, 15.4, 6.2, true);
    return '<svg viewBox="0 0 ' + f2(W) + ' 22"><defs>' + batDefs(id) + pumpkinDefs(id) + dewDef(id) + '</defs>' + s + '</svg>';
  }

  /* ───────── 挂饰 ─────────
     粘在宿主上的（会跟着粘性页眉、固定底栏走）：Logo 蝙蝠、页眉蛛网和花环、铃铛南瓜、女巫帽、页签弯月、按钮暖光、底栏花环、搜索钮蝙蝠、页脚雾。
     跟着卡片走的（月光边、角落蛛网、吊着的蜘蛛、选中行情卡、页脚夜景）放在 body 里自己的一层，按元素位置算文档坐标，
     尺寸和位置变了（ResizeObserver / resize / 行情卡切换 / 横向滑动）就重排；不改任何宿主的尺寸和布局。 */
  /* 产品里的主按钮（各页叫法不同）/ the product's primary buttons */
  var PRIM = '.dsh-primary,.dsh-lq-go,.dsh-go,.dsh-pc-go,.btn-primary';
  function cl(l) { return l.map(function (c) { return '.' + K + '-' + c; }).join(','); }
  function decor(api) {
    ensureStyle();
    var out = [], placed = [], d0 = 0, ro = null, timers = [], offs = [];
    var layer = doc.createElement('div'); layer.className = K + '-layer'; layer.setAttribute('aria-hidden', 'true'); doc.body.appendChild(layer);
    function q(s) { return doc.querySelector(s); }
    function small() { return g.innerWidth < 760; }
    function dr(e) { if (!e) return null; var b = e.getBoundingClientRect(); if (!b.width && !b.height) return null; return { x: b.left + g.scrollX, y: b.top + g.scrollY, w: b.width, h: b.height, r: b.left + g.scrollX + b.width, b: b.top + g.scrollY + b.height }; }
    function rad(e) { return parseFloat(getComputedStyle(e).borderTopLeftRadius) || 0; }
    function nd() { d0 += 0.07; return d0.toFixed(2) + 's'; }
    /* api.add 会把 static 的宿主改成 relative（写在行内样式上），收的时候还原 / api.add may set an inline position on the host: restore it on cleanup */
    var hosts = [];
    function addOn(host, html, cls) { if (host && host.style && hosts.every(function (h) { return h[0] !== host; })) hosts.push([host, host.style.position]); return api.add(host, html, cls); }
    function onHost(host, html, cls) { var el = addOn(host, html, cls + ' ' + K + '-p'); if (el) { el.style.setProperty('--d', nd()); out.push(el); } return el; }
    /* place() 返回文档坐标；host 给了就挂在 host 里（坐标换成相对 host） */
    function placedPiece(cls, place, host) {
      var el;
      if (host) { el = addOn(host, '', cls + ' ' + K + '-p'); if (!el) return; out.push(el); }
      else { el = doc.createElement('span'); el.className = 'fx-piece ' + K + '-p ' + cls; layer.appendChild(el); }
      el.style.setProperty('--d', nd());
      placed.push({ el: el, place: place, host: host, key: '' });
    }
    var layoutTok = 0;
    function layout() {
      layoutTok++;
      /* 行情图表的专业版终端顶到了页眉底下：除了导航胶囊里的小月牙，页眉上的挂饰（花环、蛛网、Logo 蝙蝠、南瓜、女巫帽）都会压到终端，先藏起来 */
      root.classList.toggle(K + '-pro', !!q('main .term-shell.pt'));
      var maxR = doc.documentElement.clientWidth, lb = layer.getBoundingClientRect(), lr = { x: lb.left + g.scrollX, y: lb.top + g.scrollY };
      placed.forEach(function (p) {
        var v = null; try { v = p.place(); } catch (e) { v = null; }
        if (!v || v.w <= 0 || v.x + v.w > maxR + g.scrollX + 0.5 || v.x < -0.5) { p.el.style.display = 'none'; return; }
        var o = lr;
        if (p.host) { var hb = p.host.getBoundingClientRect(); o = { x: hb.left + g.scrollX + p.host.clientLeft, y: hb.top + g.scrollY + p.host.clientTop }; }
        p.el.style.display = ''; p.el.style.left = (v.x - o.x) + 'px'; p.el.style.top = (v.y - o.y) + 'px'; p.el.style.width = v.w + 'px'; p.el.style.height = v.h + 'px';
        var key = v.key || (Math.round(v.w) + 'x' + Math.round(v.h)); if (key !== p.key) { p.key = key; p.el.innerHTML = v.svg(); }
      });
    }

    /* 1 Logo 下倒挂的蝙蝠（开场里那只最后就落在这） */
    if (api.logo) {
      var host = api.brand || api.logo.parentElement || api.logo;
      var el = addOn(host, svgBat(), K + '-bat ' + K + '-p');
      if (el) {
        var mk = api.logo, mw = mk.offsetWidth, mh = mk.offsetHeight, k = Math.min(1, mw / 36), ox = 0, oy = 0;
        if (mk.offsetParent === host) { ox = mk.offsetLeft; oy = mk.offsetTop; }
        else { var hb = host.getBoundingClientRect(), lb = mk.getBoundingClientRect(); ox = lb.left - hb.left - host.clientLeft; oy = lb.top - hb.top - host.clientTop; }
        el.style.width = (16 * k) + 'px'; el.style.height = (23 * k) + 'px';
        el.style.left = (ox + mw * 0.64 - 8 * k) + 'px';
        el.style.top = (oy + mh - 1.7 * k) + 'px';
        out.push(el);
      }
    }
    var header = api.header, nav = q('.v2-navcap');
    /* 2 页眉左上角的露水蛛网（桌面） */
    if (header) placedPiece(K + '-cw ' + K + '-hd', function () { var h = dr(header); if (small() || !h) return null; return { x: h.x, y: h.y, w: 56, h: 56, key: 'cw', svg: function () { return webSvg(56, 7, { radials: 12, turns: 8, dews: 7 }); } }; }, header);
    /* 3 页眉花环：Logo 和导航胶囊之间（右边地方够也挂一段） */
    function headerRightLimit(nr) {
      var best = 1e9;
      Array.prototype.forEach.call(header.querySelectorAll('*'), function (e) { if (e.closest('.fx-piece')) return; var b = e.getBoundingClientRect(); if (b.width && b.left + g.scrollX > nr.r + 4 && b.bottom > 0 && b.top < 70) best = Math.min(best, b.left + g.scrollX); });
      return best;
    }
    if (header && nav) {
      placedPiece(K + '-gar ' + K + '-hd', function () {
        var br = dr(api.brand || api.logo), nr = dr(nav), h = dr(header); if (small() || !br || !nr || !h) return null;
        var x = Math.round(br.r + 24), w = Math.round(nr.x - 22 - x); if (w < 90) return null;
        return { x: x, y: h.y, w: w, h: 64, svg: function () { return svgGarland(w, 64, 3); } };
      }, header);
      placedPiece(K + '-gar ' + K + '-hd', function () {
        var nr = dr(nav), h = dr(header); if (small() || !nr || !h) return null;
        var x = Math.round(nr.r + 20), w = Math.round(headerRightLimit(nr) - 18 - x); if (w < 90) return null;
        return { x: x, y: h.y, w: w, h: 64, svg: function () { return svgGarland(w, 64, 11); } };
      }, header);
    }
    /* 4 铃铛旁亮着的南瓜、5 头像上的女巫帽 */
    if (api.bell) onHost(api.bell, svgPumpkin(), K + '-pk');
    if (api.avatar) onHost(api.avatar, svgHat(), K + '-hat');
    /* 6–10 只在仪表盘上 */
    var isDash = /^\/dashboard\/?$/.test(api.page || '') || !!q('main section.dsh-hero');
    if (isDash) {
    /* 6 选中的行情卡：顶边一道烛光，桌面上卡顶再站一只收翅的小蝙蝠；卡在横滑条里露不全时先藏起来 */
    var rail = q('main .dsh-rail');
    function selChip() { return q('main .dsh-rail .dsh-chip[aria-pressed="true"]'); }
    function chipVisible(c) { var cr = dr(c), rr = dr(c.parentElement); return cr && rr && cr.x >= rr.x - 0.5 && cr.r <= rr.r + 0.5 ? cr : null; }
    placedPiece(K + '-crim', function () { var c = selChip(), cr = c && chipVisible(c), r0 = c && rad(c); if (!cr) return null; return { x: cr.x, y: cr.y, w: cr.w, h: r0 + 10, key: Math.round(cr.w) + ':' + r0, svg: function () { return svgRim(cr.w, r0, true); } }; });
    placedPiece(K + '-perch', function () { var c = selChip(), cr = c && chipVisible(c); if (small() || !cr) return null; return { x: cr.r - 28, y: cr.y - 20, w: 15, h: 21, key: 'pb', svg: svgPerch }; });
    /* 7 各面板顶边一道极淡的月光 / 烛光 */
    [['main .dsh-hero', 0], ['main .dsh-wr', 1], ['main .dsh-cal', 0], ['main .dsh-pos', 1], ['main .dsh-perf', 0]].forEach(function (s) {
      placedPiece(K + '-rim', function () { var e = q(s[0]), rr = dr(e), r0 = e && rad(e); if (!rr || r0 < 8) return null; return { x: rr.x, y: rr.y, w: rr.w, h: r0 + 10, key: Math.round(rr.w) + ':' + r0, svg: function () { return svgRim(rr.w, r0, !!s[1]); } }; });
    });
    /* 8 持仓卡下面两个角拉着蛛网 */
    [['bl', 17], ['br', 23]].forEach(function (c) {
      placedPiece(K + '-pw', function () {
        var rr = dr(q('main .dsh-pos')); if (!rr) return null;
        var sz = small() ? 46 : 60;
        return { x: c[0] === 'br' ? rr.r - sz : rr.x, y: rr.b - sz, w: sz, h: sz, key: c[0] + sz, svg: function () { return webSvg(sz, c[1], { radials: 11, turns: 8, dews: 6 }, c[0]); } };
      });
    });
    /* 9 从上一张卡底边吊下来的小蜘蛛，落在下一张卡顶部的空白里 */
    placedPiece(K + '-spd2', function () {
      var a = dr(small() ? q('main .dsh-hero-sig') : q('main .dsh-hero')), b = dr(small() ? q('main .dsh-cal') : q('main .dsh-wr'));
      if (!a || !b || b.y < a.b - 2 || b.y - a.b > 40) return null;
      return { x: Math.round(b.x + b.w * (small() ? 0.58 : 0.46) - 15), y: Math.round(a.b - 4), w: 30, h: 58, key: 'sp', svg: function () { return svgSpider(26); } };
    });
    /* 10 信号卡主按钮：隔一阵掠过一道很淡的烛光（颜色、字、点击区都不变） */
    var btn = q('main .dsh-hero-sig ' + PRIM.split(',').join(', main .dsh-hero-sig '));
    if (btn) onHost(btn, '<i></i>', K + '-btn');
    } else {
      /* ── 其他页面：轻一点，标题旁的弯月、主页签上的小月牙、前几块面板顶边的光、第一块面板角上的蛛网、主按钮的暖光 ── */
      var main = api.main || q('main'), chartPage = /^\/(charts|orders)(\/|$)/.test(api.page || '');
      /* 行情图表的专业版终端：页面上一件都不挂（它是页内切换的，每次重排都看一眼）/ the pro terminal gets nothing */
      function proOn() { return !!q('main .term-shell.pt'); }
      var pTok = -1, pList = [];
      function visible(e) { var b = e.getBoundingClientRect(); if (b.width < 1 || b.height < 1) return false; var cs = getComputedStyle(e); return cs.visibility !== 'hidden' && cs.display !== 'none' && !e.closest('[hidden],.sr-only,[aria-hidden="true"]'); }
      /* 页面上的主面板：圆角、有底色、够大、不在别的面板里；顶边那一溜里有画布（图表）的不要 */
      function panels() {
        if (pTok === layoutTok) return pList;
        pTok = layoutTok; pList = [];
        if (!main || proOn()) return pList;
        var cand = Array.prototype.filter.call(main.querySelectorAll('*'), function (e) {
          if (e.tagName === 'I' || /(^|\s)lq-[bs](\s|$)/.test(e.className) || e.closest('.fx-piece,[class*="v2-dock"]') || !visible(e)) return false;
          var b = e.getBoundingClientRect(); if (b.width < 240 || b.height < 100) return false;
          var cs = getComputedStyle(e); if ((parseFloat(cs.borderTopLeftRadius) || 0) < 18) return false;
          if (cs.backgroundColor === 'rgba(0, 0, 0, 0)' && cs.backgroundImage === 'none') return false;
          var r0 = parseFloat(cs.borderTopLeftRadius), cv = e.querySelectorAll('canvas');
          for (var i = 0; i < cv.length; i++) { var cb = cv[i].getBoundingClientRect(); if (cb.width > 40 && cb.top < b.top + r0 + 12) return false; }
          return true;
        });
        cand = cand.filter(function (e) { return !cand.some(function (o) { return o !== e && o.contains(e); }); });
        cand.sort(function (a, b) { var A = a.getBoundingClientRect(), B = b.getBoundingClientRect(); return Math.abs(A.top - B.top) > 8 ? A.top - B.top : A.left - B.left; });
        pList = cand.slice(0, chartPage ? 2 : 3);
        return pList;
      }
      /* 页面上所有带字的元素的文字框（文档坐标），每次重排算一次；挂饰落点碰到字就不挂 */
      var tTok = -1, tList = [];
      function textBoxes() {
        if (tTok === layoutTok) return tList;
        tTok = layoutTok; tList = [];
        if (!main) return tList;
        Array.prototype.forEach.call(main.querySelectorAll('*'), function (e) {
          if (e.closest('.fx-piece')) return;
          for (var n = e.firstChild; n; n = n.nextSibling) if (n.nodeType === 3 && n.textContent.trim()) {
            var rg = doc.createRange(); rg.selectNodeContents(n);
            Array.prototype.forEach.call(rg.getClientRects(), function (b) { if (b.width) tList.push({ l: b.left + g.scrollX, t: b.top + g.scrollY, r: b.right + g.scrollX, b: b.bottom + g.scrollY }); });
          }
        });
        return tList;
      }
      function hitsBox(x, y, w, h) { return textBoxes().some(function (b) { return b.l < x + w && b.r > x && b.t < y + h && b.b > y; }); }
      /* 左上角三角形（蛛网）：字框的左上角落在斜边内侧才算碰到 */
      function hitsTri(x, y, s) { return textBoxes().some(function (b) { return b.r > x && b.b > y && b.l < x + s && b.t < y + s && (Math.max(b.l, x) - x) + (Math.max(b.t, y) - y) < s; }); }
      /* 1 页面大标题后面：一弯小月亮，两只小蝙蝠从月前飞过 */
      placedPiece(K + '-ttl', function () {
        if (proOn()) return null;
        var h = Array.prototype.filter.call(doc.querySelectorAll('main h1'), function (e) { return visible(e) && e.getBoundingClientRect().width > 12; })[0];
        /* 没有可见的 h1 时，用页面上部一个大字号的 h2（如竞技场的等级名） */
        if (!h) h = Array.prototype.filter.call(doc.querySelectorAll('main h2'), function (e) { return visible(e) && parseFloat(getComputedStyle(e).fontSize) >= 28 && e.getBoundingClientRect().top + g.scrollY < 600; })[0];
        if (!h) return null;
        var rg = doc.createRange(); rg.selectNodeContents(h); var rs = rg.getClientRects(); if (!rs.length) return null;
        var last = rs[rs.length - 1], hb = h.getBoundingClientRect(), sz = small() ? 0.8 : 1;
        var w = 46 * sz, hh = 30 * sz, x = last.right + g.scrollX + 10, y = (last.top + last.bottom) / 2 + g.scrollY - hh / 2 - 3;
        if (x + w > hb.right + g.scrollX + 1) { if (last.right + 10 + w > doc.documentElement.clientWidth - 8) return null; }
        /* 标题后面紧跟着角标（如「2 条未读」）时，挪到角标后面再试一次 */
        if (hitsBox(x, y, w, hh)) {
          var mr = 0; textBoxes().forEach(function (b) { if (b.l < x + w && b.r > x && b.t < y + hh && b.b > y) mr = Math.max(mr, b.r); });
          x = mr + 10; if (x + w > doc.documentElement.clientWidth + g.scrollX - 8 || hitsBox(x, y, w, hh)) return null;
        }
        return { x: x, y: y, w: w, h: hh, key: 'ttl' + sz, svg: svgTitleMoon };
      });
      /* 2 页面主页签（分段控件）当前那一项：右上角骑在边上一个小月牙（不压字和角标） */
      placedPiece(K + '-sgm', function () {
        if (proOn()) return null;
        var segs = Array.prototype.filter.call(doc.querySelectorAll('main .dsh-sgm'), function (s) { return visible(s) && s.getBoundingClientRect().height >= 34; });
        var s = segs.filter(function (x) { return x.classList.contains('dsh-lg'); })[0] || segs[0]; if (!s) return null;
        var a = s.querySelector('[aria-pressed="true"],[aria-selected="true"],.dsh-is-on,.dsh-on,.is-on,.on'); if (!a || !visible(a)) return null;
        /* 月牙落在右肩的弧上：取右端圆弧 42° 那一点，沿法线往外挪一个月亮半径，月亮下沿刚好靠在边上 */
        var b = dr(a), r0 = Math.min(rad(a), b.h / 2, b.w / 2), ang = 0.73, s = 13 / 12, mR = 4 * s + 0.4;
        var px = b.r - r0 + r0 * Math.sin(ang), py = b.y + r0 - r0 * Math.cos(ang), mx = px + Math.sin(ang) * mR - 6 * s, my = py - Math.cos(ang) * mR - 6.4 * s;
        if (hitsBox(mx, my, 13, 13)) return null;
        return { x: mx, y: my, w: 13, h: 13, key: 'sg', svg: svgMoon };
      });
      /* 3 前几块面板顶边：冷暖交替的一道细光 */
      [0, 1, 2].forEach(function (i) {
        placedPiece(K + '-rim', function () { var e = panels()[i], rr = dr(e), r0 = e && rad(e); if (!rr) return null; return { x: rr.x, y: rr.y, w: rr.w, h: r0 + 10, key: Math.round(rr.w) + ':' + r0 + ':' + i, svg: function () { return svgRim(rr.w, r0, i % 2 === 1); } }; });
      });
      /* 4 第一块面板左上角斜挂一张小蛛网（跨在圆角外，不进内容区）；图表页不挂 */
      if (!chartPage) placedPiece(K + '-cw2', function () { var rr = dr(panels()[0]); if (!rr) return null; var sz = small() ? 38 : 46; if (hitsTri(rr.x - 9, rr.y - 9, sz)) return null; return { x: rr.x - 9, y: rr.y - 9, w: sz, h: sz, key: 'w' + sz, svg: function () { return webSvg(sz, 29, { radials: 10, turns: 7, dews: 5 }); } }; });
      /* 5 页面里第一个主按钮：隔一阵掠过一道很淡的暖光 */
      var pb = main && Array.prototype.filter.call(main.querySelectorAll(PRIM), visible)[0];
      if (pb && !chartPage) onHost(pb, '<i></i>', K + '-btn');
    }
    /* 11 页脚：上沿一层雾，底下一整条哥特夜景 */
    if (api.footer) onHost(api.footer, svgFog(), K + '-fog');
    placedPiece(K + '-band', function () {
      var sf = dr(api.footer), si = dr(api.footer && api.footer.firstElementChild); if (!sf || !si) return null;
      var h = Math.min(small() ? 96 : 118, Math.round(sf.b - si.b - 8)); if (h < 50) return null;
      return { x: si.x, y: sf.b - h, w: si.w, h: h, svg: function () { return svgBand(si.w, h, 5); } };
    });
    /* 12 手机：底栏顶边的丝和蝙蝠、搜索圆钮上站的蝙蝠；13 当前页签的弯月 */
    var tabbar = q('nav.lg-tabbar') || (api.tabs[0] && api.tabs[0].closest('nav')), fab = q('.v2-sfab');
    if (tabbar) placedPiece(K + '-tabs', function () { var t = dr(tabbar); if (!t || !small() || t.w < 160) return null; return { x: t.x, y: t.y - 19, w: t.w, h: 22, svg: function () { return svgTabs(t.w); } }; }, tabbar);
    if (fab) placedPiece(K + '-fab', function () { var t = dr(fab); if (!t || !small()) return null; return { x: t.x + t.w / 2 - 6.5, y: t.y - 16, w: 13, h: 18, key: 'fb', svg: svgPerch }; }, fab);
    /* 桌面导航和手机底栏各有一组页签，两组当前页都挂（看不见的那组不占地方） */
    api.tabs.concat(Array.prototype.slice.call(doc.querySelectorAll('.v2-nav a'))).filter(function (a) { return a.classList.contains('on') || a.getAttribute('aria-current') === 'page'; }).forEach(function (t) { onHost(t, svgMoon(), K + '-moon'); });

    layout();
    function on(t, ev, fn, o) { t.addEventListener(ev, fn, o); offs.push(function () { t.removeEventListener(ev, fn, o); }); }
    var raf = 0; function relayout() { if (!raf) raf = g.requestAnimationFrame(function () { raf = 0; layout(); }); }
    on(g, 'resize', relayout);
    function onScroll() { root.classList.toggle(K + '-sc', g.scrollY > 24); }
    onScroll(); on(g, 'scroll', onScroll, { passive: true });
    if (rail) on(rail, 'scroll', relayout, { passive: true });
    on(doc, 'click', function () { setTimeout(relayout, 30); }, true);
    if (g.ResizeObserver) { ro = new ResizeObserver(relayout); ro.observe(doc.body); var m = q('main'); if (m) ro.observe(m); if (header) ro.observe(header); if (tabbar) ro.observe(tabbar); if (fab) ro.observe(fab); }
    /* 页内切页签、数据刷新会换内容：节流后重排 */
    var mo = null, moT = 0, mm = api.main || q('main');
    if (g.MutationObserver && mm) { mo = new MutationObserver(function () { if (!moT) moT = setTimeout(function () { moT = 0; relayout(); }, 180); }); mo.observe(mm, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-pressed', 'aria-selected', 'hidden'] }); }
    /* 手机底栏滚动时会收起成圆钮（有过渡），过渡结束再排一次 */
    if (tabbar) on(tabbar, 'transitionend', relayout);
    /* 字体、数据晚到会挪动布局，再排两次 */
    timers.push(setTimeout(layout, 400), setTimeout(layout, 1500));
    return function () {
      offs.forEach(function (f) { f(); }); if (ro) ro.disconnect(); if (mo) mo.disconnect(); clearTimeout(moT); timers.forEach(clearTimeout); if (raf) g.cancelAnimationFrame(raf);
      if (layer.parentNode) layer.parentNode.removeChild(layer); root.classList.remove(K + '-sc'); root.classList.remove(K + '-pro');
      out.forEach(function (n) { if (n && n.parentNode) n.parentNode.removeChild(n); });
      hosts.forEach(function (h) { if (h[0].style.position !== h[1] && !h[0].querySelector('.fx-piece')) h[0].style.position = h[1]; });
      var st = doc.getElementById(K + '-css'); if (st && st.parentNode) st.parentNode.removeChild(st);
    };
  }

  SLFX.register('halloween', { name: '万圣节', warm: true, intro: intro, ambient: ambient, decor: decor });
})(window);


w.SLFX = prev
export default DEF
