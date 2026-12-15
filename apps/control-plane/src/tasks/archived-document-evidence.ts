import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {DataSource} from 'typeorm';
import {TaskArtifactService} from './task-artifact.service.js';
import {primaryArtifactPaths,selectDeliveryNodes,type DeliveryResultNode} from './delivery-content.js';
import type {ExecutionProof} from './delivery-acceptance.js';
import type {TaskWorkspaceService} from './task-workspace.service.js';

const execute=promisify(execFile);
// Parse only standard PresentationML slide relationships. No extraction, rendering, external references or macros.
const readSlides=String.raw`
import io,json,posixpath,re,sys,zipfile,xml.etree.ElementTree as ET
p='{http://schemas.openxmlformats.org/presentationml/2006/main}'
a='{http://schemas.openxmlformats.org/drawingml/2006/main}'
r='http://schemas.openxmlformats.org/officeDocument/2006/relationships'
def xml(z,name):
    info=z.getinfo(name)
    if info.file_size>2*1024*1024 or info.flag_bits&1: raise ValueError()
    data=z.read(info).decode('utf-8-sig')
    if '<!DOCTYPE' in data.upper() or '<!ENTITY' in data.upper() or '\x00' in data: raise ValueError()
    return ET.fromstring(data)
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
    if len(z.infolist())>5000 or len(z.namelist())!=len(set(z.namelist())): raise ValueError()
    rels={e.get('Id'):e.get('Target','') for e in xml(z,'ppt/_rels/presentation.xml.rels')
          if e.get('Type')==r+'/slide' and e.get('TargetMode','Internal')=='Internal'}
    ids=xml(z,'ppt/presentation.xml').findall(p+'sldIdLst/'+p+'sldId')
    if not 1<=len(ids)<=250: raise ValueError()
    seen=set()
    pages=[]
    total=0
    for i,ref in enumerate(ids,1):
        name=posixpath.join('ppt',rels[ref.attrib['{'+r+'}id']]).lstrip('/')
        if not re.fullmatch(r'ppt/slides/slide[0-9]+\.xml',name) or name in seen: raise ValueError()
        seen.add(name)
        total+=z.getinfo(name).file_size
        if total>32*1024*1024: raise ValueError()
        slide=xml(z,name)
        if slide.tag!=p+'sld': raise ValueError()
        if slide.get('show','1') in ('0','false','off'): continue
        words=[''.join(t.text or '' for t in para.iter(a+'t')) for para in slide.findall('./'+p+'cSld/'+p+'spTree//'+a+'p')]
        pages.append([i,' '.join(' '.join(words).split())[:520]])
    if not pages: raise ValueError()
    print(json.dumps(pages))
`;

// Documents are untrusted. Decode in a short-lived, bounded process without passing any service credentials.
const readPdf=String.raw`
import io,json,logging,sys,unicodedata
logging.disable(logging.CRITICAL)
if sys.platform.startswith('linux'):
    import resource
    resource.setrlimit(resource.RLIMIT_AS,(384*1024*1024,)*2)
    resource.setrlimit(resource.RLIMIT_CPU,(8,8))
if sys.argv[1]: sys.path.insert(0,sys.argv[1])
from pypdf import PdfReader
refs=json.loads(sys.stdin.buffer.readline(512*1024))
pdf=PdfReader(io.BytesIO(sys.stdin.buffer.read()))
if pdf.is_encrypted or not 1<=len(pdf.pages)<=200: raise ValueError()
pages,whole=[],[]
length=0
for i,page in enumerate(pdf.pages,1):
    text=' '.join(page.extract_text().split())
    length+=len(text)
    if length>4*1024*1024: raise ValueError()
    whole.append(text)
    excerpt=text if len(text)<=510 else text[:370]+' … '+text[-130:]
    pages.append([i,str(len(text))+' 字。'+excerpt if text else ''])
def normalize(s):
    return ''.join(ch for ch in unicodedata.normalize('NFKC',s).lower() if ch.isalnum())
raw=''.join(''.join(whole).split())
doc=normalize(raw)
urls=set(e['source'] for e in refs)
quotes=[(e['source'],normalize(e['excerpt'])) for e in refs if len(normalize(e['excerpt']))>=14]
matches=[url for url,quote in quotes if quote in doc]
stats=[sum(url in raw for url in urls),len(urls),len(matches),len(quotes),len(set(matches))]
print(json.dumps({'pages':pages,'stats':stats}))
`;

