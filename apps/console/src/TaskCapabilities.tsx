import './task-capabilities.css';
import {useState} from 'react';

export type CapabilityOption = {capability:string;displayName:string;description?:string;defaultDelegation:boolean};
export type CapabilityCall = {id:string;planId:string;parentKey:string;childKey:string|null;requestKey:string;capability:string;
  state:string;childState:string|null;reason:string;explanation:string|null;createdAt:string;settledAt:string|null};

export function TaskScope({options,selected,change}:{options:CapabilityOption[];selected:string[]|undefined;change:(selected:string[]|undefined)=>void}) {
  return <details className="capability-scope"><summary>本任务的能力授权</summary>
    <label><input type="checkbox" checked={selected!==undefined} onChange={e=>change(e.target.checked?options.filter(o=>o.defaultDelegation).map(o=>o.capability):undefined)}/>指定允许使用的能力</label>
    {selected===undefined ? <p>中台按需求编排。智能体在执行中可自行调用本次提交时已就绪的只读能力。</p> :
      <div className="scope-options">{options.map(option=><label key={option.capability} title={option.description}>
        <input type="checkbox" checked={selected.includes(option.capability)} onChange={e=>change(e.target.checked?[...selected,option.capability]:selected.filter(c=>c!==option.capability))}/>
        <span>{option.displayName}<small>{option.capability}</small></span></label>)}{!options.length&&<p>尚无已就绪的能力。</p>}</div>}
  </details>;
}

export function CapabilityHistory({calls}:{calls:CapabilityCall[]}) {
  if (!calls.length) return null;
  const labels:Record<string,string>={waiting:'等待子调用',returned:'已交回',denied:'未获授权或无法调用',cancelled:'已停止'};
  return <section className="requirement-panel capability-history"><h3>执行中发起的能力调用</h3>
    <ol>{calls.map(call=><li key={call.id}><div><strong>{call.capability}</strong><span>{call.childState==='failed'?'已交回失败原因':labels[call.state]??call.state}</span></div>
      <p>{call.reason}</p>{call.explanation&&<p>{call.explanation}</p>}<small>{call.parentKey} 发起 · {new Date(call.createdAt).toLocaleTimeString('zh-CN')}
      {call.settledAt&&` · 耗时 ${Math.max(0,(Date.parse(call.settledAt)-Date.parse(call.createdAt))/1000).toFixed(1)} 秒`}</small></li>)}</ol>
  </section>;
}

type Dataset = {id:string;name:string};
export function DatasetScope({api,selection,change}:{api:<T>(path:string)=>Promise<T>;selection:string[]|undefined;change:(ids:string[]|undefined)=>void}) {
  const [options,setOptions]=useState<Dataset[]>([]);
  const [status,setStatus]=useState('');
  async function load() {
    setStatus('正在读取知识库目录…');
    try {
      const all:Dataset[]=[];
      let page:{items:Dataset[];connection?:{status:string;message:string}};
      do {
        page=await api('/v1/factory/assets?limit=100&offset='+all.length);
        if(page.connection?.status!=='connected') throw new Error(page.connection?.message||'知识库目录不可用。');
        all.push(...page.items);
      } while(page.items.length===100);
      setOptions(all);setStatus(all.length?'':'暂无可用知识库。');
    } catch(e) {setStatus(e instanceof Error?e.message:'知识库目录不可用。');}
  }
  return <details className="capability-scope"><summary>本任务的知识库范围</summary>
    <label><input type="checkbox" checked={selection!==undefined} onChange={e=>{change(e.target.checked?[]:undefined);if(e.target.checked)void load();}}/>指定可查的知识库</label>
    {selection===undefined?<p>使用中台配置的知识库范围。</p>:<><div className="scope-options">{options.map(k=><label key={k.id}>
      <input type="checkbox" checked={selection.includes(k.id)} onChange={e=>change(e.target.checked?[...selection,k.id]:selection.filter(id=>id!==k.id))}/>{k.name}
    </label>)}</div>{status&&<p role="status">{status}</p>}{selection.length===0&&<p>当前授权的知识库数量为零。</p>}</>}
  </details>;
}
