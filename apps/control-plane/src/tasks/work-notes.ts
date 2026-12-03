export type WorkNote={id:string;text:string;nodeKey:string;revision:number;createdAt:string};
export const workNoteFields='id,body AS text,node_key AS "nodeKey",revision,created_at AS "createdAt"';
