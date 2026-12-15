import type {InteractionRequest} from '../../../../packages/agent-protocol/src/index.js';
import {automaticAnswer,automaticNote} from '../../../api-gateway/src/answers.js';

export const autonomousNote=automaticNote;
type Decision={response:Record<string,unknown>}|{error:'AUTHORIZATION_REQUIRED'|'MISSING_INPUT'};

// These checks decline requests for new authority. The capability and tool gates
// remain responsible for enforcing the original grant at execution time.
const restricted=/(?<!已)授权|权限|密钥|口令|密码|验证码|凭证|登录|令牌|签章|签署合同|访问公网|联网许可|api[_ -]?key|access[_ -]?code|internetAccess|credential|auth(?:ori[sz]|entication)|permission|secret|token|password|otp\b/i;
const sideEffect=/支付|付款|转账|扣款|下单|购买|删除|清空|覆盖(?:文件|原|旧|现有)|对外|外部系统|发布(?!日期|时间)|发给|发往|发送|转发|推送|群发|共享给|公开分享|提交到|上传到|external[_ -]?write|publish|send|forward|pay(?:ment)?\b|purchase|transfer|delete|overwrite|share\s+with/i;
const fact=/金额|余额|发票|银行账号|手机号|身份证|信用代码|合同编号|签署日期|是否属实|真实性|真实数据|实际数|invoice|amount|bank[_ -]?account|phone[_ -]?number/i;
const needsInput=/(?<!已)(?:上传|补交|补传)|尚未提供|未收到|(?<!已)(?:缺少|提供|补充|填写|输入|给出).{0,24}(?:资料|材料|文件|附件|链接|网址|数据|报表|编号|代码|地址|日期|原文|姓名|名称)|(?:资料|材料|文件|附件|数据|报表)缺失|\b(?:attach|upload|missing|required file|provide the original)\b/i;
const preference=/偏好|风格|颜色|配色|排版|语气|受众|主题|重点|关注|领域|方向|格式|选题|方案|分镜|预览|草稿|大纲|布局|设计|继续|沿用|默认|推荐|已有|现有|已授权|已上传|已提供|已绑定|按原始需求|style|preference|audience|tone|format|default|recommend|continue|proceed|existing|proposal|plan\b/i;
const preferenceField=/^(?:preferences?|style|audience|tone)$/i;
const recommendation=/^(?:recommended|default|推荐|默认)$|[（(【\[]\s*(?:推荐|默认|recommended|default)\s*[）)】\]]/i;
const normalize=(s:string)=>s.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g,'').replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu,'');
const unsafe=(s:string)=>restricted.test(s) || sideEffect.test(s);

/** A free-text answer is an instruction to use existing resources, never a substitute for a missing fact. */
export function autonomousAnswer(q:InteractionRequest):Decision {
  const {properties}=q.responseSchema;
  // Assembled agents use “补充工作资料” as their fallback title even for style questions.
  const question=[q.title==='补充工作资料'?'':q.title,q.prompt].map(normalize).join('\n');
  const scope=[question,normalize(q.responseTarget),...Object.keys(properties).map(normalize)].join('\n');
  if(unsafe(scope))return {error:'AUTHORIZATION_REQUIRED'};
  if(fact.test(scope) || needsInput.test(question))return {error:'MISSING_INPUT'};

  // Reuse the gateway's fixed schema conventions without changing its behavior.
  const decision=automaticAnswer(q);
  if('error' in decision)return decision;
  const entries=Object.entries(decision.response);
  if(!entries.length)return {error:'MISSING_INPUT'};
  for(const [name,value] of entries){
    const rule=properties[name];
    if(typeof value==='string'){
      if(rule.enum && unsafe(normalize(value)))return {error:'AUTHORIZATION_REQUIRED'};
      if(value.length<(rule.minLength??0) || value.length>(rule.maxLength??4000))return {error:'MISSING_INPUT'};
    }
    if(typeof value!==rule.type)return {error:'MISSING_INPUT'};
    // A recommendation can be used as-is. Open text and blanket consent require
    // a recognizable ordinary planning or creative decision.
    const recommended=rule.enum && typeof value==='string' && recommendation.test(value);
    if(!recommended && !preferenceField.test(name) && !preference.test(question))return {error:'MISSING_INPUT'};
  }
  return decision;
}
