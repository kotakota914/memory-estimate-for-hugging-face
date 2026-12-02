// 自動テスト。実行方法: このフォルダの1つ上(リポジトリの一番上)で `node --test`
// Node.js に最初から入っている機能だけを使うので、追加のインストールは不要。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const readJson = (file) => JSON.parse(read(file));

// tests/fixtures にあるのは、2026年12月に公開 API から実際に返ってきた応答を、
// テストに必要な項目だけに短くしたもの(ファイル一覧も一部だけ残している)。
const fixture = (name) => readJson(`tests/fixtures/${name}.json`);

// estimate.js はブラウザ用の書き方なので、「箱」の中で読み込んでから関数を取り出す。
const box = vm.createContext({ URL });
vm.runInContext(
  read('estimate.js') +
    '\n;globalThis.api = { parseModelUrl, modelApiUrl, fetchModel, weightFormat, listWeightFiles, groupByFormat,' +
    ' mergeShards, shortLabels, estimateBytes, parseMemory, fits, formatBytes, formatCount, summarizeModel };',
  box
);
const api = box.api;

// 箱の中で作られた配列やオブジェクトは、そのままだと assert.deepEqual で比べられない
// (中身が同じでも「別の世界の配列」として扱われる)ので、JSON を経由して作り直す。
const plain = (value) => JSON.parse(JSON.stringify(value));

// 偽物の通信。決めた状態コードと中身を返す。
const respondWith = (status, body) => async () => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => {
    if (body === undefined) throw new SyntaxError('not JSON');
    return body;
  },
});

const GB = 1e9;

test('parseModelUrl: モデルページとその下のタブから ID を取り出す', () => {
  const id = api.parseModelUrl;
  assert.equal(id('https://huggingface.co/openai-community/gpt2'), 'openai-community/gpt2');
  assert.equal(id('https://huggingface.co/openai-community/gpt2/tree/main'), 'openai-community/gpt2');
  assert.equal(id('https://huggingface.co/openai-community/gpt2/blob/main/config.json'), 'openai-community/gpt2');
  assert.equal(id('https://huggingface.co/meta-llama/Llama-3.1-8B-Instruct/discussions?p=2#top'), 'meta-llama/Llama-3.1-8B-Instruct');
  // 組織名のない古い形式
  assert.equal(id('https://huggingface.co/gpt2'), 'gpt2');
  assert.equal(id('https://huggingface.co/gpt2/tree/main'), 'gpt2');
});

test('parseModelUrl: モデルページ以外は null', () => {
  const id = api.parseModelUrl;
  for (const url of [
    'https://huggingface.co/',
    'https://huggingface.co/datasets/rajpurkar/squad',
    'https://huggingface.co/spaces/some-org/some-space',
    'https://huggingface.co/docs/transformers/index',
    'https://huggingface.co/blog/some-post',
    'https://huggingface.co/settings/tokens',
    'https://huggingface.co/models?sort=trending',
    'https://huggingface.co/collections/some-org/some-collection-0123456789abcdef',
    'https://huggingface.co/papers/1706.03762',
    'https://huggingface.co/some-org/bad%20name',
    'https://example.com/openai-community/gpt2',
    'https://huggingface.co.example.com/openai-community/gpt2',
    'http://huggingface.co/openai-community/gpt2',
    'chrome://extensions/',
    'not a url',
    '',
  ]) {
    assert.equal(id(url), null, url);
  }
});

test('modelApiUrl: ファイルサイズも返す公開 API の URL を作る', () => {
  assert.equal(api.modelApiUrl('openai-community/gpt2'), 'https://huggingface.co/api/models/openai-community/gpt2?blobs=true');
  assert.equal(api.modelApiUrl('gpt2'), 'https://huggingface.co/api/models/gpt2?blobs=true');
});

test('fetchModel: 成功したら応答を返し、Cookie は送らない', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return respondWith(200, fixture('gpt2'))();
  };
  const result = await api.fetchModel('openai-community/gpt2', fetchImpl, { signal: 'S' });
  assert.equal(result.ok, true);
  assert.equal(result.info.id, 'openai-community/gpt2');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://huggingface.co/api/models/openai-community/gpt2?blobs=true');
  assert.equal(calls[0].options.credentials, 'omit');
  assert.equal(calls[0].options.signal, 'S');
});

