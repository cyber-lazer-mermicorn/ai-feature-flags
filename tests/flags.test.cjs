'use strict';
const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');

const service = require.resolve('../lib/flags.ts');
const originalFetch = global.fetch;
const urlKey = 'NEXT_PUBLIC_SUPABASE_URL';
const secretKey = 'SUPABASE_SERVICE_ROLE_KEY';
const original = [process.env[urlKey], process.env[secretKey]];
const enabledFlag = { enabled: true, rollout_percentage: 100, target_segments: [], value: 'model-alpha' };

afterEach(() => {
  global.fetch = originalFetch;
  [urlKey, secretKey].forEach((name, i) => {
    if (original[i] === undefined) delete process.env[name];
    else process.env[name] = original[i];
  });
  delete require.cache[service];
});

function fresh(flag = enabledFlag, options = {}) {
  process.env[urlKey] = 'http://localhost:54321';
  process.env[secretKey] = 'synthetic-test-key-not-a-secret';
  delete require.cache[service];
  const requests = [];
  global.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    assert.equal(url.origin, 'http://localhost:54321');
    requests.push([url.pathname, init?.method || 'GET', init?.body]);
    let body;
    let status = 200;
    if (url.pathname === '/rest/v1/feature_flags') body = flag;
    else if (url.pathname === '/rest/v1/users') {
      body = options.user ?? null;
      if (options.userError) {
        status = 503;
        body = { message: 'segment store unavailable' };
      }
    } else if (url.pathname === '/rest/v1/ab_tests') body = options.test;
    else throw new Error('Unexpected provider path: ' + url.pathname);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { flags: require(service), requests };
}

test('the library imports without deployment credentials and exposes its API', () => {
  delete process.env[urlKey];
  delete process.env[secretKey];
  delete require.cache[service];
  const flags = require(service);
  assert.equal(typeof flags.getAIModel, 'function');
  assert.equal(typeof flags.getFeatureFlag, 'function');
});

test('an unrestricted enabled flag uses the actual SDK query', async () => {
  const { flags, requests } = fresh();
  assert.deepEqual(await flags.getFeatureFlag('release'), { enabled: true, value: 'model-alpha' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], '/rest/v1/feature_flags');
});

test('disabled remains disabled', async () => {
  const { flags } = fresh({ ...enabledFlag, enabled: false });
  assert.deepEqual(await flags.getFeatureFlag('release', 'user-a'), { enabled: false, value: false });
});

test('anonymous calls cannot receive a partial rollout or zero-percent rollout', async () => {
  for (const percent of [0, 20, 99]) {
    const { flags } = fresh({ ...enabledFlag, rollout_percentage: percent });
    assert.deepEqual(await flags.getFeatureFlag('release'), { enabled: false, value: false });
  }
});

test('missing subject cannot receive a targeted release', async () => {
  const { flags } = fresh({ ...enabledFlag, target_segments: ['beta'] });
  assert.deepEqual(await flags.getFeatureFlag('release'), { enabled: false, value: false });
});

test('unknown segment is not proof of membership', async () => {
  const { flags, requests } = fresh({ ...enabledFlag, target_segments: ['beta'] });
  assert.deepEqual(await flags.getFeatureFlag('release', 'user-a'), { enabled: false, value: false });
  assert.equal(requests.length, 2);
});

test('segment lookup failure is explicit', async () => {
  const { flags } = fresh({ ...enabledFlag, target_segments: ['beta'] }, { userError: true });
  await assert.rejects(flags.getFeatureFlag('release', 'user-a'), /segment store unavailable/);
});

test('registered member gets access, nonmember does not', async () => {
  for (const segment of ['beta', 'general']) {
    const { flags } = fresh({ ...enabledFlag, target_segments: ['beta'] }, { user: { segment } });
    assert.deepEqual(await flags.getFeatureFlag('release', 'user-a'), segment === 'beta'
      ? { enabled: true, value: 'model-alpha' } : { enabled: false, value: false });
  }
});

test('explicit false, zero and empty-string flag values survive decoding', async () => {
  for (const value of [false, 0, '']) {
    const { flags } = fresh({ ...enabledFlag, value });
    assert.deepEqual(await flags.getFeatureFlag('release'), { enabled: true, value });
  }
});

test('malformed rollout configuration cannot become enabled', async () => {
  for (const rollout_percentage of [-1, 101, null, '50']) {
    const { flags } = fresh({ ...enabledFlag, rollout_percentage });
    await assert.rejects(flags.getFeatureFlag('release', 'user-a'), /rollout percentage/i);
  }
});

test('invalid rollout is rejected before writing', async () => {
  const { flags, requests } = fresh();
  await assert.rejects(flags.setFeatureFlag('release', true, { rolloutPercentage: 101 }), /rollout percentage/i);
  assert.equal(requests.length, 0);
});

test('A/B variant weights cannot be negative or all zero', async () => {
  for (const weights of [[-1, 1], [0, 0], [1, '5']]) {
    const variants = weights.map((weight, i) => ({ name: 'variant-' + i, weight }));
    const { flags, requests } = fresh(enabledFlag, { test: { variants } });
    await assert.rejects(flags.getABTestVariant('experiment', 'user-a'), /variant weights/i);
    await assert.rejects(flags.startABTest('experiment', variants), /variant weights/i);
    assert.equal(requests.length, 1);
  }
});

test('weighted assignment is stable and zero-weight variant receives no traffic', async () => {
  const { flags } = fresh(enabledFlag, { test: { variants: [{ name: 'disabled', weight: 0 }, { name: 'active', weight: 100 }] } });
  for (const user of ['user-a', 'user-b', 'user-c'])
    assert.equal(await flags.getABTestVariant('experiment', user), 'active');
});

test('missing backend configuration rejects only the requested operation', async () => {
  delete process.env[urlKey];
  delete process.env[secretKey];
  delete require.cache[service];
  const flags = require(service);
  await assert.rejects(flags.getFeatureFlag('release'), /storage is not configured/);
});

test('valid rollout updates keep the storage contract', async () => {
  const { flags, requests } = fresh();
  await flags.setFeatureFlag('release', true, { rolloutPercentage: 12, targetSegments: ['beta'], value: 0 });
  const [, method, body] = requests[0];
  assert.equal(method, 'POST');
  const entry = JSON.parse(body);
  assert.equal(entry.rollout_percentage, 12);
  assert.deepEqual(entry.target_segments, ['beta']);
  assert.equal(entry.value, 0);
});

test('invalid segment rule is not interpreted as unrestricted', async () => {
  const { flags, requests } = fresh({ ...enabledFlag, target_segments: 'beta' });
  await assert.rejects(flags.getFeatureFlag('release', 'user-a'), /target segments/i);
  assert.equal(requests.length, 1);
});

test('typed model and cost getters retain valid zero-dollar caps', async () => {
  const unset = fresh({ ...enabledFlag, value: null });
  assert.equal(await unset.flags.getAIModel('user-a'), 'gpt-4-turbo-preview');
  const capped = fresh({ ...enabledFlag, value: { daily: 0, monthly: 0 } });
  assert.deepEqual(await capped.flags.getCostLimits('user-a'), { daily: 0, monthly: 0 });
  const invalid = fresh({ ...enabledFlag, value: { daily: -1, monthly: 5 } });
  await assert.rejects(invalid.flags.getCostLimits('user-a'), /invalid cost limit/i);
});
