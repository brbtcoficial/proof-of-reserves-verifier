import { Bool, Field, Gadgets, Poseidon, Provable, Struct, ZkProgram } from 'o1js';
import {
  BATCH_SIZE, MAX_LEAVES, MAX_QUANTITY, Quantity, currencyScope, ensure, indexedRoot, quantity,
  signed, splitHash, totalsCommitment, treeLevels
} from './circuit.mjs';

export const HOLDER_CIRCUIT = 'brbtc-por-cadoc5711-holder-64-v2';
const INPUTS = ['balance', 'credit_granted', 'user_payable'];
const OUTPUTS = [...INPUTS, 'custody_amount', 'receivable_amount'];
const AGGREGATE_LIMIT = MAX_QUANTITY * BigInt(MAX_LEAVES);

export function readV2Components(components) {
  ensure(components && typeof components === 'object' && !Array.isArray(components) && Object.keys(components).length === INPUTS.length, 'por_invalid_components');
  return INPUTS.map(key => quantity(components[key]));
}

export function readV2Totals(totals) {
  ensure(totals && typeof totals === 'object' && !Array.isArray(totals) && Object.keys(totals).length === OUTPUTS.length, 'por_invalid_totals');
  return OUTPUTS.map((key, i) => {
    // Compound quantities can contain both signs of net and the payable. The
    // input columns are individually bounded; even 3x the aggregate fits < 2^161.
    const amount = quantity(totals[key], i < 3 ? AGGREGATE_LIMIT : 3n * AGGREGATE_LIMIT);
    if (i >= 3) ensure(amount >= 0n, 'por_negative_classified_total');
    return amount;
  });
}

export function readHolderTag(tag) {
  ensure(typeof tag === 'string' && /^[0-9a-f]{32}$/.test(tag) && tag !== '0'.repeat(32), 'por_invalid_holder_tag');
  return BigInt('0x' + tag);
}

export function holderScope(context, currency) {
  return Poseidon.hash([Field(9), currencyScope(context, currency)]);
}

class HolderEntry extends Struct({
  idHi: Field, idLo: Field, tag: Field, amounts: Provable.Array(Quantity, INPUTS.length)
}) {}

export function encodeHolderEntry(id, units, tag) {
  const [idHi, idLo] = splitHash(id);
  return new HolderEntry({ idHi, idLo, tag: Field(tag), amounts: units.map(n =>
    new Quantity({ negative: Bool(n < 0n), magnitude: Field(n < 0n ? -n : n) })) });
}

export function holderLeafHash(scope, entry) {
  return Poseidon.hash([Field(10), scope, entry.idHi, entry.idLo, entry.tag, ...entry.amounts.map(signed)]);
}

// Opening layout: three input totals, custody and receivables already closed,
// then the last holder tag and its two signed accumulators.
export function closedState(totals) {
  return [...totals, 0n, 0n, 0n];
}

function settle(net, payable) {
  const isDebt = Provable.witness(Bool, () => Bool(net.toBigInt() > Field.ORDER / 2n));
  const magnitude = Provable.if(isDebt, net.neg(), net);
  // Well above the reachable group magnitude and far below half the field
  // modulus. A negative field residue cannot be passed as a positive amount.
  Gadgets.rangeCheckN(176, magnitude);
  Gadgets.rangeCheckN(176, payable);
  isDebt.and(magnitude.equals(0)).assertFalse();
  return [Provable.if(isDebt, Field(0), magnitude), Provable.if(isDebt, magnitude, Field(0)).add(payable)];
}

export class HolderStatement extends Struct({
  scope: Field, index: Field, count: Field, root: Field, before: Field, after: Field, final: Bool
}) {}

export const HolderProgram = ZkProgram({
  name: HOLDER_CIRCUIT,
  publicInput: HolderStatement,
  methods: {
    batch: {
      privateInputs: [Provable.Array(HolderEntry, BATCH_SIZE), Provable.Array(Field, 8), Field, Field],
      async method(statement, entries, previousState, oldBlind, newBlind) {
        totalsCommitment(statement.scope, previousState, oldBlind).assertEquals(statement.before);
        let [balance, credit, payable, custody, receivables, tag, groupNet, groupPayable] = previousState;
        let count = Field(0);
        let previousActive = Bool(true);
        for (const entry of entries) {
          Gadgets.rangeCheckN(128, entry.idHi);
          Gadgets.rangeCheckN(128, entry.idLo);
          Gadgets.rangeCheckN(128, entry.tag);
          const active = entry.tag.equals(0).not();
          active.equals(entry.idHi.equals(0).and(entry.idLo.equals(0)).not()).assertTrue();
          active.and(previousActive.not()).assertFalse();
          previousActive = active;
          count = count.add(active.toField());
          const nextTag = Provable.if(active, entry.tag, tag);
          // Tags are canonical uint128. A group can span any number of batches,
          // but a tag that has ended cannot appear again in this currency.
          Gadgets.rangeCheckN(128, nextTag.sub(tag));
          const changed = nextTag.equals(tag).not();
          const closedNet = Provable.if(changed, groupNet, Field(0));
          const closedPayable = Provable.if(changed, groupPayable, Field(0));
          const [asset, receivable] = settle(closedNet, closedPayable);
          custody = custody.add(asset);
          receivables = receivables.add(receivable);
          const [b, c, p] = entry.amounts.map(amount => {
            Gadgets.rangeCheckN(128, amount.magnitude);
            Gadgets.rangeCheckN(128, Field(MAX_QUANTITY).sub(amount.magnitude));
            amount.negative.and(amount.magnitude.equals(0)).assertFalse();
            active.not().toField().mul(amount.magnitude).assertEquals(0);
            return signed(amount);
          });
          balance = balance.add(b);
          credit = credit.add(c);
          payable = payable.add(p);
          groupNet = groupNet.sub(closedNet).add(b).sub(c);
          groupPayable = groupPayable.sub(closedPayable).add(p);
          tag = nextTag;
        }
        count.assertNotEquals(0);
        count.assertEquals(statement.count);
        const finalNet = Provable.if(statement.final, groupNet, Field(0));
        const finalPayable = Provable.if(statement.final, groupPayable, Field(0));
        const [asset, receivable] = settle(finalNet, finalPayable);
        const next = [balance, credit, payable, custody.add(asset), receivables.add(receivable),
          Provable.if(statement.final, Field(0), tag), groupNet.sub(finalNet), groupPayable.sub(finalPayable)];
        totalsCommitment(statement.scope, next, newBlind).assertEquals(statement.after);
        const root = treeLevels(entries.map(entry => holderLeafHash(statement.scope, entry))).at(-1)[0];
        indexedRoot(statement.scope, statement.index, root).assertEquals(statement.root);
      }
    }
  }
});
