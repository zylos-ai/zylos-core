import assert from 'node:assert/strict';
import test from 'node:test';
import { CREDENTIAL_ROUTES, componentRoute, routePermission } from '../public/js/wb/dashboard-routes.js';
import { apiKeyRequestDecision } from '../src/lib/api-key-scope.js';

// Written out independently of CREDENTIAL_ROUTES and ROUTE_PERMISSIONS: a widened or reordered pattern fails here.
const credentialRoutes = [
  ['GET', '/api/instance/credentials', 'instance.read', 'list'],
  ['POST', '/api/instance/credentials', 'instance.settings', 'list'],
  ['PUT', '/api/instance/credentials/default', 'instance.settings', 'defaults'],
  ['PUT', '/api/instance/credentials/abcdefghijkl', 'instance.settings', 'item'],
  ['DELETE', '/api/instance/credentials/abcdefghijkl', 'instance.settings', 'item'],
  ['PUT', '/api/instance/credentials/builtin', 'instance.settings', 'item'],
  ['POST', '/api/instance/credential-logins', 'instance.settings', 'logins'],
  ['GET', '/api/instance/credential-logins/login-1', 'instance.settings', 'login'],
  ['DELETE', '/api/instance/credential-logins/login-1', 'instance.settings', 'login'],
  ['POST', '/api/instance/credential-logins/login-1/code', 'instance.settings', 'code'],
];
// Neighbouring pairs no row names: no custom key reaches them, and no handler pattern claims the operation.
const outsideTable = [
  ['GET', '/api/instance/credentials/abcdefghijkl'], ['POST', '/api/instance/credentials/abcdefghijkl'],
  ['PATCH', '/api/instance/credentials/abcdefghijkl'], ['PUT', '/api/instance/credentials'],
  ['DELETE', '/api/instance/credentials'], ['DELETE', '/api/instance/credentials/default'],
  ['GET', '/api/instance/credentials/default'], ['POST', '/api/instance/credentials/default'],
  ['PUT', '/api/instance/credential-logins/login-1'], ['POST', '/api/instance/credential-logins/login-1'],
  ['GET', '/api/instance/credential-logins'], ['GET', '/api/instance/credential-logins/login-1/code'],
  ['POST', '/api/instance/credentials/abcdefghijkl/extra'], ['GET', '/api/instance/credentials/'],
];

test('each credential method and path pair needs its own permission and maps to one operation', () => {
  for (const [method, path, permission, operation] of credentialRoutes) {
    assert.equal(routePermission(method, path), permission, `${method} ${path}`);
    assert.deepEqual(Object.entries(CREDENTIAL_ROUTES).filter(([, pattern]) => pattern.test(path)).map(([name]) => name),
      [operation], `${method} ${path} matches exactly one operation`);
  }
  // HEAD and OPTIONS are looked up as GET.
  assert.equal(routePermission('HEAD', '/api/instance/credentials'), 'instance.read');
  assert.equal(routePermission('OPTIONS', '/api/instance/credential-logins/login-1'), 'instance.settings');
  // The permission layer merges repeated slashes before matching.
  assert.equal(routePermission('PUT', '//api//instance/credentials//default'), 'instance.settings');
  assert.equal(CREDENTIAL_ROUTES.item.test('/api/instance/credentials/default'), false);
});

test('credential pairs outside the table reach no custom key', () => {
  for (const [method, path] of outsideTable) {
    assert.equal(routePermission(method, path), null, `${method} ${path}`);
    assert.deepEqual(apiKeyRequestDecision('instance.read,instance.settings,instance.ops', method, path),
      { allowed: false, required: 'admin' }, `${method} ${path}`);
  }
});

test('components have no credential route', () => {
  for (const [method, path] of [...credentialRoutes, ...outsideTable]) {
    assert.equal(componentRoute(method, path), null, `${method} ${path}`);
  }
});

test('API keys: reads need instance.read, changes and every sign-in route need instance.settings', () => {
  const decide = (scope, method, path) => apiKeyRequestDecision(scope, method, path);
  for (const [method, path, permission] of credentialRoutes) {
    assert.deepEqual(decide('admin', method, path), { allowed: true });
    assert.deepEqual(decide(permission, method, path), { allowed: true }, `${permission} ${method} ${path}`);
    const other = permission === 'instance.read' ? 'groups.read' : 'instance.read';
    assert.deepEqual(decide(other, method, path), { allowed: false, required: permission }, `${other} ${method} ${path}`);
  }
  // The read key reads the credential list but never a sign-in, even with GET or HEAD, here or through the Fleet.
  assert.deepEqual(decide('read', 'GET', '/api/instance/credentials'), { allowed: true });
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    for (const path of ['/api/instance/credential-logins', '/api/instance/credential-logins/login-1',
      '/api/instance/credential-logins/login-1/code', '//api//instance/credential-logins/login-1',
      '/fleet/Remote/api/instance/credential-logins/login-1', '/fleet/Remote//api/instance/credential-logins']) {
      assert.deepEqual(decide('read', method, path), { allowed: false, required: 'admin' }, `read ${method} ${path}`);
    }
  }
  assert.deepEqual(decide('read', 'GET', '/fleet/Remote/api/instance/credentials'), { allowed: true });
  for (const [method, path] of credentialRoutes.filter(([method]) => method !== 'GET')) {
    assert.deepEqual(decide('read', method, path), { allowed: false, required: 'admin' }, `read ${method} ${path}`);
  }
});
