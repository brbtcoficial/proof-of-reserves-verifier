import { Field, Provable, Struct, ZkProgram } from 'o1js';
import { MAX_LEAVES, MAX_QUANTITY, ensure, quantity, totalsCommitment } from './circuit.mjs';
import { readV2Components } from './circuit-v2.mjs';

export const PUBLIC_CIRCUIT = 'brbtc-por-holder-64-custody-v3';
export const SETTLEMENT_SIZE = 32;
const custodyLimit = 2n * MAX_QUANTITY * BigInt(MAX_LEAVES);
const zero = '0.000000000000000000';

export function readV3Totals(totals) {
  ensure(totals && typeof totals === 'object' && !Array.isArray(totals) &&
    Object.keys(totals).length === 1 && Object.hasOwn(totals, 'custody_amount'), 'por_invalid_totals');
  const custody = quantity(totals.custody_amount, custodyLimit);
  ensure(custody >= 0n, 'por_negative_classified_total');
  return [custody];
}

export function readV3Components(components) {
  ensure(components && typeof components === 'object' && !Array.isArray(components) &&
    Object.hasOwn(components, 'balance'), 'por_invalid_components');
  // A compact receipt omits zero components. The leaf still binds all three values.
  return readV2Components({ credit_granted: zero, user_payable: zero, ...components });
}

class Settlement extends Struct({ scope: Field, after: Field, custody: Field }) {}
class Opening extends Struct({ balance: Field, credit: Field, payable: Field, receivable: Field, blind: Field }) {}
const Statements = Provable.Array(Settlement, SETTLEMENT_SIZE);

// The last three fields must be zero: the batch chain has no holder left to settle.
export const SettlementProgram = ZkProgram({
  name: PUBLIC_CIRCUIT,
  publicInput: Statements,
  methods: {
    settle: {
      privateInputs: [Provable.Array(Opening, SETTLEMENT_SIZE)],
      async method(statements, openings) {
        for (let i = 0; i < SETTLEMENT_SIZE; i++) {
          const { scope, after, custody } = statements[i];
          const { balance, credit, payable, receivable, blind } = openings[i];
          totalsCommitment(scope, [balance, credit, payable, custody, receivable, Field(0), Field(0), Field(0)], blind)
            .assertEquals(after);
        }
      }
    }
  }
});

// Use the verifier's sorted assets, including empty ones. Pad by repeating the last statement.
export function* settlementInputs(states) {
  const statements = [];
  for (const { scope, after, totals } of states.values()) {
    statements.push(new Settlement({ scope, after, custody: Field(totals[0]) }));
    if (statements.length === SETTLEMENT_SIZE) {
      yield Statements.toFields(statements).map(String);
      statements.length = 0;
    }
  }
  if (statements.length) {
    while (statements.length < SETTLEMENT_SIZE) statements.push(statements.at(-1));
    yield Statements.toFields(statements).map(String);
  }
}
