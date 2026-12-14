import { Cache } from 'o1js';
import { BatchProgram } from './circuit.mjs';
import { HolderProgram } from './circuit-v2.mjs';
import { SettlementProgram } from './circuit-v3.mjs';
import { configureWorkers, verificationKeyFor } from './verifier.mjs';

configureWorkers();
for (const [version, program] of [[1, BatchProgram], [2, HolderProgram], [3, SettlementProgram]]) {
  const distributedKey = await verificationKeyFor(version);
  // Rebuild each key from the constraints, without reading previously compiled parameters.
  const { verificationKey } = await program.compile({ cache: Cache.None });
  if (verificationKey.data !== distributedKey) {
    throw new Error('Divergência na chave de verificação v' + version);
  }
  process.stdout.write('Chave de verificação v' + version + ' conferida.\n');
}
