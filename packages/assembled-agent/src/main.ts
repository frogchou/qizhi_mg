import { createEvent, loadAgentExecution } from '../../agent-runtime/src/index.js';
import { runEnvelope } from './execution.js';
import { checkedPackageResources, readPackageSnapshot } from './package.js';
import { selectedResources } from './turn.js';
import { object } from './types.js';

async function main() {
  const args=process.argv.slice(2);
  const at=(flag:string)=>args.includes(flag)?args[args.indexOf(flag)+1]:undefined;
  const packagePath=at('--package')??process.env.MG_ASSEMBLY_PACKAGE_PATH;
  const expectedDigest=at('--digest')??process.env.MG_ASSEMBLY_PACKAGE_DIGEST;
  const controller=new AbortController();
  const stop=()=>controller.abort();
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
  try {
    if (args.includes('--self-check')) {
      if (!packagePath || !expectedDigest) throw new Error('自检缺少平台固定的候选路径和摘要。');
      const snapshot=await readPackageSnapshot(packagePath,expectedDigest,checkedPackageResources);
      const probe=await snapshot.isolated({image:snapshot.image,code:'export function run(){return {node:process.versions.node}}',signal:controller.signal,
        job:{input:{},state:null,trial:false,reply:null,files:[],resources:selectedResources({skills:[],mcpTools:[]},[],[],[])}});
      if (!object(probe) || typeof probe.node!=='string' || Number(probe.node.split('.')[0])<22) throw new Error('固定镜像缺少受支持的 Node 运行环境。');
      process.stdout.write(JSON.stringify({ok:true,packageDigest:expectedDigest,node:probe.node})+'\n');
      return;
    }
    const run=await loadAgentExecution();
    try {
      if (!packagePath || !expectedDigest) throw new Error('启动缺少平台固定的候选路径和摘要。');
      let sequence=1;
      const trial=args.includes('--trial');
      const onEvent:NonNullable<Parameters<typeof runEnvelope>[0]['onEvent']>=(type,payload)=>
        run.reporter.report(createEvent(run.envelope,sequence++,type,payload));
      await onEvent('started',{stage:'assembly_start',trial,packageDigest:expectedDigest});
      await run.complete(await runEnvelope({packagePath,expectedDigest,envelope:run.envelope,trial,onEvent,signal:controller.signal}));
    } catch(error) { await run.fail(error); }
  } finally {
    process.off('SIGTERM',stop);
    process.off('SIGINT',stop);
  }
}
if (require.main===module) void main().catch(error=>{process.stderr.write((error instanceof Error?error.message:'装配运行失败。')+'\n');process.exitCode=1;});
