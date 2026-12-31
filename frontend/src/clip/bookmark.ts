/**
 * The bookmark that hands a page to bitsin, and the unpacking of what it hands over.
 *
 * It has to carry everything in itself: many sites let no script of another site in, and Chrome on a phone has no extensions. What it
 * sends is what the reader's own browser shows, so pages behind a sign-in work. It travels packed in the part of the address after "#",
 * which a browser sends to no server. A saved bookmark never changes, so it does as little as it can and the page at /save does the rest;
 * the "1." in front says which kind of bookmark it was.
 */
const MOST = 1_900_000;   // Chrome opens addresses of up to 2 MB

/** Minified by hand, as it is saved in people's bookmarks. D document, C its copy, P the pictures. */
const CODE = `(async()=>{
let D=document,C=D.documentElement.cloneNode(true),P=D.querySelectorAll("img"),q=s=>[...C.querySelectorAll(s)];
q("img").forEach((i,n)=>{let p=P[n],s=p&&p.complete&&p.naturalWidth>1&&(p.currentSrc||p.src);
if(s&&!/^(data|blob):/.test(s)){for(let a of [...i.attributes])/^(alt|class|id)$/.test(a.name)||i.removeAttribute(a.name);i.setAttribute("src",s);i.setAttribute("width",p.offsetWidth||p.naturalWidth)}
else if(/^data:.{9999}/.test(i.getAttribute("src")))i.remove()});
q('script:not([type="application/ld+json"]),style,svg,canvas,video,audio,iframe,object,embed,template,input,select,textarea,link').forEach(e=>e.remove());
q("*").forEach(e=>{for(let a of [...e.attributes])(/^on|^data-(?!src|orig|lazy)/.test(a.name)||a.name=="style"&&!/none|hidden/.test(a.value))&&e.removeAttribute(a.name)});
let b=new Uint8Array(await new Response(new Blob([JSON.stringify([location.href,D.baseURI,D.title,C.outerHTML])]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer()),s="";
for(let i=0;i<b.length;i+=9999)s+=String.fromCharCode(...b.subarray(i,i+9999));
s=btoa(s).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=/g,"");
location.href="ORIGIN/save#1."+(s.length>${MOST}?"":s)
})()`;

export const bookmark = (origin: string): string => `javascript:${encodeURIComponent(`void ${CODE.replace(/\n/g, "").replace("ORIGIN", origin)}`)}`;

export interface Handed { url: string; base: string; title: string; html: string }

/** What came with the address. Throws, in words, when it can't be read. */
export async function unpack(packed: string): Promise<Handed> {
  if (packed === "1.") throw new Error("That page is too long to hand over. Print it to a PDF from your browser’s menu instead.");
  try {
    const bytes = Uint8Array.from(atob(packed.replace(/^1\./, "").replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
    const [url, base, title, html] = JSON.parse(text) as string[];
    if (!/^https?:/.test(url) || typeof html !== "string") throw new Error();
    return { url, base: /^https?:/.test(base) ? base : url, title: String(title || ""), html };
  } catch { throw new Error("That page didn’t arrive whole. Go back to it and use the bookmark again."); }
}