test('fetchModel: 取得できないときは理由を返す', async () => {
  const reasonOf = async (fetchImpl) => plain(await api.fetchModel('some-org/some-model', fetchImpl));

  // 存在しない ID に対して実際に返ってきた応答(404 ではなく 401)
  assert.deepEqual(await reasonOf(respondWith(401, fixture('not-found'))), { ok: false, reason: 'notFound', status: 401 });
  assert.deepEqual(await reasonOf(respondWith(404, {})), { ok: false, reason: 'notFound', status: 404 });
  assert.deepEqual(await reasonOf(respondWith(429, {})), { ok: false, reason: 'rateLimited', status: 429 });
  assert.deepEqual(await reasonOf(respondWith(503, {})), { ok: false, reason: 'server', status: 503 });
  assert.deepEqual(await reasonOf(respondWith(200, undefined)), { ok: false, reason: 'badResponse' });
  assert.deepEqual(await reasonOf(respondWith(200, { error: 'x' })), { ok: false, reason: 'badResponse' });
  assert.deepEqual(await reasonOf(respondWith(200, null)), { ok: false, reason: 'badResponse' });
  assert.deepEqual(
    await reasonOf(async () => {
      throw new TypeError('Failed to fetch');
    }),
    { ok: false, reason: 'network' }
  );
});

test('weightFormat: 重みファイルの形式を見分ける', () => {
  assert.equal(api.weightFormat('model.safetensors'), 'safetensors');
  assert.equal(api.weightFormat('unet/diffusion_pytorch_model.fp16.safetensors'), 'safetensors');
  assert.equal(api.weightFormat('Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf'), 'gguf');
  assert.equal(api.weightFormat('pytorch_model.bin'), 'bin');
  assert.equal(api.weightFormat('MODEL.SAFETENSORS'), 'safetensors');
  assert.equal(api.weightFormat('onnx/model.onnx_data'), 'onnx');
  for (const name of ['README.md', 'config.json', 'tokenizer.json', 'tokenizer.model', '.gitattributes', 'LICENSE', 'training_args.bin', 'checkpoint-500/optimizer.pt']) {
    assert.equal(api.weightFormat(name), null, name);
  }
});

test('listWeightFiles: サイズの分からないものや壊れた項目は飛ばす', () => {
  const files = api.listWeightFiles([
    { rfilename: 'model.safetensors', size: 100 },
    { rfilename: 'README.md', size: 5 },
    { rfilename: 'pytorch_model.bin' }, // ?blobs=true なしの応答にはサイズがない
    { rfilename: 'empty.bin', size: 0 },
    { size: 3 },
    null,
  ]);
  assert.deepEqual(plain(files), [{ name: 'model.safetensors', bytes: 100, format: 'safetensors' }]);
  assert.deepEqual(plain(api.listWeightFiles(undefined)), []);
});

test('mergeShards: 分割されたファイルを1つにまとめ、小さい順に並べる', () => {
  const files = api.listWeightFiles(fixture('gated-llama').siblings);
  const merged = plain(api.mergeShards(files.filter((file) => file.format === 'safetensors')));
  assert.deepEqual(merged, [{ name: 'model.safetensors', bytes: 4976698672 + 4999802720 + 4915916176 + 1168138808, parts: 4 }]);

  const sorted = api.mergeShards([
    { name: 'b.gguf', bytes: 30 },
    { name: 'a-00002-of-00002.gguf', bytes: 10 },
    { name: 'a-00001-of-00002.gguf', bytes: 10 },
  ]);
  assert.deepEqual(plain(sorted), [
    { name: 'a.gguf', bytes: 20, parts: 2 },
    { name: 'b.gguf', bytes: 30, parts: 1 },
  ]);
});

