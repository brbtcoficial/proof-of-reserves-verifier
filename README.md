# Verificador da prova de reservas da Brasil Bitcoin

Confira no seu computador os totais de criptoativos atribuídos aos clientes em uma edição da prova de reservas. Se você tem conta na Brasil Bitcoin, também pode verificar a inclusão dos valores do seu recibo individual na mesma edição. As duas verificações usam como referência a **raiz de Merkle publicada pela Brasil Bitcoin** para aquele corte, escopo e revisão.

Este repositório distribui o código, as chaves de verificação e um exemplo fictício para que qualquer pessoa possa examinar o código e reproduzir as verificações localmente.

## Instalação e exemplo

Você precisa de Node.js 20 ou superior, npm e Git. Execute estes comandos no terminal. O `npm ci` instala no projeto as versões de dependências registradas em `package-lock.json`. Depois da instalação, a CLI verifica arquivos locais e pode ser usada sem conexão.

```sh
git clone --branch v1.1.0 https://github.com/brbtcoficial/proof-of-reserves-verifier.git
cd proof-of-reserves-verifier
node --version
npm ci
npm test
```

Para experimentar com dados fictícios, execute os dois comandos abaixo na pasta do repositório. Nos exemplos de terminal, a sintaxe de variáveis é a de `sh` ou Bash.

```sh
RAIZ_DEMO=179e18ec600ff7252245613fb13387c51a1d6d28fdc6eb70da04e943ce95c4ed
node cli.mjs verify "$RAIZ_DEMO" examples/demo
node cli.mjs verify-inclusion "$RAIZ_DEMO" examples/demo/receipt.json
```

Cada comando deve imprimir a raiz acima e terminar com código `0`. A demonstração inclui uma prova agregada v3 e um recibo fictício com três moedas. Os exemplos de versões anteriores ficam em `test/fixtures`.

Se você baixou a versão `v1.0.0`, atualize o verificador antes de abrir um pacote ou recibo v3. A versão `v1.1.0` aceita os três formatos. Os comandos continuam os mesmos.

## Verificar uma edição publicada

1. Acesse a página **Prova de Reservas** pelo site oficial da Brasil Bitcoin. Selecione a edição e anote o identificador, o instante de corte, a revisão e o escopo. Edições diferentes podem ter a mesma data e revisão.
2. Copie da publicação oficial a raiz de Merkle daquela edição, indicada por `merkleRoot`. Ela tem 64 caracteres hexadecimais minúsculos. Obter a raiz por um canal de confiança, independentemente dos arquivos em análise, permite detectar a substituição do pacote inteiro.
3. Para obter o mesmo relatório pela API pública do site, use `GET /dashboard-api/proof-of-reserves/reports?id=<id>`. Em `data.report`, confira o ID e a raiz antes de seguir os links. Baixe a prova e o contexto da edição. Salve os dois arquivos, como recebidos, em uma mesma pasta, com os nomes `proof.json` e `context.json`. Na resposta pública do relatório, `proofUrl` e `contextUrl` indicam os respectivos downloads. `proofSha256` é a impressão digital SHA-256 dos bytes de `proof.json`.
4. Em edições que informam `publicProofVersion`, esse campo identifica o formato do pacote para download. Uma edição anterior pode oferecer um pacote v3 e manter a política original em `policyVersion` e a mesma raiz. Quando os links forem nulos, não há pacote público disponível para aquela edição.
5. No exemplo abaixo, a pasta com os dois arquivos se chama `edicao`. Substitua o texto entre aspas pela raiz que você copiou da publicação oficial. Para conferir também a integridade do download, compare a saída de `sha256sum edicao/proof.json` (ou `shasum -a 256 edicao/proof.json` no macOS) com `proofSha256`.

```sh
RAIZ='cole_aqui_a_raiz_da_edicao'
node cli.mjs verify "$RAIZ" edicao
```

O comando verifica as provas de conhecimento zero (zk-SNARK) de todos os lotes, confere os totais públicos com `context.json` e recompõe a raiz da edição. Na v3, também valida as provas de fechamento que vinculam o total de cada ativo ao último lote. Uma edição com muitos lotes pode levar várias horas para ser verificada. Aguarde a conclusão do comando.

Em caso de sucesso, o comando imprime a raiz esperada e termina com código `0`. Um arquivo ausente ou inválido, uma prova rejeitada ou uma raiz divergente geram mensagem de erro e código `1`. Nesse caso, confira a edição, a raiz e os arquivos originais antes de repetir a verificação.

