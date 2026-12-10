import { createHash } from 'node:crypto';
import { Bool, Field, Gadgets, Poseidon, Provable, Struct, ZkProgram } from 'o1js';

export const BATCH_SIZE = 64;
export const COMPONENTS = ['balance', 'credit_granted', 'user_receivable', 'user_payable'];
export const MAX_QUANTITY = 10n ** 38n - 1n;
export const MAX_LEAVES = 2 ** 32;
const fields = Provable.Array(Field, COMPONENTS.length);
const domains = { scope: 1, leaf: 2, node: 3, commitment: 4, batches: 5, report: 6, asset: 7, batch: 8 };
export const CIRCUIT = 'brbtc-por-signed-decimal-64-v1';

export function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

export function fieldHex(field) {
  return field.toBigInt().toString(16).padStart(64, '0');
}

export function readHash(hex) {
  ensure(typeof hex === 'string' && /^[0-9a-f]{64}$/.test(hex), 'por_invalid_hash');
  const value = BigInt('0x' + hex);
  ensure(value < Field.ORDER, 'por_noncanonical_field');
  return Field(value);
}

export function splitHash(hex) {
  ensure(typeof hex === 'string' && /^[0-9a-f]{64}$/.test(hex), 'por_invalid_identifier');
  return [Field(BigInt('0x' + hex.slice(0, 32))), Field(BigInt('0x' + hex.slice(32)))];
}

export function currencyScope(context, currency) {
  ensure(typeof currency === 'string' && /^[a-z0-9][a-z0-9._-]{0,31}$/.test(currency) && currency !== 'brl', 'por_invalid_crypto_currency');
  const assetDigest = createHash('sha256').update(currency, 'ascii').digest('hex');
  return Poseidon.hash([Field(domains.scope), ...splitHash(context), ...splitHash(assetDigest)]);
}

export function quantity(text, maximum = MAX_QUANTITY) {
  ensure(typeof text === 'string' && text.length <= 60 &&
    /^-?(?:0|[1-9][0-9]*)\.[0-9]{18}$/.test(text), 'por_noncanonical_quantity');
  const units = BigInt(text.replace('.', ''));
  ensure(units !== 0n || text[0] !== '-', 'por_negative_zero');
  ensure(units >= -maximum && units <= maximum, 'por_quantity_out_of_range');
  return units;
}

export function readComponents(values, maximum = MAX_QUANTITY) {
  ensure(values && typeof values === 'object' && !Array.isArray(values) && Object.keys(values).length === COMPONENTS.length, 'por_invalid_components');
  return COMPONENTS.map((name) => quantity(values[name], maximum));
}

export class Quantity extends Struct({ negative: Bool, magnitude: Field }) {}
class Entry extends Struct({
  idHi: Field, idLo: Field, amounts: Provable.Array(Quantity, COMPONENTS.length)
}) {}

export function encodeEntry(id, units) {
  const [idHi, idLo] = splitHash(id);
  return new Entry({ idHi, idLo, amounts: units.map((n) =>
    new Quantity({ negative: Bool(n < 0n), magnitude: Field(n < 0n ? -n : n) })) });
}

export function signed(amount) {
  return Provable.if(amount.negative, amount.magnitude.neg(), amount.magnitude);
}

export function leafHash(scope, entry) {
  return Poseidon.hash([Field(domains.leaf), scope, entry.idHi, entry.idLo, ...entry.amounts.map(signed)]);
}

export function nodeHash(left, right) {
  return Poseidon.hash([Field(domains.node), left, right]);
}

export function indexedRoot(scope, index, treeRoot) {
  return Poseidon.hash([Field(domains.batch), scope, Field(index), treeRoot]);
}

export function treeLevels(leaves) {
  const levels = [leaves];
  while (levels.at(-1).length > 1) {
    const previous = levels.at(-1);
    const next = [];
    for (let i = 0; i < previous.length; i += 2) next.push(nodeHash(previous[i], previous[i + 1]));
    levels.push(next);
  }
  return levels;
}

export function totalsCommitment(scope, amounts, blinding) {
  return Poseidon.hash([Field(domains.commitment), scope, blinding, ...amounts]);
}

export function batchLeaf(root, count) {
  return Poseidon.hash([Field(domains.batches), root, Field(count)]);
}

export function finalReportRoot(context, count, assetRoot) {
  return Poseidon.hash([Field(domains.report), ...splitHash(context), Field(count), assetRoot]);
}

export function assetLeaf(scope, batchRoot, count, batches, closingCommitment) {
  return Poseidon.hash([Field(domains.asset), scope, batchRoot, Field(count), Field(batches), closingCommitment]);
}

export class Statement extends Struct({
  scope: Field, index: Field, count: Field, root: Field, before: Field, after: Field
}) {}

export const BatchProgram = ZkProgram({
  name: CIRCUIT,
  publicInput: Statement,
  methods: {
    batch: {
      privateInputs: [Provable.Array(Entry, BATCH_SIZE), fields, Field, Field],
      async method(statement, entries, previousTotals, previousBlind, nextBlind) {
        totalsCommitment(statement.scope, previousTotals, previousBlind).assertEquals(statement.before);
        let activeCount = Field(0);
        let previousActive = Bool(true);
        let totals = previousTotals;
        for (const entry of entries) {
          Gadgets.rangeCheckN(128, entry.idHi);
          Gadgets.rangeCheckN(128, entry.idLo);
          const active = entry.idHi.equals(0).and(entry.idLo.equals(0)).not();
          active.and(previousActive.not()).assertFalse();
          previousActive = active;
          activeCount = activeCount.add(active.toField());
          totals = totals.map((total, i) => {
            const amount = entry.amounts[i];
            // Both bounds are below half the field modulus; neither side may wrap.
            Gadgets.rangeCheckN(128, amount.magnitude);
            Gadgets.rangeCheckN(128, Field(MAX_QUANTITY).sub(amount.magnitude));
            amount.negative.and(amount.magnitude.equals(0)).assertFalse();
            active.not().toField().mul(amount.magnitude).assertEquals(0);
            return total.add(signed(amount));
          });
        }
        activeCount.assertEquals(statement.count);
        activeCount.assertNotEquals(0);
        const leaves = entries.map((entry) => leafHash(statement.scope, entry));
        indexedRoot(statement.scope, statement.index, treeLevels(leaves).at(-1)[0]).assertEquals(statement.root);
        totalsCommitment(statement.scope, totals, nextBlind).assertEquals(statement.after);
      }
    }
  }
});
