import { crc32, inflateSync } from 'node:zlib';
import { AssemblyPlatformLimitError, checkImageBytes, checkScanlineBudget, nodeImageLimits, type ImageStage } from './image-limits.js';

const channels:Record<number,number>={0:1,2:3,3:1,4:2,6:4};
const validDepths:Record<number,number[]>={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};
const invalid=()=>new Error('交付字节未通过单帧非隔行 PNG 解码。');
function paeth(a:number,b:number,c:number) {const p=a+b-c,x=Math.abs(p-a),y=Math.abs(p-b),z=Math.abs(p-c);return x<=y&&x<=z?a:y<=z?b:c;}
// Read actual bounded non-interlaced PNG samples, independent of compression, row filters and ancillary metadata.
function unpackPng(bytes:Buffer,stage:ImageStage,limits:ReturnType<typeof nodeImageLimits>) {
  checkImageBytes(bytes.length,stage);
  if(!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw invalid();
  let at=8,w=0,h=0,depth=0,type=0,ended=false,closedData=false;
  let palette:Buffer|undefined,alpha:Buffer|undefined;
  const blocks:Buffer[]=[];
  while(at+12<=bytes.length){
    const n=bytes.readUInt32BE(at),end=at+12+n;
    if(end>bytes.length)throw invalid();
    const name=bytes.toString('ascii',at+4,at+8),data=bytes.subarray(at+8,end-4);
    if(crc32(bytes.subarray(at+4,end-4))!==bytes.readUInt32BE(end-4))throw invalid();
    if((at===8)!==(name==='IHDR'))throw invalid();
    if(name==='IHDR'){
      if(n!==13)throw invalid();
      w=data.readUInt32BE(0);h=data.readUInt32BE(4);depth=data[8];type=data[9];
      if(!w||!h||!validDepths[type]?.includes(depth)||data[10]||data[11]||data[12])throw invalid();
      if(w*h>limits.maxPixels)throw new AssemblyPlatformLimitError('image_pixels',{stage,width:w,height:h,maxPixels:limits.maxPixels},
        `PNG 尺寸 ${w}×${h} 超过本节点 ${limits.maxPixels} 像素预算。`);
    } else if(name==='IDAT'){if(closedData||type===3&&!palette)throw invalid();blocks.push(data);}
    else if(name==='PLTE'){if(blocks.length||palette||n%3||!n||n>768||type===0||type===4)throw invalid();palette=data;}
    else if(name==='tRNS'){if(blocks.length||alpha||type===0&&n!==2||type===2&&n!==6||type===3&&(!palette||n>palette.length/3)||type===4||type===6)throw invalid();alpha=data;}
    else if(name==='IEND'){if(n||end!==bytes.length)throw invalid();ended=true;break;}
    else if(['acTL','fcTL','fdAT'].includes(name)||!(bytes[at+4]&32))throw invalid();
    if(blocks.length&&name!=='IDAT')closedData=true;
    at=end;
  }
  if(!ended||!blocks.length||type===3&&(!palette||palette.length%3))throw invalid();
  const count=channels[type],row=Math.ceil(w*count*depth/8),bpp=Math.max(1,Math.ceil(count*depth/8)),length=(row+1)*h;
  checkScanlineBudget(w,h,length,stage,limits.maxScanlineBytes);
  let raw:Buffer;
  try {raw=inflateSync(Buffer.concat(blocks),{maxOutputLength:length});} catch {throw invalid();}
  if(raw.length!==length)throw invalid();
  for(let off=0;off<length;off+=row+1)if(raw[off]>4)throw invalid();
  return {w,h,depth,type,palette,alpha,count,row,bpp,raw};
}

function decodedSamples({w,h,depth,type,palette,alpha,count,row,bpp,raw}:ReturnType<typeof unpackPng>) {
  const pixels=Buffer.alloc(w*h*4),max=2**depth-1;let exact8=true;
  for(let y=0;y<h;y++){
    const off=y*(row+1)+1,filter=raw[off-1];
    for(let j=0;filter!==0&&j<row;j++){
      const a=j>=bpp?raw[off+j-bpp]:0,b=y?raw[off+j-row-1]:0,c=y&&j>=bpp?raw[off+j-row-1-bpp]:0;
      raw[off+j]+=filter===1?a:filter===2?b:filter===3?(a+b)>>>1:paeth(a,b,c);
    }
    const sample=(i:number)=>depth===16?raw.readUInt16BE(off+i*2):depth===8?raw[off+i]:raw[off+Math.floor(i*depth/8)]>>>(8-depth-i*depth%8)&max;
    const scale=(n:number)=>{if(depth===16&&n%257!==0)exact8=false;return Math.round(n*255/max);};
    for(let x=0;x<w;x++){
      const i=x*count,p=(y*w+x)*4,v=sample(i);
      if(type===3){
        if(v*3+2>=palette!.length)throw invalid();
        pixels[p]=palette![v*3];pixels[p+1]=palette![v*3+1];pixels[p+2]=palette![v*3+2];pixels[p+3]=alpha?.[v]??255;
      }else{
        const rgb=type===2||type===6,g=rgb?sample(i+1):v,b=rgb?sample(i+2):v;
        pixels[p]=scale(v);pixels[p+1]=scale(g);pixels[p+2]=scale(b);
        const transparent=alpha?.length===(rgb?6:2)&&v===alpha.readUInt16BE(0)&&(!rgb||g===alpha.readUInt16BE(2)&&b===alpha.readUInt16BE(4));
        pixels[p+3]=type===4||type===6?scale(sample(i+count-1)):transparent?0:255;
      }
    }
  }
  return {w,h,pixels,exact8};
}

/** Check the PNG chunks and complete decompressed data, including individual palette indices when necessary. */
export function pngDimensions(bytes:Buffer,stage:ImageStage='decode',limits=nodeImageLimits()) {
  const image=unpackPng(bytes,stage,limits);
  if(image.type===3&&image.palette!.length/3<2**image.depth)decodedSamples(image);
  return {w:image.w,h:image.h};
}

export function decodePng(bytes:Buffer,stage:ImageStage='decode') {
  return decodedSamples(unpackPng(bytes,stage,nodeImageLimits()));
}
