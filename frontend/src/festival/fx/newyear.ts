// @ts-nocheck
// 节日特效：newyear。从样稿 02 仪表盘样稿/assets/fx/fx-newyear.js 移植，样稿用 SLFX.register 注册，这里接住它、作为默认导出。
// Festival effect: newyear, ported from the design sample; the sample registers through SLFX.register, caught here.
import type { FxDef } from './core'
import { pacer } from './pace'

const w = window as any
const prev = w.SLFX
let DEF: FxDef = {}
w.SLFX = { register: (_k: string, d: FxDef) => { DEF = d } };

/* 跨年（newyear）—— 午夜的城市。
   开场：镜头缓缓升过夜色里的天际线（窗灯、薄雾、河面倒影），玻璃 / 镀铬质感的 3 · 2 · 1 依次浮现、扫过一道光；
         归零时整片夜空炸开：菊花、牡丹、金柳、噼啪、环形（品牌紫），带拖尾、烟、泛光，城市和河面被照亮；
         随后一枚金色弹壳炸开，火花聚成「2027」，下面浮出「新年快乐」；最后一粒火花从 7 的尖上飞向 Logo，城市隐去。
   常驻：屏幕底边极淡的城市剪影与窗灯，偶尔在低处远远开一朵无声的小烟花，几粒金尘缓慢漂浮。
   挂饰：整页装扮（见下方「挂饰」一节）：Logo 金星、派对帽、金丝带、页头灯串、垂挂金星、彩带、卡片边光与碎纸、下单按钮掠光、页脚烟花天际线；手机另有底栏灯串、搜索钮星光。 */
