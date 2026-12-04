import { readFile, mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { inTaskArea, requestDigest } from '../src/native-task-store.js';
import { sha256 } from '../src/native-image-store.js';
import { transactionFileTools } from '../src/native-transaction-files.js';
import type { NativeTaskInput, NativeTransactionFiles } from '../src/native-task-types.js';

it('publishes a verified file only to the active read-only inputs tree, with idempotent concurrent reads',async()=>{
  const root=await mkdtemp(join(tmpdir(),'qz-transaction-files-')),bytes=Buffer.from('accepted deliverable');
  const file={path:'results/order/r0/document.txt',bytes,sha256:sha256(bytes)};
  const library:NativeTransactionFiles={transactionId:'project',list:vi.fn(async()=>({items:[],nextCursor:null})),memory:vi.fn(async()=>({items:[],nextCursor:null})),read:vi.fn(async()=>file)};
  const input:NativeTaskInput={workspacePath:root,prompt:'read selected file',transactionFiles:library};
  try{
    expect(requestDigest(input)).not.toBe(requestDigest({...input,transactionFiles:undefined}));
    expect(()=>requestDigest({...input,files:[{path:'transaction-library/x',bytes}]})).toThrow();
    expect(transactionFileTools({...input,transactionFiles:undefined},'unused')).toEqual([]);
    await inTaskArea(root,input,async work=>{
      const [list,read]=transactionFileTools(input,work),args={fileId:'11111111-1111-4111-8111-111111111111:0'};
      await list.invoke({},'list');expect(library.list).toHaveBeenCalledWith(undefined);
      const memory=transactionFileTools(input,work).find(t=>t.name==='list_transaction_memory')!;
      await memory.invoke({cursor:args.fileId},'memory');expect(library.memory).toHaveBeenCalledWith(args.fileId);
      const [first,second]=await Promise.all([read.invoke(args,'first'),read.invoke(args,'second')]);
      expect(first).toEqual({path:join(work,'inputs/transaction-library',file.path),sha256:file.sha256,sizeBytes:bytes.length});
      expect(second).toEqual(first);expect(library.read).toHaveBeenCalledTimes(1);
      expect(await readFile(join(work,'inputs/transaction-library',file.path))).toEqual(bytes);
      vi.mocked(library.read).mockResolvedValueOnce({...file,path:'../unrelated'});
      expect(await read.invoke({fileId:'other'},'traversal')).toMatchObject({status:'unavailable'});
      vi.mocked(library.read).mockResolvedValueOnce({...file,path:'results/alternate.txt',sha256:'0'.repeat(64)});
      expect(await read.invoke({fileId:'other'},'unverified')).toMatchObject({status:'unavailable'});
      await expect(readFile(join(work,'inputs/transaction-library/results/alternate.txt'))).rejects.toHaveProperty('code','ENOENT');
      vi.mocked(library.read).mockResolvedValueOnce({...file,path:'results/order/r0/DOCUMENT.txt'});
      expect(await read.invoke({fileId:'other'},'case-collision')).toMatchObject({status:'unavailable'});
      const other=join(root,'unrelated');await mkdir(other);
      await symlink(other,join(work,'inputs/transaction-library','foreign'),'junction');
      vi.mocked(library.read).mockResolvedValueOnce({...file,path:'foreign/a.txt'});
      expect(await read.invoke({fileId:'other'},'linked-parent')).toMatchObject({status:'unavailable'});
      await expect(readFile(join(other,'a.txt'))).rejects.toHaveProperty('code','ENOENT');
    });
  }finally{await rm(root,{recursive:true,force:true});}
});
