// 計算と判定をまとめた部品。画面(popup.js)からも自動テストからも同じ関数を使う。
// ここにある関数は「入力を受け取って結果を返すだけ」で、画面や保存領域には触らない。

// 余裕の係数。重みそのものの大きさに 20% を上乗せして「読み込みに必要な目安」とする。
const OVERHEAD = 1.2;

// 1 GB = 10 億バイト(Hugging Face のファイルサイズ表示と同じ 10 進数の数え方)。
const GIGABYTE = 1e9;

// 精度(1パラメータを何バイトで持つか)ごとの見積もり対象。
const PRECISIONS = [
  { key: 'fp32', bytesPerParameter: 4 },
  { key: 'fp16', bytesPerParameter: 2 },
  { key: 'int8', bytesPerParameter: 1 },
  { key: 'int4', bytesPerParameter: 0.5 },
];

// 浮動小数点(小数をそのまま持つ形式)の型。値は、その型が上の表のどの行にあたるか。
// これ以外の型(U8, I32 など)が多いリポジトリは「量子化済み」とみなす。
const FLOAT_TYPES = { F64: null, F32: 'fp32', F16: 'fp16', BF16: 'fp16' };

// huggingface.co の URL のうち、先頭がこれらならモデルページではない。
const RESERVED_PATHS = new Set([
  'api', 'blog', 'brand', 'changelog', 'chat', 'collections', 'content-policy', 'datasets',
  'docs', 'enterprise', 'inference', 'inference-endpoints', 'join', 'jobs', 'languages',
  'learn', 'licenses', 'login', 'logout', 'metrics', 'models', 'new', 'notifications',
  'organizations', 'papers', 'posts', 'pricing', 'privacy', 'search', 'settings', 'spaces',
  'storage', 'tasks', 'terms-of-service', 'welcome',
]);

// モデルページの下にあるタブの名前。/gpt2/tree/main のような古い形式の URL を見分けるのに使う。
const MODEL_TABS = new Set(['tree', 'blob', 'discussions', 'commits', 'commit', 'resolve', 'raw', 'blame']);

// Hugging Face の名前に使える文字(英数字と . _ -)だけを受け付ける。
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// 重みファイルの形式。上にあるものほど「主な形式」として優先する。
const WEIGHT_FORMATS = [
  'gguf', 'safetensors', 'bin', 'pt', 'pth', 'ckpt', 'onnx', 'h5', 'msgpack', 'ot', 'tflite', 'npz',
];

// 拡張子は重みと同じでも、重みではないファイル(学習の途中経過など)。
const NOT_WEIGHTS = /(^|\/)(training_args\.bin|optimizer\.pt|scheduler\.pt|scaler\.pt|rng_state[^/]*\.pth)$/;

// 分割されたファイルの連番部分。例: model-00001-of-00004.safetensors の "-00001-of-00004"
const SHARD = /-\d{5}-of-\d{5}(?=\.[^./]+$)/;

// URL からモデルの ID を取り出す。モデルページでなければ null。
//   https://huggingface.co/openai-community/gpt2/tree/main → "openai-community/gpt2"
//   https://huggingface.co/gpt2                            → "gpt2"(組織名のない古い形式)
//   https://huggingface.co/datasets/squad                  → null
function parseModelUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'huggingface.co') return null;

  const parts = parsed.pathname.split('/').filter(Boolean);
  const [first, second] = parts;
  if (!first || !NAME.test(first) || RESERVED_PATHS.has(first)) return null;
  if (!second || MODEL_TABS.has(second)) return first;
  return NAME.test(second) ? `${first}/${second}` : null;
}

// モデル情報を返す公開 API の URL。?blobs=true を付けると各ファイルのサイズも返ってくる。
function modelApiUrl(id) {
  return `https://huggingface.co/api/models/${id.split('/').map(encodeURIComponent).join('/')}?blobs=true`;
}

