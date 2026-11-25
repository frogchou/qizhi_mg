import { checkRagflowRuntime } from '../../../packages/ragflow-client/src/index.js';

export const performSelfCheck = checkRagflowRuntime;
if (require.main === module) performSelfCheck();
