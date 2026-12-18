/**
 * RAIO-X ZABALETA: conector Sienge -> Google Sheets -> Resultados
 * --------------------------------------------------------------------------
 * Este script fica vinculado a uma planilha PRIVADA ("Zabaleta - Base Sienge").
 * Ele:
 *   1. Puxa contas a pagar (/outcome) e a receber (/income) da Bulk Data do Sienge
 *   2. Normaliza tudo numa aba "fin_parcelas" (uma linha por parcela em aberto
 *      e uma linha por baixa: pagamento ou recebimento)
 *   3. Mantém a tabela do CUB próprio corrigida pelo INCC-M (BCB/SGS 7456)
 *   4. Mantém o cadastro permanente de unidades (aba "cad_unidades") com cliente,
 *      contrato e histórico de mudanças, puxados do Sienge
 *   5. Publica os dados para o Resultados por um Web App protegido por chave
 *   6. Recebe edições do Resultados (unidades, parcelas manuais, empreendimentos)
 *      só com a chave de edição, e registra tudo no histórico com o autor
 *
 * Configuração (Projeto > Configurações do projeto > Propriedades do script):
 *   SIENGE_SUBDOMAIN       zabaleta
 *   SIENGE_USER            usuário de API do Sienge
 *   SIENGE_PASS            senha do usuário de API
 *   ACCESS_KEY             chave de LEITURA que o Resultados vai pedir (invente uma longa)
 *   EDIT_KEY               chave de EDIÇÃO (outra, só para quem pode alterar unidades)
 *   HIST_INICIO            (opcional) primeira data de vencimento a puxar. Padrão 2024-01-01
 *   MESES_FUTURO           (opcional) quantos meses à frente puxar. Padrão 36
 *   CORRECTION_INDEXER_ID  (opcional) indexador exigido pelo /outcome. Padrão 0
 *
 * Primeira execução: rode "diagnostico" e confira a aba "diagnostico".
 * Os nomes dos campos do Sienge estão em CAMPOS, mais abaixo. Se algum
 * vier com outro nome na base de vocês, ajuste só ali.
 */

// ════════════════════════════════════════════════════════════════════════════
// CONFIGURAÇÃO
// ════════════════════════════════════════════════════════════════════════════
const INCC_M_SGS = 7456;                               // INCC-M (FGV) no SGS do Banco Central
const BULK_INTERVALO_MS = 3300;                        // Bulk Data: ~20 req/min
const TEMPO_MAX_MS = 4.5 * 60 * 1000;                  // Apps Script corta em 6 min
const CHUNK_MESES = 3;                                 // cada chamada puxa 1 trimestre de vencimentos

const ABA = {
  parcelas: 'fin_parcelas',
  staging: 'stg_parcelas',
  cub: 'cub_mensal',
  meta: 'meta',
  log: 'log',
  diag: 'diagnostico',
  unidades: 'cad_unidades',
  histUnid: 'hist_unidades',
  emps: 'cad_empreendimentos',
  parcM: 'parc_receber_manual',
  vmd: 'vmd_mensal',
  atend: 'atendimentos',
  distratos: 'distratos',
  fluxo: 'fluxo_lancamentos',
  viab: 'viabilidades',
  viabV: 'viab_versoes',
};
// Viabilidades: um estudo (terreno/empreendimento) por linha em 'viabilidades'; as versões ficam em 'viab_versoes'.
// tipo da versão: 'atual' (a que se edita, uma por estudo), 'base' (congelada, a referência de acompanhamento),
// 'base_antiga' (base substituída) e 'revisao' (foto tirada para acompanhar). premissas/resultado em JSON.
const VIAB_COLS = ['id', 'nome', 'empreendimento', 'endereco', 'cidade', 'lat', 'lng', 'status', 'obs', 'criado_em', 'quem', 'atualizado_em', 'poligono', 'area_terreno'];
const VIABV_COLS = ['id', 'estudo_id', 'nome', 'tipo', 'data', 'cub', 'premissas', 'resultado', 'quem', 'criado_em', 'atualizado_em'];
// Fluxo de caixa planejado: saídas previstas lançadas mês a mês e empréstimos (separados das receitas).
// tipo: 'saida' | 'emprestimo_entrada' (dinheiro do banco que entra) | 'emprestimo_pagamento' (parcela que sai: amortização + juros)
const FLUXO_COLS = ['id', 'mes', 'tipo', 'empreendimento', 'categoria', 'descricao', 'valor', 'grupo', 'criado_em', 'quem', 'atualizado_em'];

const COLS = ['tipo', 'status', 'data', 'vencimento', 'valor', 'juros', 'multa', 'desconto',
  'empresa', 'obra', 'contraparte', 'documento', 'titulo', 'parcela', 'categoria'];
// tipo: P = pagar, R = receber
// status: A = em aberto (data = vencimento, valor = saldo), B = baixado (data = data da baixa, valor = líquido)

// Nomes candidatos de cada campo nas respostas da Bulk Data (primeiro que existir é usado)
const CAMPOS = {
  lista: ['data', 'results', 'content'],
  baixas: ['payments', 'receipts', 'paymentsList', 'receiptsList'],
  dataBaixa: ['paymentDate', 'receiptDate', 'operationDate', 'calculationDate', 'date'],
  valorBaixa: ['netAmount', 'grossAmount', 'paidAmount', 'value', 'amount'],
  juros: ['interestAmount', 'interest'],
  multa: ['fineAmount', 'fine'],
  desconto: ['discountAmount', 'discount'],
  saldo: ['balanceAmount', 'correctedBalanceAmount', 'balance'],
  original: ['originalAmount', 'amount', 'value'],
  vencimento: ['dueDate', 'installmentDueDate'],
  empresa: ['companyName', 'companyId'],
  contraparteP: ['creditorName', 'supplierName', 'creditorId'],
  contraparteR: ['customerName', 'clientName', 'customerId'],
  documento: ['documentNumber', 'documentIdentificationId', 'document'],
  titulo: ['billId', 'billNumber'],
  parcela: ['installmentId', 'installmentNumber'],
  obraLista: ['buildingsCosts', 'buildingCosts', 'costCenters', 'departmentsCosts'],
  obraItem: ['buildingName', 'costCenterName', 'buildingId', 'costCenterId'],
  obraTopo: ['buildingName', 'enterpriseName', 'costCenterName', 'businessAreaName', 'buildingId', 'costCenterId'],
  categoriaLista: ['paymentsCategories', 'receiptsCategories', 'financialCategories'],
  categoriaItem: ['financialCategoryName', 'financialCategoryId'],
};

// ════════════════════════════════════════════════════════════════════════════
// MENU E GATILHOS
// ════════════════════════════════════════════════════════════════════════════
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Raio-X')
    .addItem('1. Diagnóstico da API', 'diagnostico')
    .addItem('2. Atualizar CUB', 'atualizarCUB')
    .addItem('3. Sincronizar Sienge agora', 'sincronizarTudo')
    .addItem('4. Atualizar só o cadastro de unidades', 'sincronizarUnidades')
    .addSeparator()
    .addItem('Piloto: cadastrar Residencial Miguel Zabaleta', 'cadastrarPilotoMiguelZabaleta')
    .addItem('Criar / conferir abas de indicadores', 'criarAbasIndicadores')
    .addItem('Configurar tudo (piloto + abas de indicadores)', 'configurarTudo')
    .addSeparator()
    .addItem('Instalar atualização diária (5h)', 'instalarGatilhos')
    .addToUi();
}

function instalarGatilhos() {
  ScriptApp.getProjectTriggers()
    .filter(t => ['sincronizarTudo', 'continuarSincronizacao'].includes(t.getHandlerFunction()))
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('sincronizarTudo').timeBased().atHour(5).everyDays(1)
    .inTimezone('America/Sao_Paulo').create();
  log_('Gatilho diário instalado (5h).');
}

// ════════════════════════════════════════════════════════════════════════════
// SIENGE: CHAMADAS
// ════════════════════════════════════════════════════════════════════════════
function prop_(k, padrao) {
  const v = PropertiesService.getScriptProperties().getProperty(k);
  return (v === null || v === '') ? padrao : v;
}

function siengeGet_(caminho, params, bulk) {
  const sub = prop_('SIENGE_SUBDOMAIN', 'zabaleta');
  const user = prop_('SIENGE_USER'), pass = prop_('SIENGE_PASS');
  if (!user || !pass) throw new Error('Configure SIENGE_USER e SIENGE_PASS nas Propriedades do script.');
  const base = `https://api.sienge.com.br/${sub}/public/api/${bulk ? 'bulk-data/' : ''}v1`;
  const qs = Object.keys(params || {})
    .filter(k => params[k] !== null && params[k] !== undefined && params[k] !== '')
    .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
  const url = base + caminho + (qs ? '?' + qs : '');
  const opts = {
    method: 'get', muteHttpExceptions: true,
    headers: { Authorization: 'Basic ' + Utilities.base64Encode(user + ':' + pass), Accept: 'application/json' },
  };
  for (let tentativa = 1; tentativa <= 4; tentativa++) {
    const r = UrlFetchApp.fetch(url, opts);
    const code = r.getResponseCode();
    if (code === 429 && tentativa < 4) { Utilities.sleep(20000 * tentativa); continue; }
    const txt = r.getContentText();
    if (code >= 400) {
      const msg = { 401: 'credencial inválida', 403: 'usuário de API sem permissão neste recurso', 404: 'recurso ou subdomínio não encontrado', 429: 'limite de requisições atingido' }[code] || 'erro';
      throw new Error(`Sienge ${code} (${msg}) em ${caminho}: ${txt.slice(0, 300)}`);
    }
    return txt ? JSON.parse(txt) : null;
  }
}

function lista_(resp) {
  if (Array.isArray(resp)) return resp;
  for (const k of CAMPOS.lista) if (resp && Array.isArray(resp[k])) return resp[k];
  return [];
}

function pick_(obj, nomes) {
  if (!obj) return undefined;
  for (const n of nomes) if (obj[n] !== undefined && obj[n] !== null && obj[n] !== '') return obj[n];
  return undefined;
}

function num_(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'number') return v;
  const s = String(v).trim();
  const n = s.includes(',') ? Number(s.replace(/\./g, '').replace(',', '.')) : Number(s);
  return isNaN(n) ? 0 : n;
}

function iso_(v) {
  if (!v) return '';
  if (v instanceof Date) return Utilities.formatDate(v, 'America/Sao_Paulo', 'yyyy-MM-dd');
  const s = String(v);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const b = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (b) return `${b[3]}-${b[2]}-${b[1]}`;
  return s;
}

function primeiroDe_(obj, listas, itens) {
  const arr = pick_(obj, listas);
  if (Array.isArray(arr) && arr.length) return pick_(arr[0], itens);
  return undefined;
}

// ════════════════════════════════════════════════════════════════════════════
// NORMALIZAÇÃO: parcela do Sienge -> linhas de fin_parcelas
// ════════════════════════════════════════════════════════════════════════════
function normalizar_(reg, tipo) {
  const comum = {
    empresa: pick_(reg, CAMPOS.empresa) ?? '',
    obra: primeiroDe_(reg, CAMPOS.obraLista, CAMPOS.obraItem) ?? pick_(reg, CAMPOS.obraTopo) ?? '',
    contraparte: pick_(reg, tipo === 'P' ? CAMPOS.contraparteP : CAMPOS.contraparteR) ?? '',
    documento: pick_(reg, CAMPOS.documento) ?? '',
    titulo: pick_(reg, CAMPOS.titulo) ?? '',
    parcela: pick_(reg, CAMPOS.parcela) ?? '',
    categoria: primeiroDe_(reg, CAMPOS.categoriaLista, CAMPOS.categoriaItem) ?? '',
  };
  const venc = iso_(pick_(reg, CAMPOS.vencimento));
  const linhas = [];
  const baixas = pick_(reg, CAMPOS.baixas);
  if (Array.isArray(baixas)) {
    baixas.forEach(b => {
      linhas.push(linha_(tipo, 'B', iso_(pick_(b, CAMPOS.dataBaixa)), venc, num_(pick_(b, CAMPOS.valorBaixa)),
        num_(pick_(b, CAMPOS.juros)), num_(pick_(b, CAMPOS.multa)), num_(pick_(b, CAMPOS.desconto)), comum));
    });
  }
  const saldo = num_(pick_(reg, CAMPOS.saldo));
  if (saldo > 0.005) linhas.push(linha_(tipo, 'A', venc, venc, saldo, 0, 0, 0, comum));
  return linhas;
}

function linha_(tipo, status, data, venc, valor, juros, multa, desconto, c) {
  const r2 = x => Math.round(x * 100) / 100;
  return [tipo, status, data, venc, r2(valor), r2(juros), r2(multa), r2(desconto),
    String(c.empresa), String(c.obra), String(c.contraparte), String(c.documento),
    String(c.titulo), String(c.parcela), String(c.categoria)];
}

// ════════════════════════════════════════════════════════════════════════════
// SINCRONIZAÇÃO (retomável: se passar de 4,5 min, agenda a continuação)
// ════════════════════════════════════════════════════════════════════════════
function sincronizarTudo() {
  try { atualizarCUB(); } catch (e) { log_('CUB: ' + e.message); }
  try { sincronizarUnidades(); } catch (e) { log_('Unidades: ' + e.message); }
  const inicio = new Date(prop_('HIST_INICIO', '2024-01-01') + 'T12:00:00');
  const fim = new Date(); fim.setMonth(fim.getMonth() + Number(prop_('MESES_FUTURO', 36)));
  const chunks = [];
  for (const ep of ['outcome', 'income']) {
    let d = new Date(inicio.getFullYear(), inicio.getMonth(), 1);
    while (d <= fim) {
      const ate = new Date(d.getFullYear(), d.getMonth() + CHUNK_MESES, 0);
      chunks.push([ep, iso_(d), iso_(ate)]);
      d = new Date(d.getFullYear(), d.getMonth() + CHUNK_MESES, 1);
    }
  }
  const p = PropertiesService.getScriptProperties();
  p.setProperty('JOB_CHUNKS', JSON.stringify(chunks));
  p.setProperty('JOB_IDX', '0');
  const stg = aba_(ABA.staging);
  stg.clear();
  stg.getRange(1, 1, 1, COLS.length).setValues([COLS]);
  log_(`Sincronização iniciada: ${chunks.length} consultas.`);
  continuarSincronizacao();
}

function continuarSincronizacao() {
  const t0 = Date.now();
  const p = PropertiesService.getScriptProperties();
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'continuarSincronizacao')
    .forEach(t => ScriptApp.deleteTrigger(t));
  const chunks = JSON.parse(p.getProperty('JOB_CHUNKS') || '[]');
  let idx = Number(p.getProperty('JOB_IDX') || 0);
  const stg = aba_(ABA.staging);
  const hoje = iso_(new Date());

  while (idx < chunks.length) {
    if (Date.now() - t0 > TEMPO_MAX_MS) {
      p.setProperty('JOB_IDX', String(idx));
      ScriptApp.newTrigger('continuarSincronizacao').timeBased().after(60 * 1000).create();
      log_(`Pausa em ${idx}/${chunks.length}. Continua em 1 min.`);
      return;
    }
    const [ep, de, ate] = chunks[idx];
    const params = { startDate: de, endDate: ate, selectionType: 'D' }; // D = vencimento da parcela
    if (ep === 'outcome') {
      params.correctionIndexerId = prop_('CORRECTION_INDEXER_ID', '0');
      params.correctionDate = hoje;
    }
    try {
      const regs = lista_(siengeGet_('/' + ep, params, true));
      const tipo = ep === 'outcome' ? 'P' : 'R';
      const linhas = [];
      regs.forEach(r => normalizar_(r, tipo).forEach(l => linhas.push(l)));
      if (linhas.length) stg.getRange(stg.getLastRow() + 1, 1, linhas.length, COLS.length).setValues(linhas);
    } catch (e) {
      log_(`ERRO ${ep} ${de}..${ate}: ${e.message}`);
      p.setProperty('JOB_IDX', String(idx));
      throw e; // para tudo: melhor não publicar base incompleta
    }
    idx++;
    p.setProperty('JOB_IDX', String(idx));
    if (idx < chunks.length) Utilities.sleep(BULK_INTERVALO_MS);
  }

  // Terminou: troca a base publicada pela nova
  const dados = stg.getDataRange().getValues();
  const dest = aba_(ABA.parcelas);
  dest.clear();
  dest.getRange(1, 1, dados.length, COLS.length).setNumberFormat('@').setValues(dados);
  setMeta_('atualizado_em', new Date().toISOString());
  setMeta_('linhas', String(dados.length - 1));
  log_(`Sincronização concluída: ${dados.length - 1} linhas.`);
}

// ════════════════════════════════════════════════════════════════════════════
// CUB PRÓPRIO × INCC-M
// CUB(m) = CUB(m-1) × (1 + INCC-M(m)).  Para trás da base: CUB(m-1) = CUB(m) / (1 + INCC-M(m)).
// Meses sem INCC publicado repetem o último CUB (status "estimado").
// ════════════════════════════════════════════════════════════════════════════
// Tabela do CUB próprio da Zabaleta (planilha "TABELA DO CUB/RS"): [mês, CUB, % aplicado para chegar no mês seguinte]
// Fica na aba "CUB_tabela", que pode ser editada. Os meses seguintes ao último preenchido são calculados
// pelo INCC-M (FGV) publicado no Banco Central: CUB(m) = CUB(m-1) × (1 + INCC-M(m-1)).
const CUB_TABELA_ZABALETA = [["2015-01",1589.79,0.7],["2015-02",1600.92,0.5],["2015-03",1608.92,0.36],["2015-04",1614.71,0.65],["2015-05",1625.21,0.45],["2015-06",1632.52,1.87],["2015-07",1663.05,0.66],["2015-08",1674.03,0.8],["2015-09",1687.42,0.22],["2015-10",1691.12,0.27],["2015-11",1695.69,0.4],["2015-12",1702.47,0.12],["2016-01",1704.51,0.32],["2016-02",1709.97,0.52],["2016-03",1718.86,0.79],["2016-04",1732.44,0.41],["2016-05",1739.54,0.19],["2016-06",1742.85,1.52],["2016-07",1769.34,1.09],["2016-08",1788.62,0.26],["2016-09",1793.27,0.37],["2016-10",1799.9,0.17],["2016-11",1802.96,0.17],["2016-12",1806.02,0.36],["2017-01",1812.52,0.29],["2017-02",1817.78,0.53],["2017-03",1827.42,0.36],["2017-04",1833.99,-0.08],["2017-05",1832.53,0.13],["2017-06",1834.91,1.36],["2017-07",1859.86,0.22],["2017-08",1863.96,0.4],["2017-09",1871.41,0.14],["2017-10",1874.02,0.19],["2017-11",1877.58,0.28],["2017-12",1882.84,0.14],["2018-01",1885.48,0.28],["2018-02",1890.75,0.14],["2018-03",1893.4,0.23],["2018-04",1897.76,0.28],["2018-05",1903.07,0.3],["2018-06",1908.78,0.76],["2018-07",1923.29,0.72],["2018-08",1937.13,0.3],["2018-09",1942.95,0.17],["2018-10",1946.24,0.33],["2018-11",1952.66,0.26],["2018-12",1957.74,0.13],["2019-01",1960.28,0.4],["2019-02",1968.12,0.19],["2019-03",1971.86,0.19],["2019-04",1975.61,0.49],["2019-05",1985.29,0.09],["2019-06",1987.08,0.44],["2019-07",1995.82,0.91],["2019-08",2013.98,0.34],["2019-09",2020.83,0.6],["2019-10",2032.94,0.12],["2019-11",2035.38,0.15],["2019-12",2038.44,0.14],["2020-01",2041.29,0.26],["2020-02",2046.6,0.35],["2020-03",2053.76,0.38],["2020-04",2061.57,0.18],["2020-05",2065.28,0.21],["2020-06",2069.61,0.32],["2020-07",2076.24,0.84],["2020-08",2093.68,0.82],["2020-09",2110.85,1.15],["2020-10",2135.11,1.69],["2020-11",2171.19,1.29],["2020-12",2199.2,0.88],["2021-01",2218.55,0.93],["2021-02",2239.19,1.07],["2021-03",2263.15,2.0],["2021-04",2308.41,0.95],["2021-05",2330.34,1.8],["2021-06",2372.29,2.3],["2021-07",2426.85,1.24],["2021-08",2456.94,0.56],["2021-09",2470.7,0.56],["2021-10",2484.53,0.8],["2021-11",2504.4,0.71],["2021-12",2522.18,0.3],["2022-01",2529.75,0.64],["2022-02",2545.94,0.48],["2022-03",2558.16,0.73],["2022-04",2576.84,0.87],["2022-05",2599.25,1.49],["2022-06",2637.98,2.81],["2022-07",2712.11,1.16],["2022-08",2743.57,0.33],["2022-09",2752.62,0.1],["2022-10",2755.37,0.04],["2022-11",2756.47,0.14],["2022-12",2760.33,0.27],["2023-01",2767.78,0.32],["2023-02",2776.64,0.21],["2023-03",2782.47,0.18],["2023-04",2787.48,0.23],["2023-05",2793.89,0.4],["2023-06",2805.06,0.85],["2023-07",2828.91,0.06],["2023-08",2830.6,0.24],["2023-09",2837.4,0.24],["2023-10",2844.2,0.2],["2023-11",2849.89,0.1],["2023-12",2852.74,0.26],["2024-01",2860.15,0.23],["2024-02",2866.73,0.2],["2024-03",2872.46,0.24],["2024-04",2879.36,0.41],["2024-05",2891.16,0.59],["2024-06",2908.22,0.93],["2024-07",2935.27,0.69],["2024-08",2955.52,0.64],["2024-09",2974.44,0.61],["2024-10",2992.57,0.67],["2024-11",3012.62,0.44],["2024-12",3025.88,0.51],["2025-01",3041.31,0.71],["2025-02",3062.9,0.51],["2025-03",3078.52,0.38],["2025-04",3090.22,0.59],["2025-05",3108.45,0.26],["2025-06",3116.54,0.96],["2025-07",3146.45,0.91],["2025-08",3175.09,0.7],["2025-09",3197.31,0.21],["2025-10",3204.03,0.21],["2025-11",3210.76,0.29],["2025-12",3220.07,0.21],["2026-01",3226.83,0.63],["2026-02",3247.16,0.34],["2026-03",3258.2,0.36],["2026-04",3269.93,1.04],["2026-05",3303.93,0.77],["2026-06",3329.38,0.85],["2026-07",3357.67,0.62],["2026-08",3378.49,0.85],["2026-09",3407.21,0.25],["2026-10",3415.73,0.35],["2026-11",3427.68,null]];
const ABA_CUB_TABELA = 'CUB_tabela';

function tabelaCubPropria_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(ABA_CUB_TABELA);
  if (!sh) {
    sh = ss.insertSheet(ABA_CUB_TABELA);
    sh.getRange(1, 1, 1, 3).setValues([['mes (aaaa-mm)', 'CUB (R$)', '% para o mês seguinte']]).setFontWeight('bold').setBackground('#d9d2e9');
    sh.getRange(2, 1, CUB_TABELA_ZABALETA.length, 1).setNumberFormat('@');
    sh.getRange(2, 1, CUB_TABELA_ZABALETA.length, 3).setValues(CUB_TABELA_ZABALETA.map(r => [r[0], r[1], r[2] === null ? '' : r[2]]));
    sh.setFrozenRows(1);
  }
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues()
    .map(r => [r[0] instanceof Date ? Utilities.formatDate(r[0], 'America/Sao_Paulo', 'yyyy-MM') : String(r[0]).slice(0, 7), num_(r[1]), r[2] === '' ? null : num_(r[2])])
    .filter(r => /^\d{4}-\d{2}$/.test(r[0]) && r[1] > 0);
}

function atualizarCUB() {
  const tabela = tabelaCubPropria_();
  let serie = [];
  try {
    const url = `https://api.bcb.gov.br/dados/serie/bcdata.sgs.${INCC_M_SGS}/dados?formato=json&dataInicial=01/01/2015`;
    const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (r.getResponseCode() === 200) serie = JSON.parse(r.getContentText()); // [{data:'01/11/2026', valor:'0.30'}, ...]
    else log_('BCB/SGS respondeu ' + r.getResponseCode() + ' (CUB segue só com a tabela)');
  } catch (e) { log_('BCB/SGS indisponível: ' + e.message); }
  const out = calcularCUB_(tabela, serie, 24);
  try { atualizarIndices_(serie); } catch (e) { log_('Índices: ' + e.message); }
  const sh = aba_(ABA.cub);
  sh.clear();
  sh.getRange(1, 1, out.length + 1, 4).setNumberFormat('@')
    .setValues([['mes', 'incc_m_pct', 'cub', 'status']].concat(out));
  setMeta_('cub_atualizado_em', new Date().toISOString());
  log_(`CUB atualizado: ${out.length} meses.`);
}

