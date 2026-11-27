import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { renderNativeImage } from '../../packages/assembled-agent/src/image-export.js';

const background=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAIAAABChommAAAAFUlEQVR4nGN89+4dAyHARFDFsFcEAD6RAtoCbC+GAAAAAElFTkSuQmCC','base64');
function layout(bytes:Buffer) {
  let at=8;
  while(at+12<=bytes.length) {
    const length=bytes.readUInt32BE(at),body=bytes.subarray(at+8,at+8+length);
    if(bytes.toString('ascii',at+4,at+8)==='iTXt' && body.subarray(0,12).toString()==='qizhi.layout')
      return JSON.parse(body.subarray(17).toString('utf8'));
    at+=12+length;
  }
  throw new Error('Missing authenticated layout metadata');
}
describe('宿主导出原生底图',()=>{
  it('writes the requested dimensions and renders every character in a Kai font inside the selected region',async()=>{
    const text='江上明月\n水中清影';
    const png=await renderNativeImage(background,{width:480,height:270,caption:{text,font:'kai',position:'right'}});
    expect([png.readUInt32BE(16),png.readUInt32BE(20)]).toEqual([480,270]);
    const receipt=layout(png);
    expect(receipt.sourceSha256).toBe(createHash('sha256').update(background).digest('hex'));
    expect(receipt.caption).toMatchObject({text,position:'right'});
    expect(receipt.caption.font).toMatch(/kai|楷/i);
    expect(receipt.caption.boxes).toHaveLength(2);
    for(const [left,top,right,bottom] of receipt.caption.boxes) {
      expect(left).toBeGreaterThan(230);expect(right).toBeLessThan(480);expect(top).toBeGreaterThan(0);expect(bottom).toBeLessThan(270);
    }
    const bare=await renderNativeImage(background,{width:480,height:270});
    expect(layout(bare)).not.toHaveProperty('caption');
    const compressed=(image:Buffer)=>image.subarray(image.indexOf('IDAT')+4,image.lastIndexOf('IEND')-8);
    expect(compressed(png)).not.toEqual(compressed(bare));
  });
  it('rejects invalid bytes, excessive dimensions and unreadable layouts',async()=>{
    await expect(renderNativeImage(Buffer.from('text'),{width:100,height:100})).rejects.toThrow(/底图/);
    await expect(renderNativeImage(background,{width:4096,height:4096})).rejects.toThrow(/像素/);
    await expect(renderNativeImage(background,{width:64,height:64,caption:{text:'字'.repeat(260),font:'kai'}})).rejects.toThrow(/无法容纳/);
  });
  it('keeps Chinese clauses together when a caption needs a second line',async()=>{
    const png=await renderNativeImage(background,{width:1920,height:1080,caption:{text:'山色连天远，江流向海平。',font:'kai',position:'left'}});
    expect(layout(png).caption.lines).toEqual(['山色连天远，','江流向海平。']);
  });
});
