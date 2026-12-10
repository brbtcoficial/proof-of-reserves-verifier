import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const demo = fileURLToPath(new URL('../examples/demo/', import.meta.url));
const legacy = fileURLToPath(new URL('./fixtures/v1/', import.meta.url));
const v2Root = '179e18ec600ff7252245613fb13387c51a1d6d28fdc6eb70da04e943ce95c4ed';
const v1Root = '1ff5fab2adf8811e6b2226b52b5afd4bcb98bed56e9be1ac76bcfec4853aea05';
const zeroHash = '0'.repeat(64);

function run(...args) {
  return execute(process.execPath, [cli, ...args]);
}

async function expectRejection(...args) {
  await assert.rejects(run(...args), error => {
    assert.ok(Number.isInteger(error.code) && error.code > 0, 'expected a nonzero exit status');
    assert.equal(error.stdout, '');
    assert.ok(error.stderr.trim(), 'expected an error message');
    return true;
  });
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'por-verifier-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function readJson(directory, name) {
  return JSON.parse(await readFile(join(directory, name), 'utf8'));
}

// Each batch is on its own line in the published package.
function serializeProof({ version, circuit, context, totals, batches, closings, root }) {
  const header = JSON.stringify({ version, circuit, context, totals }).slice(0, -1);
  const footer = JSON.stringify({ closings, root }).slice(1);
  return header + ',"batches":[\n' + batches.map(row => JSON.stringify(row)).join('\n,') + '\n],' + footer + '\n';
}

test('the published examples match independently pinned v1 and v2 roots', async () => {
  assert.equal(await readFile(join(demo, 'root.txt'), 'utf8'), v2Root + '\n');
  for (const [directory, root] of [[legacy, v1Root], [demo, v2Root]]) {
    assert.equal((await run('verify', root, directory)).stdout, root + '\n');
    assert.equal((await run('verify-inclusion', root, join(directory, 'receipt.json'))).stdout, root + '\n');
  }
});

test('both commands require the root of the intended edition', async () => {
  await expectRejection('verify', demo);
  await expectRejection('verify', v1Root, demo);
  await expectRejection('verify-inclusion', v1Root, join(demo, 'receipt.json'));
  await expectRejection('verify-inclusion', 'invalid', join(demo, 'receipt.json'));
});

test('the aggregate proof binds the payload, public statement, totals, and computed root', async t => {
  const directory = await temporaryDirectory(t);
  const cases = [
    ['valid proof bytes substituted from a different asset', (proof) => {
      proof.batches[0].proof.proof = proof.batches[1].proof.proof;
    }],
    ['changed final flag', (proof) => { proof.batches[0].final = false; }],
    ['changed preceding batch commitment', (proof) => { proof.batches[0].before = zeroHash; }],
    ['changed closing commitment opening', (proof) => { proof.closings.btc = zeroHash; }],
    ['changed total in both copies', (proof, context) => {
      const amount = '100.000000000000000000';
      context.totals.btc.custody_amount = amount;
      proof.totals.btc.custody_amount = amount;
    }],
    ['changed root in both files and on the command line', (proof, context) => {
      proof.root = context.root = zeroHash;
    }],
    ['unsupported protocol version', (proof, context) => { proof.version = context.version = 3; }]
  ];

  const originalProof = await readFile(join(demo, 'proof.json'), 'utf8');
  assert.equal(serializeProof(JSON.parse(originalProof)), originalProof);
  for (const [name, change] of cases) {
    await t.test(name, async () => {
      const proof = JSON.parse(originalProof);
      const context = await readJson(demo, 'context.json');
      change(proof, context);
      await writeFile(join(directory, 'proof.json'), serializeProof(proof));
      await writeFile(join(directory, 'context.json'), JSON.stringify(context));
      await expectRejection('verify', context.root, directory);
    });
  }
});

test('the inclusion path binds the account, holder, components, and positions in the tree', async t => {
  const directory = await temporaryDirectory(t);
  const receiptFile = join(directory, 'receipt.json');
  const cases = [
    ['different record identifier', receipt => { receipt.record_id = '1'.repeat(64); }],
    ['different holder tag', (_, payload) => { payload.holder_tag = '1'.repeat(32); }],
    ['changed amount in one of three assets', (_, payload) => {
      payload.assets.usdt.components.balance = '100.000000000000000000';
    }],
    ['noncanonical decimal amount', (_, payload) => { payload.assets.btc.components.balance = '1.0'; }],
    ['changed leaf sibling', (_, payload) => { payload.assets.btc.path[0] = zeroHash; }],
    ['changed asset sibling', (_, payload) => { payload.assets.btc.asset_path[0] = zeroHash; }],
    ['leaf outside the batch', (_, payload) => { payload.assets.btc.leaf_index = payload.assets.btc.batch_count; }],
    ['empty asset map', (_, payload) => { payload.assets = {}; }]
  ];

  for (const [name, change] of cases) {
    await t.test(name, async () => {
      const receipt = await readJson(demo, 'receipt.json');
      change(receipt, receipt.proof_payload);
      await writeFile(receiptFile, JSON.stringify(receipt), { mode: 0o600 });
      await expectRejection('verify-inclusion', v2Root, receiptFile);
    });
  }
});

test('the legacy receipt binds its v1 receivable component', async t => {
  const directory = await temporaryDirectory(t);
  const receipt = await readJson(legacy, 'receipt.json');
  receipt.proof_payload.assets.btc.components.user_receivable = '0.000000000000000001';
  const receiptFile = join(directory, 'receipt.json');
  await writeFile(receiptFile, JSON.stringify(receipt), { mode: 0o600 });
  await expectRejection('verify-inclusion', v1Root, receiptFile);
});