type Contents={pages:[number,string][];stats?:[number,number,number,number,number]};
function researchReferences(nodes:DeliveryResultNode[],key:string){
  const parentKeys=new Set(nodes.find(n=>n.nodeKey===key)?.dependsOn??[]);
  return nodes.filter(n=>n.capability==='research.web' && parentKeys.has(n.nodeKey) && n.output?.status==='succeeded')
    .flatMap(n=>Array.isArray(n.output?.evidence)?n.output.evidence:[])
    .filter(e=>typeof e?.source==='string' && /^https?:\/\//i.test(e.source) && e.source.length<=1024 &&
      typeof e.excerpt==='string' && e.excerpt.length<=1500).slice(0,48)
    .map(e=>({source:e.source,excerpt:e.excerpt}));
}

async function readPages(bytes:Buffer,isPdf:boolean,refs:ReturnType<typeof researchReferences>):Promise<Contents>{
  const python=process.platform==='win32'?'python':'/usr/bin/python3';
  const args=isPdf?['-I','-B','-c',readPdf,process.env.MG_PDF_LIB??'']:['-I','-S','-c',readSlides];
  const proc=execute(python,args,{encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024,windowsHide:true,
    env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,LANG:'C.UTF-8'}});
  proc.child.stdin?.on('error',()=>{});
  if(isPdf)proc.child.stdin?.write(JSON.stringify(refs)+'\n');
  proc.child.stdin?.end(bytes);
  const {stdout}=await proc;
  const data=JSON.parse(stdout);
  return isPdf?data:{pages:data};
}

export async function archivedDocumentProofs(db:DataSource,workspaces:TaskWorkspaceService,taskId:string,
  nodes:DeliveryResultNode[]):Promise<ExecutionProof[]>{
  const primary=selectDeliveryNodes(nodes).flatMap(n=>primaryArtifactPaths(n)
    .filter(path=>/\.(pdf|pptx)$/i.test(path)).map(path=>({node:n.nodeKey,path})));
  if(!primary.length)return [];
  const rows=await db.query<{id:string;node:string;size:string;path:string}[]>(`SELECT f.id,n.node_key AS node,f.size_bytes AS size,f.original_path AS path
    FROM tasks t JOIN task_plans p ON p.task_id=t.id AND p.version=t.current_plan_version
    JOIN task_nodes n ON n.plan_id=p.id AND n.state='completed'
    JOIN task_attempts a ON a.task_node_id=n.id AND a.state='completed' AND a.instance_id=n.output->>'instanceId'
    JOIN task_artifacts f ON f.task_id=t.id AND f.task_node_id=n.id AND f.task_attempt_id=a.id
    JOIN jsonb_to_recordset($2::jsonb) AS chosen(node text,path text) ON chosen.node=n.node_key AND chosen.path=f.original_path
    WHERE t.id=$1 AND n.output->'artifacts' @>
      jsonb_build_array(jsonb_build_object('path',f.original_path,'sha256',f.sha256)) ORDER BY n.node_key,f.original_path LIMIT 8`,
    [taskId,JSON.stringify(primary)]);
  const archive=new TaskArtifactService(db,workspaces);
  const proofs:ExecutionProof[]=[];
  for(const row of rows){
    const isPdf=/\.pdf$/i.test(row.path),format=isPdf?'pdf':'pptx';
    try{
      if(Number(row.size)>(isPdf?32:80)*1024*1024)throw new Error('Oversize document');
      const file=await archive.openForDownload(taskId,row.id);
      const {pages,stats}=await readPages(file.content,isPdf,researchReferences(nodes,row.node));
      if(stats && stats[1]>0){
        const [urls,total,quotes,quoteCount,sources]=stats;
        proofs.push({node:row.node,source:'pdf-crosscheck:'+row.id,
          text:'比对本次上游检索与归档 PDF 全部 '+pages.length+' 页，匹配 '+urls+'/'+total+' 个来源网址，'+quotes+'/'+quoteCount+
            ' 条引文，命中引文来自 '+sources+' 个来源。网址忽略空白，引文按字母数字归一化匹配，至少 14 个字符。仅证明匹配部分，不证明全文完整。'});
      }
      const count=Math.min(Math.floor(32/rows.length),pages.length);
      for(let i=0;i<count;i++){
        const [index,text]=pages[Math.round(i*(pages.length-1)/Math.max(1,count-1))]!;
        proofs.push({node:row.node,source:format+':'+row.id+(isPdf?'#page-':'#slide-')+index,
          text:'已核验归档 '+file.fileName.slice(-85)+'，共 '+pages.length+(isPdf?' 页':' 页未隐藏')+'。第 '+index+
            ' 页文字节选（不证明版面或外部事实） '+(text||'未提取到文字')});
      }
    }catch{
      proofs.push({node:row.node,source:format+'-unverified:'+row.id,text:'归档文件无法提取正文，文件名和自检不证明内容符合要求。'});
    }
  }
  return proofs;
}
