import { z } from 'zod';

const region = z.object({ x: z.number().nonnegative(), y: z.number().nonnegative(), width: z.number().positive(), height: z.number().positive() }).strict();
const options = z.object({ region, count: z.number().int().min(2).max(12).default(6), intervalMs: z.number().int().min(50).max(1000).default(150) }).strict();
const frame = z.object({ frameTree: z.object({ frame: z.object({ loaderId: z.string(), url: z.string() }) }) });
const metrics = z.object({ cssVisualViewport: z.object({ pageX:z.number(), pageY:z.number(), clientWidth:z.number(), clientHeight:z.number() }) });

/** Viewport CSS pixels in; one bounded, time-labelled contact sheet out. */
export async function captureFrames(raw: unknown, send: (method:string, params?:Record<string,unknown>)=>Promise<unknown>, expectedUrl:string, stillBound:()=>boolean) {
  const {region:r,count,intervalMs} = options.parse(raw);
  let loader: string | undefined;
  async function checkPage() {
    const f = frame.parse(await send('Page.getFrameTree')).frameTree.frame;
    if (!stillBound() || f.url.split('#')[0] !== expectedUrl.split('#')[0] || (loader !== undefined && loader !== f.loaderId))
      throw Error('Page changed during animation capture. Capture the region again.');
    loader = f.loaderId;
  }
  const scale = Math.min(1, 480/r.width, 360/r.height);
  const w = Math.max(1,Math.round(r.width*scale)), h = Math.max(1,Math.round(r.height*scale));
  const cols = Math.min(3,count);
  const canvas = new OffscreenCanvas(cols*w, Math.ceil(count/cols)*(h+20));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('Cannot create frame sheet.');
  ctx.fillStyle='#181b20'; ctx.fillRect(0,0,canvas.width,canvas.height);
  const timesMs:number[] = [];
  const start = performance.now();
  for (let i=0; i<count; i++) {
    const delay=start+i*intervalMs-performance.now();
    if (delay>0) await new Promise(resolve=>setTimeout(resolve, delay));
    await checkPage();
    const v = metrics.parse(await send('Page.getLayoutMetrics')).cssVisualViewport;
    if (r.x+r.width>v.clientWidth+1 || r.y+r.height>v.clientHeight+1) throw Error('Region lies outside the visible viewport.');
    const time=Math.round(performance.now()-start);
    const shot = z.object({data:z.string()}).parse(await send('Page.captureScreenshot',{
      format:'jpeg',quality:85,captureBeyondViewport:false,clip:{...r,x:r.x+v.pageX,y:r.y+v.pageY,scale}
    }));
    await checkPage();
    const bytes=Uint8Array.from(atob(shot.data), c=>c.charCodeAt(0));
    const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/jpeg'}));
    const x=(i%cols)*w,y=Math.floor(i/cols)*(h+20);
    try {ctx.drawImage(bitmap,x,y,w,h);} finally {bitmap.close();}
    ctx.fillStyle='#ffffff'; ctx.font='12px monospace'; ctx.fillText((i+1)+' · '+time+' ms',x+2,y+h+14,w-2);
    timesMs.push(time);
  }
  const blob=await canvas.convertToBlob({type:'image/jpeg',quality:0.88});
  const data=await new Promise<string>((resolve,reject)=>{
    const reader=new FileReader(); reader.onload=()=>resolve(String(reader.result).split(',')[1]); reader.onerror=()=>reject(Error('Could not encode frame sheet')); reader.readAsDataURL(blob);
  });
  return { region:r,count,intervalMs,timesMs,image:{mimeType:'image/jpeg',data} };
}
