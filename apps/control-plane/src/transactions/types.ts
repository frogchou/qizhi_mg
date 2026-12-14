import type { WorkNote } from '../tasks/work-notes.js';

export type TransactionDirectory = { path: string; purpose: string };
export type TransactionResult = {
  path: string; title: string; orderSource?: 'inputs'|'artifacts'; artifactId?: string; originalPath?: string;
  sha256: string; sizeBytes: number; mediaType: string;
};
export type TransactionStatus = 'active' | 'completed';
export type TransactionScope = 'personal' | 'members' | 'organization';
export type Person = {id:string;name:string};
export type FactoryTransaction = {
  scope?: TransactionScope; everShared?: boolean;
  id: string; name: string; description: string; status: TransactionStatus;
  createdAt: string; updatedAt: string; directories: TransactionDirectory[];
};
export type TransactionMemory = {
  id: string; kind: string; summary: string; taskId: string | null; createdAt: string;
  transactionStatus: TransactionStatus; results: TransactionResult[];
  notes?: WorkNote[] | null;
};
export type TransactionContext = FactoryTransaction & {
  root: string; decisions?: TransactionMemory[]; memory: TransactionMemory[]; files: TransactionResult[]; groupSnapshot?: boolean;
};

