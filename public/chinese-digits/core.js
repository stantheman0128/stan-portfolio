// numpy.gradient 沿單一軸：內部中央差分，兩端單邊差分
const diffAxis=(A,n,stride,total)=>{const o=new Float64Array(total);for(let i=0;i<total;i++){const p=Math.floor(i/stride)%n;o[i]=p===0?A[i+stride]-A[i]:p===n-1?A[i]-A[i-stride]:(A[i+stride]-A[i-stride])/2}return o};
// 回傳各通道的 28x28 圖與該通道在 irfftn 前導軸上的座標 [a,b]
function channels(X,core){
  if(core==='absT'){const T=new Uint8Array(784);for(let i=0;i<28;i++)for(let j=0;j<28;j++)T[i*28+j]=X[j*28+i];return channels(T,'abs')}
  const N=28,M=784,gy=diffAxis(X,N,N,M),gx=diffAxis(X,N,1,M);
  if(core==='abs')return{lead:[2],maps:[gy.map(Math.abs),gx.map(Math.abs)]};
  const G=new Float64Array(2*M);G.set(gy);G.set(gx,M);
  const D=[diffAxis(G,2,M,2*M),diffAxis(G,N,N,2*M),diffAxis(G,N,1,2*M)],maps=[];
  for(const d of D)for(let b=0;b<2;b++){const o=new Float64Array(M);for(let i=0;i<M;i++)o[i]=X[i]*d[b*M+i];maps.push(o)}
  return{lead:[3,2],maps};
}
// fft.irfftn(...).T[:P,:Q].flat ，只算需要的低頻
function features(X,core,P,Q){
  const{lead,maps}=channels(X,core),C=maps.length,F=[],tau=2*Math.PI;
  const coef=lead.length===2?c=>[Math.floor(c/2),c%2]:c=>[0,c],A=lead.length===2?3:1;
  // 先沿 x、再沿 y 分開加總，結果與直接算二維 cos 相同
  const co=[],si=[];for(let c=0;c<C;c++){co.push([]);si.push([]);for(let kx=0;kx<P;kx++){const a=new Float64Array(28),b=new Float64Array(28);for(let x=0;x<28;x++){const w=x===0||x===27?1:2,u=w*Math.cos(tau*kx*x/54),v=w*Math.sin(tau*kx*x/54);for(let y=0;y<28;y++){const t=maps[c][y*28+x];a[y]+=t*u;b[y]+=t*v}}co[c].push(a);si[c].push(b)}}
  for(let kx=0;kx<P;kx++)for(let ky=0;ky<Q;ky++)for(let q=0;q<2;q++)for(let p=0;p<A;p++){
    let s=0;
    for(let c=0;c<C;c++){const[a,b]=coef(c),ph=tau*(p*a/3+q*b/2),u=co[c][kx],v=si[c][kx];for(let y=0;y<28;y++){const t=ph+tau*ky*y/28;s+=u[y]*Math.cos(t)-v[y]*Math.sin(t)}}
    F.push(s/(54*28*2*A));
  }
  return F;
}
// [*b"..."]**c_[s:s+n]：int64 溢位繞回
const weights=(W,s=11,n=10)=>Array.from({length:n},(_,d)=>[...W].map(ch=>Number(BigInt.asIntN(64,BigInt(ch.charCodeAt(0))**BigInt(s+d)))));
const classify=(X,m)=>{const F=features(X,m.core,m.P,m.Q),S=m.w.map(r=>r.reduce((t,v,k)=>t+v*F[k],0));return{F,S,p:S.indexOf(Math.min(...S))}};
// 前處理：外框 → 20x20（面積平均）→ 重心置中 → σ=0.9 柔化 → 0..255
function prep(src,w,h,thr=.25){
  let mx=0;for(const v of src)if(v>mx)mx=v;if(!mx)return null;
  let y0=h,y1=-1,x0=w,x1=-1;for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(src[y*w+x]>thr*mx){y0=Math.min(y0,y);y1=Math.max(y1,y);x0=Math.min(x0,x);x1=Math.max(x1,x)}
  const bh=y1-y0+1,bw=x1-x0+1,s=20/Math.max(bh,bw),R=v=>{const f=Math.floor(v);return v-f===.5?f+(f%2):Math.round(v)},nh=Math.max(1,R(bh*s)),nw=Math.max(1,R(bw*s));
  // 與 Pillow resize 相同的可分離濾波：縮小用 BOX、放大用 BILINEAR
  const axis=(n,m)=>Array.from({length:m},(_,i)=>{const sc=n/m,fs=Math.max(sc,1),sup=(s<1?.5:1)*fs,c=(i+.5)*sc,a=Math.max(0,Math.trunc(c-sup+.5)),b=Math.min(n,Math.trunc(c+sup+.5)),k=[];let t=0;for(let j=a;j<b;j++){const u=(j-c+.5)/fs,v=s<1?(u>-.5&&u<=.5?1:0):Math.max(0,1-Math.abs(u));k.push(v);t+=v}return[a,k.map(v=>v/t)]});
  const ax=axis(bw,nw),ay=axis(bh,nh),tmp=new Float64Array(bh*nw),b=new Float64Array(nh*nw);
  for(let y=0;y<bh;y++)for(let i=0;i<nw;i++){const[a,k]=ax[i];let t=0;k.forEach((v,j)=>t+=v*src[(y0+y)*w+x0+a+j]);tmp[y*nw+i]=t}
  for(let i=0;i<nh;i++)for(let x=0;x<nw;x++){const[a,k]=ay[i];let t=0;k.forEach((v,j)=>t+=v*tmp[(a+j)*nw+x]);b[i*nw+x]=t}
  let t=0,cy=0,cx=0;b.forEach((v,i)=>{t+=v;cy+=v*Math.floor(i/nw);cx+=v*(i%nw)});cy/=t;cx/=t;
  const cl=(v,a,z)=>Math.min(z,Math.max(a,v)),oy=cl(R(13.5-cy),0,28-nh),ox=cl(R(13.5-cx),0,28-nw);let o=new Float64Array(784);
  for(let y=0;y<nh;y++)for(let x=0;x<nw;x++)o[(oy+y)*28+ox+x]=b[y*nw+x];
  const r=4,g=[];let gs=0;for(let i=-r;i<=r;i++){const v=Math.exp(-i*i/(2*.81));g.push(v);gs+=v}
  const rf=i=>i<0?-i-1:i>27?55-i:i;
  for(const ver of[1,0]){const n=new Float64Array(784);for(let y=0;y<28;y++)for(let x=0;x<28;x++){let q=0;for(let i=-r;i<=r;i++)q+=g[i+r]*(ver?o[rf(y+i)*28+x]:o[y*28+rf(x+i)]);n[y*28+x]=q/gs}o=n}
  const m2=Math.max(...o);return Uint8Array.from(o,v=>R(v/m2*255));
}
// 字形整理（同 src/norm.py 的 norm(X,.8,0,1.5)）：太寬或太瘦的字，短邊最多放大 1.5 倍，再置中
function square(X,p=.8,cap=1.5){
  let x0=28,x1=-1,y0=28,y1=-1,t=0,cx=0,cy=0;for(let i=0;i<784;i++)if(X[i]>64){const x=i%28,y=Math.floor(i/28);x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);t+=X[i];cx+=x*X[i];cy+=y*X[i]}
  if(!t)return X;
  const w=x1-x0+1,h=y1-y0+1,L=20/Math.max(w,h),q=Math.min(cap,(Math.max(w,h)/Math.min(w,h))**p),sx=w<h?L*q:L,sy=w<h?L:L*q,cl=(v,z)=>Math.min(z,Math.max(0,v)),ox=cl(13.5-(cx/t-x0+.5)*sx,28-w*sx),oy=cl(13.5-(cy/t-y0+.5)*sy,28-h*sy);
  const g=(y,x)=>y<0||x<0||y>27||x>27?0:X[y*28+x],o=new Float64Array(784);
  for(let i=0;i<784;i++){const a=(i%28+.5-ox)/sx+x0-.5,b=(Math.floor(i/28)+.5-oy)/sy+y0-.5,u=Math.floor(a),v=Math.floor(b),fx=a-u,fy=b-v;o[i]=(g(v,u)*(1-fx)+g(v,u+1)*fx)*(1-fy)+(g(v+1,u)*(1-fx)+g(v+1,u+1)*fx)*fy}
  const m=Math.max(...o);return Uint8Array.from(o,v=>Math.floor(v/m*255+.5));
}
// 筆畫 → 220x220 灰階圖：字的長邊固定 158 px、筆寬固定，寫大寫小都一樣
function raster(S,lw=9){
  const P=S.flat(),x0=Math.min(...P.map(p=>p[0])),y0=Math.min(...P.map(p=>p[1])),w=Math.max(...P.map(p=>p[0]))-x0,h=Math.max(...P.map(p=>p[1]))-y0,n=220,f=158/Math.max(w,h,1),ox=(n-w*f)/2,oy=(n-h*f)/2,A=new Float64Array(n*n),r=lw/2;
  for(const s of S)for(let i=0;i<Math.max(1,s.length-1);i++){
    const a=s[i],b=s[i+1]||a,ax=(a[0]-x0)*f+ox,ay=(a[1]-y0)*f+oy,dx=(b[0]-a[0])*f,dy=(b[1]-a[1])*f,L=dx*dx+dy*dy||1;
    for(let y=Math.max(0,Math.floor(Math.min(ay,ay+dy)-r-1));y<=Math.min(n-1,Math.max(ay,ay+dy)+r+1);y++)for(let x=Math.max(0,Math.floor(Math.min(ax,ax+dx)-r-1));x<=Math.min(n-1,Math.max(ax,ax+dx)+r+1);x++){
      const t=Math.min(1,Math.max(0,((x-ax)*dx+(y-ay)*dy)/L)),v=Math.min(1,Math.max(0,r+.5-Math.hypot(x-ax-t*dx,y-ay-t*dy)));if(v*255>A[y*n+x])A[y*n+x]=v*255}}
  return square(prep(A,n,n));
}
// 一整串 → 一個一個字：左右範圍重疊的筆畫算同一字；一撇一捺分開的「八」另外合併
function segment(strokes){
  const bb=s=>{const X=s.flat().map(p=>p[0]),Y=s.flat().map(p=>p[1]);return[Math.min(...X),Math.max(...X),Math.min(...Y),Math.max(...Y)]};
  let G=strokes.map(s=>({s:[s],b:bb([s])}));const T=Math.max(20,...G.map(g=>Math.max(g.b[3]-g.b[2],g.b[1]-g.b[0])));
  for(let again=true;again;){again=false;G.sort((a,b)=>a.b[0]-b.b[0]);
    for(let i=0;i<G.length&&!again;i++)for(let j=i+1;j<G.length;j++){const a=G[i].b,b=G[j].b,o=Math.min(a[1],b[1])-Math.max(a[0],b[0]),m=Math.max(4,Math.min(a[1]-a[0],b[1]-b[0]));
      if(o>.3*m||o>-.07*T||(a[0]<=b[0]&&b[1]<=a[1])){G[i]={s:[...G[i].s,...G[j].s],b:bb([...G[i].s,...G[j].s])};G.splice(j,1);again=true;break}}}
  for(let i=0;i+1<G.length;i++){const a=G[i],b=G[i+1];if(a.s.length>1||b.s.length>1)continue;
    const p=a.s[0],q=b.s[0],H=Math.max(a.b[3]-a.b[2],b.b[3]-b.b[2]),tall=g=>g.b[3]-g.b[2]>.35*(g.b[1]-g.b[0]),lean=s=>s.at(-1)[0]-s[0][0];
    if(tall(a)&&tall(b)&&lean(p)<-.05*H&&lean(q)>.05*H&&b.b[0]-a.b[1]<.6*H){G[i]={s:[p,q],b:bb([p,q])};G.splice(i+1,1)}}
  return G;
}