(function (g) {
  'use strict';
  if (!g.SLFX) return;
  var doc = g.document, root = doc.documentElement;
  var P = 'fxnewyear-';
  var NOW = new Date();
  var YEAR = String(NOW.getFullYear() + (NOW.getMonth() === 11 ? 1 : 0));

  function sat(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
  function ease3(x) { x = sat(x); return 1 - Math.pow(1 - x, 3); }
  function easeIO(x) { x = sat(x); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; }
  function sstep(a, b, x) { x = sat((x - a) / (b - a)); return x * x * (3 - 2 * x); }
  function rng(seed) {
    return function () {
      seed = (seed + 0x6D2B79F5) | 0; var t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  var NUMFONT = 'Archivo, "SF Pro Display", "Helvetica Neue", Arial, sans-serif';
  var CNSERIF = '"Songti SC", "STSong", "Noto Serif SC", "Noto Serif CJK SC", "Source Han Serif SC", "Source Han Serif", "SimSun", serif';
  var CNSANS = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

  /* ══════════════════════════ WebGL 小工具 ══════════════════════════ */
  function compile(gl, type, src) {
    var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s;
  }
  /* 分两步：先把全部着色器一起交给驱动去编译，再逐个查结果。编一个查一个的话，每次查询都要停下来等，驱动没法同时编。
     Two steps: hand every shader to the driver first, then check them. Checking each one straight after compiling makes
     every query wait and keeps the driver from compiling them side by side. */
  function startProgram(gl, vs, fs) {
    var p = gl.createProgram(), a = compile(gl, gl.VERTEX_SHADER, vs), b = compile(gl, gl.FRAGMENT_SHADER, fs);
    gl.attachShader(p, a); gl.attachShader(p, b); gl.linkProgram(p); return { p: p, a: a, b: b };
  }
  function finishProgram(gl, w) {
    var p = w.p, a = w.a, b = w.b;
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('fx-newyear link: ' + (gl.getProgramInfoLog(p) || gl.getShaderInfoLog(a) || gl.getShaderInfoLog(b)));
    gl.deleteShader(a); gl.deleteShader(b);
    var u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (var i = 0; i < n; i++) { var info = gl.getActiveUniform(p, i); u[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, info.name); }
    return { p: p, u: u };
  }

  var VS_FULL = '#version 300 es\n' +
    'const vec2 V[3]=vec2[3](vec2(-1.,-1.),vec2(3.,-1.),vec2(-1.,3.));\n' +
    'out vec2 vUv;\n' +
    'void main(){vec2 p=V[gl_VertexID];vUv=p*.5+.5;gl_Position=vec4(p,0.,1.);}';

  /* 场景：夜空、四层楼群（视差）、窗灯、航空障碍灯、薄雾被烟花照亮、河面倒影、玻璃镀铬数字 */
  var FS_SCENE = '#version 300 es\nprecision highp float;\n' +
    'uniform vec2 uRes;uniform float uS;uniform vec3 uCam;uniform float uT;uniform float uShore;uniform float uTall;\n' +
    'uniform float uSceneA;uniform sampler2D uPart;uniform sampler2D uIllum;uniform sampler2D uNum;\n' +
    'uniform vec4 uNumP;uniform vec4 uNumA;\n' +
    'out vec4 o;\n' +
    'float h2(vec2 p){vec3 p3=fract(vec3(p.xyx)*.1031);p3+=dot(p3,p3.yzx+33.33);return fract((p3.x+p3.y)*p3.z);}\n' +
    'vec2 toUv(vec2 p){return (p*uS+.5*uRes)/uRes;}\n' +
    'float px(){return 1./uS;}\n' +
    /* 环境光图只有 1/16 分辨率，用 B 样条双三次采样，避免双线性放大后的方块感 */
    'vec3 ill(vec2 uv){vec2 ts=vec2(textureSize(uIllum,0));vec2 p=uv*ts-.5;vec2 f=fract(p);vec2 i=floor(p);\n' +
    '  vec2 f2=f*f,f3=f2*f;vec2 w0=(1.-3.*f+3.*f2-f3)/6.,w1=(4.-6.*f2+3.*f3)/6.,w2=(1.+3.*f+3.*f2-3.*f3)/6.,w3=f3/6.;\n' +
    '  vec2 g0=w0+w1,g1=w2+w3;vec2 h0=(i-1.+w1/g0+.5)/ts,h1=(i+1.+w3/g1+.5)/ts;\n' +
    '  return g0.y*(g0.x*texture(uIllum,h0).rgb+g1.x*texture(uIllum,vec2(h1.x,h0.y)).rgb)+g1.y*(g0.x*texture(uIllum,vec2(h0.x,h1.y)).rgb+g1.x*texture(uIllum,h1).rgb);}\n' +
    'vec3 sky(vec2 p){\n' +
    '  float y=p.y-uShore;\n' +
    '  vec3 c=mix(vec3(.014,.015,.026),vec3(.0014,.0016,.0036),smoothstep(.1,.85,y));\n' +
    '  c+=vec3(.12,.062,.03)*exp(-max(y-.14,0.)*10.)*.45;\n' +
    '  c+=vec3(.028,.02,.055)*exp(-abs(y-.32)*5.)*.16;\n' +
    '  vec2 gg=p*150.;vec2 id=floor(gg);vec2 f=fract(gg)-.5;float r=h2(id);\n' +
    '  if(r>.992){vec2 off=vec2(h2(id+3.1),h2(id+7.7))-.5;float d=length(f-off*.5);float s=(r-.992)/.008;\n' +
    '    c+=vec3(.75,.82,1.)*smoothstep(.12,0.,d)*(.06+s*s*.8)*(.6+.4*sin(uT*2.3+r*300.))*smoothstep(.2,.55,y);}\n' +
    '  return c;\n' +
    '}\n' +
    /* 一层城市：楼 + 楼脚下的「灯海」地面。返回预乘颜色 + 覆盖率 */
    'vec4 layer(vec2 p,int L,vec3 il,vec3 ilU){\n' +
    '  float d=L==0?9.:L==1?5.:L==2?2.8:1.5;\n' +
    '  float cw=L==0?.012:L==1?.02:L==2?.033:.058;\n' +
    '  float hm=(L==0?.035:L==1?.07:L==2?.14:.3)*uTall;\n' +
    '  float lift=L==0?.13:L==1?.08:L==2?.028:0.;\n' +
    '  float fog=L==0?.6:L==1?.44:L==2?.24:.04;\n' +
    '  float fl=float(L);\n' +
    '  vec2 q=p/uCam.z+uCam.xy/d;\n' +
    '  float base=uShore+lift;float yb=q.y-base;\n' +
    '  float pu=px()/uCam.z;\n' +
    '  if(yb>hm*1.3+.05)return vec4(0.);\n' +
    '  vec3 haze=sky(vec2(p.x,uShore+.16))*1.15+il*.3;\n' +
    '  if(yb<0.){\n' +
    '    if(L==3)return vec4(0.);\n' +
    '    float csx=cw*.3,csy=cw*.16;\n' +
    '    vec2 gc=vec2(q.x/csx,yb/csy);vec2 gi=floor(gc);vec2 gf=fract(gc);float gw=fwidth(gc.x);\n' +
    '    float street=step(L==2?.9:.78,h2(vec2(gi.y,fl*3.)));\n' +
    '    float on=step(street>.5?(L==2?.7:.45):(L==2?.95:.9),h2(gi+fl*19.));\n' +
    '    float dm=smoothstep(.5,.5-max(gw,.05)*1.5,length(gf-.5)*1.6);dm=mix(dm,.12,smoothstep(.2,.6,gw));\n' +
    '    float wv=h2(gi*.7+3.);\n' +
    '    vec3 lc=wv>.9?vec3(.6,.72,1.):vec3(1.,.55,.22);\n' +
    '    vec3 gcol=vec3(.004,.004,.007)+vec3(.05,.025,.01)*exp(yb*14.)*.0;\n' +
    '    gcol=mix(gcol,haze,fog*.9)+lc*on*dm*(.25+.6*h2(gi+5.))*(1.-fog*.5)*(L==0?.8:1.);\n' +
    '    float gEdge=smoothstep(-pu,pu,-yb);\n' +
    '    return vec4(gcol*gEdge,gEdge);\n' +
    '  }\n' +
    '  float cx=q.x/cw+fl*17.3;float id=floor(cx);float f=fract(cx);\n' +
    '  float r1=h2(vec2(id,fl*7.1)),r2=h2(vec2(id+.5,fl*3.3+1.)),r3=h2(vec2(id*1.7,fl+9.));\n' +
    '  float side=smoothstep(.04,.62,abs(p.x));\n' +
    '  float frame=L==3?mix(.3,1.,side):L==2?mix(.55,1.,side):1.;\n' +
    '  float h=(.14+.86*pow(r1,1.7))*hm*frame;\n' +
    '  if(L==3&&(r3<.36||(frame<.45&&r2<.55)))return vec4(0.);\n' +
    '  float bw=.62+.34*r2;float x0=(1.-bw)*(.25+.5*r3);\n' +
    '  float lx=(f-x0)/bw;float wu=bw*cw;\n' +
    '  float ux=lx*wu;\n' +
    '  float dxA=min(ux,wu-ux);\n' +
    '  bool stp=r2>.55;float hA=stp?h*.86:h;\n' +
    '  float covA=smoothstep(-pu,pu,min(dxA,hA-yb));\n' +
    '  float dxB=min(ux-wu*.2,wu*.8-ux);\n' +
    '  float covB=stp?smoothstep(-pu,pu,min(dxB,h-yb)):0.;\n' +
    '  float cov=max(covA,covB);\n' +
    '  float hE=covB>covA?h:hA;\n' +
    '  float ant=0.;vec3 red=vec3(0.);\n' +
    '  if(L>=1&&r3>.86){float ah=h+(.01+.028*r1)*hm/.14;float adx=abs(ux-wu*.5);\n' +
    '    ant=smoothstep(pu*1.1,pu*.3,adx)*step(yb,ah)*step(h-.001,yb)*.8;\n' +
    '    float bl=pow(.5+.5*sin(uT*3.2+r1*40.),6.);vec2 dv=vec2(adx,yb-ah)*uS*uCam.z;\n' +
    '    red=vec3(1.,.08,.035)*(exp(-dot(dv,dv)*.4)*5.+exp(-length(dv)*.3)*.18)*bl*(L==1?.4:L==2?.7:1.);}\n' +
    '  cov=max(cov,ant);\n' +
    '  if(cov<=0.)return vec4(red,0.);\n' +
    '  vec3 col=vec3(.0042,.0048,.0078);\n' +
    '  col+=vec3(.045,.024,.01)*exp(-max(yb,0.)*30.)*(L>=2?1.:.5);\n' +
    '  col+=ilU*(.05+.07*r2);\n' +
    '  float topd=(hE-yb)*uS*uCam.z;col+=ilU*exp(-max(topd,0.)*.5)*.8;\n' +
    '  float edge=ux*uS*uCam.z;col+=ilU*exp(-max(edge,0.)*.7)*.2;\n' +
    '  float typ=r3;vec3 win=vec3(0.);\n' +
    '  float ncol=floor(mix(5.,11.,r2));float wW=wu/ncol;float wH=wW*1.45;\n' +
    '  vec2 wc=vec2(ux/wW,yb/wH);vec2 wi=floor(wc);vec2 wf=fract(wc);\n' +
    '  float pw=fwidth(wc.x);\n' +
    '  if(typ>.64&&typ<=.86){\n' +
    '    float bnd=smoothstep(.2-pw,.2+pw,wf.y)*smoothstep(.4+pw,.4-pw,wf.y);bnd=mix(bnd,.2,smoothstep(.15,.45,pw));\n' +
    '    float on=step(.5,h2(vec2(wi.y,id*3.1+fl)));\n' +
    '    win=vec3(.55,.68,1.)*bnd*on*(.22+.25*h2(vec2(wi.y,id)));\n' +
    '  }else{\n' +
    '    float litP=mix(.05,.42,r1*(1.-r3*.5));\n' +
    '    float rr=h2(wi+vec2(id*31.,fl*11.));float lit=step(1.-litP,rr);\n' +
    '    float m=smoothstep(.26-pw,.26+pw,wf.x)*smoothstep(.74+pw,.74-pw,wf.x)*smoothstep(.28-pw,.28+pw,wf.y)*smoothstep(.7+pw,.7-pw,wf.y);\n' +
    '    m=mix(m,.2,smoothstep(.15,.45,pw));\n' +
    '    float ww=h2(wi*1.3+id);\n' +
    '    vec3 wcol=ww>.88?vec3(.6,.74,1.):ww>.5?vec3(1.,.6,.27):vec3(1.,.72,.42);\n' +
    '    float fl2=1.-step(.996,h2(wi+floor(uT*1.5)+id))*.7;\n' +
    '    win=wcol*m*lit*(.25+.6*h2(wi+id*.7))*fl2;\n' +
    '  }\n' +
    '  win*=step(.003,yb)*step(yb,hE-wH*.5)*step(wW*.6,ux)*step(ux,wu-wW*.4);\n' +
    '  if(stp&&r1>.72&&L>=2&&yb>hA){float cs=fract(ux/(wu*.6)*6.);win+=vec3(1.,.74,.4)*(.04+.3*smoothstep(.38,.5,cs)*smoothstep(.62,.5,cs))*smoothstep(hA,h,yb);}\n' +
    '  win*=L==0?.7:L==1?.85:1.;\n' +
    '  col=mix(col,haze,fog)+win*(1.-fog*.5);\n' +
    '  return vec4(col*cov+red,cov);\n' +
    '}\n' +
    'vec3 bg(vec2 p,vec2 uv){\n' +
    '  vec3 il=ill(uv);vec3 ilU=ill(uv+vec2(0.,.12));\n' +
    '  float A=uSceneA;\n' +
    '  vec3 c=(sky(p)+il*.2)*A;\n' +
    '  vec4 l=layer(p,0,il,ilU);c=c*(1.-l.a*A)+l.rgb*A;\n' +
    '  c+=texture(uPart,uv).rgb;\n' +
    '  l=layer(p,1,il,ilU);c=c*(1.-l.a*A)+l.rgb*A;\n' +
    '  l=layer(p,2,il,ilU);c=c*(1.-l.a*A)+l.rgb*A;\n' +
    '  l=layer(p,3,il,ilU);c=c*(1.-l.a*A)+l.rgb*A;\n' +
    '  return c;\n' +
    '}\n' +
    'float waterEdge(){return (uShore-uCam.y/1.5)*uCam.z;}\n' +
    'vec3 scene(vec2 p,vec2 uv){\n' +
    '  float we=waterEdge();\n' +
    '  if(p.y>=we)return bg(p,uv);\n' +
    '  float dep=we-p.y;\n' +
    '  float rip=sin(p.x*70.+uT*1.1+sin(p.y*230.-uT*1.7)*1.3)+.6*sin(p.x*29.-uT*.8+p.y*380.);\n' +
    '  float amp=.0018+dep*.05;\n' +
    '  vec2 pm=vec2(p.x+rip*amp,2.*we-p.y+rip*amp*.4);\n' +
    '  vec2 um=toUv(pm);\n' +
    '  vec3 r=bg(pm,um);\n' +
    '  vec3 s=vec3(0.);float sp=.004+dep*.04;\n' +
    '  for(int k=-3;k<=3;k++){s+=texture(uPart,um+vec2(0.,float(k)*sp)).rgb;}\n' +
    '  r+=s*.07;\n' +
    '  float brk=.72+.28*sin(p.y*uS*.9+rip*2.5);\n' +
    '  float fres=(.22+.45*exp(-dep*9.))*brk;\n' +
    '  vec3 c=r*fres*vec3(.82,.88,1.)+vec3(.0015,.0015,.003)*uSceneA;\n' +
    '  c+=ill(uv)*.05;\n' +
    '  float shoreL=exp(-dep*uS*.5);c+=vec3(.12,.07,.03)*shoreL*.35*uSceneA;\n' +
    '  return c;\n' +
    '}\n' +
    /* 玻璃 / 镀铬数字：R=字形，G=倒角高度 */
    'vec3 glassNum(vec2 p,vec3 c){\n' +
    '  if(uNumA.x<=.001)return c;\n' +
    '  vec2 lp=(p-uNumP.xy)/(uNumP.z*uNumA.z);\n' +
    '  vec2 tuv=vec2(lp.x/uNumA.w*.5+.5,lp.y*.5+.5);\n' +
    '  if(tuv.x<0.||tuv.y<0.||tuv.x>1.||tuv.y>1.)return c;\n' +
    '  vec2 auv=vec2((tuv.x+uNumP.w)/3.,tuv.y);\n' +
    '  vec4 s=texture(uNum,auv);\n' +
    '  vec2 ts=1./vec2(textureSize(uNum,0));\n' +
    '  float gx=texture(uNum,auv+vec2(ts.x*1.5,0.)).g-texture(uNum,auv-vec2(ts.x*1.5,0.)).g;\n' +
    '  float gy=texture(uNum,auv+vec2(0.,ts.y*1.5)).g-texture(uNum,auv-vec2(0.,ts.y*1.5)).g;\n' +
        '  float A=s.r*uNumA.x;if(A<=.002)return c;\n' +
    '  vec3 n=normalize(vec3(-gx*9.,-gy*9.,1.));\n' +
    '  vec2 off=n.xy*.055*uNumP.z*4.;\n' +
    '  vec3 refr=scene(p+off,toUv(p+off));\n' +
    '  vec3 body=refr*vec3(.6,.64,.76)+vec3(.05,.048,.068)*(.25+.75*smoothstep(-1.,1.,lp.y))*(.6+.4*n.z);\n' +
    '  float fres=pow(1.-clamp(n.z,0.,1.),1.4);\n' +
    '  vec3 rd=reflect(vec3(0.,0.,-1.),n);\n' +
    '  vec3 env=vec3(.012,.012,.02)+vec3(1.,.96,.9)*smoothstep(.45,.75,rd.y)*1.6+vec3(.85,.5,.22)*smoothstep(-.15,-.7,rd.y)*.9\n' +
    '    +vec3(.45,.4,.95)*smoothstep(.35,.0,abs(rd.x+.55))*.55+vec3(.9,.9,1.)*smoothstep(.3,.0,abs(rd.x-.6))*.35;\n' +
    '  float sw=dot(lp,normalize(vec2(1.,.42)))-uNumA.y;\n' +
    '  float sweep=exp(-sw*sw/.018)+exp(-sw*sw/.0012)*.8;\n' +
    '  vec3 L1=normalize(vec3(-.5,.7,.55));float spec=pow(max(dot(reflect(-L1,n),vec3(0.,0.,1.)),0.),48.);\n' +
    '  vec3 gcol=body+env*fres*1.5+spec*vec3(1.,.95,.86)*2.4+sweep*(.12+2.6*fres)*vec3(1.,.9,.74)*2.4;\n' +
    '  float rim=smoothstep(.0,.5,s.r)*smoothstep(1.,.5,s.r);gcol+=vec3(1.,.95,.9)*rim*.25;\n' +
    '  return mix(c,gcol,A);\n' +
    '}\n' +
    'void main(){\n' +
    '  vec2 p=(gl_FragCoord.xy-.5*uRes)/uS;vec2 uv=gl_FragCoord.xy/uRes;\n' +
    '  vec3 c=scene(p,uv);\n' +
    '  c=glassNum(p,c);\n' +
    '  o=vec4(c,1.);\n' +
    '}';

  /* 火花：沿速度拉长的高斯胶囊（运动模糊），加色混合 */
  var VS_SPARK = '#version 300 es\n' +
    'layout(location=0) in vec2 aC;layout(location=1) in vec4 aPV;layout(location=2) in vec4 aSC;\n' +
    'uniform vec2 uView;uniform float uShut;uniform float uPx;\n' +
    'out vec2 vL;out vec3 vC;out float vH;out float vR;\n' +
    'void main(){\n' +
    '  vec2 v=aPV.zw*uShut;float len=length(v);vec2 dir=len>1e-4?v/len:vec2(1.,0.);vec2 nr=vec2(-dir.y,dir.x);\n' +
    '  float r0=aSC.x;float r=max(r0,.75/uPx);float e=(r0*r0)/(r*r);\n' +
    '  float hl=len*.5;\n' +
    '  vec2 loc=vec2(aC.x*(hl+r*3.),aC.y*r*3.);\n' +
    '  vec2 pos=aPV.xy-v*.5+dir*loc.x+nr*loc.y;\n' +
    '  vL=loc;vH=hl;vR=r;vC=aSC.yzw*e*(r/(r+hl*.55));\n' +
    '  gl_Position=vec4(pos/uView*2.-1.,0.,1.);\n' +
    '}';
  var FS_SPARK = '#version 300 es\nprecision highp float;\n' +
    'in vec2 vL;in vec3 vC;in float vH;in float vR;out vec4 o;\n' +
    'void main(){float dx=max(abs(vL.x)-vH,0.);float d=length(vec2(dx,vL.y))/vR;\n' +
    '  o=vec4(vC*(exp(-d*d*1.5)+exp(-d*1.3)*.06),1.);}';

  /* 烟：软噪声团，被附近的光照亮 */
  var VS_SMOKE = '#version 300 es\n' +
    'layout(location=0) in vec2 aC;layout(location=1) in vec4 aPV;layout(location=2) in vec4 aSC;\n' +
    'uniform vec2 uView;uniform sampler2D uIllum;\n' +
    'out vec2 vL;out vec3 vC;out float vSeed;\n' +
    'void main(){vec2 pos=aPV.xy+aC*aSC.x;vL=aC;vSeed=aSC.z;\n' +
    '  vec3 il=textureLod(uIllum,aPV.xy/uView,0.).rgb;\n' +
    '  vC=(vec3(.006,.0056,.0075)+il*.09)*aSC.y;\n' +
    '  gl_Position=vec4(pos/uView*2.-1.,0.,1.);}';
  var FS_SMOKE = '#version 300 es\nprecision highp float;\n' +
    'in vec2 vL;in vec3 vC;in float vSeed;out vec4 o;\n' +
    'float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}\n' +
    'float n2(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}\n' +
    'void main(){float r=length(vL);if(r>1.)discard;vec2 q=vL*2.2+vSeed*13.;\n' +
    '  float n=n2(q)*.55+n2(q*2.1)*.3+n2(q*4.3)*.15;\n' +
    '  float m=smoothstep(1.,.15,r)*smoothstep(.25,.75,n+.2*(1.-r));\n' +
    '  o=vec4(vC*m,1.);}';

  /* 泛光：双 Kawase 下采样 / 上采样 */
  var FS_DOWN = '#version 300 es\nprecision highp float;\n' +
    'uniform sampler2D uSrc;uniform vec2 uTs;uniform float uPre;in vec2 vUv;out vec4 o;\n' +
    'vec3 pf(vec3 c){c=min(c,vec3(40.));float br=max(c.r,max(c.g,c.b));float k=.45,t=.85;float s=clamp(br-t+k,0.,2.*k);s=s*s/(4.*k);return c*max(s,br-t)/max(br,1e-4);}\n' +
    'void main(){vec2 h=uTs*.5;vec3 c=texture(uSrc,vUv).rgb*4.+texture(uSrc,vUv-h).rgb+texture(uSrc,vUv+h).rgb+texture(uSrc,vUv+vec2(h.x,-h.y)).rgb+texture(uSrc,vUv-vec2(h.x,-h.y)).rgb;\n' +
    '  c/=8.;if(uPre>.5)c=pf(c);o=vec4(c,1.);}';
  var FS_UP = '#version 300 es\nprecision highp float;\n' +
    'uniform sampler2D uSrc;uniform vec2 uTs;uniform float uK;in vec2 vUv;out vec4 o;\n' +
    'void main(){vec2 h=uTs*.5;vec3 c=texture(uSrc,vUv+vec2(-h.x*2.,0.)).rgb+texture(uSrc,vUv+vec2(-h.x,h.y)).rgb*2.+texture(uSrc,vUv+vec2(0.,h.y*2.)).rgb\n' +
    '  +texture(uSrc,vUv+vec2(h.x,h.y)).rgb*2.+texture(uSrc,vUv+vec2(h.x*2.,0.)).rgb+texture(uSrc,vUv+vec2(h.x,-h.y)).rgb*2.\n' +
    '  +texture(uSrc,vUv+vec2(0.,-h.y*2.)).rgb+texture(uSrc,vUv+vec2(-h.x,-h.y)).rgb*2.;o=vec4(c/12.*uK,1.);}';

  /* 合成：泛光、ACES 色调映射、暗角、胶片颗粒、问候语、末段让城市淡出只留火花 */
  var FS_FINAL = '#version 300 es\nprecision highp float;\n' +
    'uniform sampler2D uHdr;uniform sampler2D uBloom;uniform sampler2D uType;\n' +
    'uniform float uExpo;uniform float uBloomK;uniform float uSceneA;uniform float uFade;uniform float uT;\n' +
    'uniform vec4 uTypeR;uniform float uTypeA;uniform float uTypeSw;\n' +
    'in vec2 vUv;out vec4 o;\n' +
    'vec3 aces(vec3 x){return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.);}\n' +
    'float hs(vec2 p){vec3 p3=fract(vec3(p.xyx)*.1031);p3+=dot(p3,p3.yzx+33.33);return fract((p3.x+p3.y)*p3.z);}\n' +
    'void main(){\n' +
    '  vec3 c=texture(uHdr,vUv).rgb+texture(uBloom,vUv).rgb*uBloomK;\n' +
    '  c*=uExpo;\n' +
    '  float v=length((vUv-.5)*vec2(1.,.85))*1.35;c*=mix(1.,.5,smoothstep(.45,1.25,v)*uSceneA);\n' +
    '  c=aces(c);c=pow(c,vec3(1./2.2));\n' +
    '  c+=(hs(gl_FragCoord.xy+fract(uT*7.)*97.)-.5)*.022*uSceneA;\n' +
    '  c=max(c,0.)*uFade;\n' +
    '  float a=max(uSceneA*uFade,min(1.,max(c.r,max(c.g,c.b))*1.15));\n' +
    '  if(uTypeA>0.){vec2 tp=(gl_FragCoord.xy-uTypeR.xy)/uTypeR.zw;\n' +
    '    if(tp.x>=0.&&tp.y>=0.&&tp.x<=1.&&tp.y<=1.){vec4 t=texture(uType,tp)*uTypeA;\n' +
    '      float sw=exp(-pow((tp.x-uTypeSw)*6.,2.));t.rgb+=t.a*vec3(1.,.95,.85)*sw*.55;\n' +
    '      c=c*(1.-t.a)+t.rgb;a=max(a,t.a);}}\n' +
    '  o=vec4(c,a);\n' +
    '}';

  /* ══════════════════════════ 文字贴图 ══════════════════════════ */
  /* 数字图集：3 个格子，R=字形，G=倒角（模糊后的字形），B=外辉光 */
  function buildNumAtlas(cw, ch) {
    var digits = ['3', '2', '1'];
    function layer(blur) {
      var c = doc.createElement('canvas'); c.width = cw * 3; c.height = ch;
      var x = c.getContext('2d', { willReadFrequently: true });   /* 马上要读回，别走显卡 / read straight back, so keep it off the GPU */
      x.fillStyle = '#fff'; x.textAlign = 'center'; x.textBaseline = 'middle';
      x.font = '700 ' + Math.round(ch * 0.86) + 'px ' + NUMFONT;
      if (blur > 0) { x.shadowColor = '#fff'; x.shadowBlur = blur; x.shadowOffsetX = cw * 3 + 200; }
      for (var i = 0; i < 3; i++) x.fillText(digits[i], cw * i + cw / 2 - (blur > 0 ? cw * 3 + 200 : 0), ch * 0.53);
      return x.getImageData(0, 0, c.width, c.height).data;
    }
    var a = layer(0), b = layer(ch * 0.035), cc = layer(ch * 0.12);
    var out = new Uint8Array(cw * 3 * ch * 4);
    for (var y = 0; y < ch; y++) {
      var sy = (ch - 1 - y) * cw * 3 * 4, dy = y * cw * 3 * 4; // 翻转：GL 纹理 y 向上
      for (var i = 0; i < cw * 3 * 4; i += 4) {
        out[dy + i] = a[sy + i + 3];
        out[dy + i + 1] = Math.min(255, b[sy + i + 3] * 1.0);
        out[dy + i + 2] = Math.min(255, cc[sy + i + 3] * 1.4);
        out[dy + i + 3] = 255;
      }
    }
    return out;
  }
  /* 「2027」取样点：火花的落点 */
  function textTargets(str, cx, cy, width, maxN, R) {
    var probe = doc.createElement('canvas').getContext('2d');
    probe.font = '700 200px ' + NUMFONT;
    var mw = probe.measureText(str).width || 400;
    var fs = 200 * width / mw;
    var cw = Math.ceil(width + 20), ch = Math.ceil(fs * 1.05);
    var c = doc.createElement('canvas'); c.width = cw; c.height = ch;
    var x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#fff'; x.textAlign = 'center'; x.textBaseline = 'middle';
    x.font = '700 ' + fs + 'px ' + NUMFONT;
    x.fillText(str, cw / 2, ch * 0.54);
    var d = x.getImageData(0, 0, cw, ch).data, filled = 0, i;
    for (i = 3; i < d.length; i += 4) if (d[i] > 127) filled++;
    var step = Math.max(2, Math.sqrt(filled / maxN)), pts = [];
    for (var yy = step / 2; yy < ch; yy += step) for (var xx = step / 2; xx < cw; xx += step) {
      var jx = xx + (R() - 0.5) * step * 0.7, jy = yy + (R() - 0.5) * step * 0.7;
      var ix = Math.round(jx), iy = Math.round(jy);
      if (ix < 0 || iy < 0 || ix >= cw || iy >= ch) continue;
      if (d[(iy * cw + ix) * 4 + 3] > 127) pts.push(cx - cw / 2 + jx, cy + ch / 2 - jy);
    }
    /* 字的上边缘（ch 方向）：返回实际字高的估计 */
    return { pts: pts, h: fs * 0.72 };
  }
  /* 问候语贴图。文字由框架按当前语言给出（ctx.text）：中文、日文逐字拉开字距；拉丁文、越南文整句排，字距小一点；
     泰文不拉字距（会拆开上下标）。一律量宽度，放不下就缩小字号，375 宽也不出框。
     The greeting comes localised from the framework (ctx.text). CJK is set glyph by glyph with wide tracking;
     Latin / Vietnamese as a whole line with light tracking; Thai with none (tracking would split its marks).
     Everything is measured and shrunk to fit, so nothing overflows at 375 px. */
  var LATSERIF = 'Georgia, "Times New Roman", "Noto Serif", serif';
  var JPSERIF = '"Hiragino Mincho ProN", "Yu Mincho", "YuMincho", "Noto Serif JP", "Noto Serif CJK JP", "MS Mincho", serif';
  var THSERIF = '"Noto Serif Thai", "Noto Sans Thai", "Leelawadee UI", Thonburi, Tahoma, sans-serif';
  var SANS = 'Archivo, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
  function typeFaces(lang) {
    var l = String(lang || 'zh').slice(0, 2);
    if (l === 'zh') return { cjk: true, big: CNSERIF, small: CNSANS, track: 0.5, strack: 0.36 };
    if (l === 'ja') return { cjk: true, big: JPSERIF, small: '"Hiragino Sans", "Yu Gothic UI", "Yu Gothic", Meiryo, "Noto Sans JP", sans-serif', track: 0.36, strack: 0.24 };
    if (l === 'th') return { cjk: false, big: THSERIF, small: '"Noto Sans Thai", "Leelawadee UI", Thonburi, Tahoma, sans-serif', track: 0, strack: 0 };
    return { cjk: false, big: LATSERIF, small: SANS, track: 0.06, strack: 0.12 };
  }
  /* 一行字：逐字（CJK，带字距）或整句（其余，带少量字距）。返回 { w, draw(x, y) } */
  function typeLine(x, str, px, face, weight, track, cjk) {
    x.font = weight + ' ' + px + 'px ' + face;
    var sp = px * track, i;
    if (cjk) {
      var ws = [], w = 0, chars = Array.from(str);
      for (i = 0; i < chars.length; i++) { ws.push(x.measureText(chars[i]).width); w += ws[i]; }
      w += sp * Math.max(0, chars.length - 1);
      return { w: w, draw: function (x0, y0) { x.font = weight + ' ' + px + 'px ' + face; var p = x0; for (var k = 0; k < chars.length; k++) { x.fillText(chars[k], p, y0); p += ws[k] + sp; } } };
    }
    var canLS = 'letterSpacing' in x;
    if (canLS) x.letterSpacing = sp + 'px';
    var mw = x.measureText(str).width; /* 带 letterSpacing 时末尾多算一个字距 */
    if (canLS) { x.letterSpacing = '0px'; mw = Math.max(mw - sp, x.measureText(str).width); }
    return { w: mw, draw: function (x0, y0) { x.font = weight + ' ' + px + 'px ' + face; if (canLS) x.letterSpacing = sp + 'px'; x.fillText(str, x0, y0); if (canLS) x.letterSpacing = '0px'; } };
  }
  function buildType(wCss, hCss, dpr, text, lang) {
    var c = doc.createElement('canvas'); c.width = Math.round(wCss * dpr); c.height = Math.round(hCss * dpr);
    var x = c.getContext('2d'); x.scale(dpr, dpr);
    var f = typeFaces(lang), title = (text && text.title) || '', sub = (text && text.sub) || '';
    x.textBaseline = 'alphabetic';
    var maxW = wCss * 0.94;
    /* 大字：从 54 往下缩到放得下 */
    var big = Math.min(54, wCss * 0.1), L = typeLine(x, title, big, f.big, 500, f.track, f.cjk);
    if (L.w > maxW) { big = Math.max(18, big * maxW / L.w); L = typeLine(x, title, big, f.big, 500, f.track, f.cjk); }
    var y0 = big * 1.12, gx = (wCss - L.w) / 2;
    var grad = x.createLinearGradient(0, y0 - big, 0, y0 + big * 0.1);
    grad.addColorStop(0, '#fff6df'); grad.addColorStop(0.45, '#f1d290'); grad.addColorStop(1, '#b98a3a');
    x.save(); x.fillStyle = 'rgba(255,196,110,0.22)'; x.shadowBlur = big * 0.6; x.shadowColor = 'rgba(255,170,70,0.55)'; L.draw(gx, y0); x.restore();
    x.save(); x.fillStyle = grad; L.draw(gx, y0); x.restore();
    /* 细金线 + 小字 */
    if (sub) {
      var ss = Math.max(11, big * 0.29), S = typeLine(x, sub, ss, f.small, 400, f.strack, f.cjk);
      if (S.w > maxW) { ss = Math.max(9, ss * maxW / S.w); S = typeLine(x, sub, ss, f.small, 400, f.strack, f.cjk); }
      var y1 = Math.min(hCss - ss * 0.4, y0 + big * 0.62 + ss * 1.3);
      x.fillStyle = 'rgba(246,232,206,0.62)'; S.draw((wCss - S.w) / 2, y1);
    }
    var lg = x.createLinearGradient(wCss / 2 - 70, 0, wCss / 2 + 70, 0);
    lg.addColorStop(0, 'rgba(230,190,110,0)'); lg.addColorStop(0.5, 'rgba(240,205,140,0.55)'); lg.addColorStop(1, 'rgba(230,190,110,0)');
    x.fillStyle = lg; x.fillRect(wCss / 2 - 70, y0 + big * 0.36, 140, 0.75);
    return c;
  }

  /* ══════════════════════════ 开场 ══════════════════════════ */
  function intro(ctx) {
    var canvas = ctx.canvas, W = ctx.w, H = ctx.h, DPR = ctx.dpr;
    var gl = null;
    try { gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' }); } catch (e) { gl = null; }
    if (!gl) { var tid = setTimeout(ctx.done, 50); return function () { clearTimeout(tid); }; }

    var stopped = false, raf = 0, timers = [];
    var mobile = W < 760, Q = mobile ? 0.55 : 1;
    var S = Math.min(H, W * 1.25);            /* 一个「单位」= S 个 CSS 像素 */
    var R = rng(20270101);
    var HF = !!gl.getExtension('EXT_color_buffer_float');

    /* 渲染分辨率：上限约 200 万像素，最终合成用满分辨率 */
    var rs = Math.min(DPR, 1.5, Math.sqrt(2.0e6 / (W * H)));
    var RW = Math.max(2, Math.round(W * rs)), RH = Math.max(2, Math.round(H * rs));
    var uS = S * rs;

    var progScene, progSpark, progSmoke, progDown, progUp, progFinal;
    try {
      var started = [[VS_FULL, FS_SCENE], [VS_SPARK, FS_SPARK], [VS_SMOKE, FS_SMOKE], [VS_FULL, FS_DOWN], [VS_FULL, FS_UP], [VS_FULL, FS_FINAL]]
        .map(function (z) { return startProgram(gl, z[0], z[1]); });
      var ready = started.map(function (w) { return finishProgram(gl, w); });
      progScene = ready[0]; progSpark = ready[1]; progSmoke = ready[2]; progDown = ready[3]; progUp = ready[4]; progFinal = ready[5];
    } catch (err) {
      if (g.console) console.warn(err);
      var tid2 = setTimeout(ctx.done, 50); return function () { clearTimeout(tid2); };
    }

    var textures = [], fbos = [], buffers = [];
    function mkTex(w, h, hf, data, mip) {
      var t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      if (hf) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data || null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (mip) gl.generateMipmap(gl.TEXTURE_2D);
      textures.push(t); return t;
    }
    function mkFbo(w, h) {
      var t = mkTex(w, h, HF), f = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
      fbos.push(f); return { f: f, t: t, w: w, h: h };
    }
    var fbPart, fbHdr, mips = [];
    function drop(b) { gl.deleteFramebuffer(b.f); gl.deleteTexture(b.t); fbos.splice(fbos.indexOf(b.f), 1); textures.splice(textures.indexOf(b.t), 1); }
    function makeTargets() {
      if (fbPart) [fbPart, fbHdr].concat(mips).forEach(drop);
      fbPart = mkFbo(RW, RH); fbHdr = mkFbo(RW, RH); mips = [];
      for (var lv = 1; lv <= 6; lv++) mips.push(mkFbo(Math.max(1, RW >> lv), Math.max(1, RH >> lv)));
    }
    makeTargets();
    var ILL = 3; /* 1/16 分辨率那层当作「环境光」给下一帧照亮城市、雾和烟 */

    /* 数字图集 */
    var NCW = 384, NCH = 512, numTex = null;
    function makeNums() { if (numTex || stopped) return; numTex = mkTex(NCW * 3, NCH, false, buildNumAtlas(NCW, NCH), true); }
    if (!doc.fonts || doc.fonts.check('700 100px Archivo')) makeNums();
    else doc.fonts.load('700 100px Archivo').then(makeNums, makeNums);
    var emptyTex = mkTex(1, 1, false, new Uint8Array([0, 0, 0, 255]), false);

    /* 版式（CSS 像素，y 向上） */
    var textW = mobile ? W * 0.78 : Math.min(W * 0.5, H * 0.95);
    var textCY = H * (mobile ? 0.6 : 0.6);
    var yearStr = String(ctx.year || YEAR); YEAR = yearStr;
    var targets = textTargets(yearStr, W / 2, textCY, textW, mobile ? 620 : 1150, R);
    var typeW = Math.min(W * 0.94, 640), typeH = mobile ? 100 : 136;
    var typeCanvas = buildType(typeW, typeH, DPR, ctx.text, ctx.lang);
    var typeTex = gl.createTexture(); textures.push(typeTex);
    gl.bindTexture(gl.TEXTURE_2D, typeTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, typeCanvas);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    var typeTop = textCY - targets.h * 0.5 - (mobile ? 22 : 30); /* 问候语顶边（y 向上） */

    /* 河岸线（单位） */
    var shoreCss = H * (mobile ? 0.21 : 0.17);
    var uShore = (shoreCss - H / 2) / S;
    var uTall = Math.pow(Math.min(1.8, Math.max(1, H / S)), 0.95);

    /* ── 粒子 ── */
    var N = mobile ? 15000 : 30000, n = 0;
    var X = new Float32Array(N), Y = new Float32Array(N), VX = new Float32Array(N), VY = new Float32Array(N),
      AGE = new Float32Array(N), LIFE = new Float32Array(N), SZ = new Float32Array(N),
      CR = new Float32Array(N), CG = new Float32Array(N), CB = new Float32Array(N),
      DRAG = new Float32Array(N), GRAV = new Float32Array(N), EMIT = new Float32Array(N), EACC = new Float32Array(N),
      SEED = new Float32Array(N), TX = new Float32Array(N), TY = new Float32Array(N), AUX = new Float32Array(N),
      KIND = new Uint8Array(N), FLAG = new Uint8Array(N), SHELL = new Int16Array(N);
    var K_STAR = 0, K_EMBER = 1, K_ROCKET = 2, K_CRACK = 3, K_TEXT = 4, K_HEAD = 5, K_FLASH = 6;
    var F_FLICK = 1, F_CRACKLE = 2, F_WILLOW = 4, F_CHRYS = 8, F_ROCKTRAIL = 16;
    function spawn(k, x, y, vx, vy, life, size, r, gg, b, drag, grav) {
      if (n >= N) return -1;
      var i = n++;
      KIND[i] = k; X[i] = x; Y[i] = y; VX[i] = vx; VY[i] = vy; AGE[i] = 0; LIFE[i] = life; SZ[i] = size;
      CR[i] = r; CG[i] = gg; CB[i] = b; DRAG[i] = drag; GRAV[i] = grav; EMIT[i] = 0; EACC[i] = R(); SEED[i] = R();
      FLAG[i] = 0; SHELL[i] = -1; AUX[i] = 0; return i;
    }
    function kill(i) {
      var j = --n; if (i === j) return;
      X[i] = X[j]; Y[i] = Y[j]; VX[i] = VX[j]; VY[i] = VY[j]; AGE[i] = AGE[j]; LIFE[i] = LIFE[j]; SZ[i] = SZ[j];
      CR[i] = CR[j]; CG[i] = CG[j]; CB[i] = CB[j]; DRAG[i] = DRAG[j]; GRAV[i] = GRAV[j]; EMIT[i] = EMIT[j]; EACC[i] = EACC[j];
      SEED[i] = SEED[j]; TX[i] = TX[j]; TY[i] = TY[j]; AUX[i] = AUX[j]; KIND[i] = KIND[j]; FLAG[i] = FLAG[j]; SHELL[i] = SHELL[j];
    }
    /* 烟 */
    var SN = 160, sn = 0, SX = new Float32Array(SN), SY = new Float32Array(SN), SR = new Float32Array(SN), SG = new Float32Array(SN),
      SA = new Float32Array(SN), SL = new Float32Array(SN), SD = new Float32Array(SN), SS = new Float32Array(SN);
    function puff(x, y, r, grow, life, dens) {
      if (sn >= SN) return; var i = sn++;
      SX[i] = x; SY[i] = y; SR[i] = r; SG[i] = grow; SA[i] = 0; SL[i] = life; SD[i] = dens; SS[i] = R() * 10;
    }

    var G = 0.15 * S;           /* 重力 px/s² */
    var WIND = 0.012 * S;
    var GOLD = [1.0, 0.62, 0.24], CHAMP = [1.0, 0.82, 0.55], WHITE = [1.0, 0.94, 0.86], RED = [1.0, 0.16, 0.10],
      VIOLET = [0.52, 0.42, 1.0], SILVER = [0.82, 0.86, 1.0], AMBER = [1.0, 0.48, 0.12];
    var shells = []; /* 火箭到顶时要炸的弹壳 */

    var flashE = 0; /* 归零时的整体曝光冲击 */
    function burst(type, x, y, Rad, col, opt) {
      opt = opt || {};
      var k, i, cnt, sp, life, j;
      var core = spawn(K_FLASH, x, y, 0, 0, 0.16, Rad * 0.1, col[0] * 0.8, col[1] * 0.8, col[2] * 0.8, 0, 0);
      if (core >= 0) AUX[core] = 1;
      spawn(K_CRACK, x, y, 0, 0, 0.1, 3, 14, 13, 11, 0, 0);
      var nb = Math.round((opt.n || 110) * Q);
      if (type === 'ring') {
        var tilt = opt.tilt || 0.55, rot = opt.rot || 0.3, cr = Math.cos(rot), sr = Math.sin(rot);
        k = 2.4; sp = Rad * k;
        for (j = 0; j < nb; j++) {
          var th = j / nb * Math.PI * 2 + R() * 0.02, ux = Math.cos(th), uy = Math.sin(th) * tilt;
          var vx = (ux * cr - uy * sr) * sp * (0.97 + R() * 0.05), vy = (ux * sr + uy * cr) * sp * (0.97 + R() * 0.05);
          i = spawn(K_STAR, x, y, vx, vy, 1.25 + R() * 0.3, 1.7, col[0] * 6, col[1] * 6, col[2] * 6, k, G * 0.7);
          if (i >= 0 && R() < 0.5) FLAG[i] |= F_FLICK;
        }
        /* 中心一小团银色 */
        for (j = 0; j < 10 * Q; j++) { var a = R() * 6.283, s = Rad * 0.35 * k * (0.5 + R() * 0.5); spawn(K_STAR, x, y, Math.cos(a) * s, Math.sin(a) * s, 0.9 + R() * 0.3, 1.3, SILVER[0] * 3, SILVER[1] * 3, SILVER[2] * 3, k, G * 0.7); }
      } else {
        k = type === 'willow' ? 2.2 : type === 'crackle' ? 2.7 : 2.3;
        for (j = 0; j < nb; j++) {
          var u = 2 * R() - 1, t2 = R() * 6.2832, sq = Math.sqrt(1 - u * u);
          var dx = sq * Math.cos(t2), dy = sq * Math.sin(t2);
          sp = Rad * k * (0.9 + R() * 0.12);
          if (type === 'willow') {
            life = 2.6 + R() * 0.7;
            i = spawn(K_STAR, x, y, dx * sp * 0.85, dy * sp * 0.85 + Rad * 0.35, life, 1.5, col[0] * 3.4, col[1] * 3.4, col[2] * 3.4, k, G * 1.5);
            if (i >= 0) { FLAG[i] |= F_WILLOW; EMIT[i] = 40 * (mobile ? 0.7 : 1); }
          } else if (type === 'chrys') {
            life = 1.35 + R() * 0.35;
            i = spawn(K_STAR, x, y, dx * sp, dy * sp, life, 1.8, col[0] * 6, col[1] * 6, col[2] * 6, k, G * 0.8);
            if (i >= 0) { FLAG[i] |= F_CHRYS; EMIT[i] = 34 * (mobile ? 0.7 : 1); }
          } else if (type === 'crackle') {
            life = 0.75 + R() * 0.35;
            i = spawn(K_STAR, x, y, dx * sp, dy * sp, life, 1.5, col[0] * 5, col[1] * 5, col[2] * 5, k, G * 0.8);
            if (i >= 0) FLAG[i] |= F_CRACKLE;
          } else {
            life = 1.25 + R() * 0.45;
            i = spawn(K_STAR, x, y, dx * sp, dy * sp, life, 1.85, col[0] * 6.5, col[1] * 6.5, col[2] * 6.5, k, G * 0.8);
            if (i >= 0 && R() < 0.35) FLAG[i] |= F_FLICK;
            if (i >= 0 && opt.pistil && j % 3 === 0) { VX[i] *= 0.45; VY[i] *= 0.45; CR[i] = WHITE[0] * 7; CG[i] = WHITE[1] * 7; CB[i] = WHITE[2] * 7; }
          }
        }
      }
      /* 烟：炸点一团 + 沿星路几团 */
      var np = mobile ? 3 : 5;
      for (j = 0; j < np; j++) { var aa = R() * 6.283, rr = Rad * (0.15 + R() * 0.55); puff(x + Math.cos(aa) * rr, y + Math.sin(aa) * rr - Rad * 0.1, Rad * (0.28 + R() * 0.25), Rad * 0.12, 3 + R(), 0.55 + R() * 0.3); }
    }
    function rocket(x0, x, y, T, shellFn) {
      var vy = (y - 0) / T + 0.5 * G * 0.9 * T, vx = (x - x0) / T;
      var i = spawn(K_ROCKET, x0, 0, vx, vy, T, 1.4, WHITE[0] * 4, WHITE[1] * 3.6, WHITE[2] * 3, 0, G * 0.9);
      if (i >= 0) { EMIT[i] = 110 * Q + 20; FLAG[i] |= F_ROCKTRAIL; SHELL[i] = shells.length; shells.push(shellFn); }
    }

    /* 「2027」：一枚金壳炸开，火花被弹簧拉回字形 */
    var textOn = false, gatherT = 1e9, releaseT = 1e9;
    function textBurst(t) {
      var pts = targets.pts, cx = W / 2, cy = textCY, cnt = pts.length / 2;
      burstFlash(cx, cy, S * 0.2, GOLD);
      for (var j = 0; j < cnt; j++) {
        var a = R() * 6.2832, s = Math.sqrt(R()) * S * 0.42 * 2.4;
        var i = spawn(K_TEXT, cx + (R() - 0.5) * 6, cy + (R() - 0.5) * 6, Math.cos(a) * s, Math.sin(a) * s * 0.8, 99, 1.25 + R() * 0.35, 0, 0, 0, 2.4, G * 0.4);
        if (i < 0) break;
        TX[i] = pts[j * 2]; TY[i] = pts[j * 2 + 1];
        AUX[i] = R() * 0.22; /* 每粒的起拉延迟 */
        EMIT[i] = 0.55;
      }
      textOn = true; gatherT = t + 0.2; releaseT = 1e9;
      for (var p = 0; p < 2; p++) puff(cx + (R() - 0.5) * textW * 0.6, cy + (R() - 0.5) * 60, S * 0.1, S * 0.04, 3.2, 0.5);
    }
    function burstFlash(x, y, rad, col) {
      var c = spawn(K_FLASH, x, y, 0, 0, 0.28, rad * 0.2, col[0] * 0.8, col[1] * 0.8, col[2] * 0.8, 0, 0); if (c >= 0) AUX[c] = 1;
      spawn(K_CRACK, x, y, 0, 0, 0.14, 4, 30, 27, 22, 0, 0);
    }

    /* 飞向 Logo 的那粒火花 */
    var head = null, lit = false;
    function launchHead(t) {
      if (ctx.reveal) ctx.reveal(); /* 火花起飞前页面先亮起、变清楚 */
      var bestX = -1e9, bx = W / 2, by = textCY;
      for (var i = 0; i < n; i++) if (KIND[i] === K_TEXT && TX[i] + TY[i] * 0.6 > bestX) { bestX = TX[i] + TY[i] * 0.6; bx = TX[i]; by = TY[i]; }
      var an = ctx.anchors && ctx.anchors(), lg = an && an.logo;
      var ex = lg ? lg.x : 34, ey = lg ? H - lg.y : H - 38;
      var cx = (bx + ex) / 2 + W * 0.04, cy = Math.max(by, ey) + H * 0.12;
      head = { t0: t, dur: 0.62, x0: bx, y0: by, cx: cx, cy: cy, x1: ex, y1: ey, px: bx, py: by };
      var i2 = spawn(K_HEAD, bx, by, 0, 0, 9, 2.1, 9, 7.6, 5.4, 0, 0);
      if (i2 >= 0) EMIT[i2] = 150;
      head.idx = i2;
    }

    /* ── 时间线 ── */
    var T0 = 0.3, DSTEP = 0.56, Z = T0 + DSTEP * 3; /* 归零 ≈ 1.98 s */
    var T_DONE = Z + 3.05;
    function fx(a) { return W * a; }
    function fy(a) { return shoreCss + (H - shoreCss) * a; }
    var Rbig = S * (mobile ? 0.34 : 0.3);
    var events = [
      { t: Z - 0.62, f: function () { rocket(fx(0.3), fx(0.25), fy(0.7), 0.62, function (x, y) { burst('peony', x, y, S * 0.2, RED, { n: 100 }); }); } },
      { t: Z - 0.58, f: function () { rocket(fx(0.72), fx(0.76), fy(0.62), 0.58, function (x, y) { burst('peony', x, y, S * 0.19, CHAMP, { n: 100, pistil: true }); }); } },
      { t: Z, f: function () { burst('chrys', fx(0.5), fy(0.7), Rbig, WHITE, { n: 150 }); flashE = 1; } },
      { t: Z + 0.3, f: function () { burst('ring', fx(mobile ? 0.74 : 0.8), fy(0.82), S * 0.15, VIOLET, { n: 64, tilt: 0.5, rot: -0.35 }); } },
      { t: Z + 0.36, f: function () { burst('willow', fx(mobile ? 0.22 : 0.17), fy(0.83), S * 0.21, GOLD, { n: 70 }); } },
      { t: Z + 0.58, f: function () { burst('crackle', fx(0.64), fy(0.5), S * 0.14, SILVER, { n: 60 }); } },
      { t: Z + 0.66, f: function () { burst('peony', fx(0.36), fy(0.46), S * 0.12, AMBER, { n: 70 }); } },
      { t: Z + 0.85, f: function (t) { textBurst(t); } },
      { t: Z + 1.12, f: function () { burst('willow', fx(0.1), fy(0.72), S * 0.2, GOLD, { n: 60 }); } },
      { t: Z + 1.2, f: function () { burst('willow', fx(0.9), fy(0.7), S * 0.2, GOLD, { n: 60 }); } },
      { t: Z + 1.75, f: function () { if (!mobile) burst('peony', fx(0.27), fy(0.9), S * 0.09, RED, { n: 50 }); } },
      { t: Z + 1.95, f: function () { burst('ring', fx(0.73), fy(0.93), S * 0.08, CHAMP, { n: 40, tilt: 0.7, rot: 0.4 }); } },
      { t: Z + 2.3, f: function (t) { releaseT = t; launchHead(t); } }
    ];
    var evI = 0;

    /* ── 模拟 ── */
    var t = 0, last = 0;
    function emitEmber(i, dt) {
      var f = FLAG[i], x = X[i] - VX[i] * dt * R(), y = Y[i] - VY[i] * dt * R(), e;
      if (f & F_WILLOW) {
        e = spawn(K_EMBER, x, y, VX[i] * 0.05 + (R() - 0.5) * 4, VY[i] * 0.05 + (R() - 0.5) * 4, 1.3 + R() * 0.8, 1.0, 1.0 * 2.6, 0.6 * 2.6, 0.22 * 2.6, 6, G * 0.07);
        if (e >= 0) AUX[e] = 1;
      } else if (f & F_CHRYS) {
        e = spawn(K_EMBER, x, y, VX[i] * 0.18 + (R() - 0.5) * 12, VY[i] * 0.18 + (R() - 0.5) * 12, 0.32 + R() * 0.3, 0.85, 3, 2.3, 1.4, 4, G * 0.4);
      } else if (f & F_ROCKTRAIL) {
        e = spawn(K_EMBER, x + (R() - 0.5) * 2, y, (R() - 0.5) * 18, -VY[i] * 0.06 + (R() - 0.5) * 10, 0.3 + R() * 0.35, 0.9, 3, 1.7, 0.6, 3, G * 0.5);
      } else if (KIND[i] === K_TEXT) {
        e = spawn(K_EMBER, x, y, (R() - 0.5) * 8, -6 - R() * 10, 0.9 + R() * 0.8, 0.7, 2.2, 1.45, 0.6, 2.5, G * 0.18);
        if (e >= 0) AUX[e] = 1;
      } else if (KIND[i] === K_HEAD) {
        e = spawn(K_EMBER, x + (R() - 0.5) * 3, y + (R() - 0.5) * 3, (R() - 0.5) * 30, (R() - 0.5) * 30, 0.35 + R() * 0.45, 0.9, 3.2, 2.1, 0.9, 3, G * 0.3);
        if (e >= 0) AUX[e] = 2;
      }
    }
    function sim(dt) {
      var i = 0;
      while (i < n) {
        var k = KIND[i];
        AGE[i] += dt;
        if (AGE[i] >= LIFE[i]) {
          if (k === K_ROCKET && SHELL[i] >= 0) { var fn = shells[SHELL[i]]; if (fn) fn(X[i], Y[i]); }
          else if (k === K_STAR && (FLAG[i] & F_CRACKLE)) {
            for (var c = 0; c < 4 + (R() * 3 | 0); c++) {
              var a = R() * 6.283, s = 8 + R() * 30;
              var ci = spawn(K_CRACK, X[i], Y[i], Math.cos(a) * s, Math.sin(a) * s, 0.05 + R() * 0.09, 1.2, 14, 13.4, 12.5, 2, 0);
              if (ci >= 0) AUX[ci] = R() * 0.14; /* 延迟，噼啪声的错落 */
            }
          }
          kill(i); continue;
        }
        if (k === K_TEXT) {
          if (t < releaseT) {
            var since = t - gatherT - AUX[i];
            if (since > 0) {
              var w = 15 * ease3(since / 0.55), z = 0.82, sub = dt > 0.02 ? 3 : 2, h = dt / sub;
              for (var s2 = 0; s2 < sub; s2++) {
                var ax = w * w * (TX[i] - X[i]) - 2 * z * w * VX[i], ay = w * w * (TY[i] - Y[i]) - 2 * z * w * VY[i];
                if (w < 4) { ax -= DRAG[i] * VX[i]; ay -= DRAG[i] * VY[i] + GRAV[i]; }
                VX[i] += ax * h; VY[i] += ay * h; X[i] += VX[i] * h; Y[i] += VY[i] * h;
              }
            } else { var dd = Math.exp(-DRAG[i] * dt); VX[i] *= dd; VY[i] = VY[i] * dd - GRAV[i] * dt; X[i] += VX[i] * dt; Y[i] += VY[i] * dt; }
          } else {
            if (LIFE[i] > 90) { LIFE[i] = t - releaseT + 1.1 + R() * 0.6; AGE[i] = t - releaseT; VX[i] = (R() - 0.5) * 14; VY[i] = -R() * 10; EMIT[i] = 2; }
            var d3 = Math.exp(-2 * dt); VX[i] = VX[i] * d3 + WIND * 0.3 * dt; VY[i] = VY[i] * d3 - G * 0.35 * dt; X[i] += VX[i] * dt; Y[i] += VY[i] * dt;
          }
        } else if (k === K_HEAD) {
          var u = easeIO((t - head.t0) / head.dur), v = 1 - u;
          var nx = v * v * head.x0 + 2 * v * u * head.cx + u * u * head.x1, ny = v * v * head.y0 + 2 * v * u * head.cy + u * u * head.y1;
          VX[i] = (nx - X[i]) / Math.max(dt, 1e-3); VY[i] = (ny - Y[i]) / Math.max(dt, 1e-3); X[i] = nx; Y[i] = ny;
          if (u >= 1 && !lit) { lit = true; arrive(nx, ny); kill(i); continue; }
        } else if (k === K_CRACK && AUX[i] > 0) {
          AUX[i] -= dt; AGE[i] -= dt; /* 还没响 */
        } else if (k !== K_FLASH) {
          var dr = Math.exp(-DRAG[i] * dt);
          VX[i] = VX[i] * dr + (k === K_EMBER ? WIND * dt * 0.5 : 0); VY[i] = VY[i] * dr - GRAV[i] * dt;
          X[i] += VX[i] * dt; Y[i] += VY[i] * dt;
        }
        if (EMIT[i] > 0) {
          var rate = EMIT[i];
          if (k === K_STAR) rate *= 1 - sstep(0.6, 1, AGE[i] / LIFE[i]);
          if (k === K_TEXT && t < gatherT + 0.5) rate = 0;
          EACC[i] += rate * dt;
          while (EACC[i] >= 1) { EACC[i] -= 1; emitEmber(i, dt); }
        }
        i++;
      }
      for (var j = 0; j < sn;) {
        SA[j] += dt;
        if (SA[j] >= SL[j]) { sn--; SX[j] = SX[sn]; SY[j] = SY[sn]; SR[j] = SR[sn]; SG[j] = SG[sn]; SA[j] = SA[sn]; SL[j] = SL[sn]; SD[j] = SD[sn]; SS[j] = SS[sn]; continue; }
        SR[j] += SG[j] * dt * Math.exp(-SA[j] * 0.6); SX[j] += WIND * 0.6 * dt; SY[j] -= G * 0.02 * dt;
        j++;
      }
    }
    function arrive(x, y) {
      for (var j = 0; j < 26 * Q + 8; j++) {
        var a = R() * 6.283, s = 30 + R() * 80;
        var ae = spawn(K_EMBER, x, y, Math.cos(a) * s, Math.sin(a) * s, 0.25 + R() * 0.35, 0.8, 3.4, 2.4, 1.2, 5, G * 0.4); if (ae >= 0) AUX[ae] = 2;
      }
      var ac = spawn(K_CRACK, x, y, 0, 0, 0.16, 5, 22, 18, 12, 0, 0); if (ac >= 0) AUX[ac] = -2;
      root.classList.add(P + 'lit');
      timers.push(setTimeout(function () { root.classList.remove(P + 'lit'); }, 1900));
    }

    /* ── 把粒子写进实例缓冲 ── */
    var INST = new Float32Array(N * 8), SINST = new Float32Array(SN * 8);
    function fill() {
      var o = 0, m = 0, pf = releaseT < 1e8 ? Math.pow(1 - sat((t - releaseT) / 0.55), 2) : 1;
      for (var i = 0; i < n; i++) {
        var k = KIND[i], a = AGE[i], L = LIFE[i], q = a / L, e = 1, cr = CR[i], cg = CG[i], cb = CB[i], sz = SZ[i];
        if (k === K_STAR) {
          e = sat(a / 0.05) * (1 - sstep(0.62, 1, q));
          var hot = 1 - sstep(0, 0.14, a);
          cr = cr + (WHITE[0] * 6 - cr) * hot; cg = cg + (WHITE[1] * 6 - cg) * hot; cb = cb + (WHITE[2] * 6 - cb) * hot;
          if ((FLAG[i] & F_FLICK) && q > 0.55) e *= 0.35 + 0.65 * (Math.sin(a * 52 + SEED[i] * 40) > 0 ? 1 : 0.15);
          if (FLAG[i] & F_WILLOW) { e = sat(a / 0.05) * (1 - sstep(0.5, 1, q)); }
        } else if (k === K_EMBER) {
          e = Math.pow(1 - q, 1.6);
          var cool = q;
          if (AUX[i] > 0) { cr *= 1; cg *= 1 - cool * 0.45; cb *= 1 - cool * 0.8; e *= 0.6 + 0.4 * Math.sin(a * 30 + SEED[i] * 50); }
          else { cg *= 1 - cool * 0.5; cb *= 1 - cool * 0.85; }
        } else if (k === K_CRACK) {
          if (AUX[i] > 0) continue;
          e = Math.sin(Math.PI * sat(q)); e *= e;
        } else if (k === K_FLASH) {
          e = Math.pow(1 - q, 2.2) * sat(a / 0.03); if (e < 0.002) continue;
        } else if (k === K_TEXT) {
          var since = t - gatherT - AUX[i];
          var settle = sstep(0.1, 0.75, since);
          /* 弹壳期偏白热，落位后变金色，扫光从左往右 */
          var sw = (X[i] - (W / 2 - textW * 0.7 + textW * 1.4 * sat((t - (gatherT + 0.75)) / 0.9))) / (textW * 0.08);
          var swp = Math.exp(-sw * sw) * 1.6;
          var tw = 0.8 + 0.2 * Math.sin(t * 7 + SEED[i] * 30) + (SEED[i] > 0.94 ? 0.9 * Math.pow(0.5 + 0.5 * Math.sin(t * 5 + SEED[i] * 90), 8) : 0);
          var base = (3.2 * tw + swp * 4) * (0.3 + 0.7 * settle);
          var warm = 1 - settle;
          cr = (GOLD[0] + (WHITE[0] - GOLD[0]) * warm) * base * (1 + warm * 0.4);
          cg = (0.7 + (WHITE[1] - 0.7) * warm) * base * (1 + warm * 0.4);
          cb = (0.34 + (WHITE[2] - 0.34) * warm) * base * (1 + warm * 0.4);
          e = 1;
          if (t >= releaseT) { e = 1 - sstep(0, L, a); }
          sz = SZ[i] * (1 + warm * 0.3);
        } else if (k === K_HEAD) {
          e = 1.4;
          sz = 2.3;
        } else if (k === K_ROCKET) {
          e = 0.9 + 0.1 * Math.sin(a * 60);
        }
        if (pf < 1 && k !== K_HEAD && !(k === K_EMBER && AUX[i] === 2) && !(k === K_CRACK && AUX[i] === -2)) e *= pf;
        if (e <= 0.001) continue;
        var vs = k === K_HEAD ? 0.3 : k === K_TEXT ? 0.45 : 1;
        INST[o] = X[i]; INST[o + 1] = Y[i]; INST[o + 2] = VX[i] * vs; INST[o + 3] = VY[i] * vs;
        INST[o + 4] = sz; INST[o + 5] = cr * e; INST[o + 6] = cg * e; INST[o + 7] = cb * e; o += 8;
      }
      for (var j = 0; j < sn; j++) {
        var qa = SA[j] / SL[j], de = sstep(0, 0.12, qa) * Math.pow(1 - qa, 1.5) * SD[j] * pf;
        SINST[m] = SX[j]; SINST[m + 1] = SY[j]; SINST[m + 2] = 0; SINST[m + 3] = 0;
        SINST[m + 4] = SR[j]; SINST[m + 5] = de; SINST[m + 6] = SS[j]; SINST[m + 7] = 0; m += 8;
      }
      return [o / 8, m / 8];
    }

    /* ── GL 几何 ── */
    var quad = gl.createBuffer(); buffers.push(quad);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    function mkVao(cap) {
      var vao = gl.createVertexArray(), ib = gl.createBuffer(); buffers.push(ib);
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, quad); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, ib); gl.bufferData(gl.ARRAY_BUFFER, cap * 32, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0); gl.vertexAttribDivisor(1, 1);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16); gl.vertexAttribDivisor(2, 1);
      gl.bindVertexArray(null);
      return { vao: vao, ib: ib };
    }
    var vSpark = mkVao(N), vSmoke = mkVao(SN), vEmpty = gl.createVertexArray();

    function bindTex(unit, tex) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); }
    function full() { gl.bindVertexArray(vEmpty); gl.drawArrays(gl.TRIANGLES, 0, 3); }

    /* 镜头：慢慢升起、微微推近、横移 */
    function cam(t) {
      var u = ease3(t / 2.4);
      return [-0.05 + 0.07 * easeIO(t / 5), -0.075 * (1 - u), 1.05 - 0.05 * easeIO(t / 4.5)];
    }

    function render(counts) {
      var ill = mips[ILL].t;
      /* 1. 粒子层 */
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbPart.f); gl.viewport(0, 0, RW, RH);
      gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
      if (counts[1] > 0) {
        gl.useProgram(progSmoke.p);
        gl.uniform2f(progSmoke.u.uView, W, H); gl.uniform1i(progSmoke.u.uIllum, 0); bindTex(0, ill);
        gl.bindVertexArray(vSmoke.vao); gl.bindBuffer(gl.ARRAY_BUFFER, vSmoke.ib);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, SINST, 0, counts[1] * 8);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, counts[1]);
      }
      if (counts[0] > 0) {
        gl.useProgram(progSpark.p);
        gl.uniform2f(progSpark.u.uView, W, H); gl.uniform1f(progSpark.u.uShut, 1 / 38); gl.uniform1f(progSpark.u.uPx, rs);
        gl.bindVertexArray(vSpark.vao); gl.bindBuffer(gl.ARRAY_BUFFER, vSpark.ib);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, INST, 0, counts[0] * 8);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, counts[0]);
      }
      gl.disable(gl.BLEND);
      /* 2. 场景 */
      var cm = cam(t);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbHdr.f); gl.viewport(0, 0, RW, RH);
      gl.useProgram(progScene.p); var u = progScene.u;
      gl.uniform2f(u.uRes, RW, RH); gl.uniform1f(u.uS, uS); gl.uniform3f(u.uCam, cm[0], cm[1], cm[2]);
      gl.uniform1f(u.uT, t); gl.uniform1f(u.uShore, uShore); gl.uniform1f(u.uTall, uTall); gl.uniform1f(u.uSceneA, sceneA);
      gl.uniform1i(u.uPart, 0); gl.uniform1i(u.uIllum, 1); gl.uniform1i(u.uNum, 2);
      bindTex(0, fbPart.t); bindTex(1, ill); bindTex(2, numTex || emptyTex);
      var nm = numState(t);
      gl.uniform4f(u.uNumP, 0, (H * 0.56 - H / 2) / S + (mobile ? 0.02 : 0), mobile ? 0.25 : 0.25, nm[0]);
      gl.uniform4f(u.uNumA, numTex ? nm[1] : 0, nm[2], nm[3], NCW / NCH);
      full();
      /* 3. 泛光 */
      gl.useProgram(progDown.p);
      var src = fbHdr;
      for (var l = 0; l < mips.length; l++) {
        var dst = mips[l];
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.f); gl.viewport(0, 0, dst.w, dst.h);
        gl.uniform1i(progDown.u.uSrc, 0); bindTex(0, src.t); gl.uniform2f(progDown.u.uTs, 1 / src.w, 1 / src.h); gl.uniform1f(progDown.u.uPre, l === 0 ? 1 : 0);
        full(); src = dst;
      }
      gl.useProgram(progUp.p); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
      for (l = mips.length - 2; l >= 0; l--) {
        var d2 = mips[l], s2 = mips[l + 1];
        gl.bindFramebuffer(gl.FRAMEBUFFER, d2.f); gl.viewport(0, 0, d2.w, d2.h);
        gl.uniform1i(progUp.u.uSrc, 0); bindTex(0, s2.t); gl.uniform2f(progUp.u.uTs, 1 / s2.w, 1 / s2.h); gl.uniform1f(progUp.u.uK, 1);
        full();
      }
      gl.disable(gl.BLEND);
      /* 4. 合成到屏幕 */
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(progFinal.p); u = progFinal.u;
      gl.uniform1i(u.uHdr, 0); gl.uniform1i(u.uBloom, 1); gl.uniform1i(u.uType, 2);
      bindTex(0, fbHdr.t); bindTex(1, mips[0].t); bindTex(2, typeTex);
      flashE *= Math.exp(-dtLast * 5);
      gl.uniform1f(u.uExpo, 1.05 + flashE * 0.5); gl.uniform1f(u.uBloomK, 0.85); gl.uniform1f(u.uSceneA, sceneA);
      gl.uniform1f(u.uFade, ease3(t / 0.7)); gl.uniform1f(u.uT, t);
      var ty = typeState(t);
      gl.uniform4f(u.uTypeR, (W / 2 - typeW / 2) * DPR, (typeTop - typeH - ty[1]) * DPR, typeW * DPR, typeH * DPR);
      gl.uniform1f(u.uTypeA, ty[0]); gl.uniform1f(u.uTypeSw, ty[2]);
      full();
    }
    /* 数字：[格子, 透明度, 扫光位置, 缩放] */
    function numState(t) {
      var k = Math.floor((t - T0) / DSTEP);
      if (k < 0 || k > 2) {
        if (k === 3 && t - Z < 0.2) { var q = (t - Z) / 0.2; return [2, 1 - q * q, 1.4 + q, 1 + ease3(q) * 0.1]; }
        return [0, 0, 0, 1];
      }
      var lt = t - T0 - k * DSTEP;
      var a = ease3(lt / 0.2), sc = 1.12 - 0.12 * ease3(lt / 0.42);
      if (k < 2 && lt > DSTEP - 0.1) { var e = (lt - (DSTEP - 0.1)) / 0.1; a *= 1 - e; sc *= 1 - 0.04 * e; }
      var sw = -1.6 + 3.2 * easeIO((lt - 0.05) / 0.48);
      return [k, a, sw, sc];
    }
    /* 问候语：[透明度, 上浮, 扫光] */
    function typeState(t) {
      var a0 = Z + 1.65, a = ease3((t - a0) / 0.55), rise = (1 - ease3((t - a0) / 0.8)) * 10;
      if (releaseT < 1e8) a *= 1 - ease3((t - releaseT) / 0.4);
      return [a, rise, -0.3 + 1.6 * easeIO((t - a0 - 0.3) / 1.0)];
    }

    var sceneA = 1, dtLast = 1 / 60, finished = false;
    function advance(dt) {
      dtLast = dt; t += dt;
      while (evI < events.length && events[evI].t <= t) { events[evI].f(events[evI].t); evI++; }
      sim(dt);
      sceneA = releaseT < 1e8 ? 1 - easeIO((t - releaseT - 0.05) / 0.55) : 1;
    }
    /* ── 预热：时间线先停在 0（这一帧是全透明的，页面还没变暗），把所有着色器真正画一遍，等画面稳了再开演 ──
       以前一上来就走时间线，头一秒多显卡还在编译、上传贴图，「3」和「2」就在卡顿里过去了。
       顺带量一帧要多久：显卡吃力就把内部渲染倍率降一点（粒子、动作、时长都不变；问候语在最后一步按屏幕原分辨率画，不会糊）。
       Warm-up: hold the timeline at 0 (that frame is fully transparent, the page not dimmed yet), really draw every shader once, and start only when
       frames are steady. It used to run at once, so "3" and "2" went by while the GPU was still compiling and uploading.
       It also times a frame: a struggling GPU gets a lower internal resolution (same particles, motion and length; the
       greeting is drawn at full screen resolution in the last pass, so it stays sharp). */
    var warmN = 0, warmAt = 0, prevNow = 0, steady = 0, cost = 1e9, warmed = false, fence = null, px1 = new Uint8Array(4);
    var WARM_MAX = 3000; /* 这期间页面照常显示、照常能点，不是黑屏等着 / the page stays visible and usable meanwhile */
    function timedDraw() {
      var t1 = performance.now();
      render([1, 1]); /* 实例缓冲还是 0：画了但看不见 / instance buffers are still zero: drawn, not visible */
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px1);
      return performance.now() - t1;
    }
    function warm(now) {
      var clock = performance.now(); /* 页面刚卡过时，回调给的 now 会偏旧，不能拿来计时 / the callback's now is stale after a long stall */
      if (!warmAt) warmAt = clock;
      if (clock - warmAt > WARM_MAX) return true;
      /* 每一遍都放一道栅栏问「画完没有」，不干等，页面不会被卡住。只看回调间隔不够：显卡忙着编译时回调照样准时。
         A fence after every pass, polled rather than waited on, so the page never blocks. Callback spacing alone is not
         enough: callbacks stay on time while the GPU is busy compiling. */
      if (fence) {
        if (gl.getSyncParameter(fence, gl.SYNC_STATUS) !== gl.SIGNALED) { steady = 0; return false; }
        gl.deleteSync(fence); fence = null;
        steady = now - prevNow < 40 ? steady + 1 : 0;
      }
      prevNow = now;
      if (steady >= 12) return true;
      if (steady >= 4 && warmN < 3) { /* 显卡闲下来了才量得准 / time it only once the GPU is idle */
        cost = Math.min(cost, timedDraw());
        if (++warmN === 3 && cost > 12) {
          var k = Math.max(0.6, Math.sqrt(10 / cost));
          rs *= k; RW = Math.max(2, Math.round(W * rs)); RH = Math.max(2, Math.round(H * rs)); uS = S * rs;
          makeTargets();
        }
      }
      render([1, 1]); fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush();
      return false;
    }
    function frame(now) {
      if (stopped) return;
      raf = g.requestAnimationFrame(frame);
      if (!warmed) { warmed = warm(now); last = now; if (warmed && ctx.ready) ctx.ready(); return; }
      if (!last) last = now;
      /* 上限放到 0.1 s：慢机器上也能在框架的 7 s 兜底前播完问候 / cap 0.1 s so slow devices still reach the greeting before the 7 s fallback */
      var dt = Math.min(0.1, Math.max(0, (now - last) / 1000)); last = now;
      advance(dt);
      render(fill());
      if (!finished && (t > T_DONE || (lit && t > (head ? head.t0 + head.dur + 0.18 : 0)))) { finished = true; ctx.done(); }
    }
    function onVis() { last = 0; }
    doc.addEventListener('visibilitychange', onVis);
    raf = g.requestAnimationFrame(frame);

    return function stop() {
      if (stopped) return; stopped = true;
      g.cancelAnimationFrame(raf);
      doc.removeEventListener('visibilitychange', onVis);
      /* 最后一帧留在画布上给框架淡出，之后再释放 GL */
      setTimeout(function () {
        textures.forEach(function (x) { gl.deleteTexture(x); });
        fbos.forEach(function (x) { gl.deleteFramebuffer(x); });
        buffers.forEach(function (x) { gl.deleteBuffer(x); });
        [progScene, progSpark, progSmoke, progDown, progUp, progFinal].forEach(function (p) { gl.deleteProgram(p.p); });
        var lc = gl.getExtension('WEBGL_lose_context'); if (lc) lc.loseContext();
      }, 1000);
    };
  }

  /* ══════════════════════════ 常驻场景 ══════════════════════════ */
  function ambient(ctx) {
    var c = ctx.canvas, x = c.getContext('2d'), W = ctx.w, H = ctx.h, D = ctx.dpr;
    var R = rng(1231), raf = 0, stopped = false, last = 0, acc = 0, t = 0;
    var mobile = W < 760;
    var band = doc.createElement('canvas'), bandH = 0;
    /* 小光点精灵 */
    function sprite(sz, stops) {
      var s = doc.createElement('canvas'); s.width = s.height = sz; var y = s.getContext('2d');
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
    /* 只在露出背景的地方开花：页边、卡片之间的缝、页脚附近；不落在数字和卡片上 */
    function isBg(x, y) {
      if (x < 0 || y < 0 || x >= W || y >= H) return false;
      var e = doc.elementFromPoint(x, y);
      if (!e) return true;
      /* 点到的元素自己没有字，往上到 body 都没有底色 / 底图，才算露出背景 */
      for (var k = 0; k < e.childNodes.length; k++) { var cn = e.childNodes[k]; if (cn.nodeType === 3 && cn.textContent.trim()) return false; }
      if (/^(IMG|SVG|CANVAS|VIDEO|INPUT|BUTTON|svg)$/.test(e.tagName) && !e.classList.contains('fx-amb')) return false;
      for (var n = e; n && n !== doc.body && n !== root; n = n.parentElement) {
        var cs = getComputedStyle(n);
        if (cs.backgroundImage !== 'none') return false;
        var m = /rgba?\(([^)]+)\)/.exec(cs.backgroundColor), al = m ? m[1].split(',') : null;
        if (al && (al.length < 4 || parseFloat(al[3]) > 0.05)) return false;
      }
      return true;
    }
    function newShow(when, force) {
      var x0 = 0, y0 = 0, ok = false;
      for (var tries = 0; tries < 24 && !ok; tries++) {
        var side = R() < 0.5;
        x0 = side ? W * R() * 0.3 : W * (1 - R() * 0.3);
        y0 = H * (0.42 + R() * 0.5);
        ok = isBg(x0, y0) && (isBg(x0, y0 - 14) || isBg(x0 + 10, y0) || isBg(x0 - 10, y0));
      }
      if (!ok && !force) return false;
      var pal = R(), spr = pal < 0.7 ? dotGold : pal < 0.86 ? dotRed : dotViolet;
      var rad = (mobile ? 24 : 30) + R() * (mobile ? 14 : 22), cnt = 34 + (R() * 22 | 0), st = [];
      for (var i = 0; i < cnt; i++) { var a = i / cnt * 6.283 + R() * 0.2, u = 0.82 + R() * 0.18; st.push([Math.cos(a) * u, Math.sin(a) * u * (0.9 + R() * 0.1)]); }
      shows.push({ x: x0, y: y0, r: rad, t0: when, dur: 2.8, st: st, spr: spr, k: 1 });
      return true;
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
      if (t >= nextAt) { nextAt = newShow(t) ? t + 7 + R() * 7 : t + 1.5; }
      shows = shows.filter(function (s) { return t - s.t0 < s.dur; });
    }
    function loop(now) {
      if (stopped) return;
      pace.next();
      if ((g.LQ && g.LQ.busy && g.LQ.busy())) { last = now; return; }   /* 弹窗正在长大时先停 / hold while a popup animates */
      if (root.classList.contains('fx-intro-on') && !root.classList.contains('fx-intro-warm') && t > 1.2) { last = now; return; }   /* 开场整屏盖着，画了也看不见，把显卡让给它 / fully covered by the intro */
      if (!last) last = now;
      var dt = Math.min(0.1, (now - last) / 1000); last = now; acc += dt;
      if (acc < 1 / 31) return;
      step(acc); acc = 0; draw(t, false);
    }
    var pace = pacer(loop);
    buildBand(); makeDust();
    if (ctx.calm) {
      newShow(-0.75, true); draw(0, true);
    } else pace.next();
    ctx.resize(function (m) {
      W = m.w; H = m.h; D = m.dpr; mobile = W < 760; buildBand(); makeDust();
      if (ctx.calm) { shows = []; newShow(-0.75, true); draw(0, true); }
    });
    function onVis() { last = 0; }
    doc.addEventListener('visibilitychange', onVis);
    return function () { stopped = true; pace.stop(); doc.removeEventListener('visibilitychange', onVis); };
  }

  /* ══════════════════════════ 挂饰（整页装扮） ══════════════════════════
     桌面：Logo 金星火花、头像派对帽、铃铛金丝带卷、页头两段暖光灯串（夹着中间的导航胶囊）、提示条角上一朵线描小烟花、
           账户区空白处垂下三颗金星挂饰、选中报价卡顶边一道金光、主图卡左上角金彩带、信号卡右上角星光、下单按钮定时掠过一道光、
           各卡片顶边一道暖金边光、四张卡片外角的金色碎纸、页脚上沿碎纸线 + 页脚下方一整条线描烟花与城市天际线。
     手机：上面能放下的照样放；另有底栏上沿一串小灯、搜索圆钮一粒星。
     全部 pointer-events:none，不盖数字和文字，不改宿主尺寸和布局；开场时藏着，开场结束后错落浮现；减少动效时不动。 */
  var CSS = '' +
    '.fx-piece.' + P + 'pc{position:absolute!important}' + /* 底栏是 .lq-track，它会把子元素都改成 relative，挂饰会挤进排版 */
    /* 藏着时用 .001 而不是 0：完全透明的浏览器不画，等开场收尾、火花飞向 Logo 时才第一次画，显卡临时编译，那一下会卡近一秒。
       Hidden at .001, not 0: fully transparent layers are never drawn, so they were first painted just as the spark flew to the
       logo, and compiling them on the spot froze the screen for close to a second. */
    '.' + P + 'pc{opacity:.001;transform:translateY(-5px) scale(.94);transition:opacity .8s cubic-bezier(.2,.7,.3,1) var(--d,0ms),transform 1s cubic-bezier(.2,.9,.25,1.15) var(--d,0ms)}' +
    'html.' + P + 'on .' + P + 'pc{opacity:1;transform:none}' +
    'html.fx-intro-on .' + P + 'pc *{animation-play-state:paused!important}' + /* 开场盖着时看不见，先不动 / covered by the intro */
    '.' + P + 'pc .' + P + 'i{display:block;width:100%;height:100%}' +
    '.' + P + 'pc svg{display:block;width:100%;height:100%;overflow:visible}' +
    '@keyframes ' + P + 'tw{0%,100%{transform:scale(.8) rotate(0deg);opacity:.75}45%{transform:scale(1.06) rotate(12deg);opacity:1}60%{transform:scale(.92) rotate(16deg);opacity:.9}}' +
    '@keyframes ' + P + 'fly{0%{opacity:0;transform:translate(0,0) scale(1)}8%{opacity:1}40%{opacity:0;transform:translate(var(--dx),var(--dy)) scale(.4)}100%{opacity:0}}' +
    '@keyframes ' + P + 'sway{0%,100%{transform:rotate(-4deg)}50%{transform:rotate(4deg)}}' +
    '@keyframes ' + P + 'bulb{0%,100%{opacity:.5}50%{opacity:1}}' +
    '@keyframes ' + P + 'glint{0%,72%{transform:translateX(-140%) skewX(-18deg)}100%{transform:translateX(330%) skewX(-18deg)}}' +
    '@keyframes ' + P + 'bloom{0%,100%{transform:scale(.9);opacity:.5}50%{transform:scale(1);opacity:1}}' +
    '@keyframes ' + P + 'glow{0%,100%{opacity:.6}50%{opacity:1}}' +
    '@keyframes ' + P + 'ignite{0%{transform:scale(2.4) rotate(-20deg);filter:brightness(1.8)}100%{transform:scale(.9) rotate(10deg);filter:none}}' +
    '.' + P + 'star{transform-box:fill-box;transform-origin:center;animation:' + P + 'tw 3.6s ease-in-out infinite}' +
    '.' + P + 'fly{opacity:0;animation:' + P + 'fly 3.6s cubic-bezier(.2,.7,.3,1) infinite}' +
    'html.' + P + 'lit .' + P + 'spark .' + P + 'star{animation:' + P + 'ignite 1.6s cubic-bezier(.2,.7,.3,1) 1}' +
    '.' + P + 'hat .' + P + 'i{transform:rotate(22deg);transform-origin:50% 100%}' +
    '.' + P + 'curl .' + P + 'i{transform-origin:53% 0;animation:' + P + 'sway 5.2s ease-in-out infinite}' +
    '.' + P + 'bulb{animation:' + P + 'bulb 2.6s ease-in-out infinite;animation-delay:var(--bd,0s)}' +
    '.' + P + 'orn{transform-box:view-box;animation:' + P + 'sway 6s ease-in-out infinite;animation-delay:var(--sd,0s)}' +
    '.' + P + 'bl{transform-box:fill-box;transform-origin:center;animation:' + P + 'bloom 6s ease-in-out infinite;animation-delay:var(--bd,0s)}' +
    '.' + P + 'rim{height:14px}' +
    '.' + P + 'rim i{position:absolute;left:0;right:0;display:block}' +
    '.' + P + 'rim .' + P + 'r1{top:0;height:1px;background:linear-gradient(90deg,rgba(230,185,100,0),rgba(244,206,130,.5) 30%,rgba(255,232,180,.7) 50%,rgba(244,206,130,.5) 70%,rgba(230,185,100,0))}' +
    '.' + P + 'rim .' + P + 'r2{top:1px;height:12px;background:radial-gradient(60% 100% at 50% 0,rgba(240,190,110,.11),rgba(240,190,110,0));animation:' + P + 'glow 7s ease-in-out infinite}' +
    '.' + P + 'glintw{border-radius:inherit;overflow:hidden;inset:0}' +
    '.' + P + 'glintw i{position:absolute;top:0;bottom:0;left:0;width:34%;display:block;background:linear-gradient(90deg,rgba(255,240,210,0),rgba(255,240,210,.22) 50%,rgba(255,240,210,0));animation:' + P + 'glint 7.5s cubic-bezier(.45,0,.3,1) infinite 2s}' +
    '.' + P + 'line i{position:absolute;display:block;border-radius:1px}' +
    '.' + P + 'line .' + P + 'hl{left:0;right:0;top:6px;height:1px;background:linear-gradient(90deg,rgba(214,170,90,0),rgba(236,200,130,.42) 20%,rgba(255,226,170,.55) 50%,rgba(236,200,130,.42) 80%,rgba(214,170,90,0))}' +
    '.' + P + 'line .' + P + 'cf{animation:' + P + 'glow 4.8s ease-in-out infinite}' +
    'html.lq-calm .' + P + 'pc,html.lq-calm .' + P + 'pc *{animation:none!important;transition:none!important}' +
    'html.lq-calm .' + P + 'fly{opacity:0}';

  var uid = 0;
  function gid(s) { return P + s + (++uid); }
  function f2(x) { return Math.round(x * 100) / 100; }
  var GOLDG = '<stop offset="0" stop-color="#fff6dc"/><stop offset=".5" stop-color="#f3cf86"/><stop offset="1" stop-color="#c58d2f"/>';

  /* 四角星（亮金） */
  function star4(cx, cy, R, fill, cls, style) {
    var r = R * 0.16;
    return '<path class="' + (cls || '') + '" style="' + (style || '') + '" d="M' + f2(cx) + ' ' + f2(cy - R) + ' L' + f2(cx + r) + ' ' + f2(cy - r) + ' L' + f2(cx + R) + ' ' + f2(cy) + ' L' + f2(cx + r) + ' ' + f2(cy + r) +
      ' L' + f2(cx) + ' ' + f2(cy + R) + ' L' + f2(cx - r) + ' ' + f2(cy + r) + ' L' + f2(cx - R) + ' ' + f2(cy) + ' L' + f2(cx - r) + ' ' + f2(cy - r) + ' Z" fill="' + fill + '"/>';
  }
  /* 五角星（切面：每个角一半亮一半暗，像打磨过的金片） */
  function star5(cx, cy, R, lite, dark) {
    var r = R * 0.45, a = '', b = '';
    for (var k = 0; k < 5; k++) {
      var t = -Math.PI / 2 + k * Math.PI * 2 / 5, tl = t - Math.PI / 5, tr = t + Math.PI / 5;
      var px = cx + Math.cos(t) * R, py = cy + Math.sin(t) * R;
      var lx = cx + Math.cos(tl) * r, ly = cy + Math.sin(tl) * r, rx = cx + Math.cos(tr) * r, ry = cy + Math.sin(tr) * r;
      a += 'M' + f2(cx) + ' ' + f2(cy) + 'L' + f2(lx) + ' ' + f2(ly) + 'L' + f2(px) + ' ' + f2(py) + 'Z';
      b += 'M' + f2(cx) + ' ' + f2(cy) + 'L' + f2(px) + ' ' + f2(py) + 'L' + f2(rx) + ' ' + f2(ry) + 'Z';
    }
    return '<path d="' + a + '" fill="' + lite + '"/><path d="' + b + '" fill="' + dark + '"/>';
  }

  function sparkSvg() {
    var a = gid('g'), b = gid('h');
    return '<svg viewBox="0 0 20 20" xmlns="http://www.w3.org/2000/svg">' +
      '<defs><radialGradient id="' + a + '"><stop offset="0" stop-color="#fff8e6"/><stop offset=".35" stop-color="#ffd98f" stop-opacity=".9"/><stop offset="1" stop-color="#f0a83c" stop-opacity="0"/></radialGradient>' +
      '<linearGradient id="' + b + '" x1="0" y1="0" x2="1" y2="1">' + GOLDG + '</linearGradient></defs>' +
      '<g class="' + P + 'star"><circle cx="10" cy="10" r="5.6" fill="url(#' + a + ')" opacity=".6"/>' +
      star4(10, 10, 7, 'url(#' + b + ')') +
      '<g transform="rotate(45 10 10)">' + star4(10, 10, 3.8, '#fffaf0') + '</g>' +
      '<circle cx="10" cy="10" r="1.05" fill="#fff"/></g>' +
      '<circle class="' + P + 'fly" style="--dx:7px;--dy:-6px" cx="10" cy="10" r=".7" fill="#ffe3a8"/>' +
      '<circle class="' + P + 'fly" style="--dx:-6px;--dy:-7px;animation-delay:1.2s" cx="10" cy="10" r=".6" fill="#fff1cf"/>' +
      '<circle class="' + P + 'fly" style="--dx:8px;--dy:5px;animation-delay:2.4s" cx="10" cy="10" r=".55" fill="#ffd27a"/>' +
      '</svg>';
  }
  function hatSvg() {
    var a = gid('a'), b = gid('b'), c = gid('c');
    return '<span class="' + P + 'i"><svg viewBox="0 0 15 18" xmlns="http://www.w3.org/2000/svg">' +
      '<defs><linearGradient id="' + a + '" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#8a5a1a"/><stop offset=".35" stop-color="#f6d58e"/><stop offset=".55" stop-color="#fff2cf"/><stop offset=".8" stop-color="#d9a64b"/><stop offset="1" stop-color="#8d5f20"/></linearGradient>' +
      '<clipPath id="' + b + '"><path d="M7.5 2.6 L13.2 16.2 Q7.5 18.1 1.8 16.2 Z"/></clipPath>' +
      '<radialGradient id="' + c + '"><stop offset="0" stop-color="#fff"/><stop offset=".4" stop-color="#ffe2a0"/><stop offset="1" stop-color="#f0a83c" stop-opacity="0"/></radialGradient></defs>' +
      '<path d="M7.5 2.6 L13.2 16.2 Q7.5 18.1 1.8 16.2 Z" fill="url(#' + a + ')"/>' +
      '<g clip-path="url(#' + b + ')" stroke="#7a4c14" stroke-opacity=".55" stroke-width=".7" fill="none"><path d="M0 9 L15 5.5 M0 13 L15 9.5 M0 17 L15 13.5"/></g>' +
      '<g clip-path="url(#' + b + ')" stroke="#fff4d6" stroke-opacity=".5" stroke-width=".35" fill="none"><path d="M0 9.6 L15 6.1 M0 13.6 L15 10.1"/></g>' +
      '<g clip-path="url(#' + b + ')" fill="#fff3d2" opacity=".75"><circle cx="5.6" cy="11.4" r=".45"/><circle cx="9.4" cy="14.4" r=".4"/><circle cx="8.2" cy="7.6" r=".35"/></g>' +
      '<path d="M1.8 16.2 Q7.5 18.1 13.2 16.2" fill="none" stroke="#fff0c8" stroke-width=".7" stroke-linecap="round" opacity=".9"/>' +
      '<path d="M7.5 2.6 L3.2 13" stroke="#fffbe9" stroke-width=".4" opacity=".6"/>' +
      '<g class="' + P + 'star"><circle cx="7.5" cy="2.6" r="2.6" fill="url(#' + c + ')"/>' + star4(7.5, 2.6, 2.4, '#fffaf0') + '</g>' +
      '</svg></span>';
  }
  /* 金丝带卷：一段渐收的螺旋，前半圈亮、后半圈暗 */
  function curlSvg() {
    var a = gid('r'), turns = 3.1, steps = 180, segs = [], cur = null, curF = null, px = 0, py = 0;
    for (var i = 0; i <= steps; i++) {
      var u = i / steps, th = u * turns * 6.2832 + 1.2, r = 3.3 - 1.7 * u;
      var x = 8 + r * Math.cos(th) + u * 1.2, y = 2.2 + 15.6 * u + r * 0.38 * Math.sin(th);
      var fr = Math.sin(th) > 0;
      if (fr !== curF) { if (cur) segs.push(cur); cur = { f: fr, d: i ? 'M' + px.toFixed(2) + ' ' + py.toFixed(2) : '' }; curF = fr; }
      cur.d += (cur.d ? ' L' : 'M') + x.toFixed(2) + ' ' + y.toFixed(2);
      px = x; py = y;
    }
    segs.push(cur);
    var back = '', front = '';
    segs.forEach(function (sg) { if (sg.f) front += '<path d="' + sg.d + '"/>'; else back += '<path d="' + sg.d + '"/>'; });
    return '<span class="' + P + 'i"><svg viewBox="0 0 16 20" xmlns="http://www.w3.org/2000/svg">' +
      '<defs><linearGradient id="' + a + '" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#a7752a"/><stop offset=".4" stop-color="#f7dc9c"/><stop offset=".6" stop-color="#fff4d8"/><stop offset="1" stop-color="#b5832f"/></linearGradient></defs>' +
      '<path d="M8.5 0 Q8.4 1.8 9.2 3.3" fill="none" stroke="#d9ab5a" stroke-width=".75" stroke-linecap="round"/>' +
      '<g fill="none" stroke="#6a4514" stroke-width=".85" stroke-linecap="round" opacity=".85">' + back + '</g>' +
      '<g fill="none" stroke="url(#' + a + ')" stroke-width="1.3" stroke-linecap="round">' + front + '</g>' +
      '<g fill="none" stroke="#fffbea" stroke-width=".3" stroke-linecap="round" opacity=".7" transform="translate(0 -.35)">' + front + '</g>' +
      '</svg></span>';
  }
  function tinyStarSvg() {
    var a = gid('t');
    return '<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><defs><radialGradient id="' + a + '"><stop offset="0" stop-color="#ffe6b0" stop-opacity=".7"/><stop offset="1" stop-color="#f0a83c" stop-opacity="0"/></radialGradient></defs>' +
      '<g class="' + P + 'star"><circle cx="5" cy="5" r="3.6" fill="url(#' + a + ')"/>' + star4(5, 5, 4, '#f6d590') + '<circle cx="5" cy="5" r=".7" fill="#fff"/></g></svg>';
  }
  /* 一串暖光小灯：金线垂成几段弧，灯泡挂在线上，各自呼吸 */
  function lightsSvg(w, h, R, opt) {
    opt = opt || {};
    var a = gid('w'), b = gid('bb'), c = gid('bg');
    var top = opt.top == null ? 3 : opt.top, dip = opt.dip == null ? h * 0.5 : opt.dip, span = opt.span || 150, gap = opt.gap || 21;
    var n = Math.max(1, Math.round(w / span)), sw = w / n, wire = '', bulbs = '';
    for (var k = 0; k < n; k++) {
      var x0 = k * sw, x1 = x0 + sw, cx = (x0 + x1) / 2, cy = top + dip * 2;
      wire += 'M' + f2(x0) + ' ' + top + ' Q' + f2(cx) + ' ' + f2(cy) + ' ' + f2(x1) + ' ' + top + ' ';
      var cnt = Math.max(2, Math.round(sw / gap));
      for (var j = 1; j < cnt; j++) {
        var u = j / cnt, x = (1 - u) * (1 - u) * x0 + 2 * u * (1 - u) * cx + u * u * x1, y = (1 - u) * (1 - u) * top + 2 * u * (1 - u) * cy + u * u * top;
        var warm = R() < 0.82, gl = warm ? 'url(#' + c + ')' : 'url(#' + c + 'v)';
        bulbs += '<g transform="translate(' + f2(x) + ' ' + f2(y) + ') rotate(' + f2((u - 0.5) * -24) + ')">' +
          '<circle class="' + P + 'bulb" style="--bd:' + f2(R() * 2.6) + 's" cx="0" cy="4.6" r="6.2" fill="' + gl + '"/>' +
          '<rect x="-.9" y=".2" width="1.8" height="1.6" rx=".4" fill="#c99a4a"/>' +
          '<ellipse cx="0" cy="4.1" rx="1.7" ry="2.4" fill="url(#' + b + (warm ? '' : 'v') + ')"/>' +
          '<ellipse cx="-.55" cy="3.3" rx=".45" ry=".8" fill="#fff" opacity=".8"/></g>';
      }
    }
    return '<svg viewBox="0 0 ' + f2(w) + ' ' + h + '" xmlns="http://www.w3.org/2000/svg">' +
      '<defs><linearGradient id="' + a + '" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#b88a3c" stop-opacity=".2"/><stop offset=".1" stop-color="#d9b06a"/><stop offset=".9" stop-color="#d9b06a"/><stop offset="1" stop-color="#b88a3c" stop-opacity=".2"/></linearGradient>' +
      '<radialGradient id="' + b + '" cx=".38" cy=".3" r=".8"><stop offset="0" stop-color="#fffaf0"/><stop offset=".45" stop-color="#ffd98a"/><stop offset="1" stop-color="#c9822a"/></radialGradient>' +
      '<radialGradient id="' + b + 'v" cx=".38" cy=".3" r=".8"><stop offset="0" stop-color="#fbf9ff"/><stop offset=".45" stop-color="#d9d2ff"/><stop offset="1" stop-color="#8f80e8"/></radialGradient>' +
      '<radialGradient id="' + c + '"><stop offset="0" stop-color="#ffc874" stop-opacity=".55"/><stop offset="1" stop-color="#ffb04a" stop-opacity="0"/></radialGradient>' +
      '<radialGradient id="' + c + 'v"><stop offset="0" stop-color="#c9beff" stop-opacity=".45"/><stop offset="1" stop-color="#9284ff" stop-opacity="0"/></radialGradient></defs>' +
      '<path d="' + wire + '" fill="none" stroke="url(#' + a + ')" stroke-width=".8" stroke-linecap="round"/>' + bulbs + '</svg>';
  }
  /* 三颗垂挂的金星：细线、小金珠、切面五角星，各自慢慢摆 */
  function ornamentsSvg(w, h) {
    var l = gid('l'), d = gid('d'), gw = gid('o');
    var items = [[w * 0.18, h * 0.52, 9.5, 0], [w * 0.5, h * 0.8, 12.5, 1.7], [w * 0.82, h * 0.4, 8, 3.1]], s = '';
    items.forEach(function (it, k) {
      var x = it[0], y = it[1], r = it[2];
      var beads = '';
      for (var j = 1; j <= 3; j++) beads += '<circle cx="' + f2(x) + '" cy="' + f2((y - r) * j / 4) + '" r=".9" fill="url(#' + l + ')"/>';
      s += '<g class="' + P + 'orn" style="transform-origin:' + f2(x) + 'px 0px;--sd:' + (-it[3]) + 's">' +
        '<line x1="' + f2(x) + '" y1="0" x2="' + f2(x) + '" y2="' + f2(y - r * 0.9) + '" stroke="#d9b06a" stroke-opacity=".6" stroke-width=".6"/>' + beads +
        '<circle cx="' + f2(x) + '" cy="' + f2(y) + '" r="' + f2(r * 1.9) + '" fill="url(#' + gw + ')"/>' +
        star5(x, y, r, 'url(#' + l + ')', 'url(#' + d + ')') +
        '<path d="M' + f2(x) + ' ' + f2(y - r) + 'L' + f2(x) + ' ' + f2(y) + '" stroke="#fff8e2" stroke-width=".35" opacity=".6"/>' +
        (k === 1 ? star4(x + r * 0.55, y - r * 0.55, r * 0.5, '#fffaf0', P + 'star', 'animation-duration:4.2s') : '') +
        '</g>';
    });
    return '<svg viewBox="0 0 ' + f2(w) + ' ' + h + '" xmlns="http://www.w3.org/2000/svg"><defs>' +
      '<linearGradient id="' + l + '" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff4d6"/><stop offset=".55" stop-color="#f0c674"/><stop offset="1" stop-color="#c38a34"/></linearGradient>' +
      '<linearGradient id="' + d + '" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#d8a352"/><stop offset="1" stop-color="#7c5219"/></linearGradient>' +
      '<radialGradient id="' + gw + '"><stop offset="0" stop-color="#ffcf80" stop-opacity=".22"/><stop offset="1" stop-color="#ffb04a" stop-opacity="0"/></radialGradient></defs>' + s + '</svg>';
  }
  /* 角上的彩带（金、香槟、深红）从卡片角上卷出来，点缀几片碎纸 */
  function streamersSvg() {
    var a = gid('s'), b = gid('s');
    return '<span class="' + P + 'i"><svg viewBox="0 0 80 48" xmlns="http://www.w3.org/2000/svg"><defs>' +
      '<linearGradient id="' + a + '" x1="0" y1="0" x2="1" y2="1">' + GOLDG + '</linearGradient>' +
      '<linearGradient id="' + b + '" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#7d1418"/><stop offset=".5" stop-color="#c8333a"/><stop offset="1" stop-color="#7d1418"/></linearGradient></defs>' +
      '<path d="M30 16 C 24 6, 15 22, 10 12 S 1 10, 2 20" fill="none" stroke="#5a3a12" stroke-width="2" stroke-linecap="round" opacity=".45"/>' +
      '<path d="M30 16 C 24 6, 15 22, 10 12 S 1 10, 2 20" fill="none" stroke="url(#' + a + ')" stroke-width="1.4" stroke-linecap="round"/>' +
      '<path d="M32 15 C 38 4, 47 17, 55 8 S 66 4, 70 11 S 76 15, 79 9" fill="none" stroke="url(#' + a + ')" stroke-width="1.2" stroke-linecap="round" opacity=".9"/>' +
      '<path d="M29 18 C 26 26, 35 30, 28 37 S 24 45, 29 47" fill="none" stroke="url(#' + b + ')" stroke-width="1.2" stroke-linecap="round" opacity=".9"/>' +
      '<circle cx="30.5" cy="16.5" r="2.1" fill="url(#' + a + ')"/><circle cx="30" cy="15.9" r=".7" fill="#fffaf0" opacity=".85"/>' +
      '<rect x="41" y="18" width="3" height="1.2" rx=".4" fill="#f3d08a" transform="rotate(35 42 18)"/>' +
      '<rect x="18" y="27" width="2.6" height="1.1" rx=".4" fill="#e2b25e" transform="rotate(-25 19 27)"/>' +
      '<circle cx="47" cy="25" r=".9" fill="#fff0c9"/><circle cx="14" cy="33" r=".8" fill="#9284ff" opacity=".85"/>' +
      star4(36, 12, 3.2, '#fff6dc', P + 'star', 'animation-duration:4.6s') +
      '</svg></span>';
  }
  /* 卡片外角的金色碎纸 */
  function confettiCornerSvg(seed, flip) {
    var r = rng(seed), s = '', cols = ['#f3d08a', '#e2b25e', '#fff0c9', '#c99036', '#f3d08a'];
    for (var i = 0; i < 13; i++) {
      var ang = r() * Math.PI / 2, dist = 6 + r() * 26, x = 4 + Math.cos(ang) * dist * 1.5, y = 4 + Math.sin(ang) * dist * 0.75;
      var col = i === 5 ? '#b8242a' : i === 9 ? '#9284ff' : cols[(r() * 5) | 0], sh = r(), op = (0.55 + r() * 0.45).toFixed(2);
      if (sh < 0.45) s += '<rect x="' + f2(x) + '" y="' + f2(y) + '" width="' + f2(2.4 + r() * 1.8) + '" height="1.1" rx=".35" fill="' + col + '" opacity="' + op + '" transform="rotate(' + ((r() * 180) | 0) + ' ' + f2(x) + ' ' + f2(y) + ')"/>';
      else if (sh < 0.75) s += '<circle cx="' + f2(x) + '" cy="' + f2(y) + '" r="' + f2(0.7 + r() * 0.5) + '" fill="' + col + '" opacity="' + op + '"/>';
      else if (sh < 0.9) s += '<path d="M' + f2(x) + ' ' + f2(y) + ' q 1.5 -1.6 3 0 t 3 0" fill="none" stroke="' + col + '" stroke-width=".8" stroke-linecap="round" opacity="' + op + '"/>';
      else s += star4(x, y, 2.6, '#fff6dc', P + 'star', 'animation-delay:' + f2(r() * 3) + 's');
    }
    return '<svg viewBox="0 0 56 30" xmlns="http://www.w3.org/2000/svg"' + (flip ? ' style="transform:scaleX(-1)"' : '') + '>' + s + '</svg>';
  }
  /* 三颗错落的星光（信号卡角上、按钮边上） */
  function clusterSvg() {
    var a = gid('c');
    return '<svg viewBox="0 0 28 28" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="' + a + '" x1="0" y1="0" x2="1" y2="1">' + GOLDG + '</linearGradient></defs>' +
      star4(15, 13, 8, 'url(#' + a + ')', P + 'star') +
      star4(6, 21, 3.6, '#fff1cf', P + 'star', 'animation-delay:1.1s') +
      star4(23, 4, 2.8, '#ffe2a0', P + 'star', 'animation-delay:2.3s') + '</svg>';
  }
  /* 线描烟花 */
  function burstG(cx, cy, rad, rays, seed, grad, cls, delay) {
    var r = rng(seed), s = '';
    for (var i = 0; i < rays; i++) {
      var a = i / rays * 6.2832 + r() * 0.08, l1 = rad * (0.22 + r() * 0.08), l2 = rad * (0.75 + r() * 0.25);
      var x1 = cx + Math.cos(a) * l1, y1 = cy + Math.sin(a) * l1, x2 = cx + Math.cos(a) * l2, y2 = cy + Math.sin(a) * l2 + rad * 0.06 * (l2 / rad);
      s += '<line x1="' + f2(x1) + '" y1="' + f2(y1) + '" x2="' + f2(x2) + '" y2="' + f2(y2) + '"/>';
      if (i % 2 === 0) s += '<circle cx="' + f2(x2) + '" cy="' + f2(y2) + '" r=".75" fill="#fff0c9" stroke="none"/>';
    }
    return '<g class="' + (cls || '') + '" style="--bd:' + delay + 's" stroke="url(#' + grad + ')" stroke-width=".7" stroke-linecap="round" fill="none">' + s +
      '<circle cx="' + f2(cx) + '" cy="' + f2(cy) + '" r="1.1" fill="#fff6dc" stroke="none"/></g>';
  }
  function burstSvg(sz, seed) {
    var g = gid('f');
    return '<svg viewBox="0 0 ' + sz + ' ' + sz + '" xmlns="http://www.w3.org/2000/svg"><defs><radialGradient id="' + g + '" gradientUnits="userSpaceOnUse" cx="' + sz / 2 + '" cy="' + sz / 2 + '" r="' + sz / 2 + '">' +
      '<stop offset="0" stop-color="#f3cf86" stop-opacity="0"/><stop offset=".4" stop-color="#f3cf86" stop-opacity=".55"/><stop offset="1" stop-color="#fff2cf"/></radialGradient></defs>' +
      burstG(sz / 2, sz / 2, sz / 2 - 1, 16, seed, g, P + 'bl', 0) + '</svg>';
  }
  /* 页脚整条：线描烟花 + 天际线 + 一行小字 */
  function footBandSvg(w, h, mobile) {
    var R = rng(1231 + Math.round(w)), defs = '', s = '', i;
    var cx0 = w / 2, keep = mobile ? 0 : 120;
    var spots = mobile ? [[0.14, 0.34, 15], [0.5, 0.26, 19], [0.86, 0.38, 13]] : [[0.05, 0.4, 16], [0.16, 0.28, 24], [0.3, 0.42, 14], [0.7, 0.36, 18], [0.83, 0.26, 26], [0.95, 0.42, 13]];
    spots.forEach(function (sp, k) {
      var x = sp[0] * w, y = sp[1] * h, rad = sp[2];
      if (!mobile && Math.abs(x - cx0) < keep) return;
      var g = gid('f');
      defs += '<radialGradient id="' + g + '" gradientUnits="userSpaceOnUse" cx="' + f2(x) + '" cy="' + f2(y) + '" r="' + rad + '"><stop offset="0" stop-color="#f3cf86" stop-opacity="0"/><stop offset=".45" stop-color="' + (k === 3 ? '#b9adff' : '#f0c674') + '" stop-opacity=".5"/><stop offset="1" stop-color="' + (k === 3 ? '#e4dfff' : '#fff0c9') + '"/></radialGradient>';
      s += burstG(x, y, rad, 14 + (k % 3) * 4, 300 + k, g, P + 'bl', f2(k * 1.3));
    });
    /* 天际线 */
    var base = h - 2, x = 0, path = 'M0 ' + base, wins = '';
    while (x < w) {
      var bw = 7 + R() * 16, side = Math.min(1, Math.abs(x / w - 0.5) * 2.2), bh = (4 + Math.pow(R(), 1.6) * 22) * (0.45 + 0.55 * side);
      path += ' L' + f2(x) + ' ' + f2(base - bh) + ' L' + f2(x + bw) + ' ' + f2(base - bh);
      for (i = 0; i < 3; i++) if (R() < 0.5 && bh > 7) wins += '<rect x="' + f2(x + 2 + R() * (bw - 4)) + '" y="' + f2(base - bh + 2 + R() * (bh - 4)) + '" width=".9" height=".9" fill="#ffd590" opacity="' + (0.25 + R() * 0.45).toFixed(2) + '"/>';
      x += bw + (R() < 0.25 ? R() * 5 : 0.5);
    }
    path += ' L' + f2(w) + ' ' + base;
    var sk = gid('k'), hz = gid('z');
    defs += '<linearGradient id="' + sk + '" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#d9b06a" stop-opacity="0"/><stop offset=".15" stop-color="#d9b06a" stop-opacity=".38"/><stop offset=".85" stop-color="#d9b06a" stop-opacity=".38"/><stop offset="1" stop-color="#d9b06a" stop-opacity="0"/></linearGradient>' +
      '<linearGradient id="' + hz + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e0a050" stop-opacity="0"/><stop offset="1" stop-color="#e0a050" stop-opacity=".07"/></linearGradient>';
    var text = mobile ? '' : '<text x="' + f2(cx0) + '" y="' + f2(h * 0.42) + '" text-anchor="middle" font-family="Archivo, sans-serif" font-size="10.5" letter-spacing="4.2" fill="#e9c98c" opacity=".62">HAPPY NEW YEAR · ' + YEAR + '</text>' +
      star4(cx0, h * 0.42 - 16, 4, '#f6d590', P + 'star');
    if (mobile) text = '<text x="' + f2(cx0) + '" y="' + f2(h * 0.62) + '" text-anchor="middle" font-family="Archivo, sans-serif" font-size="9.5" letter-spacing="3.4" fill="#e9c98c" opacity=".6">HAPPY NEW YEAR · ' + YEAR + '</text>';
    return '<svg viewBox="0 0 ' + f2(w) + ' ' + h + '" xmlns="http://www.w3.org/2000/svg"><defs>' + defs + '</defs>' +
      '<rect x="0" y="' + (h * 0.45) + '" width="' + f2(w) + '" height="' + (h * 0.55) + '" fill="url(#' + hz + ')"/>' +
      s + '<path d="' + path + '" fill="#000" fill-opacity=".35" stroke="url(#' + sk + ')" stroke-width=".7" stroke-linejoin="round"/>' + wins + text + '</svg>';
  }
  function confettiHtml() {
    var r = rng(2027), html = '<i class="' + P + 'hl"></i>';
    var cols = ['#f3d08a', '#e2b25e', '#fff0c9', '#c99036', '#f3d08a', '#b8242a', '#9284ff'];
    for (var i = 0; i < 30; i++) {
      var left = (2 + i * 96 / 30 + (r() - 0.5) * 2.4).toFixed(2), top = (6 + (r() - 0.5) * 8).toFixed(1);
      var col = i % 9 === 4 ? cols[5] : i % 11 === 7 ? cols[6] : cols[(r() * 5) | 0];
      var shape = r(), st, op = (0.5 + r() * 0.45).toFixed(2);
      if (shape < 0.5) st = 'width:' + (2.8 + r() * 1.8).toFixed(1) + 'px;height:1.2px;transform:translateY(-50%) rotate(' + ((r() * 160) | 0) + 'deg)';
      else if (shape < 0.8) st = 'width:1.8px;height:1.8px;border-radius:50%;transform:translateY(-50%)';
      else st = 'width:2.2px;height:2.2px;transform:translateY(-50%) rotate(45deg)';
      html += '<i class="' + (r() < 0.35 ? P + 'cf' : '') + '" style="left:' + left + '%;top:' + top + 'px;background:' + col + ';opacity:' + op + ';' + st + (r() < 0.5 ? ';animation-delay:' + (r() * 4).toFixed(2) + 's' : '') + '"></i>';
    }
    return html;
  }

  /* 挂饰。外壳（Logo、头像、铃铛、页头灯串、页脚、手机底栏和搜索钮）每页都有；仪表盘另有整页装扮，其他页面轻轻点几处。
     页面内容是异步画出来的（骨架屏、数据加载、页内切页签），所以内容部分跟着 main 的变化节流后重挂。
     Ornaments. The shell pieces appear on every page; the dashboard gets the full dressing, other pages a light touch.
     Page content renders asynchronously (skeletons, data, in-page tabs), so the content part is re-hung, throttled,
     whenever <main> changes. */
  function decor(api) {
    var style = doc.createElement('style'); style.id = P + 'style'; style.textContent = CSS; doc.head.appendChild(style);
    var pieces = [], mobile = g.innerWidth < 760, raf = 0, dead = false, safeCache = [], relHosts = [];
    var page = String(api.page || g.location.pathname || '');
    var chartPage = /^\/(charts|orders)(\/|$)/.test(page);
    function q(s) { return doc.querySelector(s); }
    function qa(s) { return Array.prototype.slice.call(doc.querySelectorAll(s)); }
    function vis(e) { if (!e) return false; var r = e.getBoundingClientRect(); return r.width > 4 && r.height > 4 && getComputedStyle(e).visibility !== 'hidden'; }
    function first(sel, root0) { var l = (root0 || doc).querySelectorAll(sel); for (var i = 0; i < l.length; i++) if (vis(l[i]) && !l[i].closest('.fx-piece')) return l[i]; return null; }
    /* 专业版终端：只留外壳上看得见的几件，页面里一样不挂 / pro terminal: shell pieces only */
    function proMode() {
      if (!/^\/charts(\/|$)/.test(page)) return false;
      if (/[?&](mode|view)=pro\b/.test(g.location.search)) return true;
      return !!q('.term-shell.pt'); /* ChartsPage 专业版外壳 term-shell 带 pt 类 / the pro shell carries .pt */
    }
    /* 挂载点：宿主本身是定位元素就挂在它上面；宿主是 static 且里面有依赖外层定位的绝对定位子元素时，改挂到外层，免得改了它们的参照 */
    function safeMount(t) {
      for (var i = 0; i < safeCache.length; i++) if (safeCache[i][0] === t) return safeCache[i][1];
      var m = t;
      if (getComputedStyle(t).position === 'static') {
        var all = t.querySelectorAll('*');
        for (var k = 0; k < all.length; k++) {
          var e = all[k], ps = getComputedStyle(e).position;
          if ((ps === 'absolute') && e.offsetParent && !t.contains(e.offsetParent)) { m = t.offsetParent || doc.body; break; }
        }
      }
      safeCache.push([t, m]); return m;
    }
    function rel(t, m) {
      var a = t.getBoundingClientRect(), b = m.getBoundingClientRect();
      return { l: a.left - b.left - m.clientLeft, t: a.top - b.top - m.clientTop, w: a.width, h: a.height, vis: a.width > 0 && a.height > 0 };
    }
    function add(target, mount, html, cls, pos) {
      if (!target || !mount) return null;
      /* 框架会把 static 的宿主改成 relative；记下来，收的时候还原 / the framework makes a static host relative; undo on removal */
      if (getComputedStyle(mount).position === 'static' && !mount.style.position && relHosts.indexOf(mount) < 0) relHosts.push(mount);
      var s = api.add(mount, html, P + 'pc ' + P + cls);
      if (!s) return null;
      var p = { el: s, t: target, m: mount, pos: pos, cls: cls };
      pieces.push(p); return p;
    }
    function restoreHosts() {
      relHosts = relHosts.filter(function (h) {
        for (var i = 0; i < pieces.length; i++) if (pieces[i].m === h) return true;
        if (h.style.position === 'relative') h.style.position = '';
        return false;
      });
    }
    function setBox(el, b) {
      el.style.left = Math.round(b.l) + 'px'; el.style.top = Math.round(b.t) + 'px';
      if (b.w != null) el.style.width = Math.round(b.w) + 'px';
      if (b.h != null) el.style.height = Math.round(b.h) + 'px';
      el.style.display = b.hide ? 'none' : '';
    }
    function place() {
      raf = 0; if (dead) return;
      var pro = proMode();
      pieces.forEach(function (p) {
        if (p.retarget) { var nt = p.retarget(); if (nt) p.t = nt; }
        if (!p.t.isConnected) { p.el.style.display = 'none'; return; }
        var r = rel(p.t, p.m);
        if (!r.vis) { p.el.style.display = 'none'; return; }
        /* 专业版终端会整屏盖住页头：宿主被盖住时外壳上的小件也收起 / the pro terminal covers the site shell */
        if (pro && covered(p.t)) { p.el.style.display = 'none'; return; }
        var b = p.pos(r, p);
        if (b && !b.hide && AVOID.test(p.cls)) {
          /* 结果按位置缓存：同一位置只在整块进入视口时量一次 / cached per position, measured once fully on screen */
          var key = [Math.round(b.l), Math.round(b.t), Math.round(b.w || 0), Math.round(b.h || 0), Math.round(r.l), Math.round(r.t)].join(',');
          if (p.ovKey !== key) { var v = overText(p.m, b); if (v !== null) { p.ovKey = key; p.ov = v; } else p.ov = false; }
          if (p.ov) b.hide = true;
        }
        if (b) setBox(p.el, b);
      });
    }
    function covered(t) {
      var b = t.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + Math.min(b.height / 2, 20);
      if (x < 0 || y < 0 || x >= g.innerWidth || y >= g.innerHeight) return false;
      var e = doc.elementFromPoint(x, y);
      return !!e && !t.contains(e) && !e.closest('.fx-piece') && !e.contains(t);
    }
    /* 角上的小件落在文字上就不挂（各页面板上方常有一行小标题）/ corner pieces that would land on text are skipped */
    var AVOID = /^(corner|sigstar|tstar|stream|nburst|btnstar)$/;
    function ownText(e) { for (var k = 0; k < e.childNodes.length; k++) { var c = e.childNodes[k]; if (c.nodeType === 3 && c.textContent.trim()) return true; } return false; }
    function overText(m, b) {
      var mb = m.getBoundingClientRect(), x0 = mb.left + m.clientLeft + b.l, y0 = mb.top + m.clientTop + b.t, w = b.w || 0, h = b.h || 0;
      if (x0 < 0 || y0 < 0 || x0 + w > g.innerWidth || y0 + h > g.innerHeight) return null; /* 不在视口里，先不下结论 */
      for (var iy = 0; iy < 3; iy++) for (var ix = 0; ix < 3; ix++) {
        var x = x0 + w * (0.15 + ix * 0.35), y = y0 + h * (0.15 + iy * 0.35);
        if (x < 0 || y < 0 || x >= g.innerWidth || y >= g.innerHeight) continue;
        var e = doc.elementFromPoint(x, y);
        if (!e || e.closest('.fx-piece')) continue;
        if (ownText(e)) {
          var rg = doc.createRange(); rg.selectNodeContents(e); var rs = rg.getClientRects();
          for (var k = 0; k < rs.length; k++) { var q2 = rs[k]; if (x >= q2.left - 2 && x <= q2.right + 2 && y >= q2.top - 2 && y <= q2.bottom + 2) return true; }
        }
      }
      return false;
    }
    function later() { if (!raf && !dead) raf = g.requestAnimationFrame(place); }
    function rimHtml() { return '<i class="' + P + 'r1"></i><i class="' + P + 'r2"></i>'; }
    function rimPos(r) { return { l: r.l + 30, t: r.t, w: r.w - 60 }; }

    /* ── 外壳 / shell ── */
    function buildShell() {
      mobile = g.innerWidth < 760;
      var brand = api.brand || (api.logo && api.logo.parentNode);
      /* Logo 金星火花 */
      if (api.logo && brand) add(api.logo, brand, sparkSvg(), 'spark', function (r) { return { l: r.l + r.w - 19, t: r.t - 11, w: 28, h: 28 }; });
      /* 头像派对帽、铃铛丝带 */
      if (api.avatar) add(api.avatar, api.avatar, hatSvg(), 'hat', function (r) { return { l: r.w * 0.52, t: mobile ? -12 : -15, w: 19, h: 23 }; });
      if (api.bell) add(api.bell, api.bell, curlSvg(), 'curl', function (r) { return { l: r.w / 2 - 10.6, t: r.h * 0.7, w: 20, h: 25 }; });
      /* 页头灯串：Logo 与导航胶囊之间一段，导航胶囊与右侧按钮之间一段（胶囊看不见时不挂） */
      var head = api.header, nav = q('.v2-navcap'), tr = q('.v2-top-r');
      if (head && nav) {
        var mkL = function (side) {
          return add(head, head, '', 'lights', function (r, p) {
            /* 页头是透明的、Logo 会随页面滚走：一滚动就收起，免得灯串压在滚上来的内容上 / the header is transparent and the logo scrolls away */
            if (!vis(nav) || g.scrollY > 8) return { l: 0, t: 0, hide: true };
            var hr = head.getBoundingClientRect(), nb = nav.getBoundingClientRect(), x0, x1;
            if (side) { var tb = tr ? tr.getBoundingClientRect() : null; x0 = nb.right + 10; x1 = tb ? tb.left - 8 : x0; }
            else { var bb = brand ? brand.getBoundingClientRect() : { right: hr.left }; x0 = bb.right + 18; x1 = nb.left - 14; }
            var w = x1 - x0; if (w < 44) return { l: 0, t: 0, hide: true };
            if (p.w !== Math.round(w)) { p.w = Math.round(w); p.el.innerHTML = lightsSvg(p.w, 30, rng(side ? 7 : 3), { top: 2, dip: 8, span: side ? 70 : 150, gap: side ? 17 : 21 }); }
            return { l: x0 - hr.left, t: nb.top - hr.top + 1, w: p.w, h: 30 };
          });
        };
        mkL(0); mkL(1);
      }
      /* 页脚：上沿碎纸线 + 链接下面一整条烟花天际线（放在页脚自己的高度里，不加长页面） */
      var foot = api.footer;
      if (foot) {
        var row = null;
        for (var c = foot.firstElementChild; c; c = c.nextElementSibling) if (!c.classList.contains('fx-piece')) { row = c; break; }
        add(foot, foot, confettiHtml(), 'line', function (r) { return { l: 0, t: -7, w: r.w, h: 12 }; });
        add(foot, foot, '', 'band', function (r, p) {
          var top = row ? row.getBoundingClientRect().bottom - foot.getBoundingClientRect().top + 10 : 10;
          var hh = Math.min(mobile ? 78 : 96, r.h - top - 4), w = Math.round(r.w);
          if (hh < 48) return { l: 0, t: 0, hide: true };
          if (p.w !== w || p.hh !== hh) { p.w = w; p.hh = hh; p.el.innerHTML = footBandSvg(w, hh, mobile); }
          return { l: 0, t: top, w: w, h: hh };
        });
      }
      /* 手机：底栏上沿一串小灯、当前页一粒星、搜索圆钮一簇星 */
      var tabbar = q('.lg-tabbar-inner');
      if (tabbar) {
        add(tabbar, tabbar, '', 'tlights', function (r, p) {
          if (r.w < 200) return { l: 0, t: 0, hide: true }; /* 滚动收起成小胶囊时不挂 */
          var w = Math.round((r.w - 44) / 8) * 8;
          if (p.w !== w) { p.w = w; p.el.innerHTML = lightsSvg(w, 16, rng(19), { top: 1, dip: 3.5, span: 80, gap: 19 }); }
          return { l: (r.w - w) / 2, t: -8, w: w, h: 16 };
        });
      }
      if (api.tabs && api.tabs.length) {
        var tab = api.tabs.filter(function (a) { return a.classList.contains('on') || a.hasAttribute('aria-current'); })[0];
        if (tab) add(tab, tab, tinyStarSvg(), 'tab', function (r) { return { l: r.w / 2 + 6, t: 3, w: 10, h: 10 }; });
      }
      var fab = q('.v2-sfab');
      if (fab) add(fab, fab, clusterSvg(), 'fabstar', function (r) { return { l: r.w - 20, t: -9, w: 24, h: 24 }; });
      pieces.forEach(function (p, i) { p.el.style.setProperty('--d', (i * 55) + 'ms'); });
    }

    /* ── 仪表盘：整页装扮 / dashboard: the full dressing ── */
    function dashTargets() {
      var grid = q('.dsh-grid');
      return {
        hint: (function () { var h = q('.dsh-hints'); if (!h) return null; for (var c = h.firstElementChild; c; c = c.nextElementSibling) if (vis(c) && c.getBoundingClientRect().height >= 30 && !c.classList.contains('fx-piece')) return c; return null; })(),
        acct: first('section.dsh-acct'), rail: first('nav.dsh-rail'), hero: first('section.dsh-hero'),
        heroChart: first('.dsh-hero-chart'), sig: first('.dsh-hero-sig'), btn: first('.dsh-hero-sig .dsh-primary'),
        grid: grid, tiles: grid ? Array.prototype.filter.call(grid.children, function (e) { return e.classList.contains('dsh-tile') && vis(e); }) : []
      };
    }
    function buildDash(k) {
      function pg(p) { if (p) p.pg = true; return p; }
      /* 提示条右上角一朵线描小烟花 */
      if (k.hint) pg(add(k.hint, safeMount(k.hint.parentNode || k.hint), burstSvg(26, 11), 'nburst', function (r) { return { l: r.l + r.w - (mobile ? 18 : 13), t: r.t - 14, w: 26, h: 26 }; }));
      /* 账户区（桌面是透明的）空白处垂下三颗金星 */
      var acct = k.acct;
      if (acct && !mobile && getComputedStyle(acct).backgroundColor === 'rgba(0, 0, 0, 0)') {
        var al = acct.querySelector('.dsh-acct-l'), ar = acct.querySelector('.dsh-acct-r');
        pg(add(acct, safeMount(acct), '', 'orns', function (r, p) {
          var ab = acct.getBoundingClientRect(), leftEdge = ab.left + 260, rightEdge = ab.right - 380;
          [al, ar].forEach(function (blk) {
            if (!blk) return;
            Array.prototype.forEach.call(blk.querySelectorAll('*'), function (e) {
              if (e.children.length || !e.textContent.trim()) return;
              var b = e.getBoundingClientRect(); if (!b.width || b.top > ab.top + 130) return;
              if (b.right < ab.left + ab.width / 2) leftEdge = Math.max(leftEdge, b.right); else rightEdge = Math.min(rightEdge, b.left);
            });
          });
          var free = rightEdge - leftEdge, w = Math.min(170, free - 80);
          if (w < 90) return { l: 0, t: 0, hide: true };
          if (p.w !== Math.round(w)) { p.w = Math.round(w); p.el.innerHTML = ornamentsSvg(p.w, 92); }
          return { l: r.l + (leftEdge - ab.left) + free * 0.62 - w / 2, t: r.t - 4, w: p.w, h: 92 };
        }));
      }
      /* 选中的报价卡：顶边金光 + 中间一粒小星（换了选中跟着走） */
      var rail = k.rail;
      if (rail) {
        var pick = function () { return rail.querySelector('.dsh-chip[aria-pressed="true"]') || rail.querySelector('.dsh-chip'); };
        var c0 = pick();
        if (c0) {
          var railMount = safeMount(rail);
          var rp = pg(add(c0, railMount, rimHtml(), 'rim', function (r) { return { l: r.l + 22, t: r.t, w: r.w - 44 }; }));
          var rs = pg(add(c0, railMount, tinyStarSvg(), 'chipstar', function (r) { return { l: r.l + r.w / 2 - 6, t: r.t - 5, w: 12, h: 12 }; }));
          if (rp) rp.retarget = pick; if (rs) rs.retarget = pick;
        }
      }
      /* 主图卡（手机：图表卡）左上角彩带 */
      var heroT = mobile ? k.heroChart : k.hero;
      if (heroT) pg(add(heroT, safeMount(heroT), streamersSvg(), 'stream', function (r) { var gap = heroT.getBoundingClientRect().left; return { l: r.l - Math.max(0, Math.min(30, gap - 4)), t: r.t - 16, w: 80, h: 48 }; }));
      /* 信号卡右上角星光 */
      if (k.sig) pg(add(k.sig, safeMount(k.sig), clusterSvg(), 'sigstar', function (r) { var gap = g.innerWidth - k.sig.getBoundingClientRect().right; return { l: r.l + r.w - 16 - Math.max(0, 14 - gap), t: r.t - 14, w: 28, h: 28 }; }));
      /* 下单按钮：定时掠过一道暖光；角上一粒星 */
      if (k.btn) {
        pg(add(k.btn, k.btn, '<i></i>', 'glintw', function () { return { l: 0, t: 0, w: null, h: null }; }));
        pg(add(k.btn, safeMount(k.btn.parentNode), tinyStarSvg(), 'btnstar', function (r) { return { l: r.l + r.w - 30, t: r.t - 6, w: 13, h: 13 }; }));
      }
      /* 各卡片顶边暖金边光 */
      var rimT = [];
      if (mobile) { if (k.acct && getComputedStyle(k.acct).backgroundColor !== 'rgba(0, 0, 0, 0)') rimT.push(k.acct); qa('.dsh-hero > .dsh-tile').forEach(function (e) { if (vis(e)) rimT.push(e); }); }
      else if (k.hero) rimT.push(k.hero);
      rimT = rimT.concat(k.tiles);
      rimT.forEach(function (t) { pg(add(t, safeMount(t), rimHtml(), 'rim', rimPos)); });
      /* 卡片外角的金色碎纸：桌面四张，手机两张（都在右边） */
      var want = mobile ? [['dsh-cal', 1], ['dsh-perf', 1]] : [['dsh-wr', 0], ['dsh-cal', 1], ['dsh-pos', 0], ['dsh-perf', 1]];
      want.forEach(function (c, n) {
        var t = k.tiles.filter(function (e) { return e.classList.contains(c[0]); })[0]; if (!t) return;
        pg(add(t, safeMount(t), confettiCornerSvg(40 + n * 7, c[1]), 'corner', function (r) {
          var b = t.getBoundingClientRect(), gl = Math.max(0, Math.min(14, b.left - 2)), gr = Math.max(0, Math.min(14, g.innerWidth - b.right - 4));
          return c[1] ? { l: r.l + r.w - 56 + gr, t: r.t - 14, w: 56, h: 30 } : { l: r.l - gl, t: r.t - 14, w: 56, h: 30 };
        }));
      });
    }

    /* ── 其他页面：外壳之外轻轻点几处（主分段页签的滑块上一颗星、页面标题旁一簇星、前两块主面板顶边暖金边光、
          第一块面板外角碎纸、第二块面板外角星光、主按钮掠光）。行情图表、交易更少，且不碰带图表的面板 ── */
    function pagePick() {
      var main = api.main && api.main.isConnected ? api.main : q('main'); if (!main) return null;
      var hasChart = function (e) { var c = e.querySelectorAll('canvas, svg'); for (var i = 0; i < c.length; i++) { var r = c[i].getBoundingClientRect(); if (r.width > 260 && r.height > 160) return true; } return false; };
      var cands = [], all = main.querySelectorAll('section, article, div, aside, ul, form');
      for (var i = 0; i < all.length && cands.length < 40; i++) {
        var e = all[i]; if (e.closest('.fx-piece')) continue;
        var r = e.getBoundingClientRect(); if (r.width < 240 || r.height < 110) continue;
        var cs = getComputedStyle(e);
        if (cs.backgroundColor === 'rgba(0, 0, 0, 0)' && cs.backgroundImage === 'none') continue;
        if (parseFloat(cs.borderTopLeftRadius) < 16 || cs.position === 'fixed' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.5) continue;
        if (cands.some(function (o) { if (o.contains(e) || e.contains(o)) return true; var a = o.getBoundingClientRect(); return Math.abs(a.left - r.left) < 2 && Math.abs(a.top - r.top) < 2; })) continue;
        cands.push(e);
      }
      var sy = g.scrollY;
      cands.sort(function (a, b) { var ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(); return (Math.round((ra.top + sy) / 40) - Math.round((rb.top + sy) / 40)) || (ra.left - rb.left); });
      var seg = null, tr = main.querySelectorAll('.lq-track, [role=tablist]');
      for (var k = 0; k < tr.length; k++) if (vis(tr[k]) && tr[k].querySelectorAll('button, a').length >= 2 && !tr[k].closest('.fx-piece')) { seg = tr[k]; break; }
      var title = first('h1', main);
      if (!title && !/^\/calendar(\/|$)/.test(page)) { var hs = main.querySelectorAll('h2'); for (var j = 0; j < hs.length; j++) if (vis(hs[j]) && parseFloat(getComputedStyle(hs[j]).fontSize) >= 24) { title = hs[j]; break; } } /* 没有 h1 时用够大的 h2 */
      var btn = first('.dsh-primary, .btn-primary, .btn.primary', main);
      return { main: main, panels: cands, seg: seg, thumb: seg && seg.querySelector('.lq-thumb'), title: title, btn: btn, hasChart: hasChart };
    }
    /* 挂不被裁切的地方：从面板往上找，这一层到 main 之间都不裁切的最近一层 */
    function openMount(t, main) {
      var chain = [], e = t;
      while (e && e !== main.parentNode) { chain.push(e); e = e.parentNode; }
      for (var i = 0; i < chain.length; i++) {
        var ok = true;
        for (var j = i; j < chain.length; j++) { var cs = getComputedStyle(chain[j]); if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') { ok = false; break; } }
        if (ok) return safeMount(chain[i]);
      }
      return null;
    }
    function buildPage(k) {
      function pg(p) { if (p) p.pg = true; return p; }
      /* 主分段页签：星挂在滑块上，跟着滑 */
      if (k.thumb) pg(add(k.thumb, k.thumb, tinyStarSvg(), 'segstar', function (r) { return { l: r.w - 13, t: -7, w: 16, h: 16 }; }));
      /* 标题末字右上方一簇星 */
      if (k.title && !chartPage) {
        var h = k.title, hm = openMount(h, k.main);
        if (hm) pg(add(h, hm, clusterSvg(), 'tstar', function (r) {
          var last = null, tw = doc.createTreeWalker(h, 4), tn; /* 最后一段看得见的文字 */
          while ((tn = tw.nextNode())) { if (!tn.textContent.trim() || getComputedStyle(tn.parentNode).visibility === 'hidden') continue; var rg = doc.createRange(); rg.selectNodeContents(tn); var rs = rg.getClientRects(); if (rs.length && rs[rs.length - 1].width) last = rs[rs.length - 1]; }
          if (!last) return { l: 0, t: 0, hide: true };
          var hb = h.getBoundingClientRect(), sz = Math.max(18, Math.min(26, last.height * 0.6));
          if (last.right + sz + 4 > g.innerWidth - 4) return { l: 0, t: 0, hide: true };
          return { l: r.l + (last.right - hb.left) + 3, t: r.t + (last.top - hb.top) + Math.max(0, last.height * 0.12), w: sz, h: sz }; /* 落在标题这一行里，不碰上面的小字 */
        }));
      }
      /* 前两块主面板：顶边暖金边光；第一块左上外角碎纸，第二块右上外角星光 */
      var panels = k.panels.filter(function (p) { return !(chartPage && k.hasChart(p)); }).slice(0, 2);
      panels.forEach(function (t, i) {
        pg(add(t, safeMount(t), rimHtml(), 'rim', rimPos));
        if (chartPage) return;
        var om = openMount(t, k.main); if (!om) return;
        if (i === 0) pg(add(t, om, confettiCornerSvg(70, 0), 'corner', function (r) { var gap = t.getBoundingClientRect().left; return { l: r.l - Math.max(0, Math.min(14, gap - 2)), t: r.t - 14, w: 56, h: 30 }; }));
        else pg(add(t, om, clusterSvg(), 'sigstar', function (r) { var gap = g.innerWidth - t.getBoundingClientRect().right; return { l: r.l + r.w - 28 + Math.max(0, Math.min(12, gap - 18)), t: r.t - 14, w: 28, h: 28 }; }));
      });
      /* 主按钮：定时掠过一道暖光 */
      if (k.btn) pg(add(k.btn, k.btn, '<i></i>', 'glintw', function () { return { l: 0, t: 0, w: null, h: null }; }));
    }

    /* 内容部分：挑目标、算一个指纹；指纹变了（换页签、数据到了）就重挂 / pick targets and fingerprint them */
    var isDash = /^\/dashboard(\/|$)/.test(page), cKey = '';
    var ids = new WeakMap();
    function idOf(e) { if (!e) return 0; var v = ids.get(e); if (!v) { v = ++uid; ids.set(e, v); } return v; }
    function contentPick() {
      if (proMode()) return { pro: true };
      if (isDash) { var d = dashTargets(); d.dash = true; return d; }
      return pagePick();
    }
    function keyOf(k) {
      if (!k) return '';
      if (k.pro) return 'pro';
      if (k.dash) return [k.hint, k.acct, k.rail, k.hero, k.heroChart, k.sig, k.btn].concat(k.tiles).map(idOf).join(',') + '|' + mobile;
      return [k.seg, k.title, k.btn].concat(k.panels.slice(0, 2)).map(idOf).join(',') + '|' + mobile;
    }
    function buildContent() {
      var k = contentPick(), start = pieces.length;
      cKey = keyOf(k);
      if (!k || k.pro) return;
      if (k.dash) buildDash(k); else buildPage(k);
      for (var i = start; i < pieces.length; i++) pieces[i].el.style.setProperty('--d', (isDash ? 250 + (i - start) * 55 : 600 + (i - start) * 80) + 'ms');
    }
    function rebuildContent() {
      pieces = pieces.filter(function (p) { if (p.pg) { p.el.remove(); return false; } return true; });
      safeCache = [];
      buildContent(); restoreHosts(); place();
    }
    var cTimer = 0;
    function contentCheck() {
      cTimer = 0; if (dead) return;
      var gone = pieces.some(function (p) { return p.pg && !p.t.isConnected; });
      if (gone || keyOf(contentPick()) !== cKey) rebuildContent(); else later();
    }

    function build() { buildShell(); buildContent(); place(); }
    function clear() { pieces.forEach(function (p) { p.el.remove(); }); pieces = []; safeCache = []; restoreHosts(); }
    build();

    /* 开场期间藏着；开场结束（或页面提前亮起）后错落浮现 */
    function tryShow() {
      if (root.classList.contains('fx-intro-on')) return false;
      place(); root.classList.add(P + 'on'); return true;
    }
    var mo2 = null, t0 = setTimeout(function () {
      if (!tryShow()) { mo2 = new MutationObserver(function () { if (tryShow() && mo2) { mo2.disconnect(); mo2 = null; } }); mo2.observe(root, { attributes: true, attributeFilter: ['class'] }); }
    }, 60);
    function onResize() {
      if ((g.innerWidth < 760) !== mobile) { clear(); build(); return; }
      later();
    }
    g.addEventListener('resize', onResize);
    g.addEventListener('scroll', later, { passive: true }); /* 粘性 / 固定的宿主滚动时也跟上 / keep up with sticky hosts */
    var ro = g.ResizeObserver ? new g.ResizeObserver(later) : null;
    if (ro) { [api.main, api.header, api.footer, q('.lg-tabbar-inner')].forEach(function (e) { if (e) ro.observe(e); }); }
    /* main 里有元素增删、或页签 / 选中状态变了：节流后检查 / element changes or tab state changes in <main>, throttled */
    var mainEl = api.main || q('main'), pmo = null;
    if (mainEl && g.MutationObserver) {
      pmo = new MutationObserver(function (recs) {
        if (cTimer) return;
        for (var i = 0; i < recs.length; i++) {
          var rc = recs[i], hit = rc.type === 'attributes' ? !(rc.target.closest && rc.target.closest('.fx-piece')) : false;
          if (!hit) [rc.addedNodes, rc.removedNodes].forEach(function (ns) { for (var j = 0; j < ns.length; j++) { var n = ns[j]; if (n.nodeType === 1 && !(n.classList && n.classList.contains('fx-piece'))) hit = true; } });
          if (hit) { cTimer = setTimeout(contentCheck, 400); return; }
        }
      });
      pmo.observe(mainEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'aria-selected', 'aria-pressed', 'aria-current'] });
    }
    if (doc.fonts && doc.fonts.ready) doc.fonts.ready.then(later);
    return function () {
      dead = true; clearTimeout(t0); clearTimeout(cTimer); if (raf) g.cancelAnimationFrame(raf);
      if (mo2) mo2.disconnect(); if (ro) ro.disconnect(); if (pmo) pmo.disconnect();
      g.removeEventListener('resize', onResize); g.removeEventListener('scroll', later);
      clear(); style.remove(); root.classList.remove(P + 'on'); root.classList.remove(P + 'lit');
    };
  }

  g.SLFX.register('newyear', { name: '跨年', warm: true, intro: intro, ambient: ambient, decor: decor });
})(window);


w.SLFX = prev
export default DEF