test('shortLabels: 共通する前置きとフォルダ、拡張子を外す', () => {
  const labels = (names) => plain(api.shortLabels(names));
  assert.deepEqual(labels(['Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf', 'Meta-Llama-3.1-8B-Instruct-Q8_0.gguf']), ['Q4_K_M', 'Q8_0']);
  assert.deepEqual(labels(['llama-2-7b-chat.ggmlv3.q2_K.bin', 'llama-2-7b-chat.ggmlv3.q4_0.bin']), ['q2_K', 'q4_0']);
  // 単語の途中では切らない(共通部分は "model-Q" ではなく "model-" まで)
  assert.deepEqual(labels(['model-Q4.gguf', 'model-Q8.gguf']), ['Q4', 'Q8']);
  // 1つだけのとき、共通部分がないとき、外すと区別できなくなるときは、そのまま
  assert.deepEqual(labels(['onnx/model.onnx']), ['model']);
  assert.deepEqual(labels(['alpha.gguf', 'beta.gguf']), ['alpha', 'beta']);
  assert.deepEqual(labels(['a/model.safetensors', 'b/model.safetensors']), ['model', 'model']);
});

test('estimateBytes: パラメータ数 × バイト数 × 1.2', () => {
  assert.equal(api.estimateBytes(1e9, 4), 4.8e9);
  assert.equal(api.estimateBytes(1e9, 0.5), 0.6e9);
  assert.equal(api.estimateBytes(0, 4), 0);
});

test('parseMemory: 正の数だけを受け付ける', () => {
  assert.equal(api.parseMemory('16'), 16);
  assert.equal(api.parseMemory(' 7.5 '), 7.5);
  assert.equal(api.parseMemory(24), 24);
  for (const bad of ['', '   ', '0', '-8', 'abc', '1e9', 'Infinity', undefined, null]) {
    assert.equal(api.parseMemory(bad), null, String(bad));
  }
});

test('fits: ちょうど同じなら収まる。未入力なら判定しない', () => {
  assert.equal(api.fits(16 * GB, 16), true);
  assert.equal(api.fits(16 * GB + 1, 16), false);
  assert.equal(api.fits(1, null), null);
  assert.equal(api.fits(1, undefined), null);
});

test('formatBytes / formatCount: 3桁くらいに丸めて単位を付ける', () => {
  assert.equal(api.formatBytes(0), '0 B');
  assert.equal(api.formatBytes(512), '512 B');
  assert.equal(api.formatBytes(1477), '1.48 KB');
  assert.equal(api.formatBytes(548105171), '548 MB');
  assert.equal(api.formatBytes(1176355829), '1.18 GB');
  assert.equal(api.formatBytes(16060556376), '16.1 GB');
  assert.equal(api.formatBytes(999.6e6), '1.00 GB'); // "1000 MB" とは出さない
  assert.equal(api.formatBytes(2.5e12), '2.50 TB');

  assert.equal(api.formatCount(512), '512');
  assert.equal(api.formatCount(22713728), '22.7M');
  assert.equal(api.formatCount(137022720), '137M');
  assert.equal(api.formatCount(8030261248), '8.03B');
  assert.equal(api.formatCount(999999999), '1.00B');
});

test('summarizeModel: safetensors の情報があれば、精度ごとに見積もる', () => {
  const summary = api.summarizeModel(fixture('gpt2'));
  assert.equal(summary.id, 'openai-community/gpt2');
  assert.equal(summary.gated, false);
  assert.equal(summary.parameters, 137022720);
  assert.deepEqual(plain(summary.types), ['F32']);
  assert.equal(summary.mode, 'precision');
  assert.deepEqual(
    plain(summary.rows).map((row) => [row.key, api.formatBytes(row.bytes), row.asPublished]),
    [
      ['fp32', '658 MB', true], // 137,022,720 × 4 × 1.2
      ['fp16', '329 MB', false],
      ['int8', '164 MB', false],
      ['int4', '82.2 MB', false],
    ]
  );
  // 同じ重みが複数の形式で置かれているので、Hub 上の合計は形式ごとの内訳つきで出す
  assert.equal(summary.hub.count, 11);
  assert.equal(summary.hub.bytes, plain(summary.hub.formats).reduce((sum, group) => sum + group.bytes, 0));
  assert.deepEqual(plain(summary.hub.formats).map((group) => group.format).slice(0, 3), ['safetensors', 'bin', 'onnx']); // よく使う形式の順
  assert.deepEqual(plain(summary.hub.formats.find((group) => group.format === 'safetensors')), { format: 'safetensors', count: 1, bytes: 548105171 });
});

