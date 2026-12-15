import { Client, EventDispatcher, WSClient, LoggerLevel } from '@larksuiteoapi/node-sdk';
import { pollScheduled } from './scheduled.js';
import { HttpChannelApi } from './control-plane.js';
import { createGateway } from './gateway.js';
import { FeishuApi } from './feishu.js';
import { normalizeMessage, normalizeCallback, normalizeMembership, normalizeRecall, type Application } from './feishu-events.js';
import type { Gateway, GatewayOptions } from './ports.js';

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('缺少配置 ' + name);
  return value;
}
function positiveInteger(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('配置须为正整数 ' + name);
  return value;
}
function readOptions(): GatewayOptions {
  const url = new URL(required('MG_INTAKE_CONTROL_PLANE_URL'));
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('中台地址格式无效');
  return {
    appId:required('MG_FEISHU_APP_ID'),tenantKey:required('MG_FEISHU_TENANT_KEY'),
    databaseUrl:required('MG_INTAKE_DATABASE_URL'),serviceToken:required('MG_INTAKE_SERVICE_TOKEN'),
    controlPlaneUrl:url.toString().replace(/\/$/,''),
    candidateTtlDays:positiveInteger('MG_INTAKE_CANDIDATE_TTL_DAYS',7),
    pollIntervalMs:positiveInteger('MG_INTAKE_POLL_INTERVAL_MS',2500),
  };
}
// SDK exceptions may carry HTTP request headers. Keep diagnostics free of headers and event bodies.
const sdkLogger = {
  error: () => console.error('飞书 SDK 请求失败，请核对应用配置和飞书事件日志。'),
  warn: () => {}, info: () => {}, debug: () => {}, trace: () => {},
};

export function bindEvents(gateway: Pick<Gateway,'receive'|'conversation'|'recallUnknown'>, app: Application, onGroupMessage: () => void) {
  return new EventDispatcher({logger:sdkLogger,loggerLevel:LoggerLevel.error}).register({
    'im.message.receive_v1': async raw => {
      const event = normalizeMessage(raw,app);
      if (!event) return;
      await gateway.receive(event);
      if (event.chatType === 'group' && !event.mentionsBot && !event.parentId && !event.rootId) onGroupMessage();
    },
    'im.chat.member.bot.added_v1': async raw => {
      const e = normalizeMembership(raw,app,'join');
      if (e) await gateway.receive(e);
    },
    'im.chat.member.bot.deleted_v1': async raw => {
      const e = normalizeMembership(raw,app,'leave');
      if (e) await gateway.receive(e);
    },
    'im.chat.updated_v1': async raw => {
      const e = normalizeMembership(raw,app,'rename');
      if (e) await gateway.receive(e);
    },
    'im.message.recalled_v1': async raw => {
      const e = normalizeRecall(raw,app);
      if (!e) return;
      const chat = await gateway.conversation(e.chatId);
      if (chat) await gateway.receive({...chat,...e,kind:'recall'});
      else await gateway.recallUnknown(e);
    },
    'card.action.trigger': async (raw: unknown) => {
      const e = await normalizeCallback(raw,app,id=>gateway.conversation(id));
      if (!e) return {toast:{type:'warning', content:'请从原会话中的工单卡片操作。'}};
      await gateway.receive(e);
      return {toast:{type:'info',content:'已收到，请查看原会话中的结果。'}};
    },
  });
}

async function main() {
  const options = readOptions(), appSecret = required('MG_FEISHU_APP_SECRET');
  const credentials = {appId:options.appId,appSecret,loggerLevel:LoggerLevel.error,logger:sdkLogger};
  const client = new Client(credentials);
  const identity = await client.request<{code:number;bot?:{open_id:string}}>({method:'GET',url:'/open-apis/bot/v3/info'});
  if (identity.code !== 0 || !identity.bot?.open_id) throw new Error('无法取得机器人身份');
  const app = {appId:options.appId,tenantKey:options.tenantKey,botOpenId:identity.bot.open_id};
  const gateway = createGateway(options,new FeishuApi(client,app));
  await gateway.init();
  let groupMode: 'unverified' | 'available' | 'mention_only' = process.env.MG_FEISHU_GROUP_MESSAGES === 'mention_only' ? 'mention_only' : 'unverified';
  const stopScheduled=pollScheduled(new HttpChannelApi(options.controlPlaneUrl,options.serviceToken),client,
    {appId:options.appId,tenantKey:options.tenantKey});
  let stopping = false;
  let transitions = Promise.resolve();
  function change(fn: () => Promise<void>) {
    transitions = transitions.then(async () => { if (!stopping) await fn(); }).catch(() => console.error('飞书连接状态尚待同步。'));
  }
  const ready = () => change(() => gateway.connected(groupMode));
  const dispatch = bindEvents(gateway,app,() => {
    if (groupMode === 'available') return;
    groupMode = 'available';
    ready();
  });
  const ws = new WSClient({...credentials, handshakeTimeoutMs:15000, onReady:ready, onReconnected:ready,
    onReconnecting:()=>change(()=>gateway.disconnected()), onError:()=>{ void close(1); }});
  async function close(exitCode: number) {
    if (stopping) return;
    stopping = true;
    stopScheduled();
    ws.close({force:true});
    try { await transitions; await gateway.disconnected(); }
    finally { await gateway.stop(); process.exitCode = exitCode; }
  }
  process.once('SIGTERM',()=>void close(0));
  process.once('SIGINT',()=>void close(0));
  gateway.start();
  try { await ws.start({eventDispatcher:dispatch}); }
  catch { await close(1); throw new Error('飞书长连接启动失败'); }
}
if (require.main === module) void main().catch(error=>{
  const message = error instanceof Error && /^(缺少配置|配置须为正整数|中台地址格式无效|无法取得机器人身份|飞书长连接启动失败)/.test(error.message)
    ? error.message : '大厅启动失败，请核对数据库、服务凭证和飞书应用配置。';
  console.error(message);
  process.exitCode = 1;
});
