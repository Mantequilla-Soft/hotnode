const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadFresh } = require('./helpers');

// Newer kubo removed object/stat ("removed, use 'ipfs dag' or 'ipfs files'
// instead"), so every pin's size came back 0. getCIDSize asks dag/stat first.

const axios = require('axios');
const { IPFSClient } = loadFresh('utils/ipfs');
const realPost = axios.post;

/** Answer kubo API calls by endpoint name; a function value may throw. */
function fakeKubo(answers) {
  const calls = [];
  axios.post = async (url, data, opts) => {
    const endpoint = url.split('/api/v0/')[1];
    calls.push({ endpoint, params: opts && opts.params });
    const answer = answers[endpoint];
    if (answer === undefined) throw new Error(`Request failed with status code 500 (${endpoint})`);
    return { data: typeof answer === 'function' ? answer() : answer };
  };
  return calls;
}

describe('IPFSClient.getCIDSize', () => {
  afterEach(() => { axios.post = realPost; });

  test('takes TotalSize from dag/stat, without progress lines', async () => {
    const calls = fakeKubo({
      'dag/stat': '{"UniqueBlocks":1127,"TotalSize":293198091,"Ratio":1,"DagStats":[{"Cid":"QmA","Size":293198091,"NumBlocks":1127}]}\n'
    });
    assert.equal(await new IPFSClient('http://kubo.test').getCIDSize('QmA'), 293198091);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].params, { arg: 'QmA', progress: false });
  });

  test('reads the summary after streamed progress lines', async () => {
    fakeKubo({
      'dag/stat': '{"DagStats":[{"Cid":"QmA","Size":10,"NumBlocks":1}]}\n{"DagStats":[{"Cid":"QmA","Size":500,"NumBlocks":3}]}\n{"UniqueBlocks":3,"TotalSize":500}\n'
    });
    assert.equal(await new IPFSClient('http://kubo.test').getCIDSize('QmA'), 500);
  });

  test('falls back to object/stat on a kubo without dag/stat', async () => {
    const calls = fakeKubo({ 'object/stat': { CumulativeSize: 4242, BlockSize: 12 } });
    assert.equal(await new IPFSClient('http://kubo.test').getCIDSize('QmA'), 4242);
    assert.deepEqual(calls.map(c => c.endpoint), ['dag/stat', 'object/stat']);
  });

  test('is 0 when neither works', async () => {
    fakeKubo({});
    const realError = console.error;
    const errors = [];
    console.error = (...a) => errors.push(a.join(' '));
    try {
      assert.equal(await new IPFSClient('http://kubo.test').getCIDSize('QmA'), 0);
    } finally {
      console.error = realError;
    }
    assert.match(errors[0], /dag stat failed.*object stat failed/);
  });
});