// API を呼ぶ。成功なら { ok: true, info }、失敗なら { ok: false, reason, status }。
// fetchImpl を引数で受け取るのは、テストのときに偽物の通信に差し替えられるようにするため。
async function fetchModel(id, fetchImpl, options = {}) {
  let response;
  try {
    // credentials: 'omit' = Cookie(ログイン情報)を送らない。公開情報だけで足りるため。
    response = await fetchImpl(modelApiUrl(id), { credentials: 'omit', ...options });
  } catch {
    return { ok: false, reason: 'network' };
  }
  // 存在しない ID でも非公開でも、ログインなしでは 401 が返る(2026年12月に確認)。
  if ([401, 403, 404].includes(response.status)) return { ok: false, reason: 'notFound', status: response.status };
  if (response.status === 429) return { ok: false, reason: 'rateLimited', status: 429 };
  if (!response.ok) return { ok: false, reason: 'server', status: response.status };
  try {
    const info = await response.json();
    if (!info || typeof info.id !== 'string') return { ok: false, reason: 'badResponse' };
    return { ok: true, info };
  } catch {
    return { ok: false, reason: 'badResponse' };
  }
}

// ファイル名から重みの形式を返す。重みでなければ null。
function weightFormat(filename) {
  if (NOT_WEIGHTS.test(filename)) return null;
  const extension = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
  if (extension === 'onnx_data') return 'onnx'; // ONNX の重み本体は別ファイルに分かれていることがある
  return WEIGHT_FORMATS.includes(extension) ? extension : null;
}

// API 応答のファイル一覧(siblings)から、サイズの分かる重みファイルだけを取り出す。
function listWeightFiles(siblings) {
  const files = [];
  for (const file of Array.isArray(siblings) ? siblings : []) {
    if (!file || typeof file.rfilename !== 'string') continue;
    const format = weightFormat(file.rfilename);
    if (format && Number.isFinite(file.size) && file.size > 0) {
      files.push({ name: file.rfilename, bytes: file.size, format });
    }
  }
  return files;
}

// 形式ごとに個数と合計サイズをまとめ、よく使われる形式の順(WEIGHT_FORMATS の順)に並べる。
function groupByFormat(files) {
  const groups = new Map();
  for (const file of files) {
    const group = groups.get(file.format) || { format: file.format, count: 0, bytes: 0 };
    group.count += 1;
    group.bytes += file.bytes;
    groups.set(file.format, group);
  }
  return [...groups.values()].sort((a, b) => WEIGHT_FORMATS.indexOf(a.format) - WEIGHT_FORMATS.indexOf(b.format));
}

// 分割されたファイル(-00001-of-00004 など)を1つにまとめ、小さい順に並べる。
function mergeShards(files) {
  const merged = new Map();
  for (const file of files) {
    const name = file.name.replace(SHARD, '');
    const entry = merged.get(name) || { name, bytes: 0, parts: 0 };
    entry.bytes += file.bytes;
    entry.parts += 1;
    merged.set(name, entry);
  }
  return [...merged.values()].sort((a, b) => a.bytes - b.bytes);
}

