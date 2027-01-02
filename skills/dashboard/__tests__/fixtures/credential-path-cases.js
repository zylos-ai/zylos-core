// Credential writes at path edges, shared by the local handler test (credential-routes.test.js) and the fleet proxy
// test (wb-proxy-writes.test.js), so one request is accepted, or refused, alike on both entries. `op` is the Core
// operation an accepted request reaches; null means the request reaches none (and the fleet forwards nothing).
// Repeated slashes inside the path are merged on both entries. A path starting with '//' never reaches the fleet's
// API proxy at all, for any route, so it is not one of these cases.
const ID = 'abcdefghijkl';
const REPLACE = { secret: 'sk-path-case-0000' };

export const CREDENTIAL_PATH_CASES = Object.freeze([
  { method: 'POST', path: '/api/instance//credentials', body: { runtime: 'claude', kind: 'api-key', name: 'Edge', secret: 'sk-path-case-0001' }, op: 'addCredential' },
  { method: 'PUT', path: '/api//instance/credentials//default', body: { runtime: 'claude', id: ID, confirmed: true }, op: 'setDefaultCredential' },
  { method: 'PUT', path: `/api/instance//credentials/${ID}`, body: REPLACE, op: 'replaceCredential' },
  { method: 'DELETE', path: `/api/instance/credentials//${ID}`, body: undefined, op: 'removeCredential' },
  { method: 'POST', path: '/api/instance/credentials/', body: {}, op: null },
  { method: 'PUT', path: '/api/instance/credentials/default/', body: {}, op: null },
  { method: 'DELETE', path: `/api/instance/credentials/${ID}/`, body: undefined, op: null },
  { method: 'PUT', path: '/api/instance/credentials%2fdefault', body: {}, op: null },
  { method: 'PUT', path: '/api/instance/credentials/abcdef%2fghijkl', body: REPLACE, op: null },
]);