/** INCC-M e IGP-M mês a mês (BCB/SGS 7456 e 189) na aba indices_mensais: base da correção das parcelas. */
function atualizarIndices_(serieIncc) {
  const r = UrlFetchApp.fetch('https://api.bcb.gov.br/dados/serie/bcdata.sgs.189/dados?formato=json&dataInicial=01/01/2015', { muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('BCB/SGS IGP-M respondeu ' + r.getResponseCode());
  const mapa = {};
  const pega = (serie, k) => (serie || []).forEach(p => { const [d, m, a] = p.data.split('/'); const mes = `${a}-${m}`; (mapa[mes] = mapa[mes] || {})[k] = Number(String(p.valor).replace(',', '.')); });
  pega(serieIncc, 'incc'); pega(JSON.parse(r.getContentText()), 'igpm');
  const linhas = Object.keys(mapa).sort().map(m => ["'" + m, mapa[m].incc ?? '', mapa[m].igpm ?? '']);
  const sh = aba_('indices_mensais');
  sh.clear();
  sh.getRange(1, 1, linhas.length + 1, 3).setValues([['mes', 'incc_m_pct', 'igp_m_pct']].concat(linhas));
  sh.setFrozenRows(1);
}

/** Função pura (testável): tabela própria + série SGS -> [[mes, %, cub, status], ...]
 *  status: tabela (veio da tabela da Zabaleta) | calculado (tabela + INCC-M) | estimado (sem índice ainda, repete o anterior) */
function calcularCUB_(tabela, serie, mesesFuturos) {
  const add = (ym, n) => { const [a, m] = ym.split('-').map(Number); const d = new Date(Date.UTC(a, m - 1 + n, 1)); return d.toISOString().slice(0, 7); };
  const tab = {}; tabela.forEach(([m, v, p]) => { tab[m] = { v, p }; });
  const incc = {};
  (serie || []).forEach(p => { const [d, m, a] = p.data.split('/'); incc[`${a}-${m}`] = Number(String(p.valor).replace(',', '.')); });
  const meses = Object.keys(tab).sort();
  if (!meses.length) return [];
  const hoje = new Date().toISOString().slice(0, 7);
  const ultimo = add(meses[meses.length - 1] > hoje ? meses[meses.length - 1] : hoje, mesesFuturos);
  const pctDe = m => (tab[m] && tab[m].p !== null && tab[m].p !== undefined) ? tab[m].p : (incc[m] !== undefined ? incc[m] : null);
  const out = [], cub = {};
  for (let m = meses[0]; m <= ultimo; m = add(m, 1)) {
    let status;
    if (tab[m]) { cub[m] = tab[m].v; status = 'tabela'; }
    else {
      const ant = add(m, -1), p = pctDe(ant);
      cub[m] = cub[ant] * (1 + (p === null ? 0 : p) / 100);
      status = p === null ? 'estimado' : 'calculado';
    }
    const p = pctDe(m);
    out.push([m, p === null ? '' : p, Math.round(cub[m] * 100) / 100, status]);
  }
  return out;
}

// ════════════════════════════════════════════════════════════════════════════
// DIAGNÓSTICO: testa a credencial e mostra os campos reais da base de vocês
// ════════════════════════════════════════════════════════════════════════════
function diagnostico() {
  const hoje = new Date(), ha30 = new Date(); ha30.setDate(ha30.getDate() - 30);
  const testes = [
    ['REST /companies', '/companies', { limit: 5 }, false],
    ['REST /enterprises', '/enterprises', { limit: 5 }, false],
    ['REST /cost-centers', '/cost-centers', { limit: 5 }, false],
    ['REST /indexers', '/indexers', { limit: 50 }, false],
    ['REST /units', '/units', { limit: 5 }, false],
    ['REST /sales-contracts', '/sales-contracts', { limit: 5 }, false],
    ['REST /customers', '/customers', { limit: 5 }, false],
    ['BULK /outcome', '/outcome', { startDate: iso_(ha30), endDate: iso_(hoje), selectionType: 'D', correctionIndexerId: prop_('CORRECTION_INDEXER_ID', '0'), correctionDate: iso_(hoje) }, true],
    ['BULK /income', '/income', { startDate: iso_(ha30), endDate: iso_(hoje), selectionType: 'D' }, true],
    ['BULK /bank-movement', '/bank-movement', { startDate: iso_(ha30), endDate: iso_(hoje) }, true],
  ];
  const out = [['teste', 'resultado', 'qtd registros', 'campos do 1º registro', 'exemplo (1º registro)']];
  testes.forEach(([nome, cam, par, bulk], i) => {
    try {
      const resp = siengeGet_(cam, par, bulk);
      const regs = lista_(resp);
      const r0 = regs[0] || resp;
      out.push([nome, 'OK', regs.length, Object.keys(r0 || {}).join(', '), JSON.stringify(r0).slice(0, 45000)]);
    } catch (e) {
      out.push([nome, 'ERRO', '', '', e.message]);
    }
    if (bulk && i < testes.length - 1) Utilities.sleep(BULK_INTERVALO_MS);
  });
  const sh = aba_(ABA.diag);
  sh.clear();
  sh.getRange(1, 1, out.length, 5).setValues(out);
  sh.setColumnWidth(4, 400); sh.setColumnWidth(5, 600);
  out.slice(1).forEach(r => Logger.log(`${r[0]}: ${r[1]}${r[1] === 'OK' ? ' · ' + r[2] + ' registro(s)' : ' · ' + String(r[4]).slice(0, 200)}`));
  log_('Diagnóstico concluído.');
}

// ════════════════════════════════════════════════════════════════════════════
// WEB APP: entrega os dados ao Resultados (só com a chave certa)
// Implantar > Nova implantação > App da Web > Executar como: eu > Acesso: qualquer pessoa
// ════════════════════════════════════════════════════════════════════════════
function doGet(e) {
  const chave = prop_('ACCESS_KEY');
  if (!chave || !e || !e.parameter || e.parameter.key !== chave) {
    return json_({ ok: false, erro: 'Use o login com Google pelo Resultados.' });
  }
  return json_(montarDados_());
}

function montarDados_() {
  const ler = nome => {
    const sh = SpreadsheetApp.getActive().getSheetByName(nome);
    if (!sh || sh.getLastRow() < 2) return [];
    return sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues()
      .map(r => r.map(v => v instanceof Date ? iso_(v) : v));
  };
  const numCols = new Set([4, 5, 6, 7]); // valor, juros, multa, desconto
  const parcelas = ler(ABA.parcelas).map(r => r.map((v, i) => numCols.has(i) ? num_(v) : String(v)));
  const cub = ler(ABA.cub).map(r => [String(r[0]), r[1] === '' ? null : num_(r[1]), num_(r[2]), String(r[3])]);
  const tab = nome => {
    const sh = SpreadsheetApp.getActive().getSheetByName(nome);
    if (!sh || sh.getLastRow() < 1) return { cols: [], rows: [] };
    const d = sh.getDataRange().getValues().map(r => r.map(v => v instanceof Date ? iso_(v) : v));
    return { cols: d[0].map(String), rows: d.slice(1) };
  };
  return { ok: true, atualizadoEm: getMeta_('atualizado_em'), cols: COLS, parcelas, cub,
    unidades: tab(ABA.unidades), histUnidades: tab(ABA.histUnid),
    empreendimentos: tab(ABA.emps), parcManuais: tab(ABA.parcM), vmdMensal: tab(ABA.vmd), indices: tab('indices_mensais'), atendimentos: tab(ABA.atend), distratos: tab(ABA.distratos), fluxo: tab(ABA.fluxo),
    viab: tab(ABA.viab), viabV: tab(ABA.viabV) };
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// ════════════════════════════════════════════════════════════════════════════
// CADASTRO PERMANENTE DE UNIDADES
// A chave é o ID da unidade no Sienge. Colunas "sienge_*" e as do contrato são
// sobrescritas a cada sincronização; as colunas MANUAIS nunca são tocadas.
// Unidade que some do Sienge continua no cadastro com situação "removida do Sienge".
// Unidades que não existem no Sienge (empreendimentos antigos): adicione uma linha
// na aba cad_unidades com uid começando por "M-" (ex.: M-0001). Elas nunca são alteradas.
// Mudanças de situação, cliente, contrato e valor ficam registradas em hist_unidades.
// ════════════════════════════════════════════════════════════════════════════
const UNID_COLS = ['uid', 'empreendimento_id', 'empreendimento', 'unidade', 'tipo', 'andar', 'area_privativa',
  'situacao', 'contrato_id', 'contrato_numero', 'contrato_data', 'contrato_valor', 'contrato_situacao',
  'cliente', 'cliente_id', 'titulo_receber', 'atualizado_em'];
const UNID_MANUAIS = ['codigo_zabaleta', 'valor_lancamento', 'valor_tabela', 'financeiro_manual', 'vmd', 'vmd_valor',
  'escritura', 'data_escritura', 'matricula', 'cartorio', 'inscricao_municipal', 'iptu', 'protocolo_vmd',
  'chaves_data', 'termo_vistoria', 'termo_entrega',
  'rel_nome', 'rel_aniversario', 'rel_trabalho', 'rel_filhos', 'rel_tipo_pessoa', 'rel_obs',
  'area_privativa_coberta', 'area_total', 'fracao_ideal', 'vinculada_a', 'valor_vinculo',
  'corretor', 'imobiliaria', 'gerente', 'tipo_venda', 'campanha', 'valor_tabela_venda', 'valor_dacao',
  'endereco', 'custo_mensal', 'origem_dacao',   // imóveis recebidos em dação (uid M-DA-...)
  'observacoes', 'tags']; // manuais
// vinculada_a: no box, o uid do apto/sala ao qual ele pertence; valor_vinculo: + ou − R$ dessa operação
// Em unidades manuais (uid "M-...") estes campos, que no Sienge vêm da sincronização, também são editáveis:
const UNID_EDITAVEIS_MANUAL = ['empreendimento', 'unidade', 'tipo', 'andar', 'area_privativa', 'situacao',
  'cliente', 'contrato_valor', 'contrato_data'];
const HIST_COLS = ['data', 'uid', 'empreendimento', 'unidade', 'campo', 'de', 'para', 'quem'];
const EMP_COLS = ['empreendimento', 'sigla', 'data_lancamento', 'data_habite_se', 'data_entrega', 'observacoes', 'ordem'];
// indice: padrao (INCC até a entrega, IGP-M + 1% a.m. depois) | incc | igpm1 (IGP-M + 1% a.m.) | igpm | nenhum
// base_mes: mês-base da correção (aaaa-mm), normalmente o mês do contrato
// juros: juro compensatório em % ao mês, somado ao índice (ex.: INCC + 0,5% a.m.)
const PARC_COLS = ['id', 'uid', 'vencimento', 'valor', 'recebido_em', 'valor_recebido', 'obs', 'criado_em', 'indice', 'base_mes', 'juros'];
const VMD_COLS = ['uid', 'mes', 'valor', 'obs', 'lancado_em', 'quem'];
const ESCRITURA_OPCOES = ['não', 'em andamento', 'escriturada'];
const UNID_RASTREAR = ['situacao', 'cliente', 'contrato_id', 'contrato_valor', 'contrato_situacao'];

const CAMPOS_UNID = {
  id: ['id', 'unitId'],
  empId: ['enterpriseId', 'buildingId'],
  nome: ['name', 'unitName', 'identification'],
  tipo: ['propertyType', 'unitType', 'type'],
  andar: ['floor', 'floorNumber'],
  area: ['privateArea', 'privateAreaSize', 'area'],
  situacao: ['commercialStock', 'situation', 'status', 'commercialSituation'],
  empNome: ['name', 'enterpriseName'],
  // contrato de venda
  cId: ['id', 'salesContractId'],
  cNumero: ['number', 'contractNumber'],
  cData: ['contractDate', 'issueDate', 'date'],
  cValor: ['value', 'totalSellingValue', 'contractValue', 'totalValue'],
  cSituacao: ['situation', 'status'],
  cTitulo: ['receivableBillId', 'billId'],
  cUnidades: ['salesContractUnits', 'units'],
  cClientes: ['salesContractCustomers', 'customers'],
  pessoaId: ['id', 'customerId'],
  pessoaNome: ['name', 'customerName'],
  principal: ['main', 'isMain'],
};
const SITUACAO_UNID = { D: 'disponível', V: 'vendida', R: 'reservada', C: 'permuta', E: 'em análise', G: 'gravada', L: 'locada', T: 'transferida' };

/** Registra no histórico quando alguém edita uma coluna manual da cad_unidades (ex.: escritura). */
function onEdit(e) {
  try {
    const sh = e.range.getSheet();
    if (sh.getName() !== ABA.unidades || e.range.getRow() < 2) return;
    const cab = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
    const agora = new Date().toISOString(), hist = [];
    for (let r = 0; r < e.range.getNumRows(); r++) for (let c = 0; c < e.range.getNumColumns(); c++) {
      const col = cab[e.range.getColumn() - 1 + c];
      if (!col) continue;
      const linha = sh.getRange(e.range.getRow() + r, 1, 1, 4).getValues()[0];
      const um = e.range.getNumRows() === 1 && e.range.getNumColumns() === 1;
      if (UNID_COLS.includes(col) && !(/^M-/i.test(String(linha[0])) && UNID_EDITAVEIS_MANUAL.includes(col))) continue;
      hist.push([agora, String(linha[0]), linha[2], linha[3], col, um ? (e.oldValue ?? '') : '', String(e.range.getCell(r + 1, c + 1).getValue()), 'planilha' + (e.user && e.user.getEmail ? ' · ' + e.user.getEmail() : '')]);
    }
    if (hist.length) histAppend_(hist);
  } catch (err) { console.log('onEdit: ' + err.message); }
}

function paginar_(caminho, params) {
  const todos = [];
  for (let offset = 0; offset < 100000; offset += 200) {
    const resp = siengeGet_(caminho, Object.assign({}, params || {}, { limit: 200, offset }), false);
    const regs = lista_(resp);
    regs.forEach(r => todos.push(r));
    const total = resp && resp.resultSetMetadata && resp.resultSetMetadata.count;
    if (regs.length < 200 || (total && todos.length >= total)) break;
    Utilities.sleep(350);
  }
  return todos;
}

function sincronizarUnidades() {
  const C = CAMPOS_UNID, agora = new Date().toISOString();
  const emps = {};
  paginar_('/enterprises').forEach(e => { emps[pick_(e, C.id)] = pick_(e, C.empNome); });
  const units = paginar_('/units');

  // contrato vigente por unidade (ignora cancelados/distratados; o mais recente ganha)
  const contratoDe = {};
  try {
    paginar_('/sales-contracts').forEach(c => {
      const sit = String(pick_(c, C.cSituacao) ?? '');
      if (/cancel|distrat|rescind/i.test(sit)) return;
      const clientes = pick_(c, C.cClientes) || [];
      const princ = clientes.find(x => pick_(x, C.principal)) || clientes[0] || {};
      const info = {
        contrato_id: pick_(c, C.cId) ?? '', contrato_numero: pick_(c, C.cNumero) ?? '',
        contrato_data: iso_(pick_(c, C.cData)), contrato_valor: num_(pick_(c, C.cValor)),
        contrato_situacao: sit, titulo_receber: pick_(c, C.cTitulo) ?? '',
        cliente: pick_(princ, C.pessoaNome) ?? '', cliente_id: pick_(princ, C.pessoaId) ?? '',
      };
      (pick_(c, C.cUnidades) || []).forEach(u => {
        const uid = String(pick_(u, C.id));
        const atual = contratoDe[uid];
        if (!atual || String(info.contrato_data) >= String(atual.contrato_data)) contratoDe[uid] = info;
      });
    });
  } catch (e) { log_('Contratos de venda não lidos: ' + e.message); }

  // estado anterior (preserva manuais e permite comparar)
  const sh = aba_(ABA.unidades);
  const antes = {};
  let manuais = UNID_MANUAIS.slice();
  if (sh.getLastRow() > 1) {
    const d = sh.getDataRange().getValues(), h = d[0].map(String).filter(k => k);
    h.forEach(k => { if (!UNID_COLS.includes(k) && !manuais.includes(k)) manuais.push(k); }); // colunas que você criou
    d.slice(1).forEach(r => { const o = {}; h.forEach((k, i) => o[k] = r[i] instanceof Date ? iso_(r[i]) : r[i]); antes[String(o.uid)] = o; });
  }

  const hist = [], novos = {};
  units.forEach(u => {
    const uid = String(pick_(u, C.id));
    const empId = pick_(u, C.empId) ?? '';
    const sitCod = String(pick_(u, C.situacao) ?? '');
    const o = Object.assign({
      uid, empreendimento_id: empId, empreendimento: emps[empId] || '', unidade: pick_(u, C.nome) ?? '',
      tipo: pick_(u, C.tipo) ?? '', andar: pick_(u, C.andar) ?? '', area_privativa: num_(pick_(u, C.area)) || '',
      situacao: SITUACAO_UNID[sitCod] || sitCod,
      contrato_id: '', contrato_numero: '', contrato_data: '', contrato_valor: '', contrato_situacao: '',
      cliente: '', cliente_id: '', titulo_receber: '',
    }, contratoDe[uid] || {}, { atualizado_em: agora });
    const ant = antes[uid];
    manuais.forEach(k => o[k] = ant ? (ant[k] ?? '') : '');
    if (!ant) hist.push([agora, uid, o.empreendimento, o.unidade, 'cadastro', '', 'incluída', 'sienge']);
    else UNID_RASTREAR.forEach(k => {
      if (String(ant[k] ?? '') !== String(o[k] ?? '')) hist.push([agora, uid, o.empreendimento, o.unidade, k, String(ant[k] ?? ''), String(o[k] ?? ''), 'sienge']);
    });
    novos[uid] = o;
  });
  Object.keys(antes).forEach(uid => {               // nunca apaga
    if (novos[uid]) return;
    const o = antes[uid];
    if (/^M-/i.test(uid)) { novos[uid] = o; return; }   // unidade cadastrada à mão (fora do Sienge): fica como está
    if (o.situacao !== 'removida do Sienge') hist.push([agora, uid, o.empreendimento, o.unidade, 'situacao', String(o.situacao), 'removida do Sienge', 'sienge']);
    novos[uid] = Object.assign({}, o, { situacao: 'removida do Sienge' });
  });

  const cols = UNID_COLS.concat(manuais);
  const linhas = Object.values(novos)
    .sort((a, b) => String(a.empreendimento).localeCompare(String(b.empreendimento)) || String(a.unidade).localeCompare(String(b.unidade), 'pt-BR', { numeric: true }))
    .map(o => cols.map(k => o[k] ?? ''));
  sh.clear();
  sh.getRange(1, 1, linhas.length + 1, cols.length).setValues([cols].concat(linhas));
  sh.setFrozenRows(1);
  sh.getRange(1, UNID_COLS.length + 1, 1, manuais.length).setBackground('#fff2cc'); // manuais em amarelo
  const ce = cols.indexOf('escritura') + 1;
  if (ce > 0 && linhas.length) sh.getRange(2, ce, linhas.length, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(ESCRITURA_OPCOES, true).setAllowInvalid(false).build());

  if (hist.length) histAppend_(hist);
  log_(`Unidades: ${linhas.length} no cadastro, ${hist.length} mudança(s) registrada(s).`);
}

// ════════════════════════════════════════════════════════════════════════════
// EDIÇÃO PELO RESULTADOS (POST com a chave de edição)
// body: { editKey, quem, acao: 'unidades' | 'parcelas' | 'empreendimento', ... }
// ════════════════════════════════════════════════════════════════════════════
function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (x) { return json_({ ok: false, erro: 'pedido inválido' }); }
  if (req.acao === 'config') return json_({ ok: true, dados: { clientId: clientId_() } });
  let quem, perfil = null;
  if (req.token) {
    const u = usuarioDoToken_(req.token);
    if (!u) return json_({ ok: false, codigo: 'AUTH', erro: 'Sua sessão expirou. Entre de novo com o Google.' });
    perfil = perfilDe_(u.email);
    if (!perfil) return json_({ ok: false, codigo: 'SEM_ACESSO', erro: `O e-mail ${u.email} não tem acesso ao Raio-X. Peça ao administrador.` });
    quem = u.email;
    if (req.acao === 'dados') return json_(Object.assign(montarDados_(), { usuario: { email: u.email, nome: u.nome, perfil } }));
    if (req.acao === 'usuarios_listar' || req.acao === 'usuarios_salvar') {
      if (perfil !== 'admin') return json_({ ok: false, erro: 'Só administradores mexem nos usuários.' });
      return json_(req.acao === 'usuarios_listar' ? listarUsuarios_() : salvarUsuario_(req.usuario || {}, quem));
    }
    if (NIVEL_[perfil] < NIVEL_.editor) return json_({ ok: false, erro: 'Seu acesso é só de leitura.' });
  } else {
    const ek = prop_('EDIT_KEY');   // modo antigo por chave (opcional)
    if (!ek || req.editKey !== ek) return json_({ ok: false, codigo: 'AUTH', erro: 'Entre com o Google para editar.' });
    quem = String(req.quem || '').trim().slice(0, 60) || 'sem nome';
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (req.acao === 'unidades') return json_(editarUnidades_(req.itens || [], quem));
    if (req.acao === 'parcelas') return json_(editarParcelas_(req.ops || [], quem));
    if (req.acao === 'fluxo') return json_(editarFluxo_(req.ops || [], quem));
    if (req.acao === 'viab') return json_(editarViab_(req.ops || [], quem));
    if (req.acao === 'empreendimento') return json_(editarEmpreendimento_(req.empreendimento, req.campos || {}, quem));
    if (req.acao === 'vmd') return json_(lancarVmd_(req.itens || [], quem));
    if (req.acao === 'atendimentos') return json_(editarAtendimentos_(req.ops || [], quem));
    if (req.acao === 'upload') return json_(enviarDocumento_(req, quem));
    if (req.acao === 'distrato') return json_(distratar_(req, quem));
    return json_({ ok: false, erro: 'ação desconhecida' });
  } catch (err) {
    return json_({ ok: false, erro: err.message });
  } finally {
    lock.releaseLock();
  }
}

// ════════════════════════════════════════════════════════════════════════════
// LOGIN COM GOOGLE E USUÁRIOS
// O Resultados manda o ID token do Google; aqui conferimos com o Google e procuramos o e-mail na aba USUARIOS.
// Perfis: leitor (vê), editor (vê e altera), admin (também cadastra usuários). O dono do script é sempre admin.
// ════════════════════════════════════════════════════════════════════════════
const CLIENT_ID_PADRAO = '793354028205-9pda9ba6go5hqm27q2l0h6t91bd8dpu6.apps.googleusercontent.com'; // o mesmo do sistema do Milano
const NIVEL_ = { leitor: 1, editor: 2, admin: 3 };
const USER_COLS = ['email', 'nome', 'perfil', 'ativo', 'criado_em', 'criado_por'];
const ABA_USUARIOS = 'USUARIOS';
const ADMINS_INICIAIS = ['christian.camaqua@gmail.com'];

function clientId_() { return prop_('GOOGLE_CLIENT_ID', CLIENT_ID_PADRAO); }

function usuarioDoToken_(token) {
  const cache = CacheService.getScriptCache();
  const chave = 'tk_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token)).slice(0, 40);
  const c = cache.get(chave);
  if (c) return JSON.parse(c);
  const r = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token), { muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) return null;
  const t = JSON.parse(r.getContentText());
  const agora = Math.floor(Date.now() / 1000);
  if (t.aud !== clientId_() || String(t.email_verified) !== 'true' || Number(t.exp) < agora) return null;
  const u = { email: String(t.email).toLowerCase(), nome: t.name || t.email };
  cache.put(chave, JSON.stringify(u), Math.max(60, Math.min(600, Number(t.exp) - agora)));
  return u;
}

function tabelaUsuarios_() {
  const t = tabela_(ABA_USUARIOS, USER_COLS);
  if (!t.dados.length) {
    const agora = new Date().toISOString();
    ADMINS_INICIAIS.forEach(email => { const r = t.cab.map(() => ''); r[t.ix.email] = email; r[t.ix.perfil] = 'admin'; r[t.ix.ativo] = 'sim'; r[t.ix.criado_em] = agora; r[t.ix.criado_por] = 'instalação'; t.dados.push(r); });
    gravar_(t);
  }
  return t;
}

function perfilDe_(email) {
  email = String(email || '').toLowerCase();
  let dono = '';
  try { dono = String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); } catch (e) {}
  if (email && email === dono) return 'admin';
  const t = tabelaUsuarios_();
  const r = t.dados.find(x => String(x[t.ix.email]).trim().toLowerCase() === email);
  if (!r || String(r[t.ix.ativo]).toLowerCase() === 'não' || String(r[t.ix.ativo]).toLowerCase() === 'nao') return null;
  const p = String(r[t.ix.perfil]).toLowerCase();
  return NIVEL_[p] ? p : 'leitor';
}

function listarUsuarios_() {
  const t = tabelaUsuarios_();
  let dono = ''; try { dono = Session.getEffectiveUser().getEmail(); } catch (e) {}
  return { ok: true, dono, usuarios: t.dados.map(r => Object.fromEntries(USER_COLS.map(c => [c, r[t.ix[c]] instanceof Date ? iso_(r[t.ix[c]]) : String(r[t.ix[c]] ?? '')]))) };
}

function salvarUsuario_(u, quem) {
  const email = String(u.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('E-mail inválido.');
  const perfil = NIVEL_[String(u.perfil || '').toLowerCase()] ? String(u.perfil).toLowerCase() : 'leitor';
  const ativo = String(u.ativo || 'sim').toLowerCase() === 'não' ? 'não' : 'sim';
  const t = tabelaUsuarios_();
  let r = t.dados.find(x => String(x[t.ix.email]).trim().toLowerCase() === email);
  const antes = r ? `${r[t.ix.perfil]}/${r[t.ix.ativo]}` : '';
  if (!r) { r = t.cab.map(() => ''); r[t.ix.email] = email; r[t.ix.criado_em] = new Date().toISOString(); r[t.ix.criado_por] = quem; t.dados.push(r); }
  if (u.nome !== undefined) r[t.ix.nome] = String(u.nome);
  r[t.ix.perfil] = perfil; r[t.ix.ativo] = ativo;
  gravar_(t);
  log_(`Usuário ${email}: ${antes || 'novo'} → ${perfil}/${ativo} (por ${quem})`);
  return Object.assign(listarUsuarios_(), { ok: true });
}

/** Lê uma aba como tabela, garantindo que as colunas pedidas existam (adiciona no fim). */
function tabela_(nome, colsMin) {
  const sh = aba_(nome);
  if (sh.getMaxColumns() < colsMin.length + 5) sh.insertColumnsAfter(sh.getMaxColumns(), colsMin.length + 5 - sh.getMaxColumns());
  let cab = sh.getLastRow() ? sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0].map(String).filter(k => k) : [];
  colsMin.forEach(c => { if (!cab.includes(c)) cab.push(c); });
  const dados = sh.getLastRow() > 1
    ? sh.getRange(2, 1, sh.getLastRow() - 1, cab.length).getValues().map(r => r.map(v => v instanceof Date ? iso_(v) : v))
    : [];
  return { sh, cab, dados, ix: Object.fromEntries(cab.map((c, i) => [c, i])) };
}
function gravar_(t) {
  if (t.sh.getMaxColumns() < t.cab.length) t.sh.insertColumnsAfter(t.sh.getMaxColumns(), t.cab.length - t.sh.getMaxColumns());
  t.sh.clearContents();
  t.sh.getRange(1, 1, 1, t.cab.length).setValues([t.cab]);
  if (t.dados.length) t.sh.getRange(2, 1, t.dados.length, t.cab.length).setValues(t.dados.map(r => t.cab.map((_, i) => r[i] ?? '')));
  t.sh.setFrozenRows(1);
}
function histAppend_(linhas) {
  const t = tabela_(ABA.histUnid, HIST_COLS);
  if (t.sh.getLastRow() === 0 || t.sh.getRange(1, 1, 1, t.cab.length).getValues()[0].map(String).join('|') !== t.cab.join('|'))
    t.sh.getRange(1, 1, 1, t.cab.length).setValues([t.cab]);
  const rows = linhas.map(l => HIST_COLS.map((c, i) => l[i] ?? ''));
  const ordenadas = rows.map(r => t.cab.map(c => r[HIST_COLS.indexOf(c)] ?? ''));
  t.sh.getRange(t.sh.getLastRow() + 1, 1, ordenadas.length, t.cab.length).setValues(ordenadas);
}
const NUMERICOS_ = ['valor_tabela', 'valor_lancamento', 'vmd_valor', 'valor_vinculo', 'custo_mensal', 'valor_tabela_venda', 'valor_dacao', 'contrato_valor', 'area_privativa', 'area_privativa_coberta', 'area_total', 'fracao_ideal', 'valor', 'valor_recebido'];
function valorCampo_(k, v) {
  if (v === null || v === undefined) return '';
  if (NUMERICOS_.includes(k)) return v === '' ? '' : num_(v);
  return String(v).trim();
}

/** itens: [{ uid, campos: {campo: valor}, novo?: true }] */
function editarUnidades_(itens, quem) {
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const linhaDe = {};
  t.dados.forEach((r, i) => { linhaDe[String(r[t.ix.uid])] = i; });
  const agora = new Date().toISOString(), hist = [], ignorados = [];
  let alterados = 0;
  itens.forEach(it => {
    const uid = String(it.uid || '').trim();
    if (!uid) return;
    const manual = /^M-/i.test(uid);
    let i = linhaDe[uid], criado = false;
    if (i === undefined) {
      if (!it.novo || !manual) { ignorados.push(uid + ': não existe'); return; }
      const nova = t.cab.map(() => ''); nova[t.ix.uid] = uid;
      t.dados.push(nova); i = t.dados.length - 1; linhaDe[uid] = i; criado = true;
      hist.push([agora, uid, (it.campos || {}).empreendimento || '', (it.campos || {}).unidade || '', 'cadastro', '', 'incluída', quem]);
    }
    const r = t.dados[i];
    Object.keys(it.campos || {}).forEach(k => {
      if (k === 'uid') return;
      const permitido = UNID_MANUAIS.includes(k) || (!UNID_COLS.includes(k) && t.ix[k] !== undefined) || (manual && UNID_EDITAVEIS_MANUAL.includes(k));
      if (!permitido) { ignorados.push(`${uid}.${k}: ${UNID_COLS.includes(k) ? 'vem do Sienge' : 'campo não editável'}`); return; }
      if (t.ix[k] === undefined) { t.ix[k] = t.cab.length; t.cab.push(k); t.dados.forEach(x => x.push('')); }
      const novo = valorCampo_(k, it.campos[k]), antigo = r[t.ix[k]];
      if (String(antigo ?? '') === String(novo ?? '')) return;
      r[t.ix[k]] = novo; alterados++;
      if (!criado) hist.push([agora, uid, r[t.ix.empreendimento], r[t.ix.unidade], k, String(antigo ?? ''), String(novo ?? ''), quem]);
    });
  });
  if (alterados || hist.length) { gravar_(t); if (hist.length) histAppend_(hist); }
  return { ok: true, alterados, ignorados, agora };
}

/** Diagnóstico: lista no log as parcelas manuais das unidades com o número DIAG_UNIDADE (todas as obras) e os ids repetidos. */
const DIAG_UNIDADE = '406';
function diagnosticoParcelas() {
  const t = tabela_(ABA.parcM, PARC_COLS), u = tabela_(ABA.unidades, UNID_COLS);
  const uids = u.dados.filter(r => String(r[u.ix.unidade]).trim() === DIAG_UNIDADE).map(r => [String(r[u.ix.uid]), r[u.ix.empreendimento]]);
  Logger.log('Cabeçalho: ' + t.cab.join(', ') + ' · linhas: ' + t.dados.length);
  uids.forEach(([uid, emp]) => {
    const ps = t.dados.filter(r => String(r[t.ix.uid]) === uid);
    Logger.log(`${emp} ${DIAG_UNIDADE} (${uid}): ${ps.length} parcela(s)`);
    ps.forEach(r => Logger.log(['P', r[t.ix.id], r[t.ix.vencimento], r[t.ix.valor], r[t.ix.indice], r[t.ix.base_mes], r[t.ix.juros], r[t.ix.recebido_em], r[t.ix.criado_em], r[t.ix.obs]].join(' | ')));
  });
  const cont = {}; t.dados.forEach(r => { const k = String(r[t.ix.id]); cont[k] = (cont[k] || 0) + 1; });
  Logger.log('ids repetidos: ' + (Object.keys(cont).filter(k => cont[k] > 1).join(', ') || 'nenhum'));
}

/** Tower: todas as parcelas de chaves (TC "CH" do Sienge) em aberto passam a vencer em março/2029 (mantém o dia; com histórico). */
function moverChavesTowerMar2029() {
  const t = tabela_(ABA.parcM, PARC_COLS); const ops = [];
  t.dados.forEach(r => {
    const uid = String(r[t.ix.uid]); if (uid.indexOf('M-ZT-') !== 0 || r[t.ix.recebido_em]) return;
    if (!/^Sienge CH /.test(String(r[t.ix.obs]))) return;
    const v = iso_(r[t.ix.vencimento]); const dia = Math.min(31, Number(v.slice(8, 10)) || 1);
    const novo = '2029-03-' + String(dia).padStart(2, '0');
    if (v !== novo) ops.push({ op: 'upd', id: String(r[t.ix.id]), campos: { vencimento: novo } });
  });
  if (ops.length) editarParcelas_(ops, 'chaves do Tower em mar/2029 (pedido do Christian)');
  const msg = `Tower: ${ops.length} parcela(s) de chaves movida(s) para março/2029.`; Logger.log(msg); log_(msg); return msg;
}

/** Lançamentos do fluxo planejado. ops: [{op:'add', mes, tipo, empreendimento, categoria, descricao, valor, grupo}
 *  | {op:'upd', id, campos} | {op:'del', id} | {op:'delGrupo', grupo}] (grupo = um empréstimo e as parcelas dele). */
