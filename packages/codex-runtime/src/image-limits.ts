const MiB=1024*1024;
export const imageBudgetEnvironmentKeys=['MG_ASSEMBLY_IMAGE_MAX_EDGE','MG_ASSEMBLY_IMAGE_MAX_PIXELS','MG_ASSEMBLY_IMAGE_MAX_SCANLINE_BYTES'] as const;
export const nativeSourceByteLimit=12*MiB,exportImageByteLimit=24*MiB;
// The decoder expands each pixel to RGBA. Its largest possible sample buffer is 128 MiB.
const hardPixelLimit=32*1024*1024;
export class ImageBudgetConfigurationError extends Error {}

function nodeBudget(name:string,fallback:number,min:number,max:number) {
  const raw=process.env[name];
  if(raw===undefined||raw==='')return fallback;
  const value=Number(raw);
  if(!/^\d+$/.test(raw)||!Number.isSafeInteger(value)||value<min||value>max)
    throw new ImageBudgetConfigurationError(`节点图片配置 ${name} 须为 ${min} 至 ${max} 之间的整数。`);
  return value;
}

/** Render recipes constrain both edges. Original provider images may have a different aspect ratio. */
export function nodeImageLimits() {
  const minEdge=64,maxEdge=nodeBudget('MG_ASSEMBLY_IMAGE_MAX_EDGE',4096,minEdge,16384);
  const maxPixels=nodeBudget('MG_ASSEMBLY_IMAGE_MAX_PIXELS',Math.min(maxEdge*maxEdge,hardPixelLimit),1,hardPixelLimit);
  const maxScanlineBytes=nodeBudget('MG_ASSEMBLY_IMAGE_MAX_SCANLINE_BYTES',80*MiB,1,160*MiB);
  return {minEdge,maxEdge,maxPixels,maxScanlineBytes,sourceBytes:nativeSourceByteLimit,exportBytes:exportImageByteLimit};
}

export function nativeImageCapabilityDescription() {
  try {
    const {minEdge,maxEdge,maxPixels,maxScanlineBytes}=nodeImageLimits();
    return `本节点的 PNG 排版工具可导出宽、高各为 ${minEdge} 至 ${maxEdge} 的整数像素尺寸。解码和排版预算为 ${maxPixels} 像素，扫描线解压预算为 ${maxScanlineBytes} 字节。`+
      `原生工具底图上限 ${nativeSourceByteLimit/MiB} MiB，成品文件上限 ${exportImageByteLimit/MiB} MiB。工单的上传字节规定单独核验。`;
  } catch(error) {
    if(error instanceof ImageBudgetConfigurationError)return '本节点的原生图片组件因预算配置无效暂不可用。';
    throw error;
  }
}

export const ASSEMBLY_PLATFORM_LIMIT='ASSEMBLY_PLATFORM_LIMIT' as const;
type ImageLimit='render_dimensions'|'image_pixels'|'png_scanlines'|'image_bytes';
export type ImageStage='source'|'render_input'|'export'|'decode';
type LimitDetails={
  stage:ImageStage;width?:number;height?:number;minEdge?:number;maxEdge?:number;maxPixels?:number;
  scanlineBytes?:number;maxScanlineBytes?:number;bytes?:number;maxBytes?:number;
};
export class AssemblyPlatformLimitError extends Error {
  readonly code=ASSEMBLY_PLATFORM_LIMIT;
  constructor(readonly limit:ImageLimit,readonly details:LimitDetails,message:string) {
    super(message);
    this.name='AssemblyPlatformLimitError';
  }
  /** Keep the provider's public error type and retry fence when a verified image hits this node's budget. */
  wrap<T extends Error>(error:T) {
    return Object.assign(error,{code:this.code,limit:this.limit,details:this.details,cause:this});
  }
}

export function checkScanlineBudget(width:number,height:number,scanlineBytes:number,stage:ImageStage,maxScanlineBytes:number) {
  if(scanlineBytes>maxScanlineBytes)throw new AssemblyPlatformLimitError('png_scanlines',{stage,width,height,scanlineBytes,maxScanlineBytes},
    `PNG 解压扫描线需要 ${scanlineBytes} 字节，超过本节点 ${maxScanlineBytes} 字节预算。`);
}

export function checkRenderDimensions(width:number,height:number,limits=nodeImageLimits()) {
  if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height))throw new Error('图片的宽和高须为整数像素。');
  const {minEdge,maxEdge,maxPixels}=limits;
  if(width<minEdge||height<minEdge||width>maxEdge||height>maxEdge||width*height>maxPixels)
    throw new AssemblyPlatformLimitError('render_dimensions',{stage:'export',width,height,minEdge,maxEdge,maxPixels},
      `请求导出 ${width}×${height}，本节点的图片排版预算为每边 ${minEdge} 至 ${maxEdge} 像素、总计最多 ${maxPixels} 像素。`);
  // The layout renderer always emits non-interlaced 8-bit RGB, plus one filter byte per row.
  checkScanlineBudget(width,height,(width*3+1)*height,'export',limits.maxScanlineBytes);
}

export function checkImageBytes(bytes:number,stage:ImageStage) {
  const maxBytes=stage==='source'?nativeSourceByteLimit:exportImageByteLimit;
  if(bytes>maxBytes) {
    const label=stage==='source'?'原生工具底图':stage==='render_input'?'待排版图片':'PNG 文件';
    throw new AssemblyPlatformLimitError('image_bytes',{stage,bytes,maxBytes},
      `${label}已有 ${bytes} 字节，超过当前 ${maxBytes/MiB} MiB 上限。`);
  }
}
