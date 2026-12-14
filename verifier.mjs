import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Bool, Field, setBackend, setNumberOfWorkers, verify } from 'o1js';
import {
  BATCH_SIZE, CIRCUIT, MAX_LEAVES, MAX_QUANTITY, Statement, assetLeaf,
  batchLeaf, currencyScope, encodeEntry, ensure, fieldHex, finalReportRoot,
  indexedRoot, leafHash, nodeHash, readComponents, readHash, totalsCommitment, treeLevels
} from './circuit.mjs';
import {
  HOLDER_CIRCUIT, HolderStatement, closedState, encodeHolderEntry, holderLeafHash,
  holderScope, readHolderTag, readV2Components, readV2Totals
} from './circuit-v2.mjs';
import {
  PUBLIC_CIRCUIT, SETTLEMENT_SIZE, readV3Components, readV3Totals, settlementInputs
} from './circuit-v3.mjs';

const protocols = new Map([
  [1, {
    version: 1, circuit: CIRCUIT, statement: Statement, scope: currencyScope,
    readTotals: values => readComponents(values, MAX_QUANTITY * BigInt(MAX_LEAVES)),
    readLeaf: readComponents, initial: [0n, 0n, 0n, 0n], closed: totals => totals,
    encode: encodeEntry, hash: leafHash, countKey: 'holder_count'
  }],
  [2, {
    version: 2, circuit: HOLDER_CIRCUIT, statement: HolderStatement, scope: holderScope,
    readTotals: readV2Totals, readLeaf: readV2Components, initial: closedState([0n, 0n, 0n, 0n, 0n]),
    closed: closedState, encode: (id, units, tag) => encodeHolderEntry(id, units, readHolderTag(tag)),
    hash: holderLeafHash, countKey: 'account_count'
  }]
]);
// V3 authenticates the same leaves and batches as V2. Only the final opening changes.
protocols.set(3, {
  ...protocols.get(2), version: 3, circuit: PUBLIC_CIRCUIT, batchKey: 2,
  readTotals: readV3Totals, readLeaf: readV3Components
});

function protocolFor(version) {
  const protocol = protocols.get(version);
  ensure(protocol, 'por_unsupported_version');
  return protocol;
}

export function configureWorkers() {
  process.env.RAYON_NUM_THREADS = '1';
  let backend = 'wasm';
  if (process.env.O1JS_BACKEND !== 'wasm') {
    try {
      createRequire(import.meta.url)('@o1js/native-' + process.platform + '-' + process.arch);
      backend = 'native';
    } catch (error) {
      if (!['MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED'].includes(error.code)) throw error;
    }
  }
  setBackend(backend);
  setNumberOfWorkers(1);
}

export async function verificationKeyFor(version) {
  const protocol = protocolFor(version);
  const key = await readFile(new URL('./verification-keys/v' + protocol.version + '.txt', import.meta.url), 'utf8');
  return key.trimEnd();
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasKeys(value, names) {
  return isObject(value) && Object.keys(value).length === names.length &&
    names.every(name => Object.hasOwn(value, name));
}

const MAX_JSON_BYTES = 16 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

async function openInput(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    ensure((await handle.stat()).isFile(), 'por_expected_file');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readDocument(path) {
  const handle = await openInput(path);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      size += chunk.length;
      ensure(size <= MAX_JSON_BYTES, 'por_document_too_large');
      chunks.push(chunk);
    }
  } finally {
    await handle.close();
  }
  const text = utf8.decode(Buffer.concat(chunks, size));
  const document = JSON.parse(text);
  // Preserve a single interpretation even for formatted JSON and escaped key names.
  const objectKeys = [];
  const tokens = /("(?:[^"\\]|\\.)*")\s*(:)?|[{}]/gs;
  for (const token of text.matchAll(tokens)) {
    if (token[0] === '{') objectKeys.push(new Set());
    else if (token[0] === '}') objectKeys.pop();
    else if (token[2]) {
      const name = JSON.parse(token[1]);
      const keys = objectKeys.at(-1);
      ensure(!keys.has(name), 'por_duplicate_key');
      keys.add(name);
    }
  }
  return document;
}

// The package is published as one header, one line per batch and one footer.
// Bound the unfinished line as well as complete lines before decoding any JSON.
async function* packageLines(path) {
  const handle = await openInput(path);
  let parts = [];
  let length = 0;
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end === -1 ? chunk.length : end);
        length += part.length;
        ensure(length <= MAX_JSON_BYTES, 'por_package_line_too_large');
        parts.push(part);
        if (end === -1) break;
        const bytes = Buffer.concat(parts, length);
        yield utf8.decode(bytes.at(-1) === 13 ? bytes.subarray(0, -1) : bytes);
        parts = [];
        length = 0;
        start = end + 1;
      }
    }
    if (length) yield utf8.decode(Buffer.concat(parts, length));
  } finally {
    await handle.close();
  }
}