function editarFluxo_(ops, quem) {
  const t = tabela_(ABA.fluxo, FLUXO_COLS); const agora = new Date().toISOString(); const tipos = ['saida', 'emprestimo_entrada', 'emprestimo_pagamento', 'saldo'];
  let n = 0; const ids = [];
  ops.forEach((o, k) => {
    if (o.op === 'add') {
      if (!/^\d{4}-\d{2}$/.test(String(o.mes || '')) || !tipos.includes(o.tipo)) return;
      const r = t.cab.map(() => ''); const id = 'F' + Date.now().toString(36) + k.toString(36);
      r[t.ix.id] = id; r[t.ix.mes] = "'" + o.mes; r[t.ix.tipo] = o.tipo; r[t.ix.empreendimento] = String(o.empreendimento || '');
      r[t.ix.categoria] = String(o.categoria || ''); r[t.ix.descricao] = String(o.descricao || '').slice(0, 200); r[t.ix.valor] = num_(o.valor);
      r[t.ix.grupo] = String(o.grupo || ''); r[t.ix.criado_em] = agora; r[t.ix.quem] = quem; r[t.ix.atualizado_em] = agora;
      t.dados.push(r); ids.push(id); n++;
    } else if (o.op === 'upd') {
      const r = t.dados.find(x => String(x[t.ix.id]) === String(o.id)); if (!r) return;
      Object.keys(o.campos || {}).forEach(c => { if (!['mes', 'tipo', 'empreendimento', 'categoria', 'descricao', 'valor'].includes(c)) return;
        r[t.ix[c]] = c === 'valor' ? num_(o.campos[c]) : c === 'mes' ? "'" + o.campos[c] : o.campos[c]; });
      r[t.ix.quem] = quem; r[t.ix.atualizado_em] = agora; n++;
    } else if (o.op === 'del' || o.op === 'delGrupo') {
      const antes = t.dados.length;
      t.dados = t.dados.filter(x => o.op === 'del' ? String(x[t.ix.id]) !== String(o.id) : String(x[t.ix.grupo]) !== String(o.grupo));
      n += antes - t.dados.length;
    }
  });
  gravar_(t);
  log_(`fluxo planejado: ${n} lançamento(s) alterado(s) por ${quem}`);
  return { ok: true, n, ids, fluxo: t.dados.map(r => Object.fromEntries(t.cab.map((c, i) => [c, typeof r[i] === 'string' ? r[i].replace(/^'/, '') : r[i]]))) };
}

/** Confere o contas a receber do Sienge (Bulk /income) contra o que foi importado dos relatórios.
 *  Só lê: não grava parcelas. Resultado no log e na aba 'conferencia_receber'. */
/** Agenda a conferência para amanhã cedo (a cota diária da Bulk Data do Sienge zera de um dia para o outro). */
function agendarConferencia() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'conferirReceberSienge').forEach(t => ScriptApp.deleteTrigger(t));
  const quando = new Date(); quando.setDate(quando.getDate() + 1); quando.setHours(6, 10, 0, 0);
  ScriptApp.newTrigger('conferirReceberSienge').timeBased().at(quando).create();
  log_('Conferência do contas a receber agendada para ' + quando.toLocaleString('pt-BR'));
}
function conferirReceberSienge() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'conferirReceberSienge').forEach(t => ScriptApp.deleteTrigger(t));
  const t0 = Date.now(), hoje = iso_(new Date());
  const ini = new Date(2016, 0, 1), fim = new Date(2035, 11, 31); const MESES = Number(prop_('CONF_MESES', 60));   // poucas chamadas: a Bulk Data tem limite apertado
  const por = {}, exemplos = []; let nReg = 0, chaves = null, ate = '';
  for (let d = new Date(ini); d <= fim; d = new Date(d.getFullYear(), d.getMonth() + MESES, 1)) {
    if (Date.now() - t0 > 320000) { log_('conferência parou por tempo em ' + iso_(d)); break; }
    const f = new Date(d.getFullYear(), d.getMonth() + MESES, 0);
    let regs;
    try { regs = lista_(siengeGet_('/income', { startDate: iso_(d), endDate: iso_(f), selectionType: 'D' }, true)); }
    catch (e) { log_('income ' + iso_(d) + ': ' + e.message); Utilities.sleep(BULK_INTERVALO_MS); continue; }
    ate = iso_(f);
    regs.forEach(reg => {
      nReg++; if (!chaves) chaves = Object.keys(reg);
      const saldo = num_(pick_(reg, ['balanceAmount', 'balance'])), corr = num_(pick_(reg, ['correctedBalanceAmount'])) || saldo;
      if (saldo <= 0.005) return;
      const obra = String(primeiroDe_(reg, CAMPOS.obraLista, CAMPOS.obraItem) ?? pick_(reg, CAMPOS.obraTopo) ?? '—');
      const emp = String(pick_(reg, CAMPOS.empresa) ?? '');
      const venc = iso_(pick_(reg, CAMPOS.vencimento)); const doc = String(pick_(reg, CAMPOS.documento) ?? '');
      const k = emp + ' | ' + obra;
      const o = por[k] = por[k] || { emp, obra, n: 0, saldo: 0, corr: 0, vencN: 0, venc: 0, clientes: {}, docs: {}, titulos: {}, min: '9999', max: '' };
      o.n++; o.saldo += saldo; o.corr += corr; o.clientes[String(pick_(reg, CAMPOS.contraparteR) ?? '')] = 1; o.docs[doc] = (o.docs[doc] || 0) + saldo;
      o.titulos[String(pick_(reg, CAMPOS.titulo) ?? '')] = 1;
      if (venc < hoje) { o.vencN++; o.venc += saldo; }
      if (venc < o.min) o.min = venc; if (venc > o.max) o.max = venc;
      if (exemplos.length < 3) exemplos.push(JSON.stringify(reg).slice(0, 1500));
    });
    Utilities.sleep(BULK_INTERVALO_MS);
  }
  const r2 = x => Math.round(x * 100) / 100;
  const linhas = Object.values(por).sort((a, b) => b.saldo - a.saldo);
  const out = [['empresa', 'obra / centro de custo', 'parcelas em aberto', 'saldo', 'saldo corrigido', 'vencidas (qtd)', 'vencidas (saldo)', 'clientes', 'títulos', '1º vencimento', 'último vencimento', 'saldo por documento']];
  linhas.forEach(o => out.push([o.emp, o.obra, o.n, r2(o.saldo), r2(o.corr), o.vencN, r2(o.venc), Object.keys(o.clientes).length, Object.keys(o.titulos).length, o.min, o.max,
    Object.entries(o.docs).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k || '(sem)'}: ${r2(v)}`).join(' · ').slice(0, 2000)]));
  const sh = aba_('conferencia_receber'); sh.clear(); sh.getRange(1, 1, out.length, out[0].length).setValues(out);
  Logger.log('registros lidos: ' + nReg + ' · vencimentos até ' + ate + ' · campos: ' + (chaves || []).join(', '));
  linhas.forEach(o => Logger.log(`${o.emp} | ${o.obra}: ${o.n} parcelas · saldo ${r2(o.saldo).toLocaleString('pt-BR')} · corrigido ${r2(o.corr).toLocaleString('pt-BR')} · vencidas ${o.vencN} (${r2(o.venc).toLocaleString('pt-BR')}) · ${Object.keys(o.clientes).length} clientes · ${o.min} a ${o.max} · docs ${Object.entries(o.docs).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => (k || '-') + ' ' + Math.round(v)).join(', ')}`));
  exemplos.forEach(e => Logger.log('exemplo: ' + e));
  log_('Conferência do contas a receber concluída.');
}

/** Viabilidades: estudos e versões. ops:
 *  {op:'estudo', id (ou 'tmp…' para criar), campos:{nome, empreendimento, endereco, cidade, lat, lng, status, obs}}
 *  {op:'delEstudo', id}  ·  {op:'atual', estudo_id, premissas, resultado, cub}  (grava a versão de trabalho)
 *  {op:'foto', estudo_id, tipo:'base'|'revisao', nome, premissas, resultado, cub}  (congela; nova base vira a única 'base')
 *  {op:'renomear', id, nome}  ·  {op:'delVersao', id}  (a versão 'atual' não se apaga) */
function editarViab_(ops, quem) {
  const te = tabela_(ABA.viab, VIAB_COLS), tv = tabela_(ABA.viabV, VIABV_COLS);
  const agora = new Date().toISOString(), hoje = iso_(new Date()); const mapa = {}; let n = 0, k = 0;
  const novoId = p => p + Date.now().toString(36) + (k++).toString(36);
  const resolve = id => mapa[id] || id;
  const json = v => { const s = JSON.stringify(v || {}); if (s.length > 45000) throw new Error('Viabilidade grande demais para gravar.'); return s; };
  const CAMPOS = ['nome', 'empreendimento', 'endereco', 'cidade', 'lat', 'lng', 'status', 'obs', 'poligono', 'area_terreno'];
  const NUM = ['lat', 'lng', 'area_terreno'];
  ops.forEach(o => {
    if (o.op === 'estudo') {
      let r = te.dados.find(x => String(x[te.ix.id]) === String(o.id));
      if (!r) { r = te.cab.map(() => ''); const id = novoId('V'); r[te.ix.id] = id; r[te.ix.criado_em] = agora; te.dados.push(r); if (o.id) mapa[o.id] = id; }
      CAMPOS.forEach(c => { if (!o.campos || !(c in o.campos)) return; const v = o.campos[c];
        if (NUM.includes(c)) r[te.ix[c]] = v === '' || v === null || v === undefined ? '' : Number(v);
        else if (c === 'poligono') { const s = Array.isArray(v) && v.length >= 3 ? JSON.stringify(v.map(p => [+(+p[0]).toFixed(7), +(+p[1]).toFixed(7)])) : '';
          if (s.length > 40000) throw new Error('Polígono com pontos demais.'); r[te.ix[c]] = s; }
        else r[te.ix[c]] = String(v ?? '').slice(0, 500); });
      r[te.ix.quem] = quem; r[te.ix.atualizado_em] = agora; n++;
    } else if (o.op === 'delEstudo') {
      te.dados = te.dados.filter(x => String(x[te.ix.id]) !== String(o.id));
      tv.dados = tv.dados.filter(x => String(x[tv.ix.estudo_id]) !== String(o.id)); n++;
    } else if (o.op === 'atual' || o.op === 'foto') {
      const eid = resolve(o.estudo_id);
      if (!te.dados.some(x => String(x[te.ix.id]) === String(eid))) throw new Error('Estudo não encontrado.');
      let r;
      if (o.op === 'atual') r = tv.dados.find(x => String(x[tv.ix.estudo_id]) === String(eid) && x[tv.ix.tipo] === 'atual');
      else {
        if (!['base', 'revisao'].includes(o.tipo)) return;
        if (o.tipo === 'base') tv.dados.forEach(x => { if (String(x[tv.ix.estudo_id]) === String(eid) && x[tv.ix.tipo] === 'base') x[tv.ix.tipo] = 'base_antiga'; });
      }
      if (!r) { r = tv.cab.map(() => ''); r[tv.ix.id] = novoId('W'); r[tv.ix.estudo_id] = eid; r[tv.ix.criado_em] = agora; tv.dados.push(r); }
      r[tv.ix.tipo] = o.op === 'atual' ? 'atual' : o.tipo;
      r[tv.ix.nome] = String(o.nome || (o.op === 'atual' ? 'Atual' : o.tipo === 'base' ? 'Base' : 'Revisão')).slice(0, 120);
      r[tv.ix.data] = "'" + String(o.data || hoje).slice(0, 10); r[tv.ix.cub] = num_(o.cub);
      r[tv.ix.premissas] = json(o.premissas); r[tv.ix.resultado] = json(o.resultado);
      r[tv.ix.quem] = quem; r[tv.ix.atualizado_em] = agora; n++;
      const re = te.dados.find(x => String(x[te.ix.id]) === String(eid)); re[te.ix.atualizado_em] = agora;
    } else if (o.op === 'renomear') {
      const r = tv.dados.find(x => String(x[tv.ix.id]) === String(o.id)); if (!r) return;
      r[tv.ix.nome] = String(o.nome || '').slice(0, 120); r[tv.ix.atualizado_em] = agora; n++;
    } else if (o.op === 'delVersao') {
      const antes = tv.dados.length;
      tv.dados = tv.dados.filter(x => String(x[tv.ix.id]) !== String(o.id) || x[tv.ix.tipo] === 'atual'); n += antes - tv.dados.length;
    }
  });
  gravar_(te); gravar_(tv);
  log_(`viabilidades: ${n} alteração(ões) por ${quem}`);
  const tab = t => ({ cols: t.cab, rows: t.dados.map(r => r.map(v => typeof v === 'string' ? v.replace(/^'/, '') : v)) });
  return { ok: true, n, mapa, viab: tab(te), viabV: tab(tv) };
}

/** Cadastra o estudo do Dom Joaquim 1399 (planilha "Possibilidades de Projetos Dom Joaquim 1399 - VF - 3D - 16 pvtos", aba 15-04-2026),
 *  com a versão atual e uma revisão "Planilha 15/04/2026" com os números originais. Não duplica. */
function cadastrarViabDomJoaquim() {
  const te = tabela_(ABA.viab, VIAB_COLS);
  if (te.dados.some(r => /dom joaquim/i.test(String(r[te.ix.nome])))) { log_('Dom Joaquim já está cadastrado.'); return; }
  const p = { area_total: 18969.08, cub: 3269.93, cub_ind_venda: 1.9, area_apto: 10233.09, area_loja: 0, preco_apto: 13400, preco_loja: 13400,
    unidades: 72, pavimentos: 16,
    extras: [{ desc: 'Vagas simples cobertas extras', qtd: 1, valor: 60000 }, { desc: 'Vagas simples descobertas extras', qtd: 6, valor: 30000 },
      { desc: 'Vagas duplas cobertas extras', qtd: 6, valor: 80000 }, { desc: 'Vagas duplas descobertas extras', qtd: 4, valor: 50000 },
      { desc: 'Garagem privativa', qtd: 2, valor: 150000 }],
    desconto_pct: 7.5, corretagem_pct: 6, custo_m2: 3100, custo_obs: 'Tower (R$ 62 mi / 23.000 m²) + 15%',
    impostos_pct: 4, impostos_deducao: 4200000, desp_fixa_meses: 36, desp_fixa_mensal: 150000, marketing_pct: 2.6,
    terreno: 8000000, potencial_qtd: 100, potencial_valor: 5736.08, outros: [] };
  const ops = [
    { op: 'estudo', id: 'tmp1', campos: { nome: 'Dom Joaquim 1399', endereco: 'Rua Dom Joaquim, 1399', cidade: 'Pelotas - RS', status: 'estudo',
      obs: 'VF compactos - 16 pavimentos - 72 aptos' } },
    { op: 'foto', estudo_id: 'tmp1', tipo: 'revisao', nome: 'Planilha 15/04/2026', data: '2026-04-15', cub: p.cub, premissas: p, resultado: {} },
    { op: 'atual', estudo_id: 'tmp1', data: '2026-04-15', cub: p.cub, premissas: p, resultado: {} },
  ];
  const r = editarViab_(ops, 'planilha Dom Joaquim 1399 (15/04/2026)');
  log_('Dom Joaquim cadastrado: ' + r.mapa.tmp1);
}

/** Zabaleta Milano: vendas do lançamento (planilha "Milano com resumo mensal", dez/2026).
 *  Os dados (IMPORT_VENDAS_ZM: [{u, cli, imob, box:[uids], data, total, dac:[[data, valor]], parc:[[venc|'', valor, modalidade, pago]]}])
 *  ficam só no editor do Apps Script, fora do GitHub (têm nomes de clientes).
 *  Por apto: vendida, cliente, imobiliária, data (1º pagamento), valor da venda (total, com dação e chaves), valor_dacao;
 *  boxes: vendidos e vinculados ao apto; parcelas em dinheiro: padrão (INCC até a entrega, IGP-M + 1% depois), base dez/2026;
 *  "PAGO" vira parcela recebida (pagamento parcial: separa a parte paga da parte em aberto); chaves sem data usam a data de entrega
 *  do Milano (sem data de entrega, ficam para depois). Pode rodar de novo: não duplica (marca [venda ZM apto #n] na obs.). */
function importarVendasMilano() {
  if (typeof IMPORT_VENDAS_ZM === 'undefined') throw new Error('Faltam os dados IMPORT_VENDAS_ZM no editor.');
  const emp = 'Zabaleta Milano', quem = 'planilha de vendas Milano (dez/2026)';
  const te = tabela_(ABA.emps, EMP_COLS); const re_ = te.dados.find(r => String(r[te.ix.empreendimento]) === emp);
  const entrega = re_ && re_[te.ix.data_entrega] ? iso_(re_[te.ix.data_entrega]) : '';
  const u = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS)); const unid = {}; u.dados.forEach(r => { unid[String(r[u.ix.uid])] = r; });
  const itens = [], faltam = [];
  IMPORT_VENDAS_ZM.forEach(v => {
    const uid = 'M-ZM-' + v.u; if (!unid[uid]) { faltam.push(v.u); return; }
    const dac = v.dac.reduce((a, d) => a + Number(d[1]), 0);
    const obs = [`Venda (planilha Milano dez/2026): R$ ${Number(v.total).toFixed(2)}`];
    if (dac) obs.push('Dação: ' + v.dac.map(d => `R$ ${Number(d[1]).toFixed(2)}${d[0] ? ' em ' + d[0] : ''}`).join(' + '));
    const c = { situacao: 'vendida', cliente: v.cli, contrato_data: v.data, contrato_valor: v.total, imobiliaria: v.imob };
    if (dac) c.valor_dacao = dac;
    const atualObs = String(unid[uid][u.ix.observacoes] || '');
    if (atualObs.indexOf('planilha Milano dez/2026') < 0) c.observacoes = [atualObs, obs.join(' · ')].filter(Boolean).join(' · ');
    itens.push({ uid, campos: c });
    v.box.forEach(b => { if (unid[b]) itens.push({ uid: b, campos: { situacao: 'vendida', cliente: v.cli, contrato_data: v.data, vinculada_a: uid, valor_vinculo: 0 } }); else faltam.push(b); });
  });
  if (itens.length) editarUnidades_(itens, quem);
  // parcelas
  const t = tabela_(ABA.parcM, PARC_COLS);
  const ja = new Set(t.dados.map(r => (String(r[t.ix.obs]).match(/\[venda ZM [^\]]+\]/) || [''])[0]).filter(Boolean));
  const agora = new Date().toISOString(); let novas = 0, receb = 0, semData = 0, k = 0;
  const add = (uid, venc, valor, mod, tag, pago) => {
    const r = t.cab.map(() => ''); r[t.ix.id] = 'V' + Date.now().toString(36) + (k++).toString(36);
    r[t.ix.uid] = uid; r[t.ix.vencimento] = venc; r[t.ix.valor] = Math.round(valor * 100) / 100; r[t.ix.obs] = `${mod} ${tag}`;
    r[t.ix.criado_em] = agora; r[t.ix.indice] = 'padrao'; r[t.ix.base_mes] = "'2026-12";
    if (pago) { r[t.ix.recebido_em] = venc; r[t.ix.valor_recebido] = r[t.ix.valor]; receb++; }
    t.dados.push(r); novas++;
  };
  IMPORT_VENDAS_ZM.forEach(v => {
    const uid = 'M-ZM-' + v.u; if (!unid[uid]) return;
    v.parc.forEach(([venc, valor, mod, pago], i) => {
      const tag = `[venda ZM ${v.u} #${i + 1}]`; if (ja.has(tag)) return;
      let d = venc; if (!d) { if (!entrega) { semData++; return; } d = entrega; }
      if (pago && pago < valor - 0.005) { add(uid, d, pago, mod + ' (parte paga)', tag, true); add(uid, d, valor - pago, mod + ' (saldo)', tag.replace(']', 'b]'), false); }
      else add(uid, d, valor, mod, tag, !!pago);
    });
  });
  gravar_(t);
  const msg = `Milano: ${IMPORT_VENDAS_ZM.length - faltam.length} venda(s) gravada(s), ${novas} parcela(s) criada(s) (${receb} já recebidas)` +
    (semData ? `; ${semData} parcela(s) de chaves sem data ficaram de fora (cadastre a data de entrega do Milano e rode de novo)` : '') +
    (faltam.length ? `; não encontradas: ${faltam.join(', ')}` : '') + '.';
  Logger.log(msg); log_(msg); return msg;
}

/** Cria as parcelas em aberto (a vencer e vencidas) dos relatórios "Contas a Receber por Cliente" do Sienge (16/12/2026):
 *  Tower (centro de custo 8, SPE) e Zabaleta Office (centro de custo 1).
 *  Os dados (IMPORT_PARC_SIENGE) ficam só no editor do Apps Script, fora do GitHub. Unidade: uid completo ("M-..."),
 *  "N:empreendimento:nome da unidade" (dações) ou o final do uid do Tower ("531" = M-ZT-531). Formato por série:
 *  "uid|aammdd(1º venc.)|saldo|i/n|título|1ª parc|TC|qtd|passo em meses;..." (parcelas iguais seguidas viram uma série)
 *  Valor = saldo atual do Sienge; i = corrigida pelo INCC (saldo já corrigido até ago/2026: cálculo 01/10/2026 com redutor de 2 meses),
 *  n = sem correção. Pode rodar de novo: pula as parcelas que já existem (marca [sienge título/parc] na obs.). */
function importarParcelasSienge() {
  if (typeof IMPORT_PARC_SIENGE === 'undefined') throw new Error('Faltam os dados IMPORT_PARC_SIENGE no editor.');
  const quem = 'relatório Contas a Receber Sienge (16/12/2026)';
  const t = tabela_(ABA.parcM, PARC_COLS), u = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const unid = {}; u.dados.forEach(r => { unid[String(r[u.ix.uid])] = r; });
  const ja = new Set(t.dados.map(r => { const m = String(r[t.ix.obs]).match(/\[sienge [^\]]+\]/); return m ? r[t.ix.uid] + '|' + m[0] : ''; }).filter(Boolean));
  // unidades que já têm parcelas lançadas à mão (não vindas do Sienge) ficam de fora, para não duplicar
  const comManual = new Set(t.dados.filter(r => !/\[sienge /.test(String(r[t.ix.obs]))).map(r => String(r[t.ix.uid])));
  const agora = new Date().toISOString(), porUid = {}, faltam = {}, puladasManual = {};
  let novas = 0, pul = 0, soma = 0;
  const linhas = [];
  const porNome = {}; u.dados.forEach(r => { porNome[`N:${r[u.ix.empreendimento]}:${String(r[u.ix.unidade]).trim()}`.toLowerCase()] = String(r[u.ix.uid]); });
  IMPORT_PARC_SIENGE.split(';').forEach(lin => {
    const [cod, dt, v, idx, tit, parc, tc, n, passo] = lin.split('|');
    const a0 = 2000 + Number(dt.slice(0, 2)), m0 = Number(dt.slice(2, 4)), d0 = Number(dt.slice(4, 6));
    for (let q = 0; q < Number(n || 1); q++) {
      const mm = m0 - 1 + q * Number(passo || 1), a = a0 + Math.floor(mm / 12), m = mm % 12 + 1;
      const ult = new Date(a, m, 0).getDate();
      linhas.push([cod, `${String(a).slice(2)}${String(m).padStart(2, '0')}${String(Math.min(d0, ult)).padStart(2, '0')}`, v, idx, tit, String(Number(parc) + q), tc]);
    }
  });
  linhas.forEach(([cod, dt, v, idx, tit, parc, tc], k) => {
    const uid = /^M-/.test(cod) ? cod : /^N:/.test(cod) ? (porNome[cod.toLowerCase()] || cod) : 'M-ZT-' + cod;
    if (!unid[uid]) { faltam[uid] = (faltam[uid] || 0) + 1; return; }
    const tag = `[sienge ${tit}/${parc}]`;
    if (ja.has(uid + '|' + tag)) { pul++; return; }
    if (comManual.has(uid)) { puladasManual[unid[uid][u.ix.unidade]] = (puladasManual[unid[uid][u.ix.unidade]] || 0) + 1; return; }
    const r = t.cab.map(() => '');
    r[t.ix.id] = 'S' + Date.now().toString(36) + k.toString(36);
    r[t.ix.uid] = uid; r[t.ix.vencimento] = `20${dt.slice(0, 2)}-${dt.slice(2, 4)}-${dt.slice(4, 6)}`; r[t.ix.valor] = Number(v);
    r[t.ix.obs] = `Sienge ${tc} ${tag}`; r[t.ix.criado_em] = agora;
    r[t.ix.indice] = idx === 'i' ? 'incc' : 'nenhum'; r[t.ix.base_mes] = "'" + (idx === 'i' ? '2026-08' : '2026-12');
    t.dados.push(r); ja.add(uid + '|' + tag); novas++; soma += Number(v);
    porUid[uid] = porUid[uid] || [0, 0]; porUid[uid][0]++; porUid[uid][1] += Number(v);
  });
  gravar_(t);
  const hist = Object.keys(porUid).map(uid => [agora, uid, unid[uid][u.ix.empreendimento], unid[uid][u.ix.unidade], 'parcela', '',
    `${porUid[uid][0]} parcela(s) em aberto importada(s) do Sienge · saldo R$ ${porUid[uid][1].toFixed(2)}`, quem]);
  if (hist.length) histAppend_(hist);
  const naoVend = Object.keys(porUid).filter(uid => !['vendida', 'permuta'].includes(String(unid[uid][u.ix.situacao] || '').toLowerCase()))
    .map(uid => `${unid[uid][u.ix.unidade]} (${unid[uid][u.ix.situacao] || 'sem situação'})`);
  const msg = `Sienge: ${novas} parcela(s) criada(s) em ${Object.keys(porUid).length} unidade(s), saldo R$ ${soma.toFixed(2)}; ${pul} já existiam.` +
    ` Puladas (unidade já tinha parcelas lançadas à mão): ${JSON.stringify(puladasManual)}. Sem unidade no sistema: ${JSON.stringify(faltam)}. Com parcelas mas não vendidas no sistema: ${naoVend.join(', ') || 'nenhuma'}.`;
  Logger.log(msg); log_(msg.slice(0, 500)); return msg;
}

/** Exclui (com histórico) as parcelas de uma unidade incluídas num mesmo envio (mesmo criado_em). Usado para desfazer inclusão duplicada. */
function excluirParcelasDoEnvio_(uid, criadoEm, quem) {
  const t = tabela_(ABA.parcM, PARC_COLS);
  const ids = t.dados.filter(r => String(r[t.ix.uid]) === uid && String(r[t.ix.criado_em]) === criadoEm && !r[t.ix.recebido_em]).map(r => String(r[t.ix.id]));
  if (ids.length) editarParcelas_(ids.map(id => ({ op: 'del', id })), quem);
  const msg = `${uid}: ${ids.length} parcela(s) do envio ${criadoEm} excluída(s).`; Logger.log(msg); return msg;
}
/** MZ 406: série mensal incluída duas vezes em 16/12/2026 (15:07:19 e 15:07:32); exclui a segunda, a pedido do Christian. */
function excluirDuplicadas406() { return excluirParcelasDoEnvio_('M-MZ-406', '2026-12-16T18:07:32.626Z', 'exclusão de duplicadas (pedido do Christian)'); }

/** ops: [{op:'add', uid, vencimento, valor, obs} | {op:'upd', id, campos} | {op:'del', id}] */
function editarParcelas_(ops, quem) {
  const t = tabela_(ABA.parcM, PARC_COLS);
  const u = tabela_(ABA.unidades, UNID_COLS);
  const unid = {}; u.dados.forEach(r => { unid[String(r[u.ix.uid])] = r; });
  const agora = new Date().toISOString(), hist = [], ids = [];
  const desc = r => `venc ${r[t.ix.vencimento]} · R$ ${num_(r[t.ix.valor]).toFixed(2)} · ${r[t.ix.indice] || 'padrao'}` + (num_(r[t.ix.juros]) ? ` + ${num_(r[t.ix.juros])}% a.m.` : '') + (r[t.ix.recebido_em] ? ` · recebida ${r[t.ix.recebido_em]}` : '');
  const h = (uid, de, para) => { const x = unid[uid] || []; hist.push([agora, uid, x[u.ix.empreendimento] || '', x[u.ix.unidade] || '', 'parcela', de, para, quem]); };
  ops.forEach(o => {
    if (o.op === 'add') {
      const uid = String(o.uid || '');
      if (!/^M-/i.test(uid) || !unid[uid]) throw new Error('Parcela manual só para unidade manual existente: ' + uid);
      const id = 'P' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const r = t.cab.map(() => '');
      r[t.ix.id] = id; r[t.ix.uid] = uid; r[t.ix.vencimento] = iso_(o.vencimento); r[t.ix.valor] = num_(o.valor);
      r[t.ix.obs] = String(o.obs || ''); r[t.ix.criado_em] = agora;
      r[t.ix.indice] = String(o.indice || 'padrao'); r[t.ix.base_mes] = "'" + String(o.base_mes || '').slice(0, 7);
      r[t.ix.juros] = o.juros === '' || o.juros == null ? '' : num_(o.juros);
      t.dados.push(r); ids.push(id);
      h(uid, '', 'incluída: ' + desc(t.dados[t.dados.length - 1]));
    } else {
      const i = t.dados.findIndex(r => String(r[t.ix.id]) === String(o.id));
      if (i < 0) return;
      const antes = desc(t.dados[i]), uid = String(t.dados[i][t.ix.uid]);
      if (o.op === 'del') { t.dados.splice(i, 1); h(uid, antes, 'excluída'); return; }
      Object.keys(o.campos || {}).forEach(k => {
        if (!['vencimento', 'valor', 'recebido_em', 'valor_recebido', 'obs', 'indice', 'base_mes', 'juros'].includes(k)) return;
        if (k === 'juros') { t.dados[i][t.ix.juros] = o.campos[k] === '' || o.campos[k] == null ? '' : num_(o.campos[k]); return; }
        if (k === 'indice') { t.dados[i][t.ix.indice] = String(o.campos[k] || 'padrao'); return; }
        if (k === 'base_mes') { t.dados[i][t.ix.base_mes] = "'" + String(o.campos[k] || '').slice(0, 7); return; }
        t.dados[i][t.ix[k]] = ['vencimento', 'recebido_em'].includes(k) ? (o.campos[k] ? iso_(o.campos[k]) : '') : valorCampo_(k, o.campos[k]);
      });
      h(uid, antes, desc(t.dados[i]));
    }
  });
  gravar_(t);
  if (hist.length) histAppend_(hist);
  return { ok: true, ids, agora };
}

function editarEmpreendimento_(nome, campos, quem) {
  nome = String(nome || '').trim();
  if (!nome) throw new Error('Empreendimento sem nome');
  const t = tabela_(ABA.emps, EMP_COLS);
  let r = t.dados.find(x => String(x[t.ix.empreendimento]) === nome);
  if (!r) { r = t.cab.map(() => ''); r[t.ix.empreendimento] = nome; t.dados.push(r); }
  const agora = new Date().toISOString(), hist = [];
  Object.keys(campos).forEach(k => {
    if (!EMP_COLS.includes(k) || k === 'empreendimento') return;
    const novo = k.startsWith('data_') ? (campos[k] ? iso_(campos[k]) : '') : String(campos[k] ?? '');
    if (String(r[t.ix[k]] ?? '') === novo) return;
    hist.push([agora, '', nome, '(empreendimento)', k, String(r[t.ix[k]] ?? ''), novo, quem]);
    r[t.ix[k]] = novo;
  });
  gravar_(t);
  if (hist.length) histAppend_(hist);
  return { ok: true, agora };
}

/**
 * VMD mês a mês. itens: [{ uid, mes: 'aaaa-mm', valor, obs }]. Um valor por unidade por mês (lançar de novo substitui).
 * O vmd_valor da unidade passa a ser o do mês mais recente; valor 0 no mês mais recente = S/ VMD.
 */
