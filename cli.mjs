const help = `Verificador de provas de reservas da Brasil Bitcoin

Uso:
  node cli.mjs verify <raiz-publicada> <diretório>
  node cli.mjs verify-inclusion <raiz-publicada> <recibo.json>

verify            Confere as provas ZK e os totais de proof.json e context.json.
verify-inclusion  Confere os caminhos de Merkle do seu recibo, localmente.

Obtenha a raiz publicada da mesma edição por um canal de confiança. Informe-a
com 64 caracteres hexadecimais minúsculos. O sucesso imprime somente a raiz.
`;

async function main(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    process.stdout.write(help);
    return;
  }
  const [command, root, path] = args;
  if (args.length !== 3 || !path || !['verify', 'verify-inclusion'].includes(command)) {
    process.stderr.write(help);
    process.exitCode = 1;
    return;
  }
  const { configureWorkers, verifyInclusion, verifyReport } = await import('./verifier.mjs');
  configureWorkers();
  if (command === 'verify') await verifyReport(root, path);
  else await verifyInclusion(root, path);
  process.stdout.write(root + '\n');
}

main(process.argv.slice(2)).catch(error => {
  const code = /^por_[a-z_]+$/.test(error?.message) ? error.message : 'por_invalid_or_unreadable_input';
  process.stderr.write('Falha na verificação (' + code + ').\n');
  process.exitCode = 1;
});
