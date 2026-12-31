/**
 * The bookmark that hands a page to bitsin, and the unpacking of what it hands over.
 *
 * It has to carry everything in itself: many sites let no script of another site in, and Chrome on a phone has no extensions. What it
 * sends is what the reader's own browser shows, so pages behind a sign-in work. It travels packed in the part of the address after "#",
 * which a browser sends to no server. A saved bookmark never changes, so it does as little as it can and the page at /save does the rest;
 * the "2." in front says which kind of bookmark it was. One saved before 2027 says "1." and hands over a copy without marks or maps.
 */
const MOST = 1_900_000;   // Chrome opens addresses of up to 2 MB

/**
 * Minified by hand, as it is saved in people's bookmarks. It starts from what the browser has drawn: what can't be seen is marked `hidden`, and
 * `data-at` says where on the page a piece stands and how large it is (left, top, width, height), for whoever has to tell the article from
 * what is around it. D document, R its root, A its elements, C the copy, B the copy's elements, U pictures of what a copy can't hold.
 *
 * A map or chart is a canvas, and one drawn by the graphics card is empty between two drawings. So it is made to draw again, by changing its
 * width by a pixel, and is copied right after. A video gives its cover or the frame it shows. Both take the place of all that lies over them.
 * What stands in a shadow tree is no part of a copy, so its pictures and paragraphs are added.
 */
const CODE = `(async()=>{
let D=document,R=D.documentElement,U=new Map,L=[],z=e=>e.getBoundingClientRect(),y=e=>getComputedStyle(e),
H=r=>[...r.querySelectorAll("*")].flatMap(e=>e.shadowRoot?[e,...H(e.shadowRoot)]:[e]),
G=(c,w,h)=>{try{let t=D.createElement("canvas"),k=Math.min(1,1200/w),x=t.getContext("2d"),b=c;while(b&&/, 0\\)$/.test(y(b).backgroundColor))b=b.parentElement;
t.width=w*k;t.height=h*k;x.fillStyle=b?y(b).backgroundColor:"#fff";x.fillRect(0,0,t.width,t.height);x.drawImage(c,0,0,t.width,t.height);U.set(c,t.toDataURL("image/jpeg",.8))}catch(e){}};
for(let c of H(R)){let r=z(c);if(r.width<200||r.height<100||y(c).position=="fixed")continue;
if(c.tagName=="VIDEO"){if(c.poster)U.set(c,c.poster);else if(c.videoWidth)G(c,c.videoWidth,c.videoHeight)}
if(c.tagName=="CANVAS"){let g,n=0,p=c.parentElement;try{g=!c.getContext("2d")&&(c.getContext("webgl2")||c.getContext("webgl"))}catch(e){}
if(g){for(let k of ["drawArrays","drawElements"])g[k]=function(){Object.getPrototypeOf(g)[k].apply(g,arguments);n||(n=1,queueMicrotask(()=>{n=0;G(c,c.width,c.height)}))};
p=p&&p.parentElement;if(p){L.push([p,p.style.width]);p.style.width=p.offsetWidth-1+"px"}}else G(c,c.width,c.height)}}
if(L.length){dispatchEvent(new Event("resize"));await new Promise(r=>setTimeout(r,900));for(let [p,w] of L)p.style.width=w}
let A=[...R.querySelectorAll("*")],C=D.implementation.createHTMLDocument("").importNode(R,true),B=[...C.querySelectorAll("*")],I=new Map(A.map((e,i)=>[e,B[i]])),q=s=>[...C.querySelectorAll(s)],
V=e=>!(e.checkVisibility&&!e.checkVisibility({visibilityProperty:true})&&y(e).display!="contents"||e.offsetWidth<2&&e.offsetHeight<2&&y(e).overflow!="visible"),
P=(p,i)=>{let s=p.complete&&p.naturalWidth>1&&(p.currentSrc||p.src);
if(s&&!/^(data|blob):/.test(s)){for(let a of [...i.attributes])/^(alt|class|id|data-at)$/.test(a.name)||i.removeAttribute(a.name);i.setAttribute("src",s);i.setAttribute("width",p.offsetWidth||p.naturalWidth)}
else if(/^data:.{9999}/.test(i.getAttribute("src")))i.remove()};
for(let e of D.body.querySelectorAll("*")){let i=I.get(e),r=z(e);if(!V(e))i.setAttribute("hidden","");else if(!/^(A|B|I|EM|STRONG|SPAN|LI|svg|path|g)$/.test(e.tagName))i.setAttribute("data-at",[r.left+scrollX,r.top+scrollY,r.width,r.height].map(Math.round));
if(e.tagName=="IMG")P(e,i);
if(e.shadowRoot)for(let x of H(e.shadowRoot))if(/^(IMG|P|H[1-4])$/.test(x.tagName)&&V(x)&&z(x).width>199){let k=C.ownerDocument.importNode(x,true);if(x.tagName=="IMG"){i.append(k);P(x,k)}else i.append(k)}}
for(let [c,s] of U){let e=c.isConnected&&c.getRootNode()==D?c:c.getRootNode().host,r=z(e),m=C.ownerDocument.createElement("img");if(!I.get(e))continue;
for(let p=e.parentElement,w=r.width,h=r.height;p&&p!=D.body&&p.tagName!="FIGURE"&&z(p).width<w+13&&z(p).height<h+13;p=p.parentElement)if(z(p).width>w-13&&z(p).height>h-13)e=p;
m.src=s;m.setAttribute("width",Math.round(r.width));m.setAttribute("data-at",[r.left+scrollX,r.top+scrollY,r.width,r.height].map(Math.round));I.get(e).replaceWith(m)}
q('script:not([type="application/ld+json"]),style,svg,canvas,video,audio,iframe,object,embed,template,input,select,textarea,link').forEach(e=>e.remove());
q("*").forEach(e=>{for(let a of [...e.attributes])(/^on|^data-(?!src|orig|lazy|at$)/.test(a.name)||a.name=="style"&&!/none|hidden/.test(a.value))&&e.removeAttribute(a.name)});
let W=async()=>{let b=new Uint8Array(await new Response(new Blob([JSON.stringify([location.href,D.baseURI,D.title,C.outerHTML])]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer()),s="";
for(let i=0;i<b.length;i+=9999)s+=String.fromCharCode(...b.subarray(i,i+9999));
return btoa(s).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=/g,"")},s=await W();
if(s.length>${MOST}){q('img[src^="data:"]').forEach(e=>e.remove());s=await W()}
location.href="ORIGIN/save#2."+(s.length>${MOST}?"":s)
})()`;

export const bookmark = (origin: string): string => `javascript:${encodeURIComponent(`void ${CODE.replace(/\n/g, "").replace("ORIGIN", origin)}`)}`;

export interface Handed { url: string; base: string; title: string; html: string }

/** Whether a bookmark from before 2027 sent this. */
export const early = (packed: string): boolean => packed.startsWith("1.");

/** What came with the address. Throws, in words, when it can't be read. */
export async function unpack(packed: string): Promise<Handed> {
  if (/^\d\.$/.test(packed)) throw new Error("That page is too long to hand over. Print it to a PDF from your browser’s menu instead.");
  try {
    const bytes = Uint8Array.from(atob(packed.replace(/^[12]\./, "").replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
    const [url, base, title, html] = JSON.parse(text) as string[];
    if (!/^https?:/.test(url) || typeof html !== "string") throw new Error();
    return { url, base: /^https?:/.test(base) ? base : url, title: String(title || ""), html };
  } catch { throw new Error("That page didn’t arrive whole. Go back to it and use the bookmark again."); }
}