// 一覧に出す短い名前を作る。フォルダと拡張子を外し、全ファイルに共通する前置きも外す。
//   Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf → "Q4_K_M"
function shortLabels(names) {
  const bases = names.map((name) => name.slice(name.lastIndexOf('/') + 1).replace(/\.[^.]+$/, ''));
  if (bases.length < 2) return bases;

  let prefix = bases[0];
  for (const base of bases) {
    while (!base.startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  // 単語の途中で切らないよう、最後の区切り文字(- . _)までを共通部分とする。
  const cut = Math.max(prefix.lastIndexOf('-'), prefix.lastIndexOf('.'), prefix.lastIndexOf('_')) + 1;
  const labels = bases.map((base) => base.slice(cut));
  const usable = labels.every(Boolean) && new Set(labels).size === labels.length;
  return usable ? labels : bases;
}

// 見積もりの中心になる式: パラメータ数 × 1パラメータあたりのバイト数 × 余裕の係数
function estimateBytes(parameters, bytesPerParameter) {
  return parameters * bytesPerParameter * OVERHEAD;
}

// 入力欄の文字列をメモリ量(GB)に直す。空欄や 0 以下などは null。
function parseMemory(text) {
  const value = Number(String(text).trim());
  return Number.isFinite(value) && value > 0 && value <= 100000 ? value : null;
}

// 収まるなら true、収まらないなら false、メモリ量が未入力なら null。
function fits(bytes, memoryGb) {
  if (memoryGb === null || memoryGb === undefined) return null;
  return bytes <= memoryGb * GIGABYTE;
}

// 有効数字3桁くらいに丸める(1.18 / 16.1 / 548)。
function threeDigits(value) {
  if (value >= 100) return String(Math.round(value));
  return value >= 10 ? value.toFixed(1) : value.toFixed(2);
}

// バイト数を読みやすい文字列にする。例: 548105171 → "548 MB"
function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  // 999.5 以上は丸めると 1000 になってしまうので、次の単位に繰り上げる。
  while (value >= 999.5 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${unit === 0 ? Math.round(value) : threeDigits(value)} ${units[unit]}`;
}

// パラメータ数を読みやすい文字列にする。例: 8030261248 → "8.03B"(B = billion = 10 億)
function formatCount(count) {
  const units = ['', 'K', 'M', 'B', 'T'];
  let value = count;
  let unit = 0;
  while (value >= 999.5 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return unit === 0 ? String(Math.round(value)) : threeDigits(value) + units[unit];
}

// API 応答の safetensors 欄を読み、パラメータ数として信用できるかを判断する。
function readSafetensors(safetensors) {
  const counts = safetensors && safetensors.parameters;
  if (!counts || typeof counts !== 'object') return null;
  const types = Object.keys(counts)
    .filter((type) => Number.isFinite(counts[type]) && counts[type] > 0)
    .sort((a, b) => counts[b] - counts[a]);
  const total = types.reduce((sum, type) => sum + counts[type], 0);
  if (total === 0) return null;
  const floats = types.filter((type) => type in FLOAT_TYPES).reduce((sum, type) => sum + counts[type], 0);
  // 量子化済みの重みは、複数の値を1つの整数に詰めて保存している。
  // そのため要素数がパラメータ数と一致せず、精度ごとの換算には使えない。
  return { total, types, quantized: floats / total < 0.9 };
}

// API 応答を、画面に出す内容にまとめる。
//   mode: 'precision' = パラメータ数から精度ごとに見積もる
//         'files'     = パラメータ数が使えないので、ファイルサイズから見積もる
//         'none'      = 重みファイルが見つからない
function summarizeModel(info) {
  const safetensors = readSafetensors(info.safetensors);
  const weights = listWeightFiles(info.siblings);
  const formats = groupByFormat(weights);
  const summary = {
    id: info.id,
    gated: Boolean(info.gated), // 利用申請が必要なモデルは "auto" か "manual" が入っている
    parameters: null,
    types: [],
    quantized: false,
    hub: { bytes: weights.reduce((sum, file) => sum + file.bytes, 0), count: weights.length, formats },
    mode: 'none',
    basis: null,
    rows: [],
  };

  if (safetensors && !safetensors.quantized) {
    summary.parameters = safetensors.total;
    summary.types = safetensors.types;
    summary.mode = 'precision';
    summary.rows = PRECISIONS.map((precision) => ({
      key: precision.key,
      bytes: estimateBytes(safetensors.total, precision.bytesPerParameter),
      asPublished: FLOAT_TYPES[safetensors.types[0]] === precision.key,
    }));
    return summary;
  }

  summary.quantized = Boolean(safetensors && safetensors.quantized);
  // GGUF のリポジトリは、safetensors 欄の代わりに gguf.total にパラメータ数が入っている。
  if (info.gguf && Number.isFinite(info.gguf.total) && info.gguf.total > 0) {
    summary.parameters = info.gguf.total;
  }
  if (weights.length === 0) return summary;

  // 同じ重みが複数の形式で置かれていることが多いので、主な形式1つだけを対象にする。
  const basis = formats[0].format; // formats は優先順に並んでいる
  const entries = mergeShards(weights.filter((file) => file.format === basis));
  const labels = shortLabels(entries.map((entry) => entry.name));
  summary.mode = 'files';
  summary.basis = basis;
  summary.rows = entries.map((entry, index) => ({
    label: labels[index],
    fileBytes: entry.bytes,
    parts: entry.parts,
    bytes: entry.bytes * OVERHEAD,
  }));
  return summary;
}
