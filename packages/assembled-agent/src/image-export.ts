import { execFile } from 'node:child_process';
import { join } from 'node:path';

export type ImageRender = {
  width:number;height:number;
  caption?:{text:string;font:'kai';position?:'left'|'right'|'bottom'};
};
const maxBytes=32*1024*1024;
const script=join(__dirname,'image-export.py');

/** The host renders a verified provider image. Generated business code only supplies declarative layout. */
export async function renderNativeImage(png:Buffer,settings:ImageRender,signal?:AbortSignal):Promise<Buffer> {
  signal?.throwIfAborted();
  if(!png.length || png.length>maxBytes) throw new Error('原生底图的大小超出排版范围。');
  if(![settings.width,settings.height].every(value=>Number.isInteger(value)&&value>=64&&value<=4096))
    throw new Error('图片的宽和高都应在 64 至 4096 像素之间。');
  if(settings.width*settings.height>8_000_000) throw new Error('交付图片不能超过 800 万像素。');
  const caption=settings.caption;
  if(caption && (caption.font!=='kai'||typeof caption.text!=='string'||!caption.text.trim()||[...caption.text].length>1200 ||
    (caption.position!==undefined&&!['left','right','bottom'].includes(caption.position))))
    throw new Error('楷体排版的文字或位置无效。');
  const env:NodeJS.ProcessEnv={};
  for(const key of ['PATH','SystemRoot','WINDIR','TEMP','TMP','TMPDIR','LANG','LD_LIBRARY_PATH'])
    if(process.env[key]) env[key]=process.env[key];
  const python=process.env.MG_ASSEMBLY_IMAGE_PYTHON??(process.platform==='win32'?'python':'/usr/bin/python3');
  const font=process.env.MG_ASSEMBLY_KAI_FONT??(process.platform==='win32'?'C:/Windows/Fonts/simkai.ttf':'/usr/share/fonts/truetype/arphic/ukai.ttc');
  return new Promise<Buffer>((resolve,reject)=>{
    const child=execFile(python,['-I','-X','utf8',script,JSON.stringify(settings),font],{
      env,signal,encoding:'buffer',maxBuffer:maxBytes,windowsHide:true,
    },(error,output,stderr)=>{
      if(signal?.aborted) return reject(signal.reason);
      if(error) {
        const diagnostic=stderr.toString('utf8').match(/IMAGE_EXPORT: ([^\r\n]+)/)?.[1];
        return reject(new Error(diagnostic??'图片排版程序不可用，请检查节点上的 Python、Pillow 和楷体字库。'));
      }
      resolve(output);
    });
    child.stdin?.on('error',()=>{/* Exit status and diagnostics come from execFile. */});
    child.stdin?.end(png);
  });
}