## Verificar a inclusão da sua conta

Entre na sua conta pelo site oficial, abra a verificação de inclusão e selecione a mesma edição. Salve o recibo como `recibo.json` em uma pasta privada. Se estiver usando a resposta JSON da verificação, salve apenas o objeto `data.receipt`, com `record_id` e `proof_payload`. A hash usada para localizar seu recibo é um identificador da conta naquela edição. O argumento `RAIZ` continua sendo a raiz pública da edição.

```sh
node cli.mjs verify-inclusion "$RAIZ" /caminho/privado/recibo.json
```

O comando recompõe o caminho de Merkle para cada moeda presente no recibo. Ao imprimir a raiz e terminar com código `0`, confirma que os componentes daquele recibo estão incluídos na edição. Confira as moedas e as quantidades de `proof_payload.assets` com os seus registros no instante do corte. A verificação de inclusão cobre os valores que constam no recibo. Na v3, o recibo pode omitir componentes opcionais de valor zero. O verificador recompõe esses valores automaticamente antes de conferir cada folha. Para conferir também os totais de todos os registros incluídos, execute `verify`.

O recibo contém valores da sua conta e identificadores próprios da edição. Mantenha-o no seu computador, fora de repositórios, serviços de verificação online e chamados públicos. A CLI dispensa login e envio do recibo.

## Interpretar o resultado

| Escopo publicado | O que entra na comparação |
| --- | --- |
| `full` | Custódia das contas e moedas elegíveis e reservas observadas para esse universo no corte. |
| `demo` | Contas, posições e observações fictícias para demonstração. |

Na **v3**, a custódia de cada ativo é a soma dos saldos líquidos positivos por titular. Uma posição negativa de um titular não reduz o saldo de outro. Em `proof.json` e `context.json`, o único total por moeda é `custody_amount`. Ele corresponde ao campo `totalUserBalance` da publicação. A prova de fechamento permite conferir esse valor sem divulgar os demais componentes.

Arquivos históricos v1 e v2 seguem as regras do respectivo formato. O verificador seleciona o formato pela versão declarada no arquivo.

A prova agregada atesta a consistência dos registros incluídos segundo a versão do circuito. A abrangência da lista de clientes, o vínculo das contas com seus titulares e a situação das reservas exigem evidências das respectivas fontes. Para examinar as reservas, baixe o CSV de posições da mesma edição e observe a situação da coleta por moeda.

- **Carteiras (`on_chain`).** Confira a moeda, a rede e o endereço em um explorador de blocos ou nó compatível. Quando houver `blockHeight` e `blockHash`, consulte o saldo histórico naquele bloco. As colunas `confirmedBalance` e `pendingBalance` distinguem a parcela confirmada da pendente quando disponíveis. O total publicado pode incluir a parcela pendente. Uma consulta ao saldo atual mede outro instante, e a observação de saldo em um endereço exige evidência adicional para demonstrar controle das chaves.
- **Custódia em terceiros (`third_party`).** O CSV agrega os saldos por moeda e código de custodiante, quando conhecido. A confirmação independente desses saldos depende de evidência do custodiante para o mesmo corte. Um endereço de depósito por si só é insuficiente para determinar o saldo da conta no custodiante.
- **Coleta parcial ou sem observação.** `partial` indica que a coleta cobre apenas parte das fontes. `unobserved` e uma quantidade `null` indicam ausência de observação da moeda. Considere esse valor desconhecido ao interpretar a cobertura.

O comando `verify` usa os dois arquivos JSON. A conferência do CSV e das evidências de custódia é uma etapa independente. Conclusões sobre solvência, ativos livres de ônus ou disponibilidade para saque exigem informações adicionais às da edição.

## Auditar as chaves de verificação

As chaves públicas ficam em `verification-keys/`. O verificador usa `v1.txt` para os lotes v1 e `v2.txt` para os lotes v2 e v3. A v3 acrescenta `v3.txt` para verificar as provas de fechamento em `settlements`. Cada prova cobre até 32 ativos em ordem lexicográfica, incluindo ativos sem contas. O último grupo é completado repetindo o último ativo.

Para conferir a origem dessas chaves, execute `node check-keys.mjs` depois de `npm ci`. Esse comando recompila os circuitos versionados e compara as chaves obtidas com as distribuídas. A recompilação pode levar mais tempo e consumir mais memória que a verificação de uma edição.
