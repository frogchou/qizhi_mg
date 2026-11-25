import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { CapabilityRequestSchema, EvidenceSchema } from '../../../packages/agent-protocol/src/index.js';

const boundedText = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' });
const record = { additionalProperties: false };
const strings = (maxItems: number, maxLength: number) => Type.Array(boundedText(maxLength), { maxItems });
export const maxReads = 6;
export const datasetList = 'knowledge.datasets.list';
export const retrieval = 'knowledge.retrieve';
export const OutlineSchema = Type.Object({
  title: boundedText(240),
  chapters: Type.Array(Type.Object({ heading: boundedText(180), focus: boundedText(1000) }, record), { minItems: 1, maxItems: 12 }),
}, record);
const CitationSchema = Type.Object({ sourceId: boundedText(24), quote: boundedText(1200) }, record);
export const ParagraphSchema = Type.Object({
  kind: Type.Union([Type.Literal('fact'), Type.Literal('analysis'), Type.Literal('proposal'), Type.Literal('conflict')]),
  text: boundedText(5000), citations: Type.Array(CitationSchema, { maxItems: 16 }),
}, record);
const chapterFields = { paragraphs: Type.Array(ParagraphSchema, { maxItems: 32 }), gaps: strings(18, 1000) };
const ChapterSchema = Type.Object(chapterFields, record);
export const DecisionSchema = Type.Object({
  action: Type.Union([Type.Literal('catalog'), Type.Literal('retrieve'), Type.Literal('write')]),
  reason: Type.String({ maxLength: 1000 }), query: Type.String({ maxLength: 3000 }),
  datasetIds: strings(32, 160), ...chapterFields,
}, record);
const SourceSchema = Type.Object({ id: boundedText(24), evidence: EvidenceSchema }, record);
const DatasetSchema = Type.Object({ id: boundedText(160), name: boundedText(255), description: Type.Optional(boundedText(1200)) }, record);
const ReadRecordSchema = Type.Object({
  request: CapabilityRequestSchema,
  status: Type.Union([Type.Literal('waiting'), Type.Literal('succeeded'), Type.Literal('denied'), Type.Literal('failed')]),
  observation: Type.String({ maxLength: 1500 }), sourceIds: strings(64, 24),
}, record);

export const StateSchema = Type.Object({
  version: Type.Literal(1), scope: Type.String({ pattern: '^[a-f0-9]{64}$' }), outline: OutlineSchema,
  chapters: Type.Array(ChapterSchema, { maxItems: 12 }), datasets: Type.Array(DatasetSchema, { maxItems: 128 }),
  retrieved: Type.Array(SourceSchema, { maxItems: 48 }), reads: Type.Array(ReadRecordSchema, { maxItems: maxReads }),
}, record);

export type Outline = Static<typeof OutlineSchema>;
export type Chapter = Static<typeof ChapterSchema>;
export type Paragraph = Static<typeof ParagraphSchema>;
export type Source = Static<typeof SourceSchema>;
export type Decision = Static<typeof DecisionSchema>;
export type State = Static<typeof StateSchema>;
export type ReadRequest = Static<typeof CapabilityRequestSchema>;

export function validate<T extends TSchema>(schema: T, value: unknown, label: string): Static<T> {
  if (Value.Check(schema, value)) return value;
  const error = Value.Errors(schema, value).First();
  const path = (error?.path ?? '').split('/').filter(part => /^(?:\d{1,5}|title|chapters|heading|focus|reason|query|datasetIds|paragraphs|kind|text|citations|sourceId|quote|gaps|action)$/.test(part)).join('/');
  let detail = '请按声明的字段及类型返回。';
  if (error && Array.isArray(error.value) && typeof error.schema.maxItems === 'number' && error.value.length > error.schema.maxItems) {
    detail = `实际 ${error.value.length} 项，上限 ${error.schema.maxItems} 项。`;
  } else if (error && typeof error.value === 'string' && typeof error.schema.maxLength === 'number' && error.value.length > error.schema.maxLength) {
    detail = `实际 ${error.value.length} 字符，上限 ${error.schema.maxLength} 字符。`;
  }
  throw new Error(`${label}（/${path}）格式有误。${detail}`);
}