test('summarizeModel: 利用申請が必要(gated)でも見積もれる。公開形式が fp16 相当なら印を付ける', () => {
  const summary = api.summarizeModel(fixture('gated-llama'));
  assert.equal(summary.gated, true);
  assert.equal(summary.parameters, 8030261248);
  assert.deepEqual(plain(summary.types), ['BF16']);
  assert.equal(summary.mode, 'precision');
  assert.deepEqual(
    plain(summary.rows).map((row) => [row.key, api.formatBytes(row.bytes), row.asPublished, api.fits(row.bytes, 16)]),
    [
      ['fp32', '38.5 GB', false, false],
      ['fp16', '19.3 GB', true, false],
      ['int8', '9.64 GB', false, true],
      ['int4', '4.82 GB', false, true],
    ]
  );
  assert.equal(summary.hub.count, 5);
  // 同じ重みが2つの形式で置かれている
  assert.deepEqual(
    plain(summary.hub.formats).map((group) => [group.format, group.count, api.formatBytes(group.bytes)]),
    [
      ['safetensors', 4, '16.1 GB'],
      ['pth', 1, '16.1 GB'],
    ]
  );
});

test('summarizeModel: GGUF だけのリポジトリは、ファイルごとに見積もる', () => {
  const summary = api.summarizeModel(fixture('gguf-only'));
  assert.equal(summary.parameters, 8030261312); // gguf.total から
  assert.deepEqual(plain(summary.types), []);
  assert.equal(summary.quantized, false);
  assert.equal(summary.mode, 'files');
  assert.equal(summary.basis, 'gguf');
  assert.deepEqual(
    plain(summary.rows).map((row) => [row.label, api.formatBytes(row.fileBytes), api.formatBytes(row.bytes), api.fits(row.bytes, 8)]),
    [
      ['Q2_K', '3.18 GB', '3.81 GB', true],
      ['Q4_K_M', '4.92 GB', '5.90 GB', true],
      ['Q5_K_M', '5.73 GB', '6.88 GB', true],
      ['Q8_0', '8.54 GB', '10.2 GB', false],
      ['f32', '32.1 GB', '38.6 GB', false],
    ]
  );
});

test('summarizeModel: 量子化済みのリポジトリは、パラメータ数を使わずファイルサイズから見積もる', () => {
  const info = fixture('quantized-bnb-4bit');
  assert.ok(info.safetensors.parameters.U8 > info.safetensors.total * 0.8); // 大半が整数の型
  const summary = api.summarizeModel(info);
  assert.equal(summary.quantized, true);
  assert.equal(summary.parameters, null);
  assert.equal(summary.mode, 'files');
  assert.equal(summary.basis, 'safetensors');
  assert.deepEqual(plain(summary.rows), [{ label: 'model', fileBytes: 5702746405, parts: 1, bytes: 5702746405 * 1.2 }]);
});

test('summarizeModel: safetensors の情報がなければ、ファイルサイズに切り替える', () => {
  const summary = api.summarizeModel(fixture('no-safetensors'));
  assert.equal(summary.parameters, null);
  assert.equal(summary.quantized, false);
  assert.equal(summary.mode, 'files');
  assert.equal(summary.basis, 'bin');
  assert.deepEqual(plain(summary.rows).map((row) => [row.label, api.formatBytes(row.bytes)]), [['model', '1.41 GB']]);
  assert.deepEqual(plain(summary.hub), { bytes: 1176355829, count: 1, formats: [{ format: 'bin', count: 1, bytes: 1176355829 }] });
});

test('summarizeModel: 型が混ざっていても、ほとんどが浮動小数点ならパラメータ数を使う', () => {
  // sentence-transformers/all-MiniLM-L6-v2 の実際の値(整数の型はごく一部)
  const summary = api.summarizeModel({ id: 'x/y', safetensors: { parameters: { I64: 512, F32: 22713216 }, total: 22713728 }, siblings: [] });
  assert.equal(summary.mode, 'precision');
  assert.equal(summary.parameters, 22713728);
  assert.deepEqual(plain(summary.types), ['F32', 'I64']);
  assert.equal(summary.rows[0].asPublished, true);
});

