'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { KoolnovaApi, KoolnovaAuthError, KoolnovaError, jwtExpiry } = require('../lib/api');
const { MockKoolnova, jwt } = require('./helpers/mock-koolnova');
const { createLogger } = require('./helpers/fake-homebridge');

let mock;
let dir;
let log;

const client = (credentials = { username: mock.username, password: mock.password }) =>
  new KoolnovaApi({
    log,
    credentials: () => credentials,
    tokensFile: path.join(dir, 'tokens.json'),
    baseUrl: mock.baseUrl,
  });

beforeEach(async () => {
  mock = await new MockKoolnova().start();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koolnova-api-test-'));
  log = createLogger();
});

afterEach(async () => {
  await mock.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('logs in with the username and keeps the session in a private file', async () => {
  const projects = await client().getProjects();
  assert.equal(projects.length, 1);
  assert.equal(mock.calls.login, 1);
  assert.deepEqual(mock.loginBodies, ['password,username']);
  const file = path.join(dir, 'tokens.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(mock.password));
});

test('reuses a saved session and ignores the session of another account', async () => {
  await client().getProjects();
  await client().getProjects();
  assert.equal(mock.calls.login, 1);
  await client({ username: 'other@example.com', password: 'x' })
    .getProjects()
    .catch(() => {});
  assert.equal(mock.calls.login, 3); // username, then email for the other account
});

test('falls back to the email field when the username field is rejected', async () => {
  mock.acceptEmailOnly = true;
  await client().getProjects();
  assert.deepEqual(mock.loginBodies, ['password,username', 'email,password']);
});

test('wrong credentials raise an authentication error without leaking the password', async () => {
  await assert.rejects(client({ username: mock.username, password: 'wrong-password' }).getProjects(), (e) => {
    assert.ok(e instanceof KoolnovaAuthError);
    assert.ok(!e.message.includes('wrong-password'));
    return true;
  });
});

test('refreshes a session that is about to expire', async () => {
  mock.accessTtl = 60;
  const api = client();
  await api.getProjects();
  await api.getProjects();
  assert.equal(mock.calls.refresh, 1);
});

test('refreshes the session and retries once on 401', async () => {
  const api = client();
  await api.getProjects();
  mock.unauthorizedOnce = true;
  await api.getProjects();
  assert.equal(mock.calls.refresh, 1);
  assert.equal(mock.calls.projects, 2);
});

test('waits for Retry-After and retries once on 429', async () => {
  const api = client();
  await api.getProjects();
  mock.throttleOnce = true;
  const start = Date.now();
  await api.getProjects();
  assert.ok(Date.now() - start >= 900);
});

test('concurrent requests share a single login', async () => {
  const api = client();
  await Promise.all([api.getProjects(), api.getZones(101), api.getProjects()]);
  assert.equal(mock.calls.login, 1);
});

test('follows pagination', async () => {
  for (let i = 2; i <= 5; i++) {
    mock.projects.push({ ...mock.projects[0], id: 100 + i, name: `Home ${i}` });
  }
  mock.projectsPageSize = 2;
  const projects = await client().getProjects();
  assert.deepEqual(
    projects.map((p) => p.id),
    [101, 102, 103, 104, 105],
  );
});

test('network errors become KoolnovaError', async () => {
  const api = client();
  await api.getProjects();
  mock.down = true;
  await assert.rejects(api.getProjects(), KoolnovaError);
});

test('HTTP errors include the status but not the response body', async () => {
  const api = client();
  await assert.rejects(api.patchZone(999, { status: '03' }), (e) => {
    assert.equal(e.status, 404);
    assert.match(e.message, /HTTP 404$/);
    return true;
  });
});

test('jwtExpiry reads the exp claim and tolerates garbage', () => {
  assert.ok(jwtExpiry(jwt(100)) > Date.now() / 1000);
  assert.equal(jwtExpiry('not-a-token'), 0);
});
