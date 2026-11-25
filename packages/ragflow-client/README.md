# RAGFlow read-only client

This package is the sole initial integration boundary for the existing
enterprise knowledge base. It uses only `GET /api/v1/datasets` and
`POST /api/v1/retrieval`; it never writes, deletes, or updates knowledge.

## Configuration and secret handling

The caller supplies `RAGFLOW_BASE_URL` and `RAGFLOW_API_KEY` through the
root-owned runtime environment. The client places the key only in the outbound
`Authorization: Bearer` header. Error classes include endpoint metadata and
business code but never include request headers or the key.

## Returned fields

`RagflowDataset` exposes `id` and `name`. `RagflowChunk` normalizes the source
fields RAGFlow returns: `id`, `datasetId`, `documentId`, `title`, `content`,
and optional `similarity`. `toEvidence` converts chunks into Agent Protocol v1
evidence with a stable `ragflow:<documentId>:<chunkId>` source, preserving
dataset/document identifiers, excerpt and similarity for later audit.

## Leased, dataset-scoped reads

`readScopedRagflowConfig` reads the protected runtime URL, service key and
comma-separated allowed dataset IDs. An omitted list yields zero grants.
The scoped catalog provider calls `getDataset(id)` once per grant, using the
server's exact ID filter. It returns the matching ID, name and optional
description. The existing parameterless `listDatasets()` remains available
for its original callers.

`retrieveFromDataset(question, id)` sends a one-dataset retrieval request.
It returns only nonempty chunks with a real chunk ID and the requested
dataset ID. Both scoped methods reject redirects, set a 30-second request
timeout and require the documented response shape. The new agents convert
service failures into public diagnostics before reporting them.

## Success criterion

An HTTP success alone is insufficient. Both endpoints must return a JSON
envelope with `code: 0`; any nonzero business `code` becomes
`RagflowBusinessError` so the control plane does not treat unavailable
knowledge as empty evidence.