test('summarizeModel: 重みファイルがない、項目が欠けている応答でも落ちない', () => {
  for (const info of [
    { id: 'x/y' },
    { id: 'x/y', siblings: [{ rfilename: 'README.md', size: 10 }], safetensors: null, gguf: {} },
    { id: 'x/y', safetensors: { parameters: {}, total: 0 }, siblings: 'broken' },
    { id: 'x/y', safetensors: { total: 5 }, gguf: { total: 'many' } },
  ]) {
    const summary = api.summarizeModel(info);
    assert.equal(summary.mode, 'none');
    assert.equal(summary.parameters, null);
    assert.deepEqual(plain(summary.rows), []);
    assert.deepEqual(plain(summary.hub), { bytes: 0, count: 0, formats: [] });
  }
});

test('文言: 英語と日本語でキーがそろい、コードが使うキーはすべて定義されている', () => {
  const en = readJson('_locales/en/messages.json');
  const ja = readJson('_locales/ja/messages.json');
  assert.deepEqual(Object.keys(ja).sort(), Object.keys(en).sort());

  // 文中の $1 や $2(あとから値を差し込む場所)の数も、2言語で同じでなければならない
  const slots = (text) => (text.match(/\$\d/g) || []).sort().join();
  for (const key of Object.keys(en)) assert.equal(slots(ja[key].message), slots(en[key].message), key);

  const sources = ['popup.js', 'popup.html', 'manifest.json'].map(read).join('\n');
  for (const m of sources.matchAll(/\bt\('(\w+)'|data-i18n="(\w+)"|__MSG_(\w+)__/g)) {
    const key = m[1] || m[2] || m[3];
    assert.ok(en[key], `文言がありません: ${key}`);
  }
  // popup.js は理由ごとの文言を対応表から引くので、「引用符で囲まれて出てくるか」で使用を確かめる
  for (const key of Object.keys(en)) {
    assert.ok(new RegExp(`['"_]${key}['"_]`).test(sources), `使われていない文言です: ${key}`);
  }
});

test('popup.js: 対応表にある文言のキーは定義済みで、fetchModel が返す理由をすべて扱える', () => {
  const en = readJson('_locales/en/messages.json');
  const popup = read('popup.js');
  const table = (name) => popup.match(new RegExp(`const ${name} = \\{([^;]*)\\};`))[1];
  const values = (text) => [...text.matchAll(/'(\w+)'/g)].map((m) => m[1]);

  for (const key of [...values(table('ERROR_MESSAGES')), ...values(table('BASIS_MESSAGES'))]) assert.ok(en[key], key);
  for (const key of [...table('PRECISION_LABELS').matchAll(/detail: '(\w+)'/g)].map((m) => m[1])) assert.ok(en[key], key);

  const reasons = new Set([...read('estimate.js').matchAll(/reason: '(\w+)'/g)].map((m) => m[1]));
  assert.ok(reasons.size >= 5);
  for (const reason of reasons) assert.ok(new RegExp(`\\b${reason}: '`).test(table('ERROR_MESSAGES')), reason);
});

test('popup: Web 由来の文字列を HTML として解釈させる書き方を使っていない', () => {
  // 説明のコメントにはこれらの単語が出てくるので、コメントの行を除いてから調べる
  const code = read('popup.js').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code));
  // ポップアップが読み込むスクリプトは、同梱のファイルだけ
  const scripts = [...read('popup.html').matchAll(/<script[^>]*>/g)].map((m) => m[0]);
  assert.deepEqual(scripts, ['<script src="estimate.js">', '<script src="popup.js">']);
});

test('manifest: 参照しているファイルが存在し、権限は最小限で、説明文はストアの上限(132文字)以内', () => {
  const manifest = readJson('manifest.json');
  const files = [...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon), manifest.action.default_popup];
  for (const match of read('popup.html').matchAll(/(?:src|href)="([^"]+)"/g)) files.push(match[1]);
  for (const file of files) assert.ok(fs.existsSync(path.join(root, file)), `ありません: ${file}`);

  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['activeTab', 'storage']);
  // 公開 API は拡張からの呼び出しを許可しているので、サイトへのアクセス権限は要らない
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);

  for (const locale of ['en', 'ja']) {
    const messages = readJson(`_locales/${locale}/messages.json`);
    assert.ok(messages.extDescription.message.length <= 132, `${locale} の説明文が長すぎます`);
    assert.ok(messages.extName.message.length <= 75, `${locale} の名前が長すぎます`);
  }
});
