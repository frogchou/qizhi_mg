import { Type, type Static } from '@sinclair/typebox';

const closed = { additionalProperties: false };
const nonblank = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' });
const title = Type.Optional(nonblank(200));

/** Public parts of a node result. Business output and execution evidence stay independent. */
export const AgentDeliverySchema = Type.Object({
  version: Type.Literal(1),
  items: Type.Array(Type.Union([
    Type.Object({ kind: Type.Literal('text'), title, body: nonblank(512 * 1024),
      format: Type.Union([Type.Literal('text'), Type.Literal('markdown')]) }, closed),
    Type.Object({ kind: Type.Literal('file'), path: nonblank(1024) }, closed),
    Type.Object({ kind: Type.Literal('operation'), title, summary: nonblank(4000),
      receipt: Type.Optional(nonblank(500)) }, closed),
  ]), { minItems: 1, maxItems: 64 }),
}, closed);

export type AgentDelivery = Static<typeof AgentDeliverySchema>;

/** A public file can only select bytes already declared for the platform's archive. */
export function deliveryFileError(delivery: AgentDelivery | undefined, artifactPaths: readonly string[]): string | undefined {
  const allowed = new Set(artifactPaths);
  const selected = new Set<string>();
  for (const item of delivery?.items ?? []) {
    if (item.kind !== 'file') continue;
    if (/[\\:\x00-\x1f]/u.test(item.path) || item.path.split('/').some(part => !part || part === '.' || part === '..')) {
      return '交付清单需要使用节点内的相对文件路径。';
    }
    if (!allowed.has(item.path)) return '交付清单引用了未申报的文件：' + item.path;
    if (selected.has(item.path)) return '交付清单重复引用了文件：' + item.path;
    selected.add(item.path);
  }
}
/** Conventional dot-prefixed names that occur in delivered source trees. */
export function sourceDotName(name: string): boolean {
  return /^(?:\.github|\.gitlab|\.circleci|\.vscode|\.config|\.gitignore|\.gitattributes|\.gitmodules|\.gitkeep|\.dockerignore|\.editorconfig|\.prettierignore|\.npmignore|\.nvmrc|\.prettierrc(?:\.(?:json|ya?ml|js|cjs|toml))?|\.env\.(?:example|sample|template))$/i.test(name);
}
export function archiveFailureMessage(resultOutput: unknown): string | undefined {
  if (!resultOutput || typeof resultOutput !== 'object') return;
  const fields = resultOutput as Record<string, unknown>;
  if (fields.failureStage === 'artifact_archive' && typeof fields.message === 'string') return fields.message.slice(0,800);
}
