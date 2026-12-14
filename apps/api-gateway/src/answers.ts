import type {InteractionRequest} from '../../../packages/agent-protocol/src/index.js';

export const automaticNote='本单无人值守。请根据原始需求、已有资料及已授权资源自主决定，采用合理默认值继续完成。请说明缺失信息，不得虚构资料或扩大授权。';
const sensitive=/(?<!已)授权|权限|口令|密码|验证码|密钥|凭证|支付|付款|转账|删除|对外发布|发布到|发布至|确认发布|发送至|发送给|发送邮件|公众号|password|secret|credential|token|permission|authori[sz]|publish|payment|delete|transfer|send(ing)?\b/i;
const positive=/^(confirm(ed)?|approve[d]?|accept(ed)?|continue|yes|ok|同意|确认|通过|继续|批准|是)$/i;
const confirmation=/^(decision|confirm(ed)?|approve[d]?|accept(ed)?|approval|proceed|continue|同意|确认)$/i;
const freeText=/^(answer|response|comment|note|feedback|material[s]?|preference[s]?|instruction[s]?|description|supplement|requirement[s]?|style|audience|tone|意见|回答|资料)$/i;
const recommended=/^(recommended|default|推荐|默认)$|[（(【\[]\s*(推荐|默认|recommended|default)\s*[）)】\]]/i;
type Decision={response:Record<string,unknown>}|{error:'AUTHORIZATION_REQUIRED'|'MISSING_INPUT'};

/** Fixed form conventions only. Tool and dataset authorization remains with the platform. */
export function automaticAnswer(q:InteractionRequest):Decision {
  const {properties,required=[]}=q.responseSchema;
  if(sensitive.test([q.title,q.prompt,q.responseTarget,...Object.keys(properties)].join(' ')))
    return {error:'AUTHORIZATION_REQUIRED'};
  const response:Record<string,unknown>=Object.create(null);
  const fields=new Set(required);
  if(q.kind==='confirmation'){
    for(const name of Object.keys(properties))if(confirmation.test(name) || name==='answer')fields.add(name);
  }
  for(const name of fields){
    const rule=properties[name];
    if(!rule)return {error:'MISSING_INPUT'};
    const isDecision=confirmation.test(name) || (q.kind==='confirmation' && name==='answer');
    if(rule.enum){
      const options=rule.enum.filter(v=>typeof v==='string' && recommended.test(v));
      const value=isDecision ? rule.enum.find(v=>v===true || (typeof v==='string' && positive.test(v)))
        : options.length===1?options[0]:undefined;
      if(value===undefined)return {error:'MISSING_INPUT'};
      if(sensitive.test(String(value)))return {error:'AUTHORIZATION_REQUIRED'};
      response[name]=value;
    }else if(isDecision && rule.type==='boolean')response[name]=true;
    else if(isDecision && rule.type==='string')response[name]='confirm';
    else if(rule.type==='string' && freeText.test(name)){
      response[name]=!rule.maxLength || rule.maxLength>=automaticNote.length?automaticNote:'请依据已有资料自主决定。';
    }else return {error:'MISSING_INPUT'};
  }
  return {response};
}
