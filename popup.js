// アイコンをクリックしたときに開く小窓(ポップアップ)の動き。
// 計算そのものは estimate.js にあり、ここは「情報を取ってきて画面に並べる」役目だけを持つ。

// 表示する文言は _locales フォルダから、ブラウザの言語に合うものを取り出す。
const t = (key, values) => chrome.i18n.getMessage(key, values);

// 自分のメモリ量を保存するときの名前。
const MEMORY_KEY = 'memoryGb';

// API を待つ上限(ミリ秒)。これを過ぎたら通信エラーとして扱う。
const TIMEOUT = 10000;

// 取得に失敗した理由(estimate.js の fetchModel が返す)と、表示する文言の対応。
const ERROR_MESSAGES = {
  notFound: 'errorNotFound',
  rateLimited: 'errorRateLimited',
  server: 'errorServer',
  network: 'errorNetwork',
  badResponse: 'errorBadResponse',
};

// 精度ごとの行の見出しと、その補足の文言。
const PRECISION_LABELS = {
  fp32: { name: 'fp32', detail: 'precFp32' },
  fp16: { name: 'fp16', detail: 'precFp16' },
  int8: { name: '8-bit', detail: 'precInt8' },
  int4: { name: '4-bit', detail: 'precInt4' },
};

// ファイルサイズから見積もったときに、その理由を説明する文言。
const BASIS_MESSAGES = { gguf: 'basisGguf', quantized: 'basisQuantized', other: 'basisNoParameters' };

const $ = (id) => document.getElementById(id);
const memoryInput = $('memoryInput');
const statusText = $('status');
const rowList = $('rows');

let summary = null; // 表示中のモデルの情報(summarizeModel の結果)
let memoryGb = null; // 入力されたメモリ量。未入力なら null

// 要素を作って文字を入れる。
// モデル名やファイル名は Web から来た文字なので、innerHTML ではなく textContent で入れる
// (HTML として解釈させないことで、悪意のある文字列が混ざっても実行されない)。
function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function showStatus(text, isError = false) {
  statusText.textContent = text;
  statusText.classList.toggle('error', isError);
  statusText.hidden = false;
}

// 一覧の1行を作る。見積もりが自分のメモリに収まるかどうかも、ここで判定して表示する。
function createRow(row) {
  let name;
  let detail;
  if (summary.mode === 'precision') {
    const labels = PRECISION_LABELS[row.key];
    name = labels.name;
    detail = row.asPublished ? `${t(labels.detail)} · ${t('asPublished')}` : t(labels.detail);
  } else {
    name = row.label;
    const size = formatBytes(row.fileBytes);
    detail = row.parts > 1 ? t('fileParts', [size, String(row.parts)]) : t('fileSize', [size]);
  }

  const item = document.createElement('li');
  item.append(element('span', 'name', name), element('span', 'detail', detail), element('span', 'size', formatBytes(row.bytes)));

  const fit = fits(row.bytes, memoryGb);
  if (fit !== null) {
    // 色だけに頼らず、記号と文字でも結果が分かるようにする。
    item.append(element('span', fit ? 'verdict fits' : 'verdict too-big', fit ? `✓ ${t('fits')}` : `✕ ${t('tooBig')}`));
  }
  return item;
}

// 見積もりの一覧を描き直す。メモリ量を入力し直すたびに呼ばれる。
function renderRows() {
  if (!summary) return;
  rowList.replaceChildren(...summary.rows.map(createRow));
  $('enterMemory').hidden = memoryGb !== null || summary.rows.length === 0;
}

// 形式ごとの内訳を1行の文字にする。例: "safetensors 548 MB · bin 548 MB · other 4.54 GB"
// 同じ重みが複数の形式で置かれていることが多いので、合計だけでなく内訳も見せる。
function describeFormats(formats) {
  if (formats.length < 2) return '';
  const top = formats.slice(0, 2).map((group) => `${group.format} ${formatBytes(group.bytes)}`);
  const rest = formats.slice(2).reduce((sum, group) => sum + group.bytes, 0);
  if (rest > 0) top.push(`${t('otherFormats')} ${formatBytes(rest)}`);
  return top.join(' · ');
}

// モデルの情報を画面に並べる。
function renderSummary() {
  $('modelId').textContent = summary.id;
  $('gated').hidden = !summary.gated;
  $('gatedNote').hidden = !summary.gated;

  const types = summary.types.length ? ` (${summary.types.join(', ')})` : '';
  $('parameters').textContent = summary.parameters ? formatCount(summary.parameters) + types : t('parametersUnknown');

  const { hub } = summary;
  const total = formatBytes(hub.bytes);
  $('hubTotal').textContent = hub.count === 1 ? t('hubOneFile', [total]) : t('hubFilesValue', [total, String(hub.count)]);
  $('hubFormats').textContent = describeFormats(hub.formats);

  const basis = $('basis');
  if (summary.mode === 'none') {
    basis.textContent = t('noWeights');
  } else if (summary.mode === 'files') {
    const reason = summary.basis === 'gguf' ? 'gguf' : summary.quantized ? 'quantized' : 'other';
    basis.textContent = t(BASIS_MESSAGES[reason]);
  }
  basis.hidden = summary.mode === 'precision';

  renderRows();
  $('result').hidden = false;
}

// メモリ量の入力欄。前回の値を戻し、書き換えられたら保存して判定をやり直す。
async function setUpMemoryInput() {
  // storage.local はこの端末だけの保存場所。メモリ量は端末ごとに違うので、同期はしない。
  const saved = await chrome.storage.local.get(MEMORY_KEY);
  memoryGb = parseMemory(saved[MEMORY_KEY]);
  if (memoryGb !== null) memoryInput.value = String(memoryGb);

  memoryInput.addEventListener('input', () => {
    memoryGb = parseMemory(memoryInput.value);
    if (memoryGb === null) chrome.storage.local.remove(MEMORY_KEY);
    else chrome.storage.local.set({ [MEMORY_KEY]: memoryGb });
    renderRows();
  });
}

// いま開いているタブがモデルページなら、公開 API から情報を取って表示する。
async function showCurrentModel() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const id = tab && tab.url ? parseModelUrl(tab.url) : null;
  if (!id) {
    $('hint').hidden = false;
    return;
  }

  showStatus(t('loading'));
  const result = await fetchModel(id, (url, options) => fetch(url, options), { signal: AbortSignal.timeout(TIMEOUT) });
  if (!result.ok) {
    showStatus(t(ERROR_MESSAGES[result.reason], [String(result.status || '')]), true);
    return;
  }
  summary = summarizeModel(result.info);
  statusText.hidden = true;
  renderSummary();
}

// HTML 側で data-i18n="キー" と書いた要素に、対応する文言を流し込む。
for (const node of document.querySelectorAll('[data-i18n]')) {
  node.textContent = t(node.dataset.i18n);
}

setUpMemoryInput().then(showCurrentModel);
