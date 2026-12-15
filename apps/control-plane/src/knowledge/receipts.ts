import {createHash} from 'node:crypto';
import type {DataSource,EntityManager} from 'typeorm';
import type {ExecutionProof} from '../tasks/delivery-acceptance.js';

type Row=Record<string,unknown>;
const field=(s:unknown)=>typeof s==='string'?Array.from(s.replace(/[\u0000-\u001f]/g,' ')).slice(0,100).join(''):'';
const count=(s:unknown)=>Number.isSafeInteger(s)?String(s):'未知';
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** Use only tool responses returned by the authorized hub. No raw queries, document bodies or connection settings. */
export function knowledgePages(tool:string,params:unknown,response:unknown):string[] {
  const result=response as Row,args=params as Row;
  if(!Array.isArray(result?.items))return [];
  const rows:Row[]=result.items.slice(0,20);
  const filter=tool==='knowledge_datasets_list'?
    (args?.systemId?'，限定系统 '+field(args.systemId):'')+(args?.keyword?'，有关键词筛选':'，未按关键词筛选'):'';
  const heading='中台授权知识库查询，范围为本单可访问数据'+filter+'，第 '+count(result.page)+' 页，每页 '+count(args?.pageSize??5)+
    '，总数 '+count(result.total)+'，下页 '+(result.nextPage===null?'无':count(result.nextPage))+'。';
  const lines=rows.map(x=>{
    if(tool==='knowledge_systems_list')return field(x.name)+' ('+field(x.id)+') '+field(x.provider)+' '+field(x.status)+'，库数 '+count(x.count);
    if(tool==='knowledge_datasets_list')return field(x.systemId)+' / '+field(x.name)+'，文档数 '+count(x.documentCount)+'，分块数 '+count(x.chunkCount);
    const origin=field(x.datasetName)+' / '+field(x.title||x.name||x.documentId);
    if(tool==='knowledge_documents_list')return origin+'，文档 '+field(x.id)+'，分块数 '+count(x.chunkCount);
    return origin+'，文档 '+field(x.documentId)+'，片段 '+field(x.chunkId)+'，原文摘要值 '+digest(x.text??'').slice(0,16);
  });
  const pages:string[]=[];
  let page=heading;
  for(const line of lines){
    // The acceptance envelope allows 700 UTF-16 units per proof. Never cut a row in half.
    const row=line.length>700-heading.length-1?line.slice(0,698-heading.length)+'…':line;
    if(page.length+1+row.length>700){pages.push(page);page=heading}
    page+='\n'+row;
  }
  pages.push(page);
  return pages;
}

/** Caller holds the task lock and has rechecked this exact lease and the owner's grants. */
export async function recordKnowledge(db:EntityManager,attempt:string,tool:string,args:unknown,result:unknown){
  const pages=knowledgePages(tool,args,result);
  if(!pages.length)return;
  await db.query(`INSERT INTO task_knowledge_receipts(attempt_id,tool,digest,pages)
    SELECT $1,$2,$3,$4 WHERE (SELECT count(*) FROM task_knowledge_receipts WHERE attempt_id=$1)<128
    ON CONFLICT DO NOTHING`,[attempt,tool,digest(pages),pages]);
}

export async function knowledgeProofs(db:DataSource,taskId:string):Promise<ExecutionProof[]>{
  const rows=await db.query<{node:string;tool:string;id:string;pages:string[]}[]>(`
    SELECT n.node_key AS node,r.tool,r.id,r.pages FROM tasks t
    JOIN task_plans p ON p.task_id=t.id AND p.version=t.current_plan_version
    JOIN task_nodes n ON n.plan_id=p.id AND n.state='completed' AND n.output->>'status'='succeeded'
    JOIN task_attempts a ON a.task_node_id=n.id AND a.state='completed' AND a.instance_id=n.output->>'instanceId'
    JOIN task_knowledge_receipts r ON r.attempt_id=a.id
    WHERE t.id=$1 AND t.execution_mode='fully_autonomous' ORDER BY r.id LIMIT 128`,[taskId]);
  const proofs:ExecutionProof[]=[];
  // Give later reads and early catalog calls space even if a lookup returned many chunks.
  for(let i=0;proofs.length<48 && rows.some(row=>row.pages.length>i);i++){
    for(const r of rows){
      const text=r.pages[i];
      if(text)proofs.push({node:r.node,source:'control-plane:'+r.tool+':'+r.id+'-'+(i+1),text});
      if(proofs.length===48)break;
    }
  }
  return proofs;
}