function packageObject(text, keys) {
  const value = JSON.parse(text);
  ensure(hasKeys(value, keys) && Object.keys(value).every((key, i) => key === keys[i]) &&
    JSON.stringify(value) === text, 'por_noncanonical_package');
  return value;
}

function statesFor(context, protocol) {
  ensure(isObject(context.totals), 'por_invalid_totals');
  const states = new Map();
  for (const currency of Object.keys(context.totals).sort()) {
    const scope = protocol.scope(context.context, currency);
    states.set(currency, {
      scope, totals: protocol.readTotals(context.totals[currency]), count: 0,
      after: totalsCommitment(scope, protocol.initial.map(Field), Field(0)),
      leaves: [], lastCount: BATCH_SIZE, finalized: false
    });
  }
  ensure(states.size > 0, 'por_no_assets');
  return states;
}

function paddedRoot(leaves) {
  const width = 2 ** Math.ceil(Math.log2(Math.max(1, leaves.length)));
  return treeLevels(leaves.concat(Array(width - leaves.length).fill(Field(0)))).at(-1)[0];
}

function verifyHeader(line, context, protocol, states) {
  const suffix = ',"batches":[';
  ensure(line.endsWith(suffix), 'por_invalid_package_header');
  const header = packageObject(line.slice(0, -suffix.length) + '}', ['version', 'circuit', 'context', 'totals']);
  ensure(header.version === protocol.version && header.circuit === protocol.circuit &&
    header.context === context.context, 'por_invalid_package_context');
  const embedded = statesFor(header, protocol);
  ensure(embedded.size === states.size && [...states].every(([currency, state]) =>
    embedded.has(currency) && state.totals.every((v, i) => embedded.get(currency).totals[i] === v)),
  'por_public_total_mismatch');
}

async function verifyProof(proof, expected, verificationKey) {
  ensure(hasKeys(proof, ['maxProofsVerified', 'publicOutput', 'publicInput', 'proof']) &&
    proof.maxProofsVerified === 0 && Array.isArray(proof.publicOutput) && proof.publicOutput.length === 0 &&
    Array.isArray(proof.publicInput) && proof.publicInput.length === expected.length &&
    expected.every((value, i) => proof.publicInput[i] === value) &&
    typeof proof.proof === 'string' && proof.proof.length > 0 &&
    Buffer.from(proof.proof, 'base64').toString('base64') === proof.proof, 'por_invalid_zk_proof');
  try {
    ensure(await verify(proof, verificationKey) === true, 'por_invalid_zk_proof');
  } catch {
    throw new Error('por_invalid_zk_proof');
  }
}

async function verifyBatch(line, protocol, states, verificationKey) {
  const keys = ['currency', 'index', 'count', 'root', 'before', 'after'];
  if (protocol.version >= 2) keys.push('final');
  keys.push('proof');
  const row = packageObject(line, keys);
  const state = states.get(row.currency);
  ensure(state && row.index === state.leaves.length && Number.isSafeInteger(row.count) &&
    row.count > 0 && row.count <= BATCH_SIZE && state.lastCount === BATCH_SIZE &&
    state.count + row.count <= MAX_LEAVES && row.before === fieldHex(state.after), 'por_invalid_batch_chain');
  const batchRoot = readHash(row.root);
  const after = readHash(row.after);
  if (protocol.version >= 2) {
    ensure(typeof row.final === 'boolean' && !state.finalized, 'por_invalid_final_batch');
    state.finalized = row.final;
  }
  const statement = new protocol.statement({
    ...(protocol.version >= 2 && { final: Bool(row.final) }),
    scope: state.scope, index: Field(row.index), count: Field(row.count), root: batchRoot, before: state.after, after
  });
  const expected = protocol.statement.toFields(statement).map(field => field.toString());
  await verifyProof(row.proof, expected, verificationKey);
  state.leaves.push(batchLeaf(batchRoot, row.count));
  state.count += row.count;
  state.after = after;
  state.lastCount = row.count;
}

async function verifySettlements(proofs, states) {
  ensure(Array.isArray(proofs) && proofs.length === Math.ceil(states.size / SETTLEMENT_SIZE),
    'por_invalid_settlements');
  const key = await verificationKeyFor(3);
  let index = 0;
  for (const expected of settlementInputs(states)) {
    await verifyProof(proofs[index++], expected, key);
  }
}

async function verifyFooter(line, context, protocol, states, expectedRoot) {
  const privateOpening = protocol.version === 3;
  const footer = packageObject('{' + line.slice(2), [privateOpening ? 'settlements' : 'closings', 'root']);
  if (!privateOpening) ensure(hasKeys(footer.closings, [...states.keys()]), 'por_invalid_closings');
  const assets = [];
  for (const [currency, state] of states) {
    ensure(protocol.version === 1 || state.finalized || state.leaves.length === 0, 'por_unclosed_holder');
    if (!privateOpening) {
      const final = totalsCommitment(state.scope, protocol.closed(state.totals).map(Field), readHash(footer.closings[currency]));
      ensure(fieldHex(final) === fieldHex(state.after), 'por_invalid_final_total');
    }
    assets.push(assetLeaf(state.scope, paddedRoot(state.leaves), state.count, state.leaves.length, state.after));
  }
  const root = fieldHex(finalReportRoot(context.context, assets.length, paddedRoot(assets)));
  ensure(footer.root === root && root === expectedRoot, 'por_report_root_mismatch');
  if (privateOpening) await verifySettlements(footer.settlements, states);
}