function lancarVmd_(itens, quem) {
  const t = tabela_(ABA.vmd, VMD_COLS);
  const u = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const unid = {}; u.dados.forEach((r, i) => { unid[String(r[u.ix.uid])] = i; });
  const agora = new Date().toISOString(), hist = [];
  const chave = r => String(r[t.ix.uid]) + '|' + String(r[t.ix.mes]).replace(/^'/, '').slice(0, 7);
  const idx = {}; t.dados.forEach((r, i) => { idx[chave(r)] = i; });
  const tocadas = new Set();
  itens.forEach(it => {
    const uid = String(it.uid || ''), mes = String(it.mes || '').slice(0, 7);
    if (unid[uid] === undefined || !/^\d{4}-\d{2}$/.test(mes)) return;
    const k = uid + '|' + mes, valor = num_(it.valor);
    let antes = '';
    if (idx[k] !== undefined) {
      const r = t.dados[idx[k]]; antes = r[t.ix.valor];
      if (String(num_(antes)) === String(valor) && String(r[t.ix.obs] || '') === String(it.obs || '')) return;
      r[t.ix.valor] = valor; r[t.ix.obs] = String(it.obs || ''); r[t.ix.lancado_em] = agora; r[t.ix.quem] = quem;
    } else {
      const r = t.cab.map(() => '');
      r[t.ix.uid] = uid; r[t.ix.mes] = mes; r[t.ix.valor] = valor; r[t.ix.obs] = String(it.obs || ''); r[t.ix.lancado_em] = agora; r[t.ix.quem] = quem;
      t.dados.push(r); idx[k] = t.dados.length - 1;
    }
    const ur = u.dados[unid[uid]];
    hist.push([agora, uid, ur[u.ix.empreendimento], ur[u.ix.unidade], 'vmd ' + mes, antes === '' ? '' : String(antes), String(valor), quem]);
    tocadas.add(uid);
  });
  // valor atual = mês mais recente de cada unidade tocada
  tocadas.forEach(uid => {
    const ult = t.dados.filter(r => String(r[t.ix.uid]) === uid).sort((a, b) => String(b[t.ix.mes]).localeCompare(String(a[t.ix.mes])))[0];
    const ur = u.dados[unid[uid]], v = num_(ult[t.ix.valor]);
    ur[u.ix.vmd_valor] = v; ur[u.ix.vmd] = v > 0 ? 'sim' : 'não';
  });
  t.dados.sort((a, b) => String(a[t.ix.uid]).localeCompare(String(b[t.ix.uid])) || String(a[t.ix.mes]).localeCompare(String(b[t.ix.mes])));
  t.dados.forEach(r => { r[t.ix.mes] = "'" + String(r[t.ix.mes]).replace(/^'/, '').slice(0, 7); }); // guarda como texto aaaa-mm
  gravar_(t);
  if (tocadas.size) gravar_(u);
  if (hist.length) histAppend_(hist);
  return { ok: true, lancados: hist.length, agora };
}

// ════════════════════════════════════════════════════════════════════════════
// ABAS DE INDICADORES (fonte única para o Resultados)
// Cada aba tem uma linha por registro, com "Mês" na 1ª coluna (use o 1º dia do mês, ex.: 01/12/2026).
// Rodar de novo só cria o que falta e acrescenta colunas novas no fim: nunca apaga dados.
// ════════════════════════════════════════════════════════════════════════════
const INDICADORES = [
  // [aba, área, cor, descrição, colunas]
  ['COM_visitas', 'Comercial', '#f4cccc', 'Visitas às imobiliárias', ['Mês', 'Gerente', 'Imobiliária', 'Corretores impactados', 'Engajamento dos corretores (0-10)', 'Pauta', 'Negócios gerados', 'O que poderia ser melhor?', 'O que foi bom e deve virar prática?', 'Comentários']],
  ['COM_nps_corretores', 'Comercial', '#f4cccc', 'NPS dos corretores', ['Mês', 'Corretor', 'Imobiliária', 'Gerente', 'Nota (0-10)', 'Negócios gerados', 'Utilidade', 'Atendimento', 'Do que gostou', 'Melhorias', 'Frequência desejada', 'Para vender mais']],
  ['COM_funil', 'Comercial', '#f4cccc', 'Funil de vendas', ['Mês', 'Etapa do funil', 'Empreendimento', 'Unidade', 'Valor (R$)', 'Corretor', 'Imobiliária', 'Gerente']],
  ['COM_perdidos', 'Comercial', '#f4cccc', 'Negócios perdidos', ['Mês', 'Empreendimento', 'Unidade', 'Valor (R$)', 'Corretor', 'Imobiliária', 'Gerente', 'Motivo da perda', 'Observação']],
  ['COM_metas', 'Comercial', '#f4cccc', 'Metas de venda', ['Mês', 'Empreendimento', 'Meta de venda (R$)', 'Meta de unidades']],
  ['ECO_indices', 'Econômico', '#d9d2e9', 'Índices econômicos (INCC-M também vem automático do Banco Central)', ['Mês', 'INCC-M (%)', 'IGP-M (%)', 'SELIC (% a.a.)', 'CDI (% a.m.)']],
  ['FIN_saldos_bancarios', 'Financeiro', '#d9ead3', 'Saldos bancários no fim do mês', ['Mês', 'Empresa', 'Banco', 'Conta', 'Tipo (CC / Investimento)', 'Saldo (R$)', 'Rendimento bruto (R$)']],
  ['FIN_distratos', 'Financeiro', '#d9ead3', 'Distratos', ['Data', 'Documento', 'Empreendimento', 'Unidade', 'Cliente', 'Valor do contrato (R$)', 'Valor recebido (R$)', 'Valor a devolver (R$)', 'Valor retido (R$)']],
  ['FIN_dividas_bancos', 'Financeiro', '#d9ead3', 'Dinheiro tomado com bancos (posição do mês)', ['Mês', 'Banco', 'Contrato', 'Empresa', 'Empreendimento', 'Modalidade', 'Taxa (% a.m.)', 'Indexador', 'Liberado no mês (R$)', 'Amortizado no mês (R$)', 'Juros pagos no mês (R$)', 'Saldo devedor (R$)']],
  ['FIN_planejado_obra', 'Financeiro', '#d9ead3', 'Planejado de saídas por obra e etapa', ['Mês', 'Empreendimento', 'Etapa', 'Valor planejado (R$)', 'Observação']],
  ['OP_obra_mensal', 'Operacional', '#fff2cc', 'Indicadores mensais de obra (um registro por empreendimento por mês)', ['Mês', 'Empreendimento', 'Custo esperado (R$)', 'Custo acumulado esperado (R$)', 'Custo realizado (R$)', 'Custo estimado x realizado (R$)', '% de economia', 'Custo com fixo (R$)', '% de obra executada', 'Avanço do mês (%)', 'Esperado para o mês (%)', 'Avanço acumulado esperado (%)', 'Tarefas definidas x realizadas (%)', 'CUB do mês (R$)', 'Custo esperado em CUBs', 'Custo realizado em CUBs', 'Custo acumulado em CUBs', 'Desconto de compras futuras (R$)', 'Resultado em CUBs', 'Economia média (%)']],
  ['RH_nps_interno', 'RH', '#cfe2f3', 'NPS interno', ['Mês', 'Nota']],
  ['RH_turnover', 'RH', '#cfe2f3', 'Turnover', ['Mês', 'Turnover (%)']],
  ['RH_assiduidade', 'RH', '#cfe2f3', 'Assiduidade por colaborador', ['Mês', 'Colaborador', 'Faltas', 'Atestados (ATM)', 'Afastamento INSS']],
  ['RH_faltas_obra', 'RH', '#cfe2f3', 'Faltas na obra', ['Mês', 'Empreendimento', 'Número de faltas', 'Colaboradores com 0,5 falta', 'Colaboradores com 1 falta', 'Colaboradores com mais de 1 falta']],
  ['RH_desempenho', 'RH', '#cfe2f3', 'Avaliação de desempenho', ['Mês', 'Avaliador', 'Colaborador', 'Setor', 'Avaliação (%)']],
  ['RH_endomarketing', 'RH', '#cfe2f3', 'Ações de endomarketing', ['Mês', 'Ação', 'Custo (R$)', 'Orçamento previsto (R$)']],
  ['RH_pdi', 'RH', '#cfe2f3', 'PDI / desenvolvimento', ['Mês', 'Colaborador', 'Tarefa', 'Curso/Livro', 'Custo (R$)', 'Tarefa entregue?', 'Entregue atrasada?']],
  ['RH_recrutamento', 'RH', '#cfe2f3', 'Recrutamento e seleção', ['Mês', 'Empreendimento', 'Vaga', 'Quantidade', 'Dias entre demanda e contratação', 'Entrevistas', 'Candidatos aprovados', '% dos RPA efetivados']],
  ['RH_reunioes', 'RH', '#cfe2f3', 'Reuniões de RH e de líderes', ['Mês', 'Tipo de reunião', 'Reuniões feitas']],
  ['RH_termometro', 'RH', '#cfe2f3', 'Termômetro por área', ['Mês', 'Área', 'Valor']],
];

function criarAbasIndicadores() {
  const ss = SpreadsheetApp.getActive();
  const indice = [['Aba', 'Área', 'O que guarda', 'Colunas']];
  INDICADORES.forEach(([nome, area, cor, desc, cols]) => {
    const sh = ss.getSheetByName(nome) || ss.insertSheet(nome);
    const atual = sh.getLastColumn() ? sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String).filter(x => x) : [];
    const cab = atual.slice(); cols.forEach(c => { if (!cab.includes(c)) cab.push(c); });
    if (sh.getMaxColumns() < cab.length) sh.insertColumnsAfter(sh.getMaxColumns(), cab.length - sh.getMaxColumns());
    sh.getRange(1, 1, 1, cab.length).setValues([cab]).setFontWeight('bold').setBackground(cor).setWrap(true).setVerticalAlignment('middle');
    sh.setFrozenRows(1);
    sh.setTabColor(cor);
    if (cab[0] === 'Mês' || cab[0] === 'Data') sh.getRange(2, 1, Math.max(1, sh.getMaxRows() - 1), 1).setNumberFormat(cab[0] === 'Mês' ? 'mm/yyyy' : 'dd/mm/yyyy');
    cab.forEach((c, i) => {
      if (/\(R\$\)/.test(c)) sh.getRange(2, i + 1, Math.max(1, sh.getMaxRows() - 1), 1).setNumberFormat('"R$" #,##0.00');
      else if (/\(%|%\)|^% /.test(c)) sh.getRange(2, i + 1, Math.max(1, sh.getMaxRows() - 1), 1).setNumberFormat('0.00%');
    });
    sh.setColumnWidths(1, cab.length, 150);
    indice.push([nome, area, desc, cab.join(' · ')]);
  });
  const ix = ss.getSheetByName('INDICE') || ss.insertSheet('INDICE', 0);
  ix.clear();
  ix.getRange(1, 1, indice.length, 4).setValues(indice);
  ix.getRange(1, 1, 1, 4).setFontWeight('bold').setBackground('#8B2E2E').setFontColor('#ffffff');
  ix.setFrozenRows(1); ix.setColumnWidth(1, 190); ix.setColumnWidth(2, 100); ix.setColumnWidth(3, 380); ix.setColumnWidth(4, 700);
  const p1 = ss.getSheetByName('Página1');
  if (p1 && p1.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(p1);
  log_(`Abas de indicadores conferidas: ${INDICADORES.length}.`);
}

// ════════════════════════════════════════════════════════════════════════════
// PILOTO: Residencial Miguel Zabaleta (Quadro II da NBR 12721, rev. 15/12/2022)
// [uid, unidade, tipo, andar, área privativa total, área privativa coberta, área real total, fração ideal]
// Rodar uma vez. Se rodar de novo, não duplica nem apaga nada.
// ════════════════════════════════════════════════════════════════════════════
const PILOTO_MZ = [["M-MZ-301","301","Apartamento",3,100.4,95.76,132.47,0.020882],["M-MZ-302","302","Apartamento",3,101.93,97.37,134.52,0.021216],["M-MZ-303","303","Apartamento",3,90.77,77.13,118.22,0.017873],["M-MZ-304","304","Apartamento",3,68.02,59.92,88.94,0.01362],["M-MZ-305","305","Apartamento",3,93.4,87.99,123.05,0.019308],["M-MZ-306","306","Apartamento",3,92.93,87.49,122.43,0.019206],["M-MZ-307","307","Apartamento",3,68.13,60.03,89.08,0.013643],["M-MZ-308","308","Apartamento",3,67.24,62.24,88.41,0.013783],["M-MZ-401","401","Apartamento",4,100.4,95.76,132.47,0.020882],["M-MZ-402","402","Apartamento",4,101.93,97.37,134.52,0.021216],["M-MZ-403","403","Apartamento",4,90.77,77.13,118.22,0.017873],["M-MZ-404","404","Apartamento",4,68.02,59.92,88.94,0.01362],["M-MZ-405","405","Apartamento",4,93.4,87.99,123.05,0.019308],["M-MZ-406","406","Apartamento",4,92.93,87.49,122.43,0.019206],["M-MZ-407","407","Apartamento",4,68.13,60.03,89.08,0.013643],["M-MZ-408","408","Apartamento",4,67.24,62.24,88.41,0.013783],["M-MZ-501","501","Apartamento",5,100.4,95.76,132.47,0.020882],["M-MZ-502","502","Apartamento",5,101.93,97.37,134.52,0.021216],["M-MZ-503","503","Apartamento",5,90.77,77.13,118.22,0.017873],["M-MZ-504","504","Apartamento",5,68.02,59.92,88.94,0.01362],["M-MZ-505","505","Apartamento",5,93.4,87.99,123.05,0.019308],["M-MZ-506","506","Apartamento",5,92.93,87.49,122.43,0.019206],["M-MZ-507","507","Apartamento",5,68.13,60.03,89.08,0.013643],["M-MZ-508","508","Apartamento",5,67.24,62.24,88.41,0.013783],["M-MZ-601","601","Apartamento",6,100.4,95.76,132.47,0.020882],["M-MZ-602","602","Apartamento",6,101.93,97.37,134.52,0.021216],["M-MZ-603","603","Apartamento",6,90.77,77.13,118.22,0.017873],["M-MZ-604","604","Apartamento",6,68.02,59.92,88.94,0.01362],["M-MZ-605","605","Apartamento",6,93.4,87.99,123.05,0.019308],["M-MZ-606","606","Apartamento",6,92.93,87.49,122.43,0.019206],["M-MZ-607","607","Apartamento",6,68.13,60.03,89.08,0.013643],["M-MZ-608","608","Apartamento",6,67.24,62.24,88.41,0.013783],["M-MZ-701","701","Apartamento",7,100.4,95.76,132.47,0.020882],["M-MZ-702","702","Apartamento",7,101.93,97.37,134.52,0.021216],["M-MZ-703","703","Apartamento",7,90.77,77.13,118.22,0.017873],["M-MZ-704","704","Apartamento",7,68.02,59.92,88.94,0.01362],["M-MZ-705","705","Apartamento",7,93.4,87.99,123.05,0.019308],["M-MZ-706","706","Apartamento",7,92.93,87.49,122.43,0.019206],["M-MZ-707","707","Apartamento",7,68.13,60.03,89.08,0.013643],["M-MZ-708","708","Apartamento",7,67.24,62.24,88.41,0.013783],["M-MZ-801","801","Apartamento",8,100.4,95.76,132.47,0.020882],["M-MZ-802","802","Apartamento",8,101.93,97.37,134.52,0.021216],["M-MZ-803","803","Apartamento",8,90.77,77.13,118.22,0.017873],["M-MZ-804","804","Apartamento",8,68.02,59.92,88.94,0.01362],["M-MZ-805","805","Apartamento",8,93.4,87.99,123.05,0.019308],["M-MZ-806","806","Apartamento",8,92.93,87.49,122.43,0.019206],["M-MZ-807","807","Apartamento",8,68.13,60.03,89.08,0.013643],["M-MZ-808","808","Apartamento",8,67.24,62.24,88.41,0.013783],["M-MZ-BOX-S01","Box S01","Box simples","",12,"",21.35,0.001954],["M-MZ-BOX-S02","Box S02","Box simples","",12,"",21.35,0.001954],["M-MZ-BOX-S03","Box S03","Box simples","",12.5,"",22.24,0.002035],["M-MZ-BOX-S04","Box S04","Box simples","",13.97,"",24.85,0.002274],["M-MZ-BOX-S05","Box S05","Box simples","",15.47,"",27.52,0.002518],["M-MZ-BOX-S06","Box S06","Box simples","",12.37,"",22.01,0.002014],["M-MZ-BOX-S07","Box S07","Box PCD","",12,"",21.35,0.001954],["M-MZ-BOX-D08","Box D08","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D09","Box D09","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D10","Box D10","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D11","Box D11","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D12","Box D12","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D13","Box D13","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D14","Box D14","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D15","Box D15","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D16","Box D16","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D17","Box D17","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D18","Box D18","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D19","Box D19","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D20","Box D20","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D21","Box D21","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D22","Box D22","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D23","Box D23","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D24","Box D24","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-S25","Box S25","Box simples","",12,"",21.35,0.001954],["M-MZ-BOX-S26","Box S26","Box simples","",12,"",21.35,0.001954],["M-MZ-BOX-S27","Box S27","Box simples","",12,"",21.35,0.001954],["M-MZ-BOX-S28","Box S28","Box PCD","",12,"",21.35,0.001953],["M-MZ-BOX-S29","Box S29","Box simples","",13.2,"",23.49,0.002149],["M-MZ-BOX-S30","Box S30","Box simples","",13.2,"",23.49,0.002149],["M-MZ-BOX-S31","Box S31","Box simples","",13.2,"",23.49,0.002149],["M-MZ-BOX-S32","Box S32","Box simples","",13.2,"",23.49,0.002149],["M-MZ-BOX-S33","Box S33","Box simples","",13.2,"",23.49,0.002149],["M-MZ-BOX-S34","Box S34","Box simples","",12,"",21.35,0.001954],["M-MZ-BOX-S35","Box S35","Box simples","",12,"",21.35,0.001954],["M-MZ-BOX-S36","Box S36","Box simples","",12,"",21.35,0.001954],["M-MZ-BOX-S37","Box S37","Box simples","",12,"",21.35,0.001954],["M-MZ-BOX-D38","Box D38","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D39","Box D39","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D40","Box D40","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D41","Box D41","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D42","Box D42","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D43","Box D43","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D44","Box D44","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D45","Box D45","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D46","Box D46","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D47","Box D47","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D48","Box D48","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-D49","Box D49","Box duplo","",24,"",42.7,0.003907],["M-MZ-BOX-S50","Box S50","Box simples","",12,"",21.35,0.001954],["M-MZ-BOX-S51","Box S51","Box simples","",12,"",21.35,0.001954],["M-MZ-BOX-S52","Box S52","Box simples","",12.17,"",21.66,0.001982],["M-MZ-BOX-S53","Box S53","Box simples","",15.58,"",27.74,0.002542]];

function configurarTudo() {
  criarAbasIndicadores();
  cadastrarPilotoMiguelZabaleta();
}

function cadastrarPilotoMiguelZabaleta() {
  const emp = 'Residencial Miguel Zabaleta';
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const existe = new Set(t.dados.map(r => String(r[t.ix.uid])));
  const itens = PILOTO_MZ.filter(p => !existe.has(p[0])).map(([uid, un, tipo, andar, ap, apc, at, fr]) => ({
    uid, novo: true, campos: { empreendimento: emp, unidade: un, tipo, andar, area_privativa: ap,
      area_privativa_coberta: apc, area_total: at, fracao_ideal: fr, situacao: 'disponível' },
  }));
  if (itens.length) editarUnidades_(itens, 'piloto (NBR 12721)');
  const te = tabela_(ABA.emps, EMP_COLS);
  if (!te.dados.some(r => String(r[te.ix.empreendimento]) === emp)) editarEmpreendimento_(emp, { sigla: 'MZ' }, 'piloto (NBR 12721)');
  log_(`Piloto Miguel Zabaleta: ${itens.length} unidade(s) incluída(s).`);
}

/** Os 6 empreendimentos na ordem dos botões do Raio-X. Pode rodar de novo: só cria o que falta e acerta a ordem. */
function criarEmpreendimentosPadrao() {
  const lista = [['Central Park', 'CP'], ['Royal Park', 'RP'], ['Residencial Miguel Zabaleta', 'MZ'], ['Zabaleta Office', 'ZO'], ['Zabaleta Tower', 'ZT'], ['Zabaleta Milano', 'ZM']];
  const te = tabela_(ABA.emps, EMP_COLS);
  lista.forEach(([nome, sigla], i) => {
    const r = te.dados.find(x => String(x[te.ix.empreendimento]) === nome);
    const campos = { ordem: String(i + 1) };
    if (!r || !String(r[te.ix.sigla] || '')) campos.sigla = sigla;
    editarEmpreendimento_(nome, campos, 'cadastro de empreendimentos');
  });
  const msg = 'Empreendimentos: ' + lista.map(x => x[0]).join(', ');
  Logger.log(msg); log_(msg); return msg;
}

/** Valores de lançamento (planilha "Tabela de Preços ao INCC"): grava valor_lancamento das unidades do MZ, Office e Tower.
 *  Nas unidades em estoque (disponíveis) sem valor de tabela, preenche valor_tabela com a tabela corrigida mais recente (de set/2026 em diante).
 *  Tower: lançamento de todas as salas pela "Planta Tabela 30/70". Milano: "Tabela 30/70 completa corretores" (04/12/2026), que também vale como tabela atual.
 *  LANC_TABELA: uid -> [preço de lançamento, última tabela corrigida pelo INCC, mês dessa tabela]. Pode rodar de novo. */
function definirValoresLancamento() {
  const quem = 'tabela de preços ao INCC';
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const porUid = new Map(t.dados.map(r => [String(r[t.ix.uid]), r]));
  const itens = []; const faltam = []; let tab = 0; const difTab = [];
  Object.keys(LANC_TABELA).forEach(uid => {
    const [lanc, atual, mes] = LANC_TABELA[uid]; const r = porUid.get(uid);
    if (!r) { faltam.push(uid); return; }
    const campos = { valor_lancamento: lanc };
    const disp = String(r[t.ix.situacao] || '').toLowerCase().indexOf('dispon') === 0;
    const vt = r[t.ix.valor_tabela];
    if (disp && atual && mes >= '2026-09') {
      if (vt === '' || vt == null) { campos.valor_tabela = atual; tab++; }
      else if (Math.abs(Number(vt) - atual) > 1) difTab.push(`${uid}: sistema ${vt} · planilha ${atual} (${mes})`);
    }
    itens.push({ uid, campos });
  });
  if (itens.length) editarUnidades_(itens, quem);
  const msg = `Lançamento gravado em ${itens.length} unidade(s); valor de tabela preenchido em ${tab}. Não encontradas: ${faltam.join(', ') || 'nenhuma'}.` +
    (difTab.length ? ` Tabela diferente da planilha (mantida a do sistema): ${difTab.join(' | ')}` : '');
  Logger.log(msg); log_(msg.slice(0, 500)); return msg;
}
/** Datas de lançamento tiradas da planilha "Tabela de Preços ao INCC" (o mês de lançamento é o anterior à 1ª correção):
 *  MZ: 1ª correção out/2021 -> lançamento set/2021 · Office: 1ª correção mai/2023 -> lançamento abr/2023. Só grava se estiver vazia. */
function definirDatasLancamento() {
  const t = tabela_(ABA.emps, EMP_COLS);
  const atual = Object.fromEntries(t.dados.map(r => [String(r[t.ix.empreendimento]), r[t.ix.data_lancamento]]));
  const datas = { 'Residencial Miguel Zabaleta': '2021-09-01', 'Zabaleta Office': '2023-04-01' };
  const feitos = [];
  Object.keys(datas).forEach(e => { if (!atual[e]) { editarEmpreendimento_(e, { data_lancamento: datas[e] }, 'tabela de preços ao INCC'); feitos.push(e + ' ' + datas[e]); } });
  const msg = 'Datas de lançamento gravadas: ' + (feitos.join(' · ') || 'nenhuma (já estavam preenchidas)') + ' | Atuais: ' + Object.keys(atual).map(e => e + ' = ' + (atual[e] || 'vazia')).join(' · '); Logger.log(msg); return msg;
}

/** Lista, uma por linha no log, as unidades em estoque cujo valor de tabela difere da planilha de preços ao INCC. */
function listarDiferencasTabela() {
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const linhas = [];
  t.dados.forEach(r => {
    const uid = String(r[t.ix.uid]); const l = LANC_TABELA[uid]; if (!l) return;
    const [, atual, mes] = l; const vt = r[t.ix.valor_tabela];
    if (String(r[t.ix.situacao] || '').toLowerCase().indexOf('dispon') !== 0 || !atual || mes < '2026-09' || vt === '' || vt == null) return;
    if (Math.abs(Number(vt) - atual) > 1) linhas.push(['DIF', r[t.ix.empreendimento], r[t.ix.unidade], Number(vt).toFixed(2), atual.toFixed(2), mes].join(';'));
  });
  linhas.forEach(x => Logger.log(x)); Logger.log('TOTAL ' + linhas.length); return linhas;
}
/** Lista no log as unidades do MZ, Office e Tower sem valor de lançamento (SEM;empreendimento;unidade;tipo;situação). */
function listarSemLancamento() {
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const alvo = ['M-MZ-', 'M-ZO-', 'M-ZT-', 'M-DA-'];
  const linhas = t.dados.filter(r => { const u = String(r[t.ix.uid]); const v = r[t.ix.valor_lancamento];
    return alvo.some(a => u.indexOf(a) === 0) && /Miguel|Office|Tower/.test(String(r[t.ix.empreendimento])) && (v === '' || v == null || Number(v) === 0); })
    .map(r => ['SEM', r[t.ix.empreendimento], r[t.ix.unidade], r[t.ix.tipo], r[t.ix.situacao]].join(';'));
  for (let i = 0; i < linhas.length; i += 40) Logger.log(linhas.slice(i, i + 40).join('\n'));
  Logger.log('TOTAL ' + linhas.length); return linhas.length;
}
const LANC_TABELA = {"M-MZ-301":[825000.0,1130419.47,"2026-10"],"M-MZ-302":[898900.0,1113819.51,"2025-02"],"M-MZ-303":[742500.0,920025.57,"2025-02"],"M-MZ-304":[556500.0,727254.32,"2026-01"],"M-MZ-305":[809100.0,1002549.08,"2025-02"],"M-MZ-306":[695640.0,861961.74,"2025-02"],"M-MZ-307":[489600.0,606659.29,"2025-02"],"M-MZ-308":[482400.0,597737.83,"2025-02"],"M-MZ-401":[840000.0,1146958.2,"2026-09"],"M-MZ-402":[909000.0,1126334.34,"2025-02"],"M-MZ-403":[756000.0,936753.31,"2025-02"],"M-MZ-404":[567000.0,729674.58,"2025-08"],"M-MZ-405":[827700.0,1025596.18,"2025-02"],"M-MZ-406":[723540.0,962964.66,"2026-05"],"M-MZ-407":[503200.0,647570.11,"2025-08"],"M-MZ-408":[495800.0,638047.02,"2025-08"],"M-MZ-501":[850000.0,1093868.42,"2025-08"],"M-MZ-503":[765000.0,984481.58,"2025-08"],"M-MZ-504":[577500.0,788533.76,"2026-09"],"M-MZ-505":[837000.0,1077138.67,"2025-08"],"M-MZ-506":[750045.0,1024131.26,"2026-09"],"M-MZ-507":[516800.0,705652.38,"2026-09"],"M-MZ-508":[509200.0,659889.17,"2025-11"],"M-MZ-601":[860000.0,1065618.84,"2025-02"],"M-MZ-603":[774000.0,959056.96,"2025-02"],"M-MZ-604":[584500.0,724249.09,"2025-02"],"M-MZ-605":[846300.0,1048643.29,"2025-02"],"M-MZ-606":[759996.0,1026406.34,"2026-07"],"M-MZ-607":[530400.0,726756.95,"2026-10"],"M-MZ-608":[522600.0,718217.56,"2026-12"],"M-MZ-701":[870000.0,1119606.5,"2025-08"],"M-MZ-702":[919100.0,1254963.43,"2026-09"],"M-MZ-703":[783000.0,1007645.85,"2025-08"],"M-MZ-704":[591500.0,761203.73,"2025-08"],"M-MZ-706":[770040.0,990967.58,"2025-08"],"M-MZ-707":[544000.0,742791.98,"2026-09"],"M-MZ-708":[536000.0,731868.56,"2026-09"],"M-MZ-801":[880000.0,1132475.54,"2025-08"],"M-MZ-802":[929200.0,1214312.16,"2026-01"],"M-MZ-803":[792000.0,1019227.99,"2025-08"],"M-MZ-804":[597800.0,769311.23,"2025-08"],"M-MZ-806":[780084.0,1019441.98,"2026-01"],"M-MZ-807":[557600.0,717577.68,"2025-08"],"M-MZ-808":[549400.0,707025.07,"2025-08"],"M-ZO-201":[622000.0,757894.83,"2026-10"],"M-ZO-301":[625000.0,761537.52,"2026-10"],"M-ZO-401":[628000.0,765180.21,"2026-10"],"M-ZO-501":[631000.0,768822.91,"2026-10"],"M-ZO-601":[634000.0,772465.6,"2026-10"],"M-ZO-701":[637000.0,776108.29,"2026-10"],"M-ZO-801":[640000.0,785037.74,"2026-12"],"M-ZO-901":[643000.0,783393.67,"2026-10"],"M-ZO-202":[699000.0,851390.59,"2026-10"],"M-ZO-302":[550000.0,670470.22,"2026-10"],"M-ZO-402":[553000.0,674112.92,"2026-10"],"M-ZO-502":[556000.0,677755.61,"2026-10"],"M-ZO-602":[558000.0,680184.07,"2026-10"],"M-ZO-702":[561000.0,683826.76,"2026-10"],"M-ZO-802":[564000.0,687469.45,"2026-10"],"M-ZO-902":[566000.0,689897.91,"2026-10"],"M-ZO-203":[282000.0,345056.42,"2026-10"],"M-ZO-303":[287000.0,351127.57,"2026-10"],"M-ZO-403":[291000.0,355984.49,"2026-10"],"M-ZO-503":[297000.0,363269.88,"2026-10"],"M-ZO-603":[304000.0,371769.49,"2026-10"],"M-ZO-703":[305000.0,372983.72,"2026-10"],"M-ZO-803":[307000.0,375412.18,"2026-10"],"M-ZO-903":[308000.0,376626.41,"2026-10"],"M-ZO-204":[229000.0,280702.19,"2026-10"],"M-ZO-304":[233000.0,285559.12,"2026-10"],"M-ZO-404":[237000.0,290416.04,"2026-10"],"M-ZO-504":[241000.0,295272.96,"2026-10"],"M-ZO-604":[243000.0,297701.42,"2026-10"],"M-ZO-704":[247000.0,302558.34,"2026-10"],"M-ZO-804":[248000.0,303772.58,"2026-10"],"M-ZO-904":[249000.0,304986.81,"2026-10"],"M-ZO-205":[225000.0,275845.27,"2026-10"],"M-ZO-305":[229000.0,280702.19,"2026-10"],"M-ZO-405":[233000.0,285559.12,"2026-10"],"M-ZO-505":[236000.0,289201.81,"2026-10"],"M-ZO-605":[239000.0,292844.5,"2026-10"],"M-ZO-705":[242000.0,296487.19,"2026-10"],"M-ZO-805":[244000.0,298915.65,"2026-10"],"M-ZO-905":[245000.0,300129.88,"2026-10"],"M-ZO-306":[230000.0,281916.42,"2026-10"],"M-ZO-406":[234000.0,286773.35,"2026-10"],"M-ZO-506":[238000.0,291630.27,"2026-10"],"M-ZO-606":[240000.0,294058.73,"2026-10"],"M-ZO-706":[244000.0,298915.65,"2026-10"],"M-ZO-806":[245000.0,300129.88,"2026-10"],"M-ZO-906":[247000.0,302558.34,"2026-10"],"M-ZO-1006":[248000.0,303772.58,"2026-10"],"M-ZO-307":[244000.0,298915.65,"2026-10"],"M-ZO-407":[248000.0,303772.58,"2026-10"],"M-ZO-507":[252000.0,308629.5,"2026-10"],"M-ZO-607":[254000.0,311057.96,"2026-10"],"M-ZO-707":[258000.0,315914.88,"2026-10"],"M-ZO-807":[260000.0,318343.34,"2026-10"],"M-ZO-907":[261000.0,319557.57,"2026-10"],"M-ZO-1007":[262000.0,320771.8,"2026-10"],"M-ZO-308":[369000.0,450694.48,"2026-10"],"M-ZO-408":[373000.0,455551.4,"2026-10"],"M-ZO-508":[377000.0,460408.33,"2026-10"],"M-ZO-608":[381000.0,465265.25,"2026-10"],"M-ZO-708":[389000.0,474979.09,"2026-10"],"M-ZO-808":[393000.0,479836.02,"2026-10"],"M-ZO-908":[397000.0,484692.94,"2026-10"],"M-ZO-1008":[399000.0,487121.4,"2026-10"],"M-ZO-309":[294000.0,359627.18,"2026-10"],"M-ZO-409":[300000.0,366912.57,"2026-10"],"M-ZO-509":[307000.0,375412.18,"2026-10"],"M-ZO-609":[313000.0,382697.57,"2026-10"],"M-ZO-709":[314000.0,383911.8,"2026-10"],"M-ZO-809":[316000.0,386340.26,"2026-10"],"M-ZO-909":[318000.0,388768.72,"2026-10"],"M-ZO-1009":[319000.0,389982.95,"2026-10"],"M-ZO-310":[209000.0,256417.58,"2026-10"],"M-ZO-410":[211000.0,258846.04,"2026-10"],"M-ZO-510":[214000.0,262488.73,"2026-10"],"M-ZO-610":[219000.0,268559.89,"2026-10"],"M-ZO-710":[223000.0,273416.81,"2026-10"],"M-ZO-810":[228000.0,279487.96,"2026-10"],"M-ZO-910":[231000.0,283130.65,"2026-10"],"M-ZO-1010":[233000.0,285559.12,"2026-10"],"M-ZO-311":[219000.0,268559.89,"2026-10"],"M-ZO-411":[223000.0,273416.81,"2026-10"],"M-ZO-511":[228000.0,279487.96,"2026-10"],"M-ZO-611":[233000.0,285559.12,"2026-10"],"M-ZO-711":[235000.0,287987.58,"2026-10"],"M-ZO-811":[238000.0,291630.27,"2026-10"],"M-ZO-911":[239000.0,292844.5,"2026-10"],"M-ZO-1011":[240000.0,294058.73,"2026-10"],"M-ZO-206":[261000.0,319557.57,"2026-10"],"M-ZO-312":[264000.0,323200.27,"2026-10"],"M-ZO-412":[269000.0,329271.42,"2026-10"],"M-ZO-512":[275000.0,336556.8,"2026-10"],"M-ZO-612":[281000.0,343842.19,"2026-10"],"M-ZO-712":[286000.0,349913.34,"2026-10"],"M-ZO-812":[289000.0,353556.03,"2026-10"],"M-ZO-912":[291000.0,355984.49,"2026-10"],"M-ZO-1012":[292000.0,357198.72,"2026-10"],"M-ZO-207":[317000.0,387554.49,"2026-10"],"M-ZO-313":[321000.0,392411.41,"2026-10"],"M-ZO-413":[326000.0,398482.56,"2026-10"],"M-ZO-513":[333000.0,406982.18,"2026-10"],"M-ZO-613":[340000.0,415481.79,"2026-10"],"M-ZO-713":[348000.0,425195.64,"2026-10"],"M-ZO-813":[351000.0,428838.33,"2026-10"],"M-ZO-913":[353000.0,431266.79,"2026-10"],"M-ZO-1013":[355000.0,433695.25,"2026-10"],"M-ZT-418":[324168.0,350730.34,"2026-10"],"M-ZT-419":[312687.0,338308.59,"2026-10"],"M-ZT-423":[344448.0,372672.09,"2026-10"],"M-ZT-506":[261143.0,282541.07,"2026-10"],"M-ZT-519":[314095.0,339831.96,"2026-10"],"M-ZT-523":[347760.0,376255.47,"2026-10"],"M-ZT-531":[308688.0,333981.91,"2026-10"],"M-ZT-619":[315504.0,341356.41,"2026-10"],"M-ZT-627":[229563.0,248373.4,"2026-10"],"M-ZT-633":[280224.0,303185.57,"2026-10"],"M-ZT-701":[265765.0,287541.8,"2026-10"],"M-ZT-702":[484154.0,523825.6,"2026-10"],"M-ZT-703":[427514.0,462544.52,"2026-10"],"M-ZT-704":[427514.0,462544.52,"2026-10"],"M-ZT-719":[316912.0,342879.79,"2026-10"],"M-ZT-720":[284175.0,307460.31,"2026-10"],"M-ZT-724":[333091.0,360384.49,"2026-10"],"M-ZT-806":[268076.0,280724.07,"2026-10"],"M-ZT-818":[336636.0,364219.97,"2026-10"],"M-ZT-823":[357696.0,387005.63,"2026-10"],"M-ZT-920":[286701.0,310193.29,"2026-10"],"M-ZT-940":[291392.0,315268.68,"2026-10"],"M-ZT-1007":[342576.0,370646.7,"2026-10"],"M-ZT-1012":[319770.0,345971.97,"2026-10"],"M-ZT-1013":[319770.0,345971.97,"2026-10"],"M-ZT-1024":[342430.0,370488.73,"2026-10"],"M-ZT-1102":[492360.0,532704.0,"2026-10"],"M-ZT-1117":[268640.0,290652.38,"2026-10"],"M-ZT-1122":[286479.0,309953.1,"2026-10"],"M-ZT-1130":[319116.0,345264.38,"2026-10"],"M-ZT-1131":[328512.0,355430.29,"2026-10"],"M-ZT-1139":[296416.0,320704.34,"2026-10"],"M-ZT-1214":[349104.0,377709.6,"2026-10"],"M-ZT-1215":[323955.0,350499.89,"2026-10"],"M-ZT-501":[261143.0,282541.07,"2026-10"],"M-ZT-502":[480051.0,519386.4,"2026-10"],"M-ZT-503":[423891.0,458624.65,"2026-10"],"M-ZT-504":[423891.0,458624.65,"2026-10"],"M-ZT-505":[480051.0,519386.4,"2026-10"],"M-ZT-1103":[434760.0,"",""],"M-ZT-1104":[434760.0,"",""],"M-ZT-1003":[432948.0,"",""],"M-ZT-1004":[432948.0,"",""],"M-ZT-903":[431137.0,"",""],"M-ZT-904":[431137.0,"",""],"M-ZT-1105":[492360.0,"",""],"M-ZT-1002":[490308.0,"",""],"M-ZT-803":[429325.0,"",""],"M-ZT-804":[429325.0,"",""],"M-ZT-1005":[490308.0,"",""],"M-ZT-902":[488257.0,"",""],"M-ZT-905":[488257.0,"",""],"M-ZT-802":[486205.0,"",""],"M-ZT-603":[425702.0,"",""],"M-ZT-604":[425702.0,"",""],"M-ZT-805":[486205.0,"",""],"M-ZT-705":[484154.0,"",""],"M-ZT-602":[482102.0,"",""],"M-ZT-403":[422079.0,"",""],"M-ZT-404":[422079.0,"",""],"M-ZT-605":[482102.0,"",""],"M-ZT-303":[420268.0,"",""],"M-ZT-304":[420268.0,"",""],"M-ZT-402":[477999.0,"",""],"M-ZT-405":[477999.0,"",""],"M-ZT-302":[475948.0,"",""],"M-ZT-305":[475948.0,"",""],"M-ZT-1101":[275009.0,"",""],"M-ZT-1106":[275009.0,"",""],"M-ZT-1001":[272698.0,"",""],"M-ZT-1006":[272698.0,"",""],"M-ZT-901":[270387.0,"",""],"M-ZT-906":[270387.0,"",""],"M-ZT-801":[268076.0,"",""],"M-ZT-706":[265765.0,"",""],"M-ZT-601":[263454.0,"",""],"M-ZT-606":[263454.0,"",""],"M-ZT-401":[258832.0,"",""],"M-ZT-406":[258832.0,"",""],"M-ZT-301":[329582.0,"",""],"M-ZT-306":[256521.0,"",""],"M-ZT-1107":[345504.0,"",""],"M-ZT-1141":[345504.0,"",""],"M-ZT-1041":[342576.0,"",""],"M-ZT-907":[339648.0,"",""],"M-ZT-941":[339648.0,"",""],"M-ZT-807":[336720.0,"",""],"M-ZT-841":[336720.0,"",""],"M-ZT-741":[333792.0,"",""],"M-ZT-707":[333792.0,"",""],"M-ZT-607":[330864.0,"",""],"M-ZT-641":[327936.0,"",""],"M-ZT-507":[327936.0,"",""],"M-ZT-541":[322080.0,"",""],"M-ZT-407":[325008.0,"",""],"M-ZT-435":[316224.0,"",""],"M-ZT-307":[322080.0,"",""],"M-ZT-1236":[298928.0,"",""],"M-ZT-1108":[296416.0,"",""],"M-ZT-1140":[296416.0,"",""],"M-ZT-1008":[293904.0,"",""],"M-ZT-1040":[293904.0,"",""],"M-ZT-908":[291392.0,"",""],"M-ZT-840":[288880.0,"",""],"M-ZT-808":[288880.0,"",""],"M-ZT-740":[286368.0,"",""],"M-ZT-708":[286368.0,"",""],"M-ZT-608":[283856.0,"",""],"M-ZT-640":[281344.0,"",""],"M-ZT-508":[281344.0,"",""],"M-ZT-540":[276320.0,"",""],"M-ZT-408":[278832.0,"",""],"M-ZT-434":[271296.0,"",""],"M-ZT-1235":[298928.0,"",""],"M-ZT-308":[328020.0,"",""],"M-ZT-1109":[296416.0,"",""],"M-ZT-1009":[293904.0,"",""],"M-ZT-1039":[293904.0,"",""],"M-ZT-909":[291392.0,"",""],"M-ZT-939":[291392.0,"",""],"M-ZT-809":[288880.0,"",""],"M-ZT-839":[288880.0,"",""],"M-ZT-709":[286368.0,"",""],"M-ZT-739":[286368.0,"",""],"M-ZT-609":[283856.0,"",""],"M-ZT-639":[281344.0,"",""],"M-ZT-509":[281344.0,"",""],"M-ZT-539":[276320.0,"",""],"M-ZT-409":[278832.0,"",""],"M-ZT-433":[271296.0,"",""],"M-ZT-1234":[291074.0,"",""],"M-ZT-1206":[291074.0,"",""],"M-ZT-1138":[288628.0,"",""],"M-ZT-1110":[288628.0,"",""],"M-ZT-1038":[286182.0,"",""],"M-ZT-1010":[286182.0,"",""],"M-ZT-938":[283736.0,"",""],"M-ZT-910":[283736.0,"",""],"M-ZT-838":[281290.0,"",""],"M-ZT-810":[281290.0,"",""],"M-ZT-738":[278844.0,"",""],"M-ZT-710":[278844.0,"",""],"M-ZT-638":[273952.0,"",""],"M-ZT-610":[276398.0,"",""],"M-ZT-538":[269060.0,"",""],"M-ZT-510":[273952.0,"",""],"M-ZT-1227":[331344.0,"",""],"M-ZT-1228":[316134.0,"",""],"M-ZT-1233":[291074.0,"",""],"M-ZT-432":[264168.0,"",""],"M-ZT-410":[271506.0,"",""],"M-ZT-1207":[291074.0,"",""],"M-ZT-1226":[321867.0,"",""],"M-ZT-1137":[288628.0,"",""],"M-ZT-1111":[288628.0,"",""],"M-ZT-1132":[313432.0,"",""],"M-ZT-1031":[325680.0,"",""],"M-ZT-1032":[310730.0,"",""],"M-ZT-1037":[286182.0,"",""],"M-ZT-1011":[286182.0,"",""],"M-ZT-1030":[316365.0,"",""],"M-ZT-937":[283736.0,"",""],"M-ZT-911":[283736.0,"",""],"M-ZT-931":[322848.0,"",""],"M-ZT-932":[308028.0,"",""],"M-ZT-930":[313614.0,"",""],"M-ZT-837":[281290.0,"",""],"M-ZT-811":[281290.0,"",""],"M-ZT-831":[320016.0,"",""],"M-ZT-832":[305326.0,"",""],"M-ZT-830":[310863.0,"",""],"M-ZT-737":[278844.0,"",""],"M-ZT-711":[278844.0,"",""],"M-ZT-731":[317184.0,"",""],"M-ZT-732":[302624.0,"",""],"M-ZT-730":[308112.0,"",""],"M-ZT-637":[273952.0,"",""],"M-ZT-611":[276398.0,"",""],"M-ZT-631":[314352.0,"",""],"M-ZT-632":[299922.0,"",""],"M-ZT-630":[305361.0,"",""],"M-ZT-537":[269060.0,"",""],"M-ZT-511":[273952.0,"",""],"M-ZT-532":[294518.0,"",""],"M-ZT-530":[299859.0,"",""],"M-ZT-431":[264168.0,"",""],"M-ZT-411":[271506.0,"",""],"M-ZT-425":[303024.0,"",""],"M-ZT-426":[289114.0,"",""],"M-ZT-1225":[351960.0,"",""],"M-ZT-1129":[349027.0,"",""],"M-ZT-1208":[325380.0,"",""],"M-ZT-1029":[346094.0,"",""],"M-ZT-1112":[322575.0,"",""],"M-ZT-929":[343161.0,"",""],"M-ZT-829":[340228.0,"",""],"M-ZT-912":[316965.0,"",""],"M-ZT-729":[337295.0,"",""],"M-ZT-812":[314160.0,"",""],"M-ZT-629":[334362.0,"",""],"M-ZT-1229":[297738.0,"",""],"M-ZT-1230":[297500.0,"",""],"M-ZT-1231":[300594.0,"",""],"M-ZT-1232":[335223.0,"",""],"M-ZT-1133":[295236.0,"",""],"M-ZT-1134":[295000.0,"",""],"M-ZT-1135":[298068.0,"",""],"M-ZT-1136":[332406.0,"",""],"M-ZT-712":[311355.0,"",""],"M-ZT-529":[331429.0,"",""],"M-ZT-612":[308550.0,"",""],"M-ZT-1033":[292734.0,"",""],"M-ZT-1034":[292500.0,"",""],"M-ZT-1035":[295542.0,"",""],"M-ZT-1036":[329589.0,"",""],"M-ZT-933":[290232.0,"",""],"M-ZT-934":[290000.0,"",""],"M-ZT-935":[293016.0,"",""],"M-ZT-936":[326772.0,"",""],"M-ZT-512":[305745.0,"",""],"M-ZT-1209":[325380.0,"",""],"M-ZT-833":[287730.0,"",""],"M-ZT-834":[287500.0,"",""],"M-ZT-835":[290490.0,"",""],"M-ZT-836":[323955.0,"",""],"M-ZT-412":[302940.0,"",""],"M-ZT-1113":[322575.0,"",""],"M-ZT-733":[285228.0,"",""],"M-ZT-734":[285000.0,"",""],"M-ZT-735":[287964.0,"",""],"M-ZT-736":[321138.0,"",""],"M-ZT-634":[280000.0,"",""],"M-ZT-635":[282912.0,"",""],"M-ZT-636":[315504.0,"",""],"M-ZT-913":[316965.0,"",""],"M-ZT-1224":[251743.0,"",""],"M-ZT-533":[275220.0,"",""],"M-ZT-534":[275000.0,"",""],"M-ZT-535":[277860.0,"",""],"M-ZT-536":[309870.0,"",""],"M-ZT-813":[314160.0,"",""],"M-ZT-1128":[249525.0,"",""],"M-ZT-427":[270216.0,"",""],"M-ZT-428":[270000.0,"",""],"M-ZT-429":[272808.0,"",""],"M-ZT-430":[304236.0,"",""],"M-ZT-713":[311355.0,"",""],"M-ZT-1028":[247307.0,"",""],"M-ZT-613":[308550.0,"",""],"M-ZT-928":[245089.0,"",""],"M-ZT-513":[305745.0,"",""],"M-ZT-828":[242871.0,"",""],"M-ZT-413":[302940.0,"",""],"M-ZT-1210":[325380.0,"",""],"M-ZT-728":[238989.0,"",""],"M-ZT-1114":[322575.0,"",""],"M-ZT-628":[234553.0,"",""],"M-ZT-1014":[319770.0,"",""],"M-ZT-528":[231781.0,"",""],"M-ZT-914":[316965.0,"",""],"M-ZT-814":[314160.0,"",""],"M-ZT-714":[311355.0,"",""],"M-ZT-614":[308550.0,"",""],"M-ZT-1223":[243980.0,"",""],"M-ZT-514":[305745.0,"",""],"M-ZT-1127":[241762.0,"",""],"M-ZT-414":[302940.0,"",""],"M-ZT-1027":[239544.0,"",""],"M-ZT-1211":[313896.0,"",""],"M-ZT-927":[237326.0,"",""],"M-ZT-1115":[311190.0,"",""],"M-ZT-827":[235108.0,"",""],"M-ZT-1015":[308484.0,"",""],"M-ZT-727":[232890.0,"",""],"M-ZT-915":[305778.0,"",""],"M-ZT-815":[303072.0,"",""],"M-ZT-527":[227345.0,"",""],"M-ZT-715":[300366.0,"",""],"M-ZT-615":[297660.0,"",""],"M-ZT-515":[294954.0,"",""],"M-ZT-415":[292248.0,"",""],"M-ZT-1222":[340228.0,"",""],"M-ZT-1126":[337295.0,"",""],"M-ZT-1026":[334362.0,"",""],"M-ZT-926":[331429.0,"",""],"M-ZT-826":[328496.0,"",""],"M-ZT-726":[325563.0,"",""],"M-ZT-1217":[287500.0,"",""],"M-ZT-626":[322630.0,"",""],"M-ZT-1121":[286250.0,"",""],"M-ZT-1119":[322546.0,"",""],"M-ZT-526":[319697.0,"",""],"M-ZT-1021":[285000.0,"",""],"M-ZT-1019":[321138.0,"",""],"M-ZT-921":[283750.0,"",""],"M-ZT-919":[319729.0,"",""],"M-ZT-1221":[316624.0,"",""],"M-ZT-1220":[348656.0,"",""],"M-ZT-1219":[370944.0,"",""],"M-ZT-1218":[287730.0,"",""],"M-ZT-821":[282500.0,"",""],"M-ZT-1216":[290490.0,"",""],"M-ZT-819":[318321.0,"",""],"M-ZT-1213":[270976.0,"",""],"M-ZT-1212":[460000.0,"",""],"M-ZT-1125":[313797.0,"",""],"M-ZT-1124":[345543.0,"",""],"M-ZT-1123":[367632.0,"",""],"M-ZT-721":[281250.0,"",""],"M-ZT-1120":[289227.0,"",""],"M-ZT-1118":[345987.0,"",""],"M-ZT-1116":[456000.0,"",""],"M-ZT-1025":[310970.0,"",""],"M-ZT-1023":[364320.0,"",""],"M-ZT-1022":[285228.0,"",""],"M-ZT-621":[280000.0,"",""],"M-ZT-1020":[287964.0,"",""],"M-ZT-1018":[342870.0,"",""],"M-ZT-1017":[266304.0,"",""],"M-ZT-1016":[452000.0,"",""],"M-ZT-925":[308143.0,"",""],"M-ZT-924":[339317.0,"",""],"M-ZT-923":[361008.0,"",""],"M-ZT-922":[283977.0,"",""],"M-ZT-521":[278750.0,"",""],"M-ZT-918":[339753.0,"",""],"M-ZT-917":[263968.0,"",""],"M-ZT-916":[448000.0,"",""],"M-ZT-825":[305316.0,"",""],"M-ZT-824":[336204.0,"",""],"M-ZT-822":[282726.0,"",""],"M-ZT-421":[277500.0,"",""],"M-ZT-820":[285438.0,"",""],"M-ZT-817":[261632.0,"",""],"M-ZT-816":[444000.0,"",""],"M-ZT-725":[302489.0,"",""],"M-ZT-723":[354384.0,"",""],"M-ZT-722":[281475.0,"",""],"M-ZT-718":[333519.0,"",""],"M-ZT-717":[259296.0,"",""],"M-ZT-716":[440000.0,"",""],"M-ZT-625":[299662.0,"",""],"M-ZT-624":[329978.0,"",""],"M-ZT-623":[351072.0,"",""],"M-ZT-622":[280224.0,"",""],"M-ZT-620":[282912.0,"",""],"M-ZT-618":[330402.0,"",""],"M-ZT-617":[256960.0,"",""],"M-ZT-616":[436000.0,"",""],"M-ZT-525":[296835.0,"",""],"M-ZT-524":[326865.0,"",""],"M-ZT-522":[278973.0,"",""],"M-ZT-520":[281649.0,"",""],"M-ZT-518":[327285.0,"",""],"M-ZT-517":[254624.0,"",""],"M-ZT-516":[432000.0,"",""],"M-ZT-424":[323752.0,"",""],"M-ZT-422":[277722.0,"",""],"M-ZT-420":[280386.0,"",""],"M-ZT-417":[252288.0,"",""],"M-ZT-416":[428000.0,"",""],"M-ZM-401":[2125900.0,2125900.0,"2026-12"],"M-ZM-501":[2146250.0,2146250.0,"2026-12"],"M-ZM-601":[2166600.0,2166600.0,"2026-12"],"M-ZM-701":[2186950.0,2186950.0,"2026-12"],"M-ZM-801":[2207300.0,2207300.0,"2026-12"],"M-ZM-901":[2227650.0,2227650.0,"2026-12"],"M-ZM-1001":[2248000.0,2248000.0,"2026-12"],"M-ZM-1101":[2268350.0,2268350.0,"2026-12"],"M-ZM-1201":[2278700.0,2278700.0,"2026-12"],"M-ZM-1301":[2289050.0,2289050.0,"2026-12"],"M-ZM-1401":[2299400.0,2299400.0,"2026-12"],"M-ZM-1501":[4000000.0,4000000.0,"2026-12"],"M-ZM-402":[2325900.0,2325900.0,"2026-12"],"M-ZM-502":[2336250.0,2336250.0,"2026-12"],"M-ZM-602":[2346600.0,2346600.0,"2026-12"],"M-ZM-702":[2356950.0,2356950.0,"2026-12"],"M-ZM-802":[2362300.0,2362300.0,"2026-12"],"M-ZM-902":[2367650.0,2367650.0,"2026-12"],"M-ZM-1002":[2373000.0,2373000.0,"2026-12"],"M-ZM-1102":[2378350.0,2378350.0,"2026-12"],"M-ZM-1202":[2383700.0,2383700.0,"2026-12"],"M-ZM-1302":[2389050.0,2389050.0,"2026-12"],"M-ZM-1402":[2394400.0,2394400.0,"2026-12"],"M-ZM-1502":[2400000.0,2400000.0,"2026-12"],"M-ZM-1602":[3300000.0,3300000.0,"2026-12"],"M-ZM-403":[1685900.0,1685900.0,"2026-12"],"M-ZM-503":[1686250.0,1686250.0,"2026-12"],"M-ZM-603":[1706600.0,1706600.0,"2026-12"],"M-ZM-703":[1726950.0,1726950.0,"2026-12"],"M-ZM-803":[1747300.0,1747300.0,"2026-12"],"M-ZM-903":[1767650.0,1767650.0,"2026-12"],"M-ZM-1003":[1788000.0,1788000.0,"2026-12"],"M-ZM-1103":[1808350.0,1808350.0,"2026-12"],"M-ZM-1203":[1818700.0,1818700.0,"2026-12"],"M-ZM-1303":[1829050.0,1829050.0,"2026-12"],"M-ZM-1403":[1839400.0,1839400.0,"2026-12"],"M-ZM-1503":[1849750.0,1849750.0,"2026-12"],"M-ZM-404":[1950000.0,1950000.0,"2026-12"],"M-ZM-504":[1626250.0,1626250.0,"2026-12"],"M-ZM-604":[1646600.0,1646600.0,"2026-12"],"M-ZM-704":[1666950.0,1666950.0,"2026-12"],"M-ZM-804":[1687300.0,1687300.0,"2026-12"],"M-ZM-904":[1697650.0,1697650.0,"2026-12"],"M-ZM-1004":[1708000.0,1708000.0,"2026-12"],"M-ZM-1104":[1718350.0,1718350.0,"2026-12"],"M-ZM-1204":[1728700.0,1728700.0,"2026-12"],"M-ZM-1304":[1739050.0,1739050.0,"2026-12"],"M-ZM-1404":[1749400.0,1749400.0,"2026-12"],"M-ZM-405":[1645900.0,1645900.0,"2026-12"],"M-ZM-505":[1665250.0,1665250.0,"2026-12"],"M-ZM-605":[1686600.0,1686600.0,"2026-12"],"M-ZM-705":[1706950.0,1706950.0,"2026-12"],"M-ZM-805":[1727300.0,1727300.0,"2026-12"],"M-ZM-905":[1747650.0,1747650.0,"2026-12"],"M-ZM-1005":[1768000.0,1768000.0,"2026-12"],"M-ZM-1105":[1778350.0,1778350.0,"2026-12"],"M-ZM-1205":[1788700.0,1788700.0,"2026-12"],"M-ZM-1305":[1799050.0,1799050.0,"2026-12"],"M-ZM-1405":[1809400.0,1809400.0,"2026-12"],"M-ZM-1505":[1819750.0,1819750.0,"2026-12"],"M-ZM-406":[1295900.0,1295900.0,"2026-12"],"M-ZM-506":[1326250.0,1326250.0,"2026-12"],"M-ZM-606":[1356600.0,1356600.0,"2026-12"],"M-ZM-706":[1376950.0,1376950.0,"2026-12"],"M-ZM-806":[1397300.0,1397300.0,"2026-12"],"M-ZM-906":[1417650.0,1417650.0,"2026-12"],"M-ZM-1006":[1438000.0,1438000.0,"2026-12"],"M-ZM-1106":[1448350.0,1448350.0,"2026-12"],"M-ZM-1206":[1458700.0,1458700.0,"2026-12"],"M-ZM-1306":[1469050.0,1469050.0,"2026-12"],"M-ZM-1406":[1479400.0,1479400.0,"2026-12"],"M-ZM-1506":[1489750.0,1489750.0,"2026-12"]};

/** Royal Park (RP): 90 unidades do Quadro II da NBR 12721 (01/12/2017): 32 aptos (301–304 e finais 01–04 do 4º ao 10º), 57 boxes/garagens e 1 depósito.
 *  Todas vendidas e quitadas, sem transferência (escritura "não"). Pode rodar de novo sem duplicar. */
function cadastrarRoyalPark() {
  const emp = 'Royal Park', quem = 'cadastro (NBR 12721)';
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const existe = new Set(t.dados.map(r => String(r[t.ix.uid])));
  const itens = PILOTO_RP.filter(p => !existe.has(p[0])).map(([uid, un, tipo, andar, ap, apc, at, fr]) => ({
    uid, novo: true, campos: Object.assign({ empreendimento: emp, unidade: un, tipo, andar, area_privativa: ap, area_privativa_coberta: apc, area_total: at, fracao_ideal: fr,
      situacao: 'vendida', financeiro_manual: 'quitada', escritura: 'não' }, uid === 'M-RP-DEP-BOX20' ? { vinculada_a: 'M-RP-BOX-20' } : {}),
  }));
  if (itens.length) editarUnidades_(itens, quem);
  editarEmpreendimento_(emp, { sigla: 'RP', observacoes: 'Av. Juscelino K. de Oliveira, 4420 · Pelotas/RS · 32 apartamentos, 57 boxes/garagens e 1 depósito' }, quem);
  const msg = `Royal Park: ${itens.length} unidade(s) incluída(s).`;
  Logger.log(msg); log_(msg); return msg;
}
const PILOTO_RP = [["M-RP-301","301","Apartamento",3,203.1,88.29,256.78,0.03265],["M-RP-302","302","Apartamento",3,157.12,113.82,207.02,0.03035],["M-RP-303","303","Apartamento",3,141.44,113.61,188.41,0.02857],["M-RP-304","304","Apartamento",3,173.87,91.45,222.74,0.02972],["M-RP-401","401","Apartamento",4,109.71,88.3,146.18,0.02218],["M-RP-501","501","Apartamento",5,109.71,88.3,146.18,0.02218],["M-RP-601","601","Apartamento",6,109.71,88.3,146.18,0.02218],["M-RP-701","701","Apartamento",7,109.71,88.3,146.18,0.02218],["M-RP-801","801","Apartamento",8,109.71,88.3,146.18,0.02218],["M-RP-901","901","Apartamento",9,109.71,88.3,146.18,0.02218],["M-RP-1001","1001","Apartamento",10,109.71,88.3,146.18,0.02218],["M-RP-402","402","Apartamento",4,134.61,113.87,180.38,0.02784],["M-RP-502","502","Apartamento",5,134.61,113.87,180.38,0.02784],["M-RP-602","602","Apartamento",6,134.61,113.87,180.38,0.02784],["M-RP-702","702","Apartamento",7,134.61,113.87,180.38,0.02784],["M-RP-802","802","Apartamento",8,134.61,113.87,180.38,0.02784],["M-RP-902","902","Apartamento",9,134.61,113.87,180.38,0.02784],["M-RP-1002","1002","Apartamento",10,134.61,113.87,180.38,0.02784],["M-RP-403","403","Apartamento",4,132.68,113.51,178.02,0.02758],["M-RP-503","503","Apartamento",5,132.68,113.51,178.02,0.02758],["M-RP-603","603","Apartamento",6,132.68,113.51,178.02,0.02758],["M-RP-703","703","Apartamento",7,132.68,113.51,178.02,0.02758],["M-RP-803","803","Apartamento",8,132.68,113.51,178.02,0.02758],["M-RP-903","903","Apartamento",9,132.68,113.51,178.02,0.02758],["M-RP-1003","1003","Apartamento",10,132.68,113.51,178.02,0.02758],["M-RP-404","404","Apartamento",4,107.54,86.97,143.37,0.02179],["M-RP-504","504","Apartamento",5,107.54,86.97,143.37,0.02179],["M-RP-604","604","Apartamento",6,107.54,86.97,143.37,0.02179],["M-RP-704","704","Apartamento",7,107.54,86.97,143.37,0.02179],["M-RP-804","804","Apartamento",8,107.54,86.97,143.37,0.02179],["M-RP-904","904","Apartamento",9,107.54,86.97,143.37,0.02179],["M-RP-1004","1004","Apartamento",10,107.54,86.97,143.37,0.02179],["M-RP-BOX-01","Garagem Americana Box 01 (S)","Garagem americana","",26.64,"",49.13,0.00465],["M-RP-BOX-02","Box 02","Box simples","",15.91,"",29.34,0.00278],["M-RP-BOX-03","Box 03","Box simples","",15.47,"",28.53,0.0027],["M-RP-BOX-04","Box 04","Box simples","",16.23,"",29.93,0.00283],["M-RP-BOX-05","Box 05","Box simples","",13.93,"",25.7,0.00243],["M-RP-BOX-06","Box 06","Box simples","",13.88,"",25.6,0.00242],["M-RP-BOX-07","Box 07","Box simples","",17.23,"",31.79,0.00301],["M-RP-BOX-08","Box 08","Box simples","",18.0,"",33.19,0.00314],["M-RP-BOX-09","Box 09","Box simples","",20.96,"",38.67,0.00366],["M-RP-BOX-10","Box 10","Box simples","",19.75,"",36.43,0.00345],["M-RP-BOX-11","Box 11","Box simples","",20.69,"",38.16,0.00361],["M-RP-BOX-12","Box 12","Box simples","",18.04,"",33.27,0.00315],["M-RP-BOX-13","Box 13 PNE","Box PCD","",19.2,"",35.41,0.00335],["M-RP-BOX-14","Box 14","Box simples","",13.26,"",24.45,0.00231],["M-RP-BOX-15","Box 15","Box simples","",12.94,"",23.87,0.00226],["M-RP-BOX-16","Box 16","Box duplo","",27.49,"",50.7,0.0048],["M-RP-BOX-17","Box 17","Box duplo","",33.07,"",61.0,0.00577],["M-RP-BOX-18","Box 18","Box duplo","",32.22,"",59.42,0.00562],["M-RP-BOX-19","Garagem Americana Box 19 (D)","Garagem americana","",35.49,"",65.14,0.00616],["M-RP-BOX-20","Box 20","Box simples","",13.66,"",25.19,0.00238],["M-RP-BOX-21","Box 21","Box simples","",17.36,"",32.02,0.00303],["M-RP-BOX-22-23","Garagem Americana Box 22 e 23 (S)","Garagem americana","",34.48,"",63.6,0.00602],["M-RP-BOX-24-25","Garagem Americana Box 24 e 25 (S)","Garagem americana","",36.69,"",67.66,0.0064],["M-RP-BOX-26","Box 26","Box simples","",17.09,"",31.52,0.00298],["M-RP-BOX-27","Box 27","Box simples","",14.3,"",26.36,0.00249],["M-RP-BOX-28","Box 28","Box simples","",13.86,"",25.57,0.00242],["M-RP-BOX-29","Box 29","Box simples","",17.97,"",33.16,0.00314],["M-RP-BOX-30","Box 30","Box simples","",16.34,"",30.14,0.00285],["M-RP-BOX-31","Box 31","Box simples","",13.59,"",25.06,0.00237],["M-RP-BOX-32","Box 32","Box simples","",15.33,"",28.29,0.00268],["M-RP-BOX-33","Box 33","Box simples","",13.99,"",25.81,0.00244],["M-RP-BOX-34","Box 34","Box simples","",15.98,"",29.48,0.00279],["M-RP-BOX-35","Box 35","Box simples","",14.14,"",26.08,0.00247],["M-RP-BOX-36","Box 36","Box simples","",13.73,"",25.33,0.0024],["M-RP-BOX-37","Box 37","Box simples","",13.07,"",24.11,0.00228],["M-RP-BOX-38","Box 38","Box simples","",13.73,"",25.32,0.0024],["M-RP-BOX-39","Box 39","Box simples","",13.07,"",24.1,0.00228],["M-RP-BOX-40","Box 40","Box simples","",12.78,"",23.56,0.00223],["M-RP-BOX-41","Box 41","Box simples","",16.69,"",30.77,0.00291],["M-RP-BOX-42","Box 42","Box simples","",15.84,"",29.2,0.00276],["M-RP-BOX-43","Garagem Americana Box 43 (S) PNE","Garagem americana PCD","",19.22,"",35.45,0.00335],["M-RP-BOX-44","Box 44","Box simples","",13.55,"",24.98,0.00236],["M-RP-BOX-45","Box 45","Box simples","",17.19,"",31.71,0.003],["M-RP-BOX-46-47","Garagem Americana Box 46 e 47 (S)","Garagem americana","",33.14,"",61.11,0.00578],["M-RP-BOX-48-49","Garagem Americana Box 48 e 49 (S)","Garagem americana","",36.65,"",67.58,0.00639],["M-RP-BOX-50","Box 50","Box simples","",18.07,"",33.31,0.00315],["M-RP-BOX-51","Box 51","Box simples","",13.44,"",24.78,0.00234],["M-RP-BOX-52","Box 52","Box simples","",13.91,"",25.67,0.00243],["M-RP-BOX-53","Box 53","Box simples","",18.04,"",33.27,0.00315],["M-RP-BOX-54","Box 54","Box simples","",16.67,"",30.74,0.00291],["M-RP-BOX-55","Box 55","Box simples","",13.31,"",24.54,0.00232],["M-RP-BOX-56","Box 56","Box simples","",15.46,"",28.51,0.0027],["M-RP-BOX-57","Box 57","Box simples","",17.16,"",31.65,0.00299],["M-RP-BOX-58","Box 58","Box simples","",13.44,"",24.8,0.00235],["M-RP-BOX-59","Box 59","Box simples","",13.93,"",25.69,0.00243],["M-RP-BOX-60","Box 60","Box simples","",13.52,"",24.93,0.00236],["M-RP-BOX-61","Box 61","Box simples","",13.78,"",25.4,0.0024],["M-RP-DEP-BOX20","Dep. Box 20","Depósito (box)","",4.28,"",7.9,0.00075]];

/** Zabaleta Milano (ZM): 205 unidades do Quadro II da NBR 12721 (13/06/2025): 72 apartamentos, 131 boxes e 2 Garagens Speciale. Pode rodar de novo sem duplicar. */
function cadastrarZabaletaMilano() {
  const emp = 'Zabaleta Milano', quem = 'cadastro (NBR 12721)';
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const existe = new Set(t.dados.map(r => String(r[t.ix.uid])));
  const itens = PILOTO_ZM.filter(p => !existe.has(p[0])).map(([uid, un, tipo, andar, ap, apc, at, fr]) => ({
    uid, novo: true, campos: { empreendimento: emp, unidade: un, tipo, andar, area_privativa: ap, area_privativa_coberta: apc, area_total: at, fracao_ideal: fr, situacao: 'disponível' },
  }));
  if (itens.length) editarUnidades_(itens, quem);
  editarEmpreendimento_(emp, { sigla: 'ZM', observacoes: 'Av. Dom Joaquim, 1399 · Pelotas/RS · 72 apartamentos, 131 boxes e 2 Garagens Speciale · Zabaleta Milano SPE LTDA' }, quem);
  const msg = `Zabaleta Milano: ${itens.length} unidade(s) incluída(s).`;
  Logger.log(msg); log_(msg); return msg;
}
const PILOTO_ZM = [["M-ZM-401","401","Apartamento",4,163.94,148.53,223.04,0.013153],["M-ZM-402","402","Apartamento",4,169.63,156.79,231.37,0.01374],["M-ZM-403","403","Apartamento",4,136.42,118.81,184.7,0.010744],["M-ZM-404","404","Apartamento",4,148.36,102.78,195.86,0.010572],["M-ZM-405","405","Apartamento",4,129.95,117.91,176.83,0.010433],["M-ZM-406","406","Apartamento",4,111.91,104.89,152.92,0.009126],["M-ZM-501","501","Apartamento",5,163.94,148.53,223.04,0.013153],["M-ZM-502","502","Apartamento",5,169.63,156.79,231.37,0.01374],["M-ZM-503","503","Apartamento",5,134.16,123.16,182.83,0.010832],["M-ZM-504","504","Apartamento",5,123.65,103.36,166.59,0.009556],["M-ZM-505","505","Apartamento",5,129.81,117.93,176.67,0.010428],["M-ZM-506","506","Apartamento",5,111.91,104.89,152.92,0.009126],["M-ZM-601","601","Apartamento",6,163.94,148.53,223.04,0.013153],["M-ZM-602","602","Apartamento",6,169.63,156.79,231.37,0.01374],["M-ZM-603","603","Apartamento",6,134.16,123.16,182.83,0.010832],["M-ZM-604","604","Apartamento",6,123.65,103.36,166.59,0.009556],["M-ZM-605","605","Apartamento",6,129.81,117.93,176.67,0.010428],["M-ZM-606","606","Apartamento",6,111.91,104.89,152.92,0.009126],["M-ZM-701","701","Apartamento",7,163.94,148.53,223.04,0.013153],["M-ZM-702","702","Apartamento",7,169.63,156.79,231.37,0.01374],["M-ZM-703","703","Apartamento",7,134.16,123.16,182.83,0.010832],["M-ZM-704","704","Apartamento",7,123.65,103.36,166.59,0.009556],["M-ZM-705","705","Apartamento",7,129.81,117.93,176.67,0.010428],["M-ZM-706","706","Apartamento",7,111.91,104.89,152.92,0.009126],["M-ZM-801","801","Apartamento",8,163.94,148.53,223.04,0.013153],["M-ZM-802","802","Apartamento",8,169.63,156.79,231.37,0.01374],["M-ZM-803","803","Apartamento",8,134.16,123.16,182.83,0.010832],["M-ZM-804","804","Apartamento",8,123.65,103.36,166.59,0.009556],["M-ZM-805","805","Apartamento",8,129.81,117.93,176.67,0.010428],["M-ZM-806","806","Apartamento",8,111.91,104.89,152.92,0.009126],["M-ZM-901","901","Apartamento",9,163.94,148.53,223.04,0.013153],["M-ZM-902","902","Apartamento",9,169.63,156.79,231.37,0.01374],["M-ZM-903","903","Apartamento",9,134.16,123.16,182.83,0.010832],["M-ZM-904","904","Apartamento",9,123.65,103.36,166.59,0.009556],["M-ZM-905","905","Apartamento",9,129.81,117.93,176.67,0.010428],["M-ZM-906","906","Apartamento",9,111.91,104.89,152.92,0.009126],["M-ZM-1001","1001","Apartamento",10,163.94,148.53,223.04,0.013153],["M-ZM-1002","1002","Apartamento",10,169.63,156.79,231.37,0.01374],["M-ZM-1003","1003","Apartamento",10,134.16,123.16,182.83,0.010832],["M-ZM-1004","1004","Apartamento",10,123.65,103.36,166.59,0.009556],["M-ZM-1005","1005","Apartamento",10,129.81,117.93,176.67,0.010428],["M-ZM-1006","1006","Apartamento",10,111.91,104.89,152.92,0.009126],["M-ZM-1101","1101","Apartamento",11,163.94,148.53,223.04,0.013153],["M-ZM-1102","1102","Apartamento",11,169.63,156.79,231.37,0.01374],["M-ZM-1103","1103","Apartamento",11,134.16,123.16,182.83,0.010832],["M-ZM-1104","1104","Apartamento",11,123.65,103.36,166.59,0.009556],["M-ZM-1105","1105","Apartamento",11,129.81,117.93,176.67,0.010428],["M-ZM-1106","1106","Apartamento",11,111.91,104.89,152.92,0.009126],["M-ZM-1201","1201","Apartamento",12,163.94,148.53,223.04,0.013153],["M-ZM-1202","1202","Apartamento",12,169.63,156.79,231.37,0.01374],["M-ZM-1203","1203","Apartamento",12,134.16,123.16,182.83,0.010832],["M-ZM-1204","1204","Apartamento",12,123.65,103.36,166.59,0.009556],["M-ZM-1205","1205","Apartamento",12,129.81,117.93,176.67,0.010428],["M-ZM-1206","1206","Apartamento",12,111.91,104.89,152.92,0.009126],["M-ZM-1301","1301","Apartamento",13,163.94,148.53,223.04,0.013153],["M-ZM-1302","1302","Apartamento",13,169.63,156.79,231.37,0.01374],["M-ZM-1303","1303","Apartamento",13,134.16,123.16,182.83,0.010832],["M-ZM-1304","1304","Apartamento",13,123.65,103.36,166.59,0.009556],["M-ZM-1305","1305","Apartamento",13,129.81,117.93,176.67,0.010428],["M-ZM-1306","1306","Apartamento",13,111.91,104.89,152.92,0.009126],["M-ZM-1401","1401","Apartamento",14,163.94,148.53,223.04,0.013153],["M-ZM-1402","1402","Apartamento",14,169.63,156.79,231.37,0.01374],["M-ZM-1403","1403","Apartamento",14,134.16,123.16,182.83,0.010832],["M-ZM-1404","1404","Apartamento",14,123.65,103.36,166.59,0.009556],["M-ZM-1405","1405","Apartamento",14,129.81,117.93,176.67,0.010428],["M-ZM-1406","1406","Apartamento",14,111.91,104.89,152.92,0.009126],["M-ZM-1501","1501","Apartamento",15,269.54,254.13,368.59,0.022044],["M-ZM-1502","1502","Apartamento",15,169.63,156.79,231.37,0.01374],["M-ZM-1503","1503","Apartamento",15,134.16,123.16,182.83,0.010832],["M-ZM-1505","1505","Apartamento",15,129.58,117.93,176.4,0.010419],["M-ZM-1506","1506","Apartamento",15,111.91,104.89,152.92,0.009126],["M-ZM-1602","1602","Apartamento",16,227.06,200.44,307.92,0.017995],["M-ZM-BOX-D01","Box D01 D","Box duplo","",28.4,"",59.68,0.002113],["M-ZM-BOX-S02","Box S02 ECD","Box simples","",21.63,"",45.45,0.001609],["M-ZM-BOX-S03","Box S03 EC","Box simples","",15.31,"",32.17,0.001139],["M-ZM-BOX-S04","Box S04 EC","Box simples","",14.85,"",31.21,0.001105],["M-ZM-BOX-S05","Box S05 ECD","Box simples","",28.26,"",59.39,0.002102],["M-ZM-BOX-S06","Box S06 PCD","Box PCD","",18.0,"",37.83,0.001339],["M-ZM-BOX-S07","Box S07","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S08","Box S08","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S09","Box S09","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S10","Box S10","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S11","Box S11","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S12","Box S12","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S13","Box S13","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S14","Box S14","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S15","Box S15","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S16","Box S16","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S17","Box S17","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S18","Box S18","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S19","Box S19","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S20","Box S20","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S21","Box S21","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S22","Box S22","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S23","Box S23","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S24","Box S24 C","Box simples","",12.5,"",26.27,0.00093],["M-ZM-BOX-S25","Box S25 C","Box simples","",12.5,"",26.27,0.00093],["M-ZM-BOX-S26","Box S26 C","Box simples","",12.5,"",26.27,0.00093],["M-ZM-BOX-S27","Box S27 C","Box simples","",15.5,"",32.57,0.001153],["M-ZM-BOX-S28","Box S28 C","Box simples","",15.5,"",32.57,0.001153],["M-ZM-BOX-S29","Box S29","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S30","Box S30","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S31","Box S31","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S32","Box S32","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S33","Box S33","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S34","Box S34","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S35","Box S35","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S36","Box S36 D","Box simples","",18.69,"",39.28,0.00139],["M-ZM-BOX-D37","Box D37 CD","Box duplo","",33.17,"",69.7,0.002467],["M-ZM-BOX-D38","Box D38 C","Box duplo","",25.0,"",52.54,0.00186],["M-ZM-BOX-D39","Box D39 C","Box duplo","",25.0,"",52.54,0.00186],["M-ZM-BOX-D40","Box D40 C","Box duplo","",27.0,"",56.74,0.002008],["M-ZM-BOX-D41","Box D41 C","Box duplo","",26.0,"",54.64,0.001934],["M-ZM-BOX-D42","Box D42","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D43","Box D43","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D44","Box D44","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D45","Box D45","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D46","Box D46","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D47","Box D47","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-S48","Box S48 E","Box simples","",13.2,"",27.74,0.000982],["M-ZM-BOX-S49","Box S49 E","Box simples","",15.6,"",32.78,0.00116],["M-ZM-BOX-S50","Box S50","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S51","Box S51 E","Box simples","",15.6,"",32.78,0.00116],["M-ZM-BOX-D52","Box D52","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-S53","Box S53","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S54","Box S54","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S55","Box S55","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S56","Box S56","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S57","Box S57","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S58","Box S58","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S59","Box S59","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S60","Box S60","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S61","Box S61","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S62","Box S62","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S63","Box S63","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S64","Box S64","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S65","Box S65","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S66","Box S66","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S67","Box S67 C","Box simples","",12.5,"",26.27,0.00093],["M-ZM-BOX-S68","Box S68 C","Box simples","",12.5,"",26.27,0.00093],["M-ZM-BOX-S69","Box S69 C","Box simples","",12.5,"",26.27,0.00093],["M-ZM-BOX-S70","Box S70 C","Box simples","",12.5,"",26.27,0.00093],["M-ZM-BOX-S71","Box S71 C","Box simples","",15.5,"",32.57,0.001153],["M-ZM-BOX-S72","Box S72 C","Box simples","",15.5,"",32.57,0.001153],["M-ZM-BOX-S73","Box S73","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S74","Box S74","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S75","Box S75","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S76","Box S76","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S77","Box S77","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S78","Box S78 C","Box simples","",13.99,"",29.4,0.001041],["M-ZM-BOX-S79","Box S79 EC","Box simples","",16.2,"",34.04,0.001205],["M-ZM-BOX-S80","Box S80 EC","Box simples","",15.0,"",31.52,0.001116],["M-ZM-BOX-S81","Box S81 EC","Box simples","",15.0,"",31.52,0.001116],["M-ZM-BOX-D82","Box D82 C","Box duplo","",27.0,"",56.74,0.002008],["M-ZM-BOX-D83","Box D83 C","Box duplo","",26.0,"",54.64,0.001934],["M-ZM-BOX-D84","Box D84","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D85","Box D85","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D86","Box D86","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D87","Box D87","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D88","Box D88","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D89","Box D89","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-S90","Box S90 E","Box simples","",13.2,"",27.74,0.000982],["M-ZM-BOX-S91","Box S91 E","Box simples","",15.6,"",32.78,0.00116],["M-ZM-BOX-S92","Box S92","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S93","Box S93 E","Box simples","",15.6,"",32.78,0.00116],["M-ZM-BOX-D94","Box D94","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-S95","Box S95 EC","Box simples","",14.3,"",30.05,0.001064],["M-ZM-BOX-S96","Box S96 E","Box simples","",14.15,"",29.74,0.001053],["M-ZM-GAR-SPECIALE02","Garagem Speciale 02 (boxes 97, 98 e 99)","Garagem Speciale","",93.5,"",196.48,0.006955],["M-ZM-GAR-SPECIALE01","Garagem Speciale 01 (boxes 100, 101 e 102)","Garagem Speciale","",90.05,"",189.23,0.006699],["M-ZM-BOX-D103","Box D103 A","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D104","Box D104 E","Box duplo","",28.8,"",60.52,0.002142],["M-ZM-BOX-D105","Box D105 E","Box duplo","",28.8,"",60.52,0.002142],["M-ZM-BOX-D106","Box D106 E","Box duplo","",28.8,"",60.52,0.002142],["M-ZM-BOX-D107","Box D107 E","Box duplo","",28.8,"",60.52,0.002142],["M-ZM-BOX-D108","Box D108 E","Box duplo","",28.8,"",60.52,0.002142],["M-ZM-BOX-S109","Box S109 E","Box simples","",16.8,"",35.3,0.00125],["M-ZM-BOX-S110","Box S110","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S111","Box S111","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S112","Box S112","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S113","Box S113","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-D114","Box D114 C","Box duplo","",25.0,"",52.54,0.00186],["M-ZM-BOX-D115","Box D115 C","Box duplo","",25.0,"",52.54,0.00186],["M-ZM-BOX-D116","Box D116 C","Box duplo","",25.0,"",52.54,0.00186],["M-ZM-BOX-D117","Box D117 A","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-S118","Box S118 A","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S119","Box S119 A","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-D120","Box D120 AE","Box duplo","",26.0,"",54.64,0.001934],["M-ZM-BOX-D121","Box D121 AE","Box duplo","",25.0,"",52.54,0.00186],["M-ZM-BOX-S122","Box S122 EC","Box simples","",15.0,"",31.52,0.001116],["M-ZM-BOX-S123","Box S123 PCD","Box PCD","",18.0,"",37.83,0.001339],["M-ZM-BOX-S124","Box S124 E","Box simples","",14.4,"",30.26,0.001071],["M-ZM-BOX-S125","Box S125","Box simples","",12.0,"",25.22,0.000893],["M-ZM-BOX-S126","Box S126 PCD","Box PCD","",18.0,"",37.83,0.001339],["M-ZM-BOX-S127","Box S127 ECD","Box simples","",34.29,"",72.06,0.002551],["M-ZM-BOX-S128","Box S128 E","Box simples","",16.8,"",35.3,0.00125],["M-ZM-BOX-S129","Box S129 E","Box simples","",13.2,"",27.74,0.000982],["M-ZM-BOX-S130","Box S130 PCD","Box PCD","",18.0,"",37.83,0.001331],["M-ZM-BOX-S131","Box S131 EC","Box simples","",13.5,"",28.37,0.001004],["M-ZM-BOX-D132","Box D132","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-D133","Box D133","Box duplo","",24.0,"",50.43,0.001785],["M-ZM-BOX-S134","Box S134 AE","Box simples","",16.8,"",35.3,0.00125],["M-ZM-BOX-S135","Box S135 AE","Box simples","",16.8,"",35.3,0.00125],["M-ZM-BOX-S136","Box S136 AE","Box simples","",16.8,"",35.3,0.00125],["M-ZM-BOX-S137","Box S137 AE","Box simples","",16.8,"",35.3,0.00125]];

/** Zabaleta Tower (ZT): 644 unidades do Quadro IV-B da NBR 12721 (26/05/2025): 367 salas, 2 lojas e 275 boxes. Pode rodar de novo sem duplicar. */
function cadastrarZabaletaTower() {
  const emp = 'Zabaleta Tower', quem = 'cadastro (NBR 12721)';
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const existe = new Set(t.dados.map(r => String(r[t.ix.uid])));
  const itens = PILOTO_ZT.filter(p => !existe.has(p[0])).map(([uid, un, tipo, andar, ap, apc, at, fr]) => ({
    uid, novo: true, campos: { empreendimento: emp, unidade: un, tipo, andar, area_privativa: ap, area_privativa_coberta: apc, area_total: at, fracao_ideal: fr, situacao: 'disponível' },
  }));
  if (itens.length) editarUnidades_(itens, quem);
  editarEmpreendimento_(emp, { sigla: 'ZT', data_lancamento: '2025-06-16', data_entrega: '2028-12-31',
    observacoes: 'Av. Dom Joaquim, 785 · Pelotas/RS · 13 pavimentos · 367 salas, 2 lojas (Lobby Bar e Espaço Telão) e 275 boxes · Zabaleta Tower Dom Joaquim SPE LTDA' }, quem);
  const msg = `Zabaleta Tower: ${itens.length} unidade(s) incluída(s).`;
  Logger.log(msg); log_(msg); return msg;
}
const PILOTO_ZT = [["M-ZT-LOBBYBAR","Lobby Bar","Loja","",72.6,72.6,102.71,0.005219],["M-ZT-ESPACOTELAO","Espaço Telão","Loja","",1.76,1.76,2.49,0.000126],["M-ZT-301","301","Sala",3,31.24,31.24,44.2,0.002246],["M-ZT-302","302","Sala",3,41.03,41.03,58.05,0.002949],["M-ZT-303","303","Sala",3,36.23,36.23,51.26,0.002604],["M-ZT-304","304","Sala",3,36.23,36.23,51.26,0.002604],["M-ZT-305","305","Sala",3,41.03,41.03,58.05,0.002949],["M-ZT-306","306","Sala",3,23.11,23.11,32.7,0.001661],["M-ZT-307","307","Sala",3,29.28,29.28,41.42,0.002105],["M-ZT-308","308","Sala",3,29.82,29.82,42.19,0.002144],["M-ZT-401","401","Sala",4,23.11,23.11,32.7,0.001661],["M-ZT-402","402","Sala",4,41.03,41.03,58.05,0.002949],["M-ZT-403","403","Sala",4,36.23,36.23,51.26,0.002604],["M-ZT-404","404","Sala",4,36.23,36.23,51.26,0.002604],["M-ZT-405","405","Sala",4,41.03,41.03,58.05,0.002949],["M-ZT-406","406","Sala",4,23.11,23.11,32.7,0.001661],["M-ZT-407","407","Sala",4,29.28,29.28,41.42,0.002105],["M-ZT-408","408","Sala",4,25.12,25.12,35.54,0.001806],["M-ZT-409","409","Sala",4,25.12,25.12,35.54,0.001806],["M-ZT-410","410","Sala",4,24.46,24.46,34.61,0.001758],["M-ZT-411","411","Sala",4,24.46,24.46,34.61,0.001758],["M-ZT-412","412","Sala",4,28.05,28.05,39.68,0.002016],["M-ZT-413","413","Sala",4,28.05,28.05,39.68,0.002016],["M-ZT-414","414","Sala",4,28.05,28.05,39.68,0.002016],["M-ZT-415","415","Sala",4,27.06,27.06,38.28,0.001945],["M-ZT-416","416","Sala",4,40.0,40.0,56.59,0.002875],["M-ZT-417","417","Sala",4,23.36,23.36,33.05,0.001679],["M-ZT-418","418","Sala",4,31.17,31.17,44.1,0.002241],["M-ZT-419","419","Sala",4,28.17,28.17,39.85,0.002025],["M-ZT-420","420","Sala",4,25.26,25.26,35.74,0.001816],["M-ZT-421","421","Sala",4,25.0,25.0,35.37,0.001797],["M-ZT-422","422","Sala",4,25.02,25.02,35.4,0.001798],["M-ZT-423","423","Sala",4,33.12,33.12,46.86,0.002381],["M-ZT-424","424","Sala",4,31.13,31.13,44.04,0.002238],["M-ZT-425","425","Sala",4,28.38,28.38,40.15,0.00204],["M-ZT-426","426","Sala",4,27.02,27.02,38.23,0.001942],["M-ZT-427","427","Sala",4,25.02,25.02,35.4,0.001798],["M-ZT-428","428","Sala",4,25.0,25.0,35.37,0.001797],["M-ZT-429","429","Sala",4,25.26,25.26,35.74,0.001816],["M-ZT-430","430","Sala",4,28.17,28.17,39.85,0.002025],["M-ZT-431","431","Sala",4,24.46,24.46,34.61,0.001758],["M-ZT-432","432","Sala",4,24.46,24.46,34.61,0.001758],["M-ZT-433","433","Sala",4,25.12,25.12,35.54,0.001806],["M-ZT-434","434","Sala",4,25.12,25.12,35.54,0.001806],["M-ZT-435","435","Sala",4,29.28,29.28,41.42,0.002105],["M-ZT-501","501","Sala",5,23.11,23.11,32.7,0.001661],["M-ZT-502","502","Sala",5,41.03,41.03,58.05,0.002949],["M-ZT-503","503","Sala",5,36.23,36.23,51.26,0.002604],["M-ZT-504","504","Sala",5,36.23,36.23,51.26,0.002604],["M-ZT-505","505","Sala",5,41.03,41.03,58.05,0.002949],["M-ZT-506","506","Sala",5,23.11,23.11,32.7,0.001661],["M-ZT-507","507","Sala",5,29.28,29.28,41.42,0.002105],["M-ZT-508","508","Sala",5,25.12,25.12,35.54,0.001806],["M-ZT-509","509","Sala",5,25.12,25.12,35.54,0.001806],["M-ZT-510","510","Sala",5,24.46,24.46,34.61,0.001758],["M-ZT-511","511","Sala",5,24.46,24.46,34.61,0.001758],["M-ZT-512","512","Sala",5,28.05,28.05,39.68,0.002016],["M-ZT-513","513","Sala",5,28.05,28.05,39.68,0.002016],["M-ZT-514","514","Sala",5,28.05,28.05,39.68,0.002016],["M-ZT-515","515","Sala",5,27.06,27.06,38.28,0.001945],["M-ZT-516","516","Sala",5,40.0,40.0,56.59,0.002875],["M-ZT-517","517","Sala",5,23.36,23.36,33.05,0.001679],["M-ZT-518","518","Sala",5,31.17,31.17,44.1,0.002241],["M-ZT-519","519","Sala",5,28.17,28.17,39.85,0.002025],["M-ZT-520","520","Sala",5,25.26,25.26,35.74,0.001816],["M-ZT-521","521","Sala",5,25.0,25.0,35.37,0.001797],["M-ZT-522","522","Sala",5,25.02,25.02,35.4,0.001798],["M-ZT-523","523","Sala",5,33.12,33.12,46.86,0.002381],["M-ZT-524","524","Sala",5,31.13,31.13,44.04,0.002238],["M-ZT-525","525","Sala",5,28.27,28.27,40.0,0.002032],["M-ZT-526","526","Sala",5,29.33,29.33,41.5,0.002108],["M-ZT-527","527","Sala",5,22.18,22.18,31.38,0.001594],["M-ZT-528","528","Sala",5,22.18,22.18,31.38,0.001594],["M-ZT-529","529","Sala",5,29.33,29.33,41.5,0.002108],["M-ZT-530","530","Sala",5,27.51,27.51,38.92,0.001977],["M-ZT-531","531","Sala",5,28.38,28.38,40.15,0.00204],["M-ZT-532","532","Sala",5,27.02,27.02,38.23,0.001942],["M-ZT-533","533","Sala",5,25.02,25.02,35.4,0.001798],["M-ZT-534","534","Sala",5,25.0,25.0,35.37,0.001797],["M-ZT-535","535","Sala",5,25.26,25.26,35.74,0.001816],["M-ZT-536","536","Sala",5,28.17,28.17,39.85,0.002025],["M-ZT-537","537","Sala",5,24.46,24.46,34.61,0.001758],["M-ZT-538","538","Sala",5,24.46,24.46,34.61,0.001758],["M-ZT-539","539","Sala",5,25.12,25.12,35.54,0.001806],["M-ZT-540","540","Sala",5,25.12,25.12,35.54,0.001806],["M-ZT-541","541","Sala",5,29.28,29.28,41.42,0.002105],["M-ZT-601","601","Sala",6,23.11,23.11,32.7,0.001661],["M-ZT-602","602","Sala",6,41.03,41.03,58.05,0.002949],["M-ZT-603","603","Sala",6,36.23,36.23,51.26,0.002604],["M-ZT-604","604","Sala",6,36.23,36.23,51.26,0.002604],["M-ZT-605","605","Sala",6,41.03,41.03,58.05,0.002949],["M-ZT-606","606","Sala",6,23.11,23.11,32.7,0.001661],["M-ZT-607","607","Sala",6,29.28,29.28,41.42,0.002105],["M-ZT-608","608","Sala",6,25.12,25.12,35.54,0.001806],["M-ZT-609","609","Sala",6,25.12,25.12,35.54,0.001806],["M-ZT-610","610","Sala",6,24.46,24.46,34.61,0.001758],["M-ZT-611","611","Sala",6,24.46,24.46,34.61,0.001758],["M-ZT-612","612","Sala",6,28.05,28.05,39.68,0.002016],["M-ZT-613","613","Sala",6,28.05,28.05,39.68,0.002016],["M-ZT-614","614","Sala",6,28.05,28.05,39.68,0.002016],["M-ZT-615","615","Sala",6,27.06,27.06,38.28,0.001945],["M-ZT-616","616","Sala",6,40.0,40.0,56.59,0.002875],["M-ZT-617","617","Sala",6,23.36,23.36,33.05,0.001679],["M-ZT-618","618","Sala",6,31.17,31.17,44.1,0.002241],["M-ZT-619","619","Sala",6,28.17,28.17,39.85,0.002025],["M-ZT-620","620","Sala",6,25.26,25.26,35.74,0.001816],["M-ZT-621","621","Sala",6,25.0,25.0,35.37,0.001797],["M-ZT-622","622","Sala",6,25.02,25.02,35.4,0.001798],["M-ZT-623","623","Sala",6,33.12,33.12,46.86,0.002381],["M-ZT-624","624","Sala",6,31.13,31.13,44.04,0.002238],["M-ZT-625","625","Sala",6,28.27,28.27,40.0,0.002032],["M-ZT-626","626","Sala",6,29.33,29.33,41.5,0.002108],["M-ZT-627","627","Sala",6,22.18,22.18,31.38,0.001594],["M-ZT-628","628","Sala",6,22.18,22.18,31.38,0.001594],["M-ZT-629","629","Sala",6,29.33,29.33,41.5,0.002108],["M-ZT-630","630","Sala",6,27.51,27.51,38.92,0.001977],["M-ZT-631","631","Sala",6,28.38,28.38,40.15,0.00204],["M-ZT-632","632","Sala",6,27.02,27.02,38.23,0.001942],["M-ZT-633","633","Sala",6,25.02,25.02,35.4,0.001798],["M-ZT-634","634","Sala",6,25.0,25.0,35.37,0.001797],["M-ZT-635","635","Sala",6,25.26,25.26,35.74,0.001816],["M-ZT-636","636","Sala",6,28.17,28.17,39.85,0.002025],["M-ZT-637","637","Sala",6,24.46,24.46,34.61,0.001758],["M-ZT-638","638","Sala",6,24.46,24.46,34.61,0.001758],["M-ZT-639","639","Sala",6,25.12,25.12,35.54,0.001806],["M-ZT-640","640","Sala",6,25.12,25.12,35.54,0.001806],["M-ZT-641","641","Sala",6,29.28,29.28,41.42,0.002105],["M-ZT-701","701","Sala",7,23.11,23.11,32.7,0.001661],["M-ZT-702","702","Sala",7,41.03,41.03,58.05,0.002949],["M-ZT-703","703","Sala",7,36.23,36.23,51.26,0.002604],["M-ZT-704","704","Sala",7,36.23,36.23,51.26,0.002604],["M-ZT-705","705","Sala",7,41.03,41.03,58.05,0.002949],["M-ZT-706","706","Sala",7,23.11,23.11,32.7,0.001661],["M-ZT-707","707","Sala",7,29.28,29.28,41.42,0.002105],["M-ZT-708","708","Sala",7,25.12,25.12,35.54,0.001806],["M-ZT-709","709","Sala",7,25.12,25.12,35.54,0.001806],["M-ZT-710","710","Sala",7,24.46,24.46,34.61,0.001758],["M-ZT-711","711","Sala",7,24.46,24.46,34.61,0.001758],["M-ZT-712","712","Sala",7,28.05,28.05,39.68,0.002016],["M-ZT-713","713","Sala",7,28.05,28.05,39.68,0.002016],["M-ZT-714","714","Sala",7,28.05,28.05,39.68,0.002016],["M-ZT-715","715","Sala",7,27.06,27.06,38.28,0.001945],["M-ZT-716","716","Sala",7,40.0,40.0,56.59,0.002875],["M-ZT-717","717","Sala",7,23.36,23.36,33.05,0.001679],["M-ZT-718","718","Sala",7,31.17,31.17,44.1,0.002241],["M-ZT-719","719","Sala",7,28.17,28.17,39.85,0.002025],["M-ZT-720","720","Sala",7,25.26,25.26,35.74,0.001816],["M-ZT-721","721","Sala",7,25.0,25.0,35.37,0.001797],["M-ZT-722","722","Sala",7,25.02,25.02,35.4,0.001798],["M-ZT-723","723","Sala",7,33.12,33.12,46.86,0.002381],["M-ZT-724","724","Sala",7,31.13,31.13,44.04,0.002238],["M-ZT-725","725","Sala",7,28.27,28.27,40.0,0.002032],["M-ZT-726","726","Sala",7,29.33,29.33,41.5,0.002108],["M-ZT-727","727","Sala",7,22.18,22.18,31.38,0.001594],["M-ZT-728","728","Sala",7,22.18,22.18,31.38,0.001594],["M-ZT-729","729","Sala",7,29.33,29.33,41.5,0.002108],["M-ZT-730","730","Sala",7,27.51,27.51,38.92,0.001977],["M-ZT-731","731","Sala",7,28.38,28.38,40.15,0.00204],["M-ZT-732","732","Sala",7,27.02,27.02,38.23,0.001942],["M-ZT-733","733","Sala",7,25.02,25.02,35.4,0.001798],["M-ZT-734","734","Sala",7,25.0,25.0,35.37,0.001797],["M-ZT-735","735","Sala",7,25.26,25.26,35.74,0.001816],["M-ZT-736","736","Sala",7,28.17,28.17,39.85,0.002025],["M-ZT-737","737","Sala",7,24.46,24.46,34.61,0.001758],["M-ZT-738","738","Sala",7,24.46,24.46,34.61,0.001758],["M-ZT-739","739","Sala",7,25.12,25.12,35.54,0.001806],["M-ZT-740","740","Sala",7,25.12,25.12,35.54,0.001806],["M-ZT-741","741","Sala",7,29.28,29.28,41.42,0.002105],["M-ZT-801","801","Sala",8,23.11,23.11,32.7,0.001661],["M-ZT-802","802","Sala",8,41.03,41.03,58.05,0.002949],["M-ZT-803","803","Sala",8,36.23,36.23,51.26,0.002604],["M-ZT-804","804","Sala",8,36.23,36.23,51.26,0.002604],["M-ZT-805","805","Sala",8,41.03,41.03,58.05,0.002949],["M-ZT-806","806","Sala",8,23.11,23.11,32.7,0.001661],["M-ZT-807","807","Sala",8,29.28,29.28,41.42,0.002105],["M-ZT-808","808","Sala",8,25.12,25.12,35.54,0.001806],["M-ZT-809","809","Sala",8,25.12,25.12,35.54,0.001806],["M-ZT-810","810","Sala",8,24.46,24.46,34.61,0.001758],["M-ZT-811","811","Sala",8,24.46,24.46,34.61,0.001758],["M-ZT-812","812","Sala",8,28.05,28.05,39.68,0.002016],["M-ZT-813","813","Sala",8,28.05,28.05,39.68,0.002016],["M-ZT-814","814","Sala",8,28.05,28.05,39.68,0.002016],["M-ZT-815","815","Sala",8,27.06,27.06,38.28,0.001945],["M-ZT-816","816","Sala",8,40.0,40.0,56.59,0.002875],["M-ZT-817","817","Sala",8,23.36,23.36,33.05,0.001679],["M-ZT-818","818","Sala",8,31.17,31.17,44.1,0.002241],["M-ZT-819","819","Sala",8,28.17,28.17,39.85,0.002025],["M-ZT-820","820","Sala",8,25.26,25.26,35.74,0.001816],["M-ZT-821","821","Sala",8,25.0,25.0,35.37,0.001797],["M-ZT-822","822","Sala",8,25.02,25.02,35.4,0.001798],["M-ZT-823","823","Sala",8,33.12,33.12,46.86,0.002381],["M-ZT-824","824","Sala",8,31.13,31.13,44.04,0.002238],["M-ZT-825","825","Sala",8,28.27,28.27,40.0,0.002032],["M-ZT-826","826","Sala",8,29.33,29.33,41.5,0.002108],["M-ZT-827","827","Sala",8,22.18,22.18,31.38,0.001594],["M-ZT-828","828","Sala",8,22.18,22.18,31.38,0.001594],["M-ZT-829","829","Sala",8,29.33,29.33,41.5,0.002108],["M-ZT-830","830","Sala",8,27.51,27.51,38.92,0.001977],["M-ZT-831","831","Sala",8,28.38,28.38,40.15,0.00204],["M-ZT-832","832","Sala",8,27.02,27.02,38.23,0.001942],["M-ZT-833","833","Sala",8,25.02,25.02,35.4,0.001798],["M-ZT-834","834","Sala",8,25.0,25.0,35.37,0.001797],["M-ZT-835","835","Sala",8,25.26,25.26,35.74,0.001816],["M-ZT-836","836","Sala",8,28.17,28.17,39.85,0.002025],["M-ZT-837","837","Sala",8,24.46,24.46,34.61,0.001758],["M-ZT-838","838","Sala",8,24.46,24.46,34.61,0.001758],["M-ZT-839","839","Sala",8,25.12,25.12,35.54,0.001806],["M-ZT-840","840","Sala",8,25.12,25.12,35.54,0.001806],["M-ZT-841","841","Sala",8,29.28,29.28,41.42,0.002105],["M-ZT-901","901","Sala",9,23.11,23.11,32.7,0.001661],["M-ZT-902","902","Sala",9,41.03,41.03,58.05,0.002949],["M-ZT-903","903","Sala",9,36.23,36.23,51.26,0.002604],["M-ZT-904","904","Sala",9,36.23,36.23,51.26,0.002604],["M-ZT-905","905","Sala",9,41.03,41.03,58.05,0.002949],["M-ZT-906","906","Sala",9,23.11,23.11,32.7,0.001661],["M-ZT-907","907","Sala",9,29.28,29.28,41.42,0.002105],["M-ZT-908","908","Sala",9,25.12,25.12,35.54,0.001806],["M-ZT-909","909","Sala",9,25.12,25.12,35.54,0.001806],["M-ZT-910","910","Sala",9,24.46,24.46,34.61,0.001758],["M-ZT-911","911","Sala",9,24.46,24.46,34.61,0.001758],["M-ZT-912","912","Sala",9,28.05,28.05,39.68,0.002016],["M-ZT-913","913","Sala",9,28.05,28.05,39.68,0.002016],["M-ZT-914","914","Sala",9,28.05,28.05,39.68,0.002016],["M-ZT-915","915","Sala",9,27.06,27.06,38.28,0.001945],["M-ZT-916","916","Sala",9,40.0,40.0,56.59,0.002875],["M-ZT-917","917","Sala",9,23.36,23.36,33.05,0.001679],["M-ZT-918","918","Sala",9,31.17,31.17,44.1,0.002241],["M-ZT-919","919","Sala",9,28.17,28.17,39.85,0.002025],["M-ZT-920","920","Sala",9,25.26,25.26,35.74,0.001816],["M-ZT-921","921","Sala",9,25.0,25.0,35.37,0.001797],["M-ZT-922","922","Sala",9,25.02,25.02,35.4,0.001798],["M-ZT-923","923","Sala",9,33.12,33.12,46.86,0.002381],["M-ZT-924","924","Sala",9,31.13,31.13,44.04,0.002238],["M-ZT-925","925","Sala",9,28.27,28.27,40.0,0.002032],["M-ZT-926","926","Sala",9,29.33,29.33,41.5,0.002108],["M-ZT-927","927","Sala",9,22.18,22.18,31.38,0.001594],["M-ZT-928","928","Sala",9,22.18,22.18,31.38,0.001594],["M-ZT-929","929","Sala",9,29.33,29.33,41.5,0.002108],["M-ZT-930","930","Sala",9,27.51,27.51,38.92,0.001977],["M-ZT-931","931","Sala",9,28.38,28.38,40.15,0.00204],["M-ZT-932","932","Sala",9,27.02,27.02,38.23,0.001942],["M-ZT-933","933","Sala",9,25.02,25.02,35.4,0.001798],["M-ZT-934","934","Sala",9,25.0,25.0,35.37,0.001797],["M-ZT-935","935","Sala",9,25.26,25.26,35.74,0.001816],["M-ZT-936","936","Sala",9,28.17,28.17,39.85,0.002025],["M-ZT-937","937","Sala",9,24.46,24.46,34.61,0.001758],["M-ZT-938","938","Sala",9,24.46,24.46,34.61,0.001758],["M-ZT-939","939","Sala",9,25.12,25.12,35.54,0.001806],["M-ZT-940","940","Sala",9,25.12,25.12,35.54,0.001806],["M-ZT-941","941","Sala",9,29.28,29.28,41.42,0.002105],["M-ZT-1001","1001","Sala",10,23.11,23.11,32.7,0.001661],["M-ZT-1002","1002","Sala",10,41.03,41.03,58.05,0.002949],["M-ZT-1003","1003","Sala",10,36.23,36.23,51.26,0.002604],["M-ZT-1004","1004","Sala",10,36.23,36.23,51.26,0.002604],["M-ZT-1005","1005","Sala",10,41.03,41.03,58.05,0.002949],["M-ZT-1006","1006","Sala",10,23.11,23.11,32.7,0.001661],["M-ZT-1007","1007","Sala",10,29.28,29.28,41.42,0.002105],["M-ZT-1008","1008","Sala",10,25.12,25.12,35.54,0.001806],["M-ZT-1009","1009","Sala",10,25.12,25.12,35.54,0.001806],["M-ZT-1010","1010","Sala",10,24.46,24.46,34.61,0.001758],["M-ZT-1011","1011","Sala",10,24.46,24.46,34.61,0.001758],["M-ZT-1012","1012","Sala",10,28.05,28.05,39.68,0.002016],["M-ZT-1013","1013","Sala",10,28.05,28.05,39.68,0.002016],["M-ZT-1014","1014","Sala",10,28.05,28.05,39.68,0.002016],["M-ZT-1015","1015","Sala",10,27.06,27.06,38.28,0.001945],["M-ZT-1016","1016","Sala",10,40.0,40.0,56.59,0.002875],["M-ZT-1017","1017","Sala",10,23.36,23.36,33.05,0.001679],["M-ZT-1018","1018","Sala",10,31.17,31.17,44.1,0.002241],["M-ZT-1019","1019","Sala",10,28.17,28.17,39.85,0.002025],["M-ZT-1020","1020","Sala",10,25.26,25.26,35.74,0.001816],["M-ZT-1021","1021","Sala",10,25.0,25.0,35.37,0.001797],["M-ZT-1022","1022","Sala",10,25.02,25.02,35.4,0.001798],["M-ZT-1023","1023","Sala",10,33.12,33.12,46.86,0.002381],["M-ZT-1024","1024","Sala",10,31.13,31.13,44.04,0.002238],["M-ZT-1025","1025","Sala",10,28.27,28.27,40.0,0.002032],["M-ZT-1026","1026","Sala",10,29.33,29.33,41.5,0.002108],["M-ZT-1027","1027","Sala",10,22.18,22.18,31.38,0.001594],["M-ZT-1028","1028","Sala",10,22.18,22.18,31.38,0.001594],["M-ZT-1029","1029","Sala",10,29.33,29.33,41.5,0.002108],["M-ZT-1030","1030","Sala",10,27.51,27.51,38.92,0.001977],["M-ZT-1031","1031","Sala",10,28.38,28.38,40.15,0.00204],["M-ZT-1032","1032","Sala",10,27.02,27.02,38.23,0.001942],["M-ZT-1033","1033","Sala",10,25.02,25.02,35.4,0.001798],["M-ZT-1034","1034","Sala",10,25.0,25.0,35.37,0.001797],["M-ZT-1035","1035","Sala",10,25.26,25.26,35.74,0.001816],["M-ZT-1036","1036","Sala",10,28.17,28.17,39.85,0.002025],["M-ZT-1037","1037","Sala",10,24.46,24.46,34.61,0.001758],["M-ZT-1038","1038","Sala",10,24.46,24.46,34.61,0.001758],["M-ZT-1039","1039","Sala",10,25.12,25.12,35.54,0.001806],["M-ZT-1040","1040","Sala",10,25.12,25.12,35.54,0.001806],["M-ZT-1041","1041","Sala",10,29.28,29.28,41.42,0.002105],["M-ZT-1101","1101","Sala",11,23.11,23.11,32.7,0.001661],["M-ZT-1102","1102","Sala",11,41.03,41.03,58.05,0.002949],["M-ZT-1103","1103","Sala",11,36.23,36.23,51.26,0.002604],["M-ZT-1104","1104","Sala",11,36.23,36.23,51.26,0.002604],["M-ZT-1105","1105","Sala",11,41.03,41.03,58.05,0.002949],["M-ZT-1106","1106","Sala",11,23.11,23.11,32.7,0.001661],["M-ZT-1107","1107","Sala",11,29.28,29.28,41.42,0.002105],["M-ZT-1108","1108","Sala",11,25.12,25.12,35.54,0.001806],["M-ZT-1109","1109","Sala",11,25.12,25.12,35.54,0.001806],["M-ZT-1110","1110","Sala",11,24.46,24.46,34.61,0.001758],["M-ZT-1111","1111","Sala",11,24.46,24.46,34.61,0.001758],["M-ZT-1112","1112","Sala",11,28.05,28.05,39.68,0.002016],["M-ZT-1113","1113","Sala",11,28.05,28.05,39.68,0.002016],["M-ZT-1114","1114","Sala",11,28.05,28.05,39.68,0.002016],["M-ZT-1115","1115","Sala",11,27.06,27.06,38.28,0.001945],["M-ZT-1116","1116","Sala",11,40.0,40.0,56.59,0.002875],["M-ZT-1117","1117","Sala",11,23.36,23.36,33.05,0.001679],["M-ZT-1118","1118","Sala",11,31.17,31.17,44.1,0.002241],["M-ZT-1119","1119","Sala",11,28.17,28.17,39.85,0.002025],["M-ZT-1120","1120","Sala",11,25.26,25.26,35.74,0.001816],["M-ZT-1121","1121","Sala",11,25.0,25.0,35.37,0.001797],["M-ZT-1122","1122","Sala",11,25.02,25.02,35.4,0.001798],["M-ZT-1123","1123","Sala",11,33.12,33.12,46.86,0.002381],["M-ZT-1124","1124","Sala",11,31.13,31.13,44.04,0.002238],["M-ZT-1125","1125","Sala",11,28.27,28.27,40.0,0.002032],["M-ZT-1126","1126","Sala",11,29.33,29.33,41.5,0.002108],["M-ZT-1127","1127","Sala",11,22.18,22.18,31.38,0.001594],["M-ZT-1128","1128","Sala",11,22.18,22.18,31.38,0.001594],["M-ZT-1129","1129","Sala",11,29.33,29.33,41.5,0.002108],["M-ZT-1130","1130","Sala",11,27.51,27.51,38.92,0.001977],["M-ZT-1131","1131","Sala",11,28.38,28.38,40.15,0.00204],["M-ZT-1132","1132","Sala",11,27.02,27.02,38.23,0.001942],["M-ZT-1133","1133","Sala",11,25.02,25.02,35.4,0.001798],["M-ZT-1134","1134","Sala",11,25.0,25.0,35.37,0.001797],["M-ZT-1135","1135","Sala",11,25.26,25.26,35.74,0.001816],["M-ZT-1136","1136","Sala",11,28.17,28.17,39.85,0.002025],["M-ZT-1137","1137","Sala",11,24.46,24.46,34.61,0.001758],["M-ZT-1138","1138","Sala",11,24.46,24.46,34.61,0.001758],["M-ZT-1139","1139","Sala",11,25.12,25.12,35.54,0.001806],["M-ZT-1140","1140","Sala",11,25.12,25.12,35.54,0.001806],["M-ZT-1141","1141","Sala",11,29.28,29.28,41.42,0.002105],["M-ZT-1201","1201","Sala",12,109.03,109.03,154.25,0.007837],["M-ZT-1202","1202","Sala",12,109.03,109.03,154.25,0.007837],["M-ZT-1203","1203","Sala",12,29.28,29.28,41.42,0.002105],["M-ZT-1204","1204","Sala",12,25.12,25.12,35.54,0.001806],["M-ZT-1205","1205","Sala",12,25.12,25.12,35.54,0.001806],["M-ZT-1206","1206","Sala",12,24.46,24.46,34.61,0.001758],["M-ZT-1207","1207","Sala",12,24.46,24.46,34.61,0.001758],["M-ZT-1208","1208","Sala",12,28.05,28.05,39.68,0.002016],["M-ZT-1209","1209","Sala",12,28.05,28.05,39.68,0.002016],["M-ZT-1210","1210","Sala",12,28.05,28.05,39.68,0.002016],["M-ZT-1211","1211","Sala",12,27.06,27.06,38.28,0.001945],["M-ZT-1212","1212","Sala",12,40.0,40.0,56.59,0.002875],["M-ZT-1213","1213","Sala",12,23.36,23.36,33.05,0.001679],["M-ZT-1214","1214","Sala",12,31.17,31.17,44.1,0.002241],["M-ZT-1215","1215","Sala",12,28.17,28.17,39.85,0.002025],["M-ZT-1216","1216","Sala",12,25.26,25.26,35.74,0.001816],["M-ZT-1217","1217","Sala",12,25.0,25.0,35.37,0.001797],["M-ZT-1218","1218","Sala",12,25.02,25.02,35.4,0.001798],["M-ZT-1219","1219","Sala",12,33.12,33.12,46.86,0.002381],["M-ZT-1220","1220","Sala",12,31.13,31.13,44.04,0.002238],["M-ZT-1221","1221","Sala",12,28.27,28.27,40.0,0.002032],["M-ZT-1222","1222","Sala",12,29.33,29.33,41.5,0.002108],["M-ZT-1223","1223","Sala",12,22.18,22.18,31.38,0.001594],["M-ZT-1224","1224","Sala",12,22.18,22.18,31.38,0.001594],["M-ZT-1225","1225","Sala",12,29.33,29.33,41.5,0.002108],["M-ZT-1226","1226","Sala",12,27.51,27.51,38.92,0.001977],["M-ZT-1227","1227","Sala",12,28.38,28.38,40.15,0.00204],["M-ZT-1228","1228","Sala",12,27.02,27.02,38.23,0.001942],["M-ZT-1229","1229","Sala",12,25.02,25.02,35.4,0.001798],["M-ZT-1230","1230","Sala",12,25.0,25.0,35.37,0.001797],["M-ZT-1231","1231","Sala",12,25.26,25.26,35.74,0.001816],["M-ZT-1232","1232","Sala",12,28.17,28.17,39.85,0.002025],["M-ZT-1233","1233","Sala",12,24.46,24.46,34.61,0.001758],["M-ZT-1234","1234","Sala",12,24.46,24.46,34.61,0.001758],["M-ZT-1235","1235","Sala",12,25.12,25.12,35.54,0.001806],["M-ZT-1236","1236","Sala",12,25.12,25.12,35.54,0.001806],["M-ZT-1237","1237","Sala",12,29.28,29.28,41.42,0.002105],["M-ZT-BOX-S01","Box S01","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S02","Box S02","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S03","Box S03","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-E04","Box E04","Box E","",17.76,"",41.16,0.001225],["M-ZT-BOX-S05","Box S05","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S06","Box S06","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S07","Box S07","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S08","Box S08","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S09","Box S09","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S10","Box S10","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S11","Box S11","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-PCDS12","Box PCD S12","Box PCD","",12.0,"",27.81,0.000828],["M-ZT-BOX-PCDS13","Box PCD S13","Box PCD","",12.0,"",27.81,0.000828],["M-ZT-BOX-C14","Box C14","Box C","",16.0,"",37.08,0.001104],["M-ZT-BOX-S15","Box S15","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S16","Box S16","Box simples","",17.38,"",40.28,0.001199],["M-ZT-BOX-S17","Box S17","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S18","Box S18","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S19","Box S19","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S20","Box S20","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S21","Box S21","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S22","Box S22","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S23","Box S23","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S24","Box S24","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S25","Box S25","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C26","Box C26","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-S27","Box S27","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C28","Box C28","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-S29","Box S29","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S30","Box S30","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S31","Box S31","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S32","Box S32","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S33","Box S33","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S34","Box S34","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-PCDS35","Box PCD S35","Box PCD","",12.0,"",27.81,0.000828],["M-ZT-BOX-S36","Box S36","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S37","Box S37","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S38","Box S38","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C39","Box C39","Box C","",17.5,"",40.56,0.001207],["M-ZT-BOX-S40","Box S40","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S41","Box S41","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S42","Box S42","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S43","Box S43","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S44","Box S44","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S45","Box S45","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S46","Box S46","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S47","Box S47","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C48","Box C48","Box C","",16.0,"",37.08,0.001104],["M-ZT-BOX-S49","Box S49","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S50","Box S50","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S51","Box S51","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S52","Box S52","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S53","Box S53","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S54","Box S54","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S55","Box S55","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S56","Box S56","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S57","Box S57","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S58","Box S58","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S59","Box S59","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S60","Box S60","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S61","Box S61","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C62","Box C62","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-S63","Box S63","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C64","Box C64","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-S65","Box S65","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S66","Box S66","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S67","Box S67","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S68","Box S68","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S69","Box S69","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-PCDS70","Box PCD S70","Box PCD","",12.0,"",27.81,0.000828],["M-ZT-BOX-S71","Box S71","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S72","Box S72","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S73","Box S73","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S74","Box S74","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-PCDS75","Box PCD S75","Box PCD","",12.0,"",27.81,0.000828],["M-ZT-BOX-S76","Box S76","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S77","Box S77","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S78","Box S78","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S79","Box S79","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S80","Box S80","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S81","Box S81","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S82","Box S82","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S83","Box S83","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C84","Box C84","Box C","",16.0,"",37.08,0.001104],["M-ZT-BOX-S85","Box S85","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S86","Box S86","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S87","Box S87","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S88","Box S88","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S89","Box S89","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S90","Box S90","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S91","Box S91","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S92","Box S92","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S93","Box S93","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S94","Box S94","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S95","Box S95","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S96","Box S96","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S97","Box S97","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-E98","Box E98","Box E","",13.68,"",31.71,0.000944],["M-ZT-BOX-S99","Box S99","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S100","Box S100","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-PCDS101","Box PCD S101","Box PCD","",12.0,"",27.81,0.000828],["M-ZT-BOX-S102","Box S102","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S103","Box S103","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S104","Box S104","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S105","Box S105","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S106","Box S106","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S107","Box S107","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S108","Box S108","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S109","Box S109","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S110","Box S110","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S111","Box S111","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S112","Box S112","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S113","Box S113","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S114","Box S114","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S115","Box S115","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S116","Box S116","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S117","Box S117","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-PCDS118","Box PCD S118","Box PCD","",12.0,"",27.81,0.000828],["M-ZT-BOX-S119","Box S119","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S120","Box S120","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S121","Box S121","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S122","Box S122","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S123","Box S123","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S124","Box S124","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-E125","Box E125","Box E","",14.4,"",33.37,0.000993],["M-ZT-BOX-S126","Box S126","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S127","Box S127","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S128","Box S128","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S129","Box S129","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S130","Box S130","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S131","Box S131","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S132","Box S132","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-E133","Box E133","Box E","",17.76,"",41.16,0.001225],["M-ZT-BOX-C134","Box C134","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-S135","Box S135","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C136","Box C136","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-S137","Box S137","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S138","Box S138","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S139","Box S139","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S140","Box S140","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S141","Box S141","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C142","Box C142","Box C","",17.5,"",40.56,0.001207],["M-ZT-BOX-S143","Box S143","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S144","Box S144","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S145","Box S145","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S146","Box S146","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C147","Box C147","Box C","",17.5,"",40.56,0.001207],["M-ZT-BOX-S148","Box S148","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S149","Box S149","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S150","Box S150","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S151","Box S151","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S152","Box S152","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S153","Box S153","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S154","Box S154","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S155","Box S155","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C156","Box C156","Box C","",16.0,"",37.08,0.001104],["M-ZT-BOX-S157","Box S157","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S158","Box S158","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S159","Box S159","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S160","Box S160","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C161","Box C161","Box C","",16.0,"",37.08,0.001104],["M-ZT-BOX-D162","Box D162","Box duplo","",24.0,"",55.62,0.001656],["M-ZT-BOX-D163","Box D163","Box duplo","",24.0,"",55.62,0.001656],["M-ZT-BOX-S164","Box S164","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S165","Box S165","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C166","Box C166","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-C167","Box C167","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-S168","Box S168","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S169","Box S169","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S170","Box S170","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S171","Box S171","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S172","Box S172","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S173","Box S173","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S174","Box S174","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S175","Box S175","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S176","Box S176","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S177","Box S177","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S178","Box S178","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S179","Box S179","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S180","Box S180","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-E181","Box E181","Box E","",13.68,"",31.71,0.000944],["M-ZT-BOX-S182","Box S182","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S183","Box S183","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C184","Box C184","Box C","",17.5,"",40.56,0.001207],["M-ZT-BOX-S185","Box S185","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S186","Box S186","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S187","Box S187","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S188","Box S188","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S189","Box S189","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S190","Box S190","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S191","Box S191","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S192","Box S192","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S193","Box S193","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S194","Box S194","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S195","Box S195","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S196","Box S196","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S197","Box S197","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C198","Box C198","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-S199","Box S199","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C200","Box C200","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-S201","Box S201","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S202","Box S202","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S203","Box S203","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S204","Box S204","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S205","Box S205","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C206","Box C206","Box C","",17.5,"",40.56,0.001207],["M-ZT-BOX-S207","Box S207","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S208","Box S208","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S209","Box S209","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S210","Box S210","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C211","Box C211","Box C","",17.5,"",40.56,0.001207],["M-ZT-BOX-S212","Box S212","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S213","Box S213","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S214","Box S214","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S215","Box S215","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S216","Box S216","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S217","Box S217","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S218","Box S218","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S219","Box S219","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C220","Box C220","Box C","",16.0,"",37.08,0.001104],["M-ZT-BOX-S221","Box S221","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S222","Box S222","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S223","Box S223","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S224","Box S224","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C225","Box C225","Box C","",16.0,"",37.08,0.001104],["M-ZT-BOX-D226","Box D226","Box duplo","",24.0,"",55.62,0.001656],["M-ZT-BOX-D227","Box D227","Box duplo","",24.0,"",55.62,0.001656],["M-ZT-BOX-S228","Box S228","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S229","Box S229","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C230","Box C230","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-C231","Box C231","Box C","",15.0,"",34.76,0.001035],["M-ZT-BOX-S232","Box S232","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S233","Box S233","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S234","Box S234","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S235","Box S235","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S236","Box S236","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S237","Box S237","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S238","Box S238","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S239","Box S239","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S240","Box S240","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S241","Box S241","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S242","Box S242","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S243","Box S243","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S244","Box S244","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-E245","Box E245","Box E","",13.68,"",31.71,0.000944],["M-ZT-BOX-S246","Box S246","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S247","Box S247","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-C248","Box C248","Box C","",17.5,"",40.56,0.001207],["M-ZT-BOX-S249","Box S249","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S250","Box S250","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S251","Box S251","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S252","Box S252","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S253","Box S253","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S254","Box S254","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S255","Box S255","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S256","Box S256","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S257","Box S257","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S258","Box S258","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S259","Box S259","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S260","Box S260","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S261","Box S261","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-D262","Box D262","Box duplo","",24.0,"",55.63,0.001663],["M-ZT-BOX-D263","Box D263","Box duplo","",24.0,"",55.62,0.001656],["M-ZT-BOX-E264","Box E264","Box E","",13.68,"",31.71,0.000944],["M-ZT-BOX-E265","Box E265","Box E","",13.68,"",31.71,0.000944],["M-ZT-BOX-E266","Box E266","Box E","",13.68,"",31.71,0.000944],["M-ZT-BOX-E267","Box E267","Box E","",13.68,"",31.71,0.000944],["M-ZT-BOX-E268","Box E268","Box E","",14.4,"",33.37,0.000993],["M-ZT-BOX-S269","Box S269","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S270","Box S270","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S271","Box S271","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S272","Box S272","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S273","Box S273","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-S274","Box S274","Box simples","",12.0,"",27.81,0.000828],["M-ZT-BOX-E275","Box E275","Box E","",17.76,"",41.16,0.001225]];

/** Zabaleta Office (ZO): 111 salas + 50 boxes do Quadro IV-B da NBR 12721 (24/03/2023). Pode rodar de novo sem duplicar. */
function cadastrarZabaletaOffice() {
  const emp = 'Zabaleta Office', quem = 'cadastro (NBR 12721)';
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const existe = new Set(t.dados.map(r => String(r[t.ix.uid])));
  const itens = PILOTO_ZO.filter(p => !existe.has(p[0])).map(([uid, un, tipo, andar, ap, apc, at, fr]) => ({
    uid, novo: true, campos: { empreendimento: emp, unidade: un, tipo, andar, area_privativa: ap,
      area_privativa_coberta: apc, area_total: at, fracao_ideal: fr, situacao: 'disponível' },
  }));
  if (itens.length) editarUnidades_(itens, quem);
  const te = tabela_(ABA.emps, EMP_COLS);
  if (!te.dados.some(r => String(r[te.ix.empreendimento]) === emp))
    editarEmpreendimento_(emp, { sigla: 'ZO', data_habite_se: '2026-04-30', observacoes: 'Rua Andrade Neves, 3418 · Pelotas/RS · 10 pavimentos, 111 salas e 50 boxes' }, quem);
  const msg = `Zabaleta Office: ${itens.length} unidade(s) incluída(s).`;
  Logger.log(msg); log_(msg); return msg;
}
const PILOTO_ZO = [["M-ZO-201","201","Sala",2,61.49,61.49,85.11,0.01418],["M-ZO-202","202","Sala",2,80.71,54.15,106.6,0.0154],["M-ZO-203","203","Sala",2,30.92,30.92,42.79,0.00713],["M-ZO-204","204","Sala",2,25.14,25.14,34.79,0.0058],["M-ZO-205","205","Sala",2,24.69,24.69,34.17,0.00569],["M-ZO-206","206","Sala",2,29.48,29.48,40.8,0.0068],["M-ZO-207","207","Sala",2,37.71,37.71,52.19,0.0087],["M-ZO-301","301","Sala",3,61.49,61.49,85.11,0.01418],["M-ZO-302","302","Sala",3,54.15,54.15,74.94,0.01249],["M-ZO-303","303","Sala",3,30.92,30.92,42.79,0.00713],["M-ZO-304","304","Sala",3,25.14,25.14,34.79,0.0058],["M-ZO-305","305","Sala",3,24.69,24.69,34.17,0.00569],["M-ZO-306","306","Sala",3,24.86,24.86,34.4,0.00573],["M-ZO-307","307","Sala",3,26.3,26.3,36.4,0.00606],["M-ZO-308","308","Sala",3,39.21,39.21,54.26,0.00904],["M-ZO-309","309","Sala",3,31.88,31.88,44.12,0.00735],["M-ZO-310","310","Sala",3,23.97,23.97,33.17,0.00553],["M-ZO-311","311","Sala",3,24.46,24.46,33.86,0.00564],["M-ZO-312","312","Sala",3,29.48,29.48,40.79,0.0068],["M-ZO-313","313","Sala",3,37.71,37.71,52.19,0.0087],["M-ZO-401","401","Sala",4,61.49,61.49,85.11,0.01418],["M-ZO-402","402","Sala",4,54.15,54.15,74.94,0.01249],["M-ZO-403","403","Sala",4,30.92,30.92,42.79,0.00713],["M-ZO-404","404","Sala",4,25.14,25.14,34.79,0.0058],["M-ZO-405","405","Sala",4,24.69,24.69,34.17,0.00569],["M-ZO-406","406","Sala",4,24.86,24.86,34.4,0.00573],["M-ZO-407","407","Sala",4,26.3,26.3,36.4,0.00606],["M-ZO-408","408","Sala",4,39.21,39.21,54.26,0.00904],["M-ZO-409","409","Sala",4,31.88,31.88,44.12,0.00735],["M-ZO-410","410","Sala",4,23.97,23.97,33.17,0.00553],["M-ZO-411","411","Sala",4,24.46,24.46,33.86,0.00564],["M-ZO-412","412","Sala",4,29.48,29.48,40.79,0.0068],["M-ZO-413","413","Sala",4,37.71,37.71,52.19,0.0087],["M-ZO-501","501","Sala",5,61.49,61.49,85.11,0.01418],["M-ZO-502","502","Sala",5,54.15,54.15,74.94,0.01249],["M-ZO-503","503","Sala",5,30.92,30.92,42.79,0.00713],["M-ZO-504","504","Sala",5,25.14,25.14,34.79,0.0058],["M-ZO-505","505","Sala",5,24.69,24.69,34.17,0.00569],["M-ZO-506","506","Sala",5,24.86,24.86,34.4,0.00573],["M-ZO-507","507","Sala",5,26.3,26.3,36.4,0.00606],["M-ZO-508","508","Sala",5,39.21,39.21,54.26,0.00904],["M-ZO-509","509","Sala",5,31.88,31.88,44.12,0.00735],["M-ZO-510","510","Sala",5,23.97,23.97,33.17,0.00553],["M-ZO-511","511","Sala",5,24.46,24.46,33.86,0.00564],["M-ZO-512","512","Sala",5,29.48,29.48,40.79,0.0068],["M-ZO-513","513","Sala",5,37.71,37.71,52.19,0.0087],["M-ZO-601","601","Sala",6,61.49,61.49,85.11,0.01418],["M-ZO-602","602","Sala",6,54.15,54.15,74.94,0.01249],["M-ZO-603","603","Sala",6,30.92,30.92,42.79,0.00713],["M-ZO-604","604","Sala",6,25.14,25.14,34.79,0.0058],["M-ZO-605","605","Sala",6,24.69,24.69,34.17,0.00569],["M-ZO-606","606","Sala",6,24.86,24.86,34.4,0.00573],["M-ZO-607","607","Sala",6,26.3,26.3,36.4,0.00606],["M-ZO-608","608","Sala",6,39.21,39.21,54.26,0.00904],["M-ZO-609","609","Sala",6,31.88,31.88,44.12,0.00735],["M-ZO-610","610","Sala",6,23.97,23.97,33.17,0.00553],["M-ZO-611","611","Sala",6,24.46,24.46,33.86,0.00564],["M-ZO-612","612","Sala",6,29.48,29.48,40.79,0.0068],["M-ZO-613","613","Sala",6,37.71,37.71,52.19,0.0087],["M-ZO-701","701","Sala",7,61.49,61.49,85.11,0.01418],["M-ZO-702","702","Sala",7,54.15,54.15,74.94,0.01249],["M-ZO-703","703","Sala",7,30.92,30.92,42.79,0.00713],["M-ZO-704","704","Sala",7,25.14,25.14,34.79,0.0058],["M-ZO-705","705","Sala",7,24.69,24.69,34.17,0.00569],["M-ZO-706","706","Sala",7,24.86,24.86,34.4,0.00573],["M-ZO-707","707","Sala",7,26.3,26.3,36.4,0.00606],["M-ZO-708","708","Sala",7,39.21,39.21,54.26,0.00904],["M-ZO-709","709","Sala",7,31.88,31.88,44.12,0.00735],["M-ZO-710","710","Sala",7,23.97,23.97,33.17,0.00553],["M-ZO-711","711","Sala",7,24.46,24.46,33.86,0.00564],["M-ZO-712","712","Sala",7,29.48,29.48,40.79,0.0068],["M-ZO-713","713","Sala",7,37.71,37.71,52.19,0.0087],["M-ZO-801","801","Sala",8,61.49,61.49,85.11,0.01418],["M-ZO-802","802","Sala",8,54.15,54.15,74.94,0.01249],["M-ZO-803","803","Sala",8,30.92,30.92,42.79,0.00713],["M-ZO-804","804","Sala",8,25.14,25.14,34.79,0.0058],["M-ZO-805","805","Sala",8,24.69,24.69,34.17,0.00569],["M-ZO-806","806","Sala",8,24.86,24.86,34.4,0.00573],["M-ZO-807","807","Sala",8,26.3,26.3,36.4,0.00606],["M-ZO-808","808","Sala",8,39.21,39.21,54.26,0.00904],["M-ZO-809","809","Sala",8,31.88,31.88,44.12,0.00735],["M-ZO-810","810","Sala",8,23.97,23.97,33.17,0.00553],["M-ZO-811","811","Sala",8,24.46,24.46,33.86,0.00564],["M-ZO-812","812","Sala",8,29.48,29.48,40.79,0.0068],["M-ZO-813","813","Sala",8,37.71,37.71,52.19,0.0087],["M-ZO-901","901","Sala",9,61.49,61.49,85.11,0.01418],["M-ZO-902","902","Sala",9,54.15,54.15,74.94,0.01249],["M-ZO-903","903","Sala",9,30.92,30.92,42.79,0.00713],["M-ZO-904","904","Sala",9,25.14,25.14,34.79,0.0058],["M-ZO-905","905","Sala",9,24.69,24.69,34.17,0.00569],["M-ZO-906","906","Sala",9,24.86,24.86,34.4,0.00573],["M-ZO-907","907","Sala",9,26.3,26.3,36.4,0.00606],["M-ZO-908","908","Sala",9,39.21,39.21,54.26,0.00904],["M-ZO-909","909","Sala",9,31.88,31.88,44.12,0.00735],["M-ZO-910","910","Sala",9,23.97,23.97,33.17,0.00553],["M-ZO-911","911","Sala",9,24.46,24.46,33.86,0.00564],["M-ZO-912","912","Sala",9,29.48,29.48,40.79,0.0068],["M-ZO-913","913","Sala",9,37.71,37.71,52.19,0.0087],["M-ZO-1001","1001","Sala",10,61.49,61.49,85.11,0.01418],["M-ZO-1002","1002","Sala",10,54.15,54.15,74.94,0.01249],["M-ZO-1003","1003","Sala",10,30.92,30.92,42.79,0.00713],["M-ZO-1004","1004","Sala",10,25.14,25.14,34.79,0.0058],["M-ZO-1005","1005","Sala",10,24.69,24.69,34.17,0.00569],["M-ZO-1006","1006","Sala",10,24.86,24.86,34.4,0.00573],["M-ZO-1007","1007","Sala",10,26.3,26.3,36.4,0.00606],["M-ZO-1008","1008","Sala",10,39.21,39.21,54.26,0.00904],["M-ZO-1009","1009","Sala",10,31.88,31.88,44.12,0.00735],["M-ZO-1010","1010","Sala",10,23.97,23.97,33.17,0.00553],["M-ZO-1011","1011","Sala",10,24.46,24.46,33.86,0.00564],["M-ZO-1012","1012","Sala",10,29.48,29.48,40.79,0.0068],["M-ZO-1013","1013","Sala",10,37.71,37.71,52.19,0.0087],["M-ZO-BOX-S01","Box S01","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S02","Box S02","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S03","Box S03","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S04","Box S04","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S05","Box S05","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S06","Box S06","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S07","Box S07","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S08","Box S08","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S09","Box S09","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S10","Box S10","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S11","Box S11","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S12","Box S12","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S13","Box S13","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S14","Box S14","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S15","Box S15","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S16","Box S16","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S17","Box S17","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S18","Box S18","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S19","Box S19","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S20","Box S20","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S21","Box S21","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S22","Box S22","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S23","Box S23","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S24","Box S24","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S25","Box S25","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S26","Box S26","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S27","Box S27","Box simples PCD","",28.24,"",59.33,0.00574],["M-ZO-BOX-D28","Box D28","Box duplo","",24.0,"",50.42,0.00488],["M-ZO-BOX-D29","Box D29","Box duplo","",24.0,"",50.42,0.00488],["M-ZO-BOX-S30","Box S30","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S31","Box S31","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S32","Box S32","Box simples PCD","",12.0,"",25.21,0.00244],["M-ZO-BOX-S33","Box S33","Box simples","",18.32,"",38.5,0.00372],["M-ZO-BOX-S34","Box S34","Box simples","",18.32,"",38.5,0.00372],["M-ZO-BOX-S35","Box S35","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S36","Box S36","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S37","Box S37","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S38","Box S38","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S39","Box S39","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S40","Box S40","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S41","Box S41","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S42","Box S42","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S43","Box S43","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S44","Box S44","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S45","Box S45","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-D46","Box D46","Box duplo PCD","",24.0,"",50.42,0.00488],["M-ZO-BOX-S47","Box S47","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S48","Box S48","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S49","Box S49","Box simples","",12.0,"",25.21,0.00244],["M-ZO-BOX-S50","Box S50","Box simples","",12.0,"",25.21,0.00244]];

// ════════════════════════════════════════════════════════════════════════════
// UTILITÁRIOS
// ════════════════════════════════════════════════════════════════════════════
function aba_(nome) {
  const ss = SpreadsheetApp.getActive();
  return ss.getSheetByName(nome) || ss.insertSheet(nome);
}

function setMeta_(k, v) {
  const sh = aba_(ABA.meta);
  const d = sh.getDataRange().getValues();
  for (let i = 0; i < d.length; i++) if (d[i][0] === k) { sh.getRange(i + 1, 2).setValue(v); return; }
  sh.appendRow([k, v]);
}

function getMeta_(k) {
  const sh = SpreadsheetApp.getActive().getSheetByName(ABA.meta);
  if (!sh) return '';
  const d = sh.getDataRange().getValues();
  for (const r of d) if (r[0] === k) return r[1] instanceof Date ? r[1].toISOString() : String(r[1]);
  return '';
}

function log_(msg) {
  console.log(msg);
  const sh = aba_(ABA.log);
  sh.insertRowBefore(1);
  sh.getRange(1, 1, 1, 2).setValues([[new Date(), msg]]);
  if (sh.getLastRow() > 500) sh.deleteRows(501, sh.getLastRow() - 500);
}


// ═══════════════════════ DOCUMENTOS DA UNIDADE (termo de vistoria / termo de entrega) ═══════════════════════
const PASTA_DOCS = 'Raio-X Zabaleta - Documentos das unidades';
const DOC_CAMPOS = { vistoria: 'termo_vistoria', entrega: 'termo_entrega' };
function pasta_(pai, nome) { const it = pai.getFoldersByName(nome); return it.hasNext() ? it.next() : pai.createFolder(nome); }
/** Salva o arquivo no Drive da Zabaleta (pasta por empreendimento/unidade), dá acesso de leitura aos usuários do sistema e grava o link na unidade. */
function enviarDocumento_(req, quem) {
  const campo = DOC_CAMPOS[req.tipo];
  if (!campo) throw new Error('Tipo de documento inválido.');
  const uid = String(req.uid || '');
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const r = t.dados.find(x => String(x[t.ix.uid]) === uid);
  if (!r) throw new Error('Unidade não encontrada: ' + uid);
  const bytes = Utilities.base64Decode(String(req.base64 || ''));
  if (!bytes.length) throw new Error('Arquivo vazio.');
  if (bytes.length > 15 * 1024 * 1024) throw new Error('Arquivo maior que 15 MB.');
  const emp = String(r[t.ix.empreendimento] || 'Sem empreendimento'), un = String(r[t.ix.unidade] || uid);
  const raiz = pasta_(DriveApp.getRootFolder(), PASTA_DOCS);
  const pasta = pasta_(pasta_(raiz, emp), un);
  const nome = (req.tipo === 'vistoria' ? 'Termo de vistoria' : 'Termo de entrega') + ' - ' + emp + ' ' + un + ' - ' + String(req.nome || 'arquivo');
  const arq = pasta.createFile(Utilities.newBlob(bytes, String(req.mime || 'application/octet-stream'), nome));
  const leitores = usuariosAtivos_().filter(e => e && e !== Session.getEffectiveUser().getEmail().toLowerCase());
  leitores.forEach(e => { try { arq.addViewer(e); } catch (err) { /* e-mail sem conta Google */ } });
  const link = arq.getUrl();
  editarUnidades_([{ uid, campos: { [campo]: link } }], quem);
  return { ok: true, link, campo };
}
function usuariosAtivos_() {
  const sh = SpreadsheetApp.getActive().getSheetByName(ABA_USUARIOS);
  if (!sh || sh.getLastRow() < 2) return [];
  const d = sh.getDataRange().getValues(), cab = d[0].map(String);
  const ie = cab.indexOf('email'), ia = cab.indexOf('ativo');
  return d.slice(1).filter(x => ia < 0 || String(x[ia]).toLowerCase() !== 'não').map(x => String(x[ie] || '').trim().toLowerCase()).filter(Boolean);
}

// ═══════════════════════ DISTRATO ═══════════════════════
const DISTRATO_COLS = ['id', 'data', 'uid', 'empreendimento', 'unidade', 'cliente', 'contrato_data', 'contrato_valor', 'meses',
  'motivo', 'descricao', 'valor_devolvido', 'multa_retida', 'valor_tabela_novo', 'criterio_tabela', 'boxes', 'registrado_em', 'quem'];
// dados do comprador que saem da unidade quando ela volta para o estoque
const DISTRATO_LIMPA = ['cliente', 'contrato_valor', 'contrato_data', 'tipo_venda', 'valor_tabela_venda', 'valor_dacao', 'corretor', 'imobiliaria',
  'gerente', 'campanha', 'financeiro_manual', 'escritura', 'data_escritura', 'chaves_data', 'termo_vistoria', 'termo_entrega',
  'rel_nome', 'rel_aniversario', 'rel_trabalho', 'rel_filhos', 'rel_tipo_pessoa', 'rel_obs'];
/**
 * req: { uid, data, motivo, descricao, valor_devolvido, multa_retida, valor_tabela, criterio, boxes: [uid…] }
 * Registra o distrato (aba "distratos"), devolve a unidade (e os boxes escolhidos) ao estoque com o novo valor de tabela,
 * apaga as parcelas manuais ainda não recebidas e deixa tudo no histórico.
 */
function distratar_(req, quem) {
  const uid = String(req.uid || ''), data = String(req.data || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new Error('Informe a data do distrato.');
  if (!String(req.motivo || '').trim()) throw new Error('Informe o motivo do distrato.');
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const linha = id => t.dados.find(x => String(x[t.ix.uid]) === String(id));
  const r = linha(uid);
  if (!r) throw new Error('Unidade não encontrada: ' + uid);
  const v = k => t.ix[k] === undefined ? '' : r[t.ix[k]];
  const cliente = String(v('cliente') || '').trim();
  if (!cliente && !['vendida', 'permuta'].includes(String(v('situacao')).toLowerCase())) throw new Error('A unidade não está vendida.');
  const cData = v('contrato_data') ? iso_(v('contrato_data')) : '';
  let meses = '';
  if (cData) { const a = new Date(cData + 'T12:00:00'), b = new Date(data + 'T12:00:00'); meses = Math.max(0, (b.getFullYear() - a.getFullYear()) * 12 + b.getMonth() - a.getMonth() - (b.getDate() < a.getDate() ? 1 : 0)); }
  const boxes = (req.boxes || []).map(String).filter(b => { const x = linha(b); return x && String(x[t.ix.vinculada_a] || '') === uid; });
  const agora = new Date().toISOString(), id = 'D' + Date.now().toString(36);
  // 1) registro do distrato
  const td = tabela_(ABA.distratos, DISTRATO_COLS);
  const nova = td.cab.map(() => '');
  const set = (k, x) => { nova[td.ix[k]] = x; };
  set('id', id); set('data', data); set('uid', uid); set('empreendimento', v('empreendimento')); set('unidade', v('unidade')); set('cliente', cliente);
  set('contrato_data', cData); set('contrato_valor', num_(v('contrato_valor')) || ''); set('meses', meses);
  set('motivo', String(req.motivo)); set('descricao', String(req.descricao || '')); set('valor_devolvido', req.valor_devolvido === '' || req.valor_devolvido == null ? '' : num_(req.valor_devolvido));
  set('multa_retida', req.multa_retida === '' || req.multa_retida == null ? '' : num_(req.multa_retida));
  set('valor_tabela_novo', req.valor_tabela === '' || req.valor_tabela == null ? '' : num_(req.valor_tabela)); set('criterio_tabela', String(req.criterio || ''));
  set('boxes', boxes.join(', ')); set('registrado_em', agora); set('quem', quem);
  td.dados.push(nova); gravar_(td);
  // 2) unidade (e boxes) de volta ao estoque
  const limpa = {}; DISTRATO_LIMPA.forEach(k => { limpa[k] = ''; });
  const itens = [{ uid, campos: Object.assign({}, limpa, { situacao: 'disponível' }, req.valor_tabela === '' || req.valor_tabela == null ? {} : { valor_tabela: num_(req.valor_tabela) }) }];
  boxes.forEach(b => itens.push({ uid: b, campos: Object.assign({}, limpa, { situacao: 'disponível', vinculada_a: '', valor_vinculo: '' }) }));
  editarUnidades_(itens, quem);
  // 3) parcelas manuais em aberto deixam de existir (as recebidas ficam como histórico)
  const tp = tabela_(ABA.parcM, PARC_COLS);
  const alvo = new Set([uid].concat(boxes));
  const antes = tp.dados.length;
  tp.dados = tp.dados.filter(p => !(alvo.has(String(p[tp.ix.uid])) && !p[tp.ix.recebido_em]));
  const apagadas = antes - tp.dados.length;
  if (apagadas) gravar_(tp);
  // 4) histórico
  const txt = `${cliente || 'cliente'}${meses !== '' ? ' · ' + meses + ' mês(es) de contrato' : ''} · motivo: ${req.motivo}${req.descricao ? ' (' + req.descricao + ')' : ''}`;
  histAppend_([[agora, uid, v('empreendimento'), v('unidade'), 'distrato', cliente, txt, quem]]
    .concat(boxes.map(b => { const x = linha(b); return [agora, b, x[t.ix.empreendimento], x[t.ix.unidade], 'distrato', cliente, 'junto com ' + v('unidade'), quem]; })));
  return { ok: true, id, meses, boxes, parcelasApagadas: apagadas, agora };
}

// ═══════════════════════ ATENDIMENTOS E DEMANDAS (CX) ═══════════════════════
/**
 * Cada linha é um atendimento ao cliente. tipo: registro (só a conversa, fica arquivada) | demanda.
 * Demanda: setor (pos_obra | financeiro | engenharia) e status (recebida → andamento → resolvida → concluida, quando o NPS foi enviado).
 * "log" guarda as mudanças e anotações, uma por linha.
 */
const ATEND_COLS = ['id', 'data', 'uid', 'empreendimento', 'unidade', 'cliente', 'canal', 'resumo', 'tipo', 'setor', 'status',
  'responsavel', 'prazo', 'nps_nota', 'criado_em', 'quem', 'atualizado_em', 'log'];
const ATEND_STATUS = ['registro', 'recebida', 'andamento', 'resolvida', 'concluida'];
const ATEND_EDIT = ['data', 'canal', 'resumo', 'tipo', 'setor', 'status', 'responsavel', 'prazo', 'nps_nota'];

/** ops: [{op:'add', uid, data, canal, resumo, tipo, setor, responsavel, prazo} | {op:'upd', id, campos, nota} | {op:'del', id}] */
function editarAtendimentos_(ops, quem) {
  const t = tabela_(ABA.atend, ATEND_COLS);
  const u = tabela_(ABA.unidades, UNID_COLS);
  const unid = {}; u.dados.forEach(r => { unid[String(r[u.ix.uid])] = r; });
  const agora = new Date().toISOString(), hist = [], ids = [];
  const hoje = Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'dd/MM/yyyy HH:mm');
  const linha = (txt) => hoje + ' · ' + quem + ': ' + txt;
  ops.forEach(o => {
    if (o.op === 'add') {
      const uid = String(o.uid || ''), x = unid[uid];
      if (!x) throw new Error('Unidade não encontrada: ' + uid);
      if (!String(o.resumo || '').trim()) throw new Error('Escreva o resumo do atendimento.');
      const demanda = o.tipo === 'demanda';
      if (demanda && !['pos_obra', 'financeiro', 'engenharia'].includes(o.setor)) throw new Error('Escolha o setor da demanda.');
      const id = 'A' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const r = t.cab.map(() => '');
      const set = (k, v) => { r[t.ix[k]] = v; };
      set('id', id); set('data', String(o.data || agora).slice(0, 10)); set('uid', uid);
      set('empreendimento', x[u.ix.empreendimento]); set('unidade', x[u.ix.unidade]); set('cliente', x[u.ix.cliente] || o.cliente || '');
      set('canal', String(o.canal || '')); set('resumo', String(o.resumo).trim());
      set('tipo', demanda ? 'demanda' : 'registro'); set('setor', demanda ? o.setor : '');
      set('status', demanda ? 'recebida' : 'registro'); set('responsavel', String(o.responsavel || '')); set('prazo', String(o.prazo || '').slice(0, 10));
      set('criado_em', agora); set('quem', quem); set('atualizado_em', agora);
      set('log', linha(demanda ? 'demanda aberta (' + o.setor + ')' : 'conversa registrada'));
      t.dados.push(r); ids.push(id);
      hist.push([agora, uid, x[u.ix.empreendimento], x[u.ix.unidade], 'atendimento', '', (demanda ? '[demanda ' + o.setor + '] ' : '') + String(o.resumo).slice(0, 140), quem]);
    } else {
      const i = t.dados.findIndex(r => String(r[t.ix.id]) === String(o.id));
      if (i < 0) throw new Error('Atendimento não encontrado: ' + o.id);
      const r = t.dados[i];
      if (o.op === 'del') { t.dados.splice(i, 1); return; }
      const mud = [];
      Object.keys(o.campos || {}).forEach(k => {
        if (!ATEND_EDIT.includes(k)) return;
        let v = o.campos[k] === null || o.campos[k] === undefined ? '' : String(o.campos[k]);
        if (k === 'status' && !ATEND_STATUS.includes(v)) return;
        if (String(r[t.ix[k]] ?? '') === v) return;
        mud.push(k === 'status' ? 'status: ' + (r[t.ix[k]] || '—') + ' → ' + v : k + ': ' + v.slice(0, 80));
        r[t.ix[k]] = v;
      });
      if (o.nota) mud.push('nota: ' + String(o.nota).slice(0, 500));
      if (!mud.length) return;
      r[t.ix.atualizado_em] = agora;
      r[t.ix.log] = (String(r[t.ix.log] || '') + '\n' + mud.map(linha).join('\n')).trim();
      ids.push(String(o.id));
    }
  });
  gravar_(t);
  if (hist.length) histAppend_(hist);
  return { ok: true, ids, agora };
}

// ═══════════════════════ IMPORTAÇÃO: planilha "Gestão Administrativa" do Miguel Zabaleta ═══════════════════════
/**
 * Atualiza as unidades do Miguel Zabaleta a partir da planilha administrativa (dez/2026).
 * Pode rodar de novo sem duplicar nada. Regras:
 *  - não troca "retirada de lucro"/"patrimônio construtora" por "vendida";
 *  - observações e tags são somadas às que já existem (não apagam nada);
 *  - VMD é lançado no histórico mensal (dez/2026);
 *  - box sem vínculo é ligado ao apto do mesmo cliente quando há um único apto dele.
 */
function importarAdministrativoMZ() {
  if (typeof IMPORT_ADM_MZ === 'undefined') throw new Error('Cole os dados da importação (IMPORT_ADM_MZ) no fim do código antes de rodar.');
  return importarPlanilhaAdm_(IMPORT_ADM_MZ, 'Residencial Miguel Zabaleta', 'importação planilha administrativa MZ', 'adm. MZ');
}
function importarAdministrativoZO() {
  if (typeof IMPORT_ADM_ZO === 'undefined') throw new Error('Cole os dados da importação (IMPORT_ADM_ZO) no fim do código antes de rodar.');
  cadastrarZabaletaOffice();
  return importarPlanilhaAdm_(IMPORT_ADM_ZO, 'Zabaleta Office', 'importação planilha administrativa Office', 'adm. ZO');
}
/** Tower: os dados vêm compactados em IMPORT_ADM_ZT_C = {c: [clientes], r: [[unidade, V|D, iCliente, aaaammdd, Q|R|I, vmd, investidor, saldo, obs]]} (colados só no Apps Script). */
function importarAdministrativoZT() {
  if (typeof IMPORT_ADM_ZT_C === 'undefined') throw new Error('Cole IMPORT_ADM_ZT_C no fim do código antes de rodar.');
  const brl = v => 'R$ ' + Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dados = IMPORT_ADM_ZT_C.r.map(([u, sit, ic, dc, fin, vv, inv, sal, obs]) => {
    const dac = /^DA-/.test(u);
    const uid = dac ? 'M-' + u : u.charAt(0) === 'B' && /^B[A-Z]/.test(u) ? 'M-ZT-BOX-' + u.slice(1) : 'M-ZT-' + u;
    const rot = dac ? 'Sala Vanguarda 908' : uid.indexOf('M-ZT-BOX-') === 0 ? 'Box ' + uid.slice(9) : u;
    const d = { uid, unidade: rot, situacao: sit === 'V' ? 'vendida' : 'disponível' };
    if (dac) Object.assign(d, { novo: true, tipo: 'Dação · Sala' });
    if (ic !== undefined && ic >= 0) d.cliente = IMPORT_ADM_ZT_C.c[ic];
    if (dc) d.contrato_data = dc.slice(0, 4) + '-' + dc.slice(4, 6) + '-' + dc.slice(6, 8);
    if (fin === 'Q') d.financeiro_manual = 'quitada'; else if (fin === 'R' || fin === 'I') d.financeiro_manual = 'a receber';
    const tags = []; if (fin === 'I') tags.push('inadimplente'); if (inv) tags.push('investidor');
    if (tags.length) d.tags = tags;
    if (vv !== undefined && vv !== null && vv !== '') d.vmd_valor = Number(vv);
    const o = []; if (obs) o.push(obs);
    // disponível com nome na planilha: "Permuta ..." vira permuta; o resto (ex.: "Marcos Zabaleta", "Estava na lista da Kelli") fica como anotação
    if (sit === 'D' && d.cliente) {
      if (/^permuta/i.test(d.cliente)) d.situacao = 'permuta';
      else { o.push('Na planilha adm.: ' + d.cliente); delete d.cliente; }
    } if (sal) o.push('Saldo a receber na planilha adm.: ' + brl(sal));
    if (o.length) d.observacoes = o.join(' · ');
    return d;
  });
  cadastrarZabaletaTower();
  return importarPlanilhaAdm_(dados, 'Zabaleta Tower', 'importação planilha administrativa Tower', 'adm. ZT');
}

/**
 * Atualiza as unidades de um empreendimento a partir da planilha administrativa. Pode rodar de novo sem duplicar nada.
 *  - não troca "retirada de lucro"/"patrimônio construtora" por "vendida";
 *  - observações e tags são somadas às que já existem; aniversário só entra se estiver vazio;
 *  - VMD é lançado no histórico mensal (dez/2026);
 *  - box: liga à sala/apto indicado (vincular_a) ou ao único apto/sala do mesmo cliente;
 *  - linhas com novo:true (imóveis de dação) são criadas no empreendimento.
 */
function importarPlanilhaAdm_(dados, emp, QUEM, rotulo) {
  const MES_VMD = '2026-12';
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const atual = {}; t.dados.forEach(r => { atual[String(r[t.ix.uid])] = r; });
  const g = (uid, k) => { const r = atual[uid]; return r && t.ix[k] !== undefined ? String(r[t.ix[k]] ?? '').trim() : ''; };
  const norm = x => String(x || '').toLowerCase().replace(/\s*-\s*confirmar$/, '').replace(/\s+/g, ' ').trim();
  const isBox = d => /BOX-/.test(d.uid), isDac = d => /^M-DA-/.test(d.uid);
  const itens = [], vmd = [], avisos = [];
  dados.forEach(d => {
    const novo = !atual[d.uid];
    if (novo && !d.novo) { avisos.push(d.unidade + ': não encontrada'); return; }
    const c = {};
    if (novo) Object.assign(c, { empreendimento: emp, unidade: d.unidade, tipo: d.tipo || '' });
    ['cliente', 'contrato_data', 'financeiro_manual', 'escritura', 'matricula', 'inscricao_municipal', 'iptu', 'protocolo_vmd'].forEach(k => { if (d[k] !== undefined) c[k] = d[k]; });
    if (d.chaves_data && !g(d.uid, 'chaves_data')) c.chaves_data = d.chaves_data;
    if (d.rel_aniversario && !g(d.uid, 'rel_aniversario')) c.rel_aniversario = d.rel_aniversario;
    if (d.situacao) {
      const s = g(d.uid, 'situacao').toLowerCase();
      if (d.situacao === 'vendida' && ['retirada de lucro', 'patrimônio construtora'].includes(s)) avisos.push(d.unidade + ': mantida como ' + s);
      else c.situacao = d.situacao;
    }
    if (d.observacoes) {
      const o = g(d.uid, 'observacoes');
      if (!o) c.observacoes = d.observacoes;
      else if (o.indexOf(d.observacoes) < 0) c.observacoes = o + ' · [planilha ' + rotulo + ' 12/2026] ' + d.observacoes;
    }
    const tagsNovas = (d.tags || []).filter(x => !(isDac(d) && /^VMD/.test(x)));
    if (tagsNovas.length) {
      const tg = g(d.uid, 'tags').split(',').map(x => x.trim()).filter(Boolean);
      tagsNovas.forEach(x => { if (!tg.some(y => y.toLowerCase() === x.toLowerCase())) tg.push(x); });
      c.tags = tg.join(', ');
    }
    if (d.vmd_valor !== undefined && !isDac(d)) vmd.push({ uid: d.uid, mes: MES_VMD, valor: d.vmd_valor, obs: 'planilha administrativa' });
    itens.push(Object.assign({ uid: d.uid, campos: c }, novo ? { novo: true } : {}));
  });
  // vínculo box → unidade principal
  const porCli = {};
  dados.filter(d => !isBox(d) && !isDac(d) && d.cliente).forEach(d => { (porCli[norm(d.cliente)] = porCli[norm(d.cliente)] || []).push(d); });
  let vinc = 0;
  dados.filter(d => isBox(d) && d.cliente && !g(d.uid, 'vinculada_a')).forEach(d => {
    const it = itens.find(i => i.uid === d.uid); if (!it) return;
    if (d.vincular_a) { it.campos.vinculada_a = d.vincular_a; vinc++; return; }
    const ap = porCli[norm(d.cliente)] || [];
    if (ap.length === 1) { it.campos.vinculada_a = ap[0].uid; vinc++; }
    else if (ap.length > 1) avisos.push(d.unidade + ': cliente tem ' + ap.length + ' unidades (' + ap.map(a => a.unidade).join(', ') + '), vínculo não feito');
  });
  const r1 = editarUnidades_(itens, QUEM);
  if (vmd.length) lancarVmd_(vmd, QUEM);
  const msg = `${emp}: ${itens.length} unidades lidas, ${itens.filter(i => i.novo).length} criada(s), ${r1.alterados} campo(s) alterado(s), ${vinc} box(es) vinculado(s). VMD ${MES_VMD}: ${vmd.length} lançamento(s).`
    + (r1.ignorados.length ? '\nIgnorados: ' + r1.ignorados.join('; ') : '') + (avisos.length ? '\nAvisos: ' + avisos.join('; ') : '');
  Logger.log(msg); log_('Importação ' + rotulo + ': ' + msg);
  return msg;
}
/** Aniversários da planilha administrativa → rel_aniversario (os dados ficam só no Apps Script, em IMPORT_ANIV_MZ). */
function importarAniversariosMZ() {
  if (typeof IMPORT_ANIV_MZ === 'undefined') throw new Error('Cole IMPORT_ANIV_MZ no fim do código antes de rodar.');
  const t = tabela_(ABA.unidades, UNID_COLS.concat(UNID_MANUAIS));
  const atual = {}; t.dados.forEach(r => { atual[String(r[t.ix.uid])] = r; });
  const itens = Object.keys(IMPORT_ANIV_MZ).filter(uid => atual[uid] && !String(atual[uid][t.ix.rel_aniversario] || '').trim())
    .map(uid => ({ uid, campos: { rel_aniversario: IMPORT_ANIV_MZ[uid] } }));
  const r = editarUnidades_(itens, 'importação planilha administrativa MZ');
  const msg = 'Aniversários: ' + itens.length + ' unidade(s), ' + r.alterados + ' alterado(s).';
  Logger.log(msg); log_(msg); return msg;
}

// Os dados (IMPORT_ADM_MZ) têm nomes de clientes: não ficam no GitHub, são colados só no projeto do Apps Script.
