import { Type, type Static } from '@sinclair/typebox';

export const quoteToolId='quote.publish';
export const quoteDestination='https://yulu.frogchou.com/api/v1/quotes/api';
export const quoteDescription='向语录库提交本工单中由用户确认的定稿。content、author 为必填，可附已归档图片的 sha256，或本节点已完成原生会话的 sha256 与 nativeRef。请先交回成品再调用。工厂试跑只产生模拟回执。';
const text=(max:number)=>Type.String({minLength:1,maxLength:max});
export const quoteInput=Type.Object({
  content:text(1000),author:text(200),translation:Type.Optional(text(2000)),category:Type.Optional(text(100)),
  send_date:Type.Optional(Type.String({pattern:'^\\d{4}-\\d{2}-\\d{2}$'})),
  image:Type.Optional(Type.Object({sha256:Type.String({pattern:'^[a-f0-9]{64}$'}),
    nativeRef:Type.Optional(Type.String({pattern:'^native-[a-f0-9]{64}$'}))},{additionalProperties:false})),
},{additionalProperties:false});
export type QuotePayload=Static<typeof quoteInput>;
export const quoteOutput=Type.Object({id:text(180),httpStatus:Type.Integer({minimum:200,maximum:299}),imageUrl:Type.Optional(text(2000)),
  payloadDigest:Type.String({pattern:'^[a-f0-9]{64}$'})},{additionalProperties:false});