export async function verifyReport(expectedRoot, directory) {
  readHash(expectedRoot);
  const context = await readDocument(join(directory, 'context.json'));
  ensure(isObject(context), 'por_invalid_context');
  const versioned = Object.hasOwn(context, 'version');
  ensure(hasKeys(context, versioned ? ['version', 'root', 'context', 'totals'] : ['root', 'context', 'totals']),
    'por_invalid_context');
  ensure(context.root === expectedRoot, 'por_report_root_mismatch');
  const protocol = protocolFor(versioned ? context.version : 1);
  const states = statesFor(context, protocol);
  const verificationKey = await verificationKeyFor(protocol.batchKey ?? protocol.version);
  let header = false;
  let batches = false;
  let footer = false;
  for await (const line of packageLines(join(directory, 'proof.json'))) {
    if (!header) {
      verifyHeader(line, context, protocol, states);
      header = true;
    } else if (footer) {
      throw new Error('por_trailing_package_data');
    } else if (line.startsWith('],')) {
      ensure(batches, 'por_incomplete_package');
      await verifyFooter(line, context, protocol, states, expectedRoot);
      footer = true;
    } else {
      ensure(batches === line.startsWith(','), 'por_invalid_batch_separator');
      await verifyBatch(batches ? line.slice(1) : line, protocol, states, verificationKey);
      batches = true;
    }
  }
  ensure(footer, 'por_incomplete_package');
}

function rootFromPath(node, index, count, siblings) {
  ensure(Number.isSafeInteger(count) && count > 0 && count <= MAX_LEAVES &&
    Number.isSafeInteger(index) && index >= 0 && index < count &&
    Array.isArray(siblings) && siblings.length === Math.ceil(Math.log2(count)), 'por_invalid_merkle_path');
  for (const hash of siblings) {
    const sibling = readHash(hash);
    node = index % 2 === 0 ? nodeHash(node, sibling) : nodeHash(sibling, node);
    index = Math.floor(index / 2);
  }
  return node;
}

export async function verifyInclusion(expectedRoot, path) {
  readHash(expectedRoot);
  const receipt = await readDocument(path);
  ensure(hasKeys(receipt, ['record_id', 'proof_payload']), 'por_invalid_receipt');
  const { record_id: record, proof_payload: payload } = receipt;
  ensure(isObject(payload) && Object.hasOwn(payload, 'version'), 'por_invalid_receipt');
  const protocol = protocolFor(payload.version);
  const payloadKeys = ['version', 'context', 'assets'];
  if (protocol.version >= 2) payloadKeys.push('holder_tag');
  ensure(hasKeys(payload, payloadKeys) && isObject(payload.assets) && Object.keys(payload.assets).length > 0,
    'por_invalid_receipt');
  ensure(record !== '0'.repeat(64), 'por_reserved_record_id');
  for (const [currency, member] of Object.entries(payload.assets)) {
    ensure(hasKeys(member, ['components', 'batch_index', 'leaf_index', 'path', 'batch_count', 'batch_path',
      'asset_batch_count', 'asset_index', 'asset_path', 'asset_count', protocol.countKey, 'closing_commitment']),
    'por_invalid_receipt_asset');
    const scope = protocol.scope(payload.context, currency);
    const accounts = member[protocol.countKey];
    ensure(Number.isSafeInteger(accounts) && accounts > 0 && accounts <= MAX_LEAVES &&
      member.asset_batch_count === Math.ceil(accounts / BATCH_SIZE) &&
      Number.isSafeInteger(member.batch_index) && member.batch_index >= 0 && member.batch_index < member.asset_batch_count &&
      member.batch_count === Math.min(BATCH_SIZE, accounts - BATCH_SIZE * member.batch_index) &&
      Number.isSafeInteger(member.leaf_index) && member.leaf_index >= 0 && member.leaf_index < member.batch_count,
    'por_invalid_batch_bounds');
    const leaf = protocol.hash(scope, protocol.encode(record, protocol.readLeaf(member.components), payload.holder_tag));
    const subtree = rootFromPath(leaf, member.leaf_index, BATCH_SIZE, member.path);
    const batch = batchLeaf(indexedRoot(scope, member.batch_index, subtree), member.batch_count);
    const batches = rootFromPath(batch, member.batch_index, member.asset_batch_count, member.batch_path);
    const asset = assetLeaf(scope, batches, accounts, member.asset_batch_count, readHash(member.closing_commitment));
    const assets = rootFromPath(asset, member.asset_index, member.asset_count, member.asset_path);
    ensure(fieldHex(finalReportRoot(payload.context, member.asset_count, assets)) === expectedRoot, 'por_invalid_merkle_path');
  }
}
