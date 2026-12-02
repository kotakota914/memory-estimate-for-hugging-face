// 本物の Chrome に拡張機能を読み込み、実際に動かして確かめるスクリプト。
//
// 使い方:   node tools/check_in_chrome.mjs [--locale en] [--screenshots docs]
// 必要なもの: Google Chrome(場所が違うときは環境変数 CHROME_PATH で指定)と、インターネット接続
//
//   --locale en    : 英語の表示を確かめる。Chrome の表示言語はパソコンの設定で決まり、起動時に
//                    切り替えられないので、日本語の文言を抜いたコピーを読み込ませて英語にする
//   --screenshots  : 指定したフォルダにポップアップの画像を保存する
//
// 仕組み: Chrome を画面なし(ヘッドレス)で起動し、DevTools プロトコル(Chrome を外から操作する
// ための通信路)で「拡張を読み込む」「タブを開く」「アイコンを押す」「画面の状態を読む」を行う。
// ふだん使っている Chrome の設定とは別の、使い捨ての場所で動かす。追加のライブラリは使わない。
//
// 何が本物で、何が代役か:
//   - 拡張、Chrome、ポップアップ、Hugging Face の公開 API への通信は本物。
//   - タブに開く huggingface.co のページは、1か所を除いて中身が空の代役に差し替えている
//     (この拡張はタブの URL しか見ず、ページの中身は読まないため)。
//   - エラーや悪意のある応答の確認では、API の応答を偽物に差し替えている。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const screenshotDir = option('--screenshots');
const forcedLocale = option('--locale');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// 拡張の動作に必要なファイル。これだけを作業用の場所にコピーして読み込ませる。
const RUNTIME_FILES = ['manifest.json', 'estimate.js', 'popup.html', 'popup.js', 'popup.css', '_locales', 'icons'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, what, timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`時間切れ: ${what}`);
    await sleep(100);
  }
}

// ---------------------------------------------------------------------------
// Chrome との通信(JSON を 0 のバイトで区切ってやり取りする)
// ---------------------------------------------------------------------------
function connect(child) {
  const [writer, reader] = [child.stdio[3], child.stdio[4]];
  const pending = new Map();
  const handlers = new Set();
  let nextId = 1;
  let buffer = Buffer.alloc(0);
  reader.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0)) {
      const message = JSON.parse(buffer.subarray(0, end).toString('utf8'));
      buffer = buffer.subarray(end + 1);
      const waiting = pending.get(message.id);
      if (waiting) {
        pending.delete(message.id);
        clearTimeout(waiting.timer);
        if (message.error) waiting.reject(new Error(`${waiting.method}: ${message.error.message}`));
        else waiting.resolve(message.result);
      } else {
        for (const handler of handlers) handler(message);
      }
    }
  });
  return {
    send(method, params = {}, sessionId) {
      const id = nextId++;
      writer.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
      return new Promise((resolve, reject) => {
        // 返事が来ないまま固まらないよう、20秒で打ち切る
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method}: 返事がありません`));
        }, 20000);
        pending.set(id, { resolve, reject, method, timer });
      });
    },
    onEvent: (handler) => handlers.add(handler),
  };
}

// ---------------------------------------------------------------------------
// 準備: 拡張のコピーと、使い捨ての Chrome
// ---------------------------------------------------------------------------
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-estimate-check-'));
const extensionDir = path.join(workDir, 'extension');
fs.mkdirSync(extensionDir);
for (const file of RUNTIME_FILES) fs.cpSync(path.join(root, file), path.join(extensionDir, file), { recursive: true });
if (forcedLocale === 'en') fs.rmSync(path.join(extensionDir, '_locales/ja'), { recursive: true });

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition) });
  console.log(`${condition ? '✔' : '✖'} ${name}${condition || !detail ? '' : `\n    ${detail}`}`);
}

let finished = false;
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging', // 自動操作から拡張を読み込めるようにする(確認用の設定)
    `--user-data-dir=${path.join(workDir, 'profile')}`,
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }
);
chrome.on('exit', (code) => {
  if (!finished) {
    console.error(`Chrome が途中で終了しました(終了コード ${code})`);
    process.exit(1);
  }
});
const cdp = connect(chrome);

const pageErrors = [];
const interceptors = new Map(); // 通信を差し替えるときの処理(タブやポップアップごと)
cdp.onEvent((message) => {
  if (message.method === 'Runtime.exceptionThrown') {
    const details = message.params.exceptionDetails;
    pageErrors.push((details.exception && details.exception.description) || details.text);
  }
  if (message.method === 'Fetch.requestPaused' && interceptors.has(message.sessionId)) {
    interceptors.get(message.sessionId)(message.params, message.sessionId);
  }
});

async function attach(targetId) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  return sessionId;
}

async function evaluate(sessionId, expression) {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (exceptionDetails) throw new Error((exceptionDetails.exception && exceptionDetails.exception.description) || exceptionDetails.text);
  return result.value;
}

const listTargets = async (type) => (await cdp.send('Target.getTargets', type ? { filter: [{ type }] } : {})).targetInfos;

// 止めた通信に、決めた中身で返事をする
function fulfill(sessionId, requestId, status, headers, body) {
  return cdp.send(
    'Fetch.fulfillRequest',
    {
      requestId,
      responseCode: status,
      responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })),
      body: Buffer.from(body).toString('base64'),
    },
    sessionId
  );
}

// タブを開く。ページの中身は代役に差し替えるが、URL は本物と同じになる。
// standIn に false を渡すと、差し替えずに本物のページを読み込む。
async function openTab(url, standIn = true) {
  const before = (await listTargets('tab')).map((target) => target.targetId);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const session = await attach(targetId);
  if (standIn) {
    interceptors.set(session, (params, sessionId) =>
      fulfill(sessionId, params.requestId, 200, { 'Content-Type': 'text/html; charset=utf-8' }, '<!doctype html><title>stand-in</title><p>stand-in page</p>')
    );
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, session);
  }
  await cdp.send('Page.enable', {}, session);
  await cdp.send('Page.navigate', { url }, session);
  const loaded = standIn ? `document.title === 'stand-in'` : `location.hostname === 'huggingface.co' && document.readyState !== 'loading'`;
  await waitFor(() => evaluate(session, loaded).catch(() => false), `タブを開く ${url}`, 40000);
  const tabTargetId = (await listTargets('tab')).map((target) => target.targetId).find((id) => !before.includes(id));
  return { targetId, session, tabTargetId, url: await evaluate(session, 'location.href') };
}

// ポップアップの状態を、まとめて1つのオブジェクトとして読み出す
const READ_STATE = `(() => {
  const $ = (id) => document.getElementById(id);
  // hidden 属性ではなく、実際に画面に場所を取っているかで「表示されている」を判断する
  const visible = (node) => Boolean(node) && node.getClientRects().length > 0;
  const textOf = (node) => (visible(node) ? node.textContent : null);
  const part = (row, name) => (row.querySelector('.' + name) ? row.querySelector('.' + name).textContent : null);
  return {
    stale: Boolean(window.__stale),
    heading: document.querySelector('h1').textContent,
    memoryLabel: document.querySelector('#memory span').textContent,
    memory: $('memoryInput').value,
    hint: textOf($('hint')),
    status: textOf($('status')),
    statusIsError: $('status').classList.contains('error'),
    result: !visible($('result')) ? null : {
      id: $('modelId').textContent,
      gated: textOf($('gated')),
      gatedNote: textOf($('gatedNote')),
      parameters: $('parameters').textContent,
      hubTotal: $('hubTotal').textContent,
      hubFormats: $('hubFormats').textContent,
      rows: [...document.querySelectorAll('#rows li')].map((row) => ({
        name: part(row, 'name'), detail: part(row, 'detail'), size: part(row, 'size'), verdict: part(row, 'verdict'),
        fits: row.querySelector('.verdict') ? row.querySelector('.verdict').classList.contains('fits') : null,
      })),
      basis: textOf($('basis')),
      enterMemory: textOf($('enterMemory')),
    },
    apiCalls: performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/api/models/')).length,
    pwned: document.body.dataset.pwned || null,
    injected: document.querySelectorAll('body img, body b, body script:not([src])').length,
    overflowsSideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    width: Math.ceil(document.body.getBoundingClientRect().width),
    height: Math.ceil(document.body.getBoundingClientRect().height),
  };
})()`;

const isSettled = (state) => !state.stale && (state.hint || state.statusIsError || state.result);
const readSettled = (session, what) =>
  waitFor(async () => {
    const state = await evaluate(session, READ_STATE).catch(() => null);
    return state && isSettled(state) ? state : null;
  }, what);

let extensionId;
const popupTargets = async () => (await listTargets()).filter((target) => target.url === `chrome-extension://${extensionId}/popup.html`);
async function closePopups() {
  for (const target of await popupTargets()) await cdp.send('Target.closeTarget', { targetId: target.targetId }).catch(() => {});
  await waitFor(async () => (await popupTargets()).length === 0, 'ポップアップを閉じる');
}

// ツールバーのアイコンを押す(そのタブに activeTab が与えられ、本物のポップアップが開く)
async function clickIcon(tab) {
  await closePopups();
  await cdp.send('Page.bringToFront', {}, tab.session);
  // 開いた直後のタブは、まだ窓に取り付けられていないことがある。その場合だけ少し待ってやり直す
  for (let attempt = 1; ; attempt++) {
    try {
      await cdp.send('Extensions.triggerAction', { id: extensionId, targetId: tab.tabTargetId });
      break;
    } catch (error) {
      if (attempt === 5 || !/not attached to a browser window/.test(error.message)) throw error;
      await sleep(300);
    }
  }
  const target = await waitFor(async () => (await popupTargets())[0], `ポップアップが開く ${tab.url}`);
  const session = await attach(target.targetId);
  return { session, targetId: target.targetId, state: await readSettled(session, `ポップアップの表示 ${tab.url}`) };
}

// ポップアップの入力欄に、キーボードで打ったのと同じように値を入れる
const typeMemory = (session, value) =>
  evaluate(session, `(() => { const input = document.getElementById('memoryInput'); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);

// API の応答を偽物に差し替えたうえで、ポップアップを読み込み直す
async function reloadWithFakeApi(popup, respond) {
  interceptors.set(popup.session, respond);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://huggingface.co/api/*' }] }, popup.session);
  await evaluate(popup.session, 'window.__stale = true');
  await cdp.send('Page.reload', {}, popup.session);
  return readSettled(popup.session, '差し替えた応答での表示');
}
const CORS = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
const fakeJson = (status, body) => (params, sessionId) => fulfill(sessionId, params.requestId, status, CORS, JSON.stringify(body));

// 画像を撮る。本物のポップアップの窓は大きさや倍率を指定して撮れないので、同じ popup.html を
// タブとして開いて撮る。タブとして開くと「いま見ているタブ」が自分自身になってしまうため、
// その問い合わせ(chrome.tabs.query)だけ、指定した URL を返すように差し替えている。
// 文言、保存領域、公開 API への通信は本物のまま。
async function saveScreenshot(modelUrl, memory, scheme, locale) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const session = await attach(targetId);
  await cdp.send('Page.enable', {}, session);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `chrome.tabs.query = async () => [{ url: ${JSON.stringify(modelUrl)} }];` }, session);
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] }, session);
  // deviceScaleFactor: 2 = 縦横2倍の細かさで撮る(高精細な画面でもぼやけないように)
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 368, height: 600, deviceScaleFactor: 2, mobile: false }, session);
  await cdp.send('Page.navigate', { url: `chrome-extension://${extensionId}/popup.html` }, session);
  await readSettled(session, '撮影用の表示');
  await typeMemory(session, memory);
  await sleep(300);
  const { width, height } = await evaluate(session, READ_STATE);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 1 } }, session);
  const file = path.resolve(screenshotDir, `popup-${scheme}-${locale}.png`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  await cdp.send('Target.closeTarget', { targetId });
  console.log(`  画像を保存: ${path.relative(process.cwd(), file)}(${width}x${height})`);
}

// ---------------------------------------------------------------------------
// 確認の本体
// ---------------------------------------------------------------------------
let exitCode = 1;
try {
  const { product } = await cdp.send('Browser.getVersion');
  ({ id: extensionId } = await cdp.send('Extensions.loadUnpacked', { path: extensionDir }));
  check(`拡張機能として ${product} に読み込める`, /^[a-p]{32}$/.test(extensionId), extensionId);

  // 1. ポップアップをタブとして直接開く(どのページの上でもない状態)-----------------
  const { targetId: plainTarget } = await cdp.send('Target.createTarget', { url: `chrome-extension://${extensionId}/popup.html` });
  const plain = await attach(plainTarget);
  const plainState = await readSettled(plain, 'ポップアップ単体の表示');
  const uiLanguage = await evaluate(plain, 'chrome.i18n.getUILanguage()');
  const locale = forcedLocale || (uiLanguage.startsWith('ja') ? 'ja' : 'en');
  const messages = JSON.parse(fs.readFileSync(path.join(root, `_locales/${locale}/messages.json`), 'utf8'));
  const text = (key, ...values) => values.reduce((message, value, index) => message.replace(`$${index + 1}`, value), messages[key].message);
  console.log(`  (Chrome の表示言語: ${uiLanguage} → ${locale} の文言で照合)`);

  const manifest = await evaluate(plain, 'chrome.runtime.getManifest()');
  check('拡張の名前と説明が、言語に合わせて表示される', manifest.name === text('extName') && manifest.description === text('extDescription'), manifest.description);
  const granted = await evaluate(plain, 'chrome.permissions.getAll()');
  check('持っている権限は activeTab と storage だけで、サイトへのアクセス権限はない',
    JSON.stringify(granted.permissions.sort()) === '["activeTab","storage"]' && granted.origins.length === 0, JSON.stringify(granted));
  check('モデルページの上でなければ、案内文だけを出し、通信しない',
    plainState.hint === text('openModelHint') && !plainState.result && !plainState.status && plainState.apiCalls === 0 && plainState.heading === text('extName') && plainState.memoryLabel === text('memoryLabel'),
    JSON.stringify(plainState));
  await cdp.send('Target.closeTarget', { targetId: plainTarget });

  // 2. モデルページ以外でアイコンを押す ------------------------------------------
  for (const url of [
    'https://huggingface.co/datasets/rajpurkar/squad',
    'https://huggingface.co/spaces/some-org/some-space',
    'https://huggingface.co/docs/transformers/index',
    'https://huggingface.co/blog',
    'https://huggingface.co/settings/tokens',
    'https://example.com/openai-community/gpt2',
  ]) {
    const tab = await openTab(url);
    const { state } = await clickIcon(tab);
    check(`モデルページ以外(${new URL(url).host}${new URL(url).pathname}): 案内文を出し、通信しない`,
      state.hint === text('openModelHint') && !state.result && !state.status && state.apiCalls === 0, JSON.stringify(state));
    await cdp.send('Target.closeTarget', { targetId: tab.targetId });
  }

  // 3. モデルページでアイコンを押す(公開 API への通信は本物)-----------------------
  const gpt2Tab = await openTab('https://huggingface.co/openai-community/gpt2');
  let popup = await clickIcon(gpt2Tab);
  let result = popup.state.result;
  check('safetensors の情報があるモデル: ホスト権限なしで API を呼べて、パラメータ数が出る',
    result && result.id === 'openai-community/gpt2' && result.parameters === '137M (F32)' && popup.state.apiCalls === 1 && result.gated === null && result.gatedNote === null && result.basis === null,
    JSON.stringify(popup.state));
  check('精度ごとの見積もりが 4 行並ぶ(fp32 / fp16 / 8-bit / 4-bit)',
    result && JSON.stringify(result.rows.map((row) => [row.name, row.detail, row.size])) ===
      JSON.stringify([
        ['fp32', `${text('precFp32')} · ${text('asPublished')}`, '658 MB'],
        ['fp16', text('precFp16'), '329 MB'],
        ['8-bit', text('precInt8'), '164 MB'],
        ['4-bit', text('precInt4'), '82.2 MB'],
      ]),
    result && JSON.stringify(result.rows));
  check('Hub 上の重みファイルの合計と、形式ごとの内訳が出る',
    result && /^[\d.]+ GB/.test(result.hubTotal) && result.hubFormats.startsWith('safetensors 548 MB · bin 548 MB · ' + text('otherFormats')),
    result && `${result.hubTotal} / ${result.hubFormats}`);
  check('メモリ量が未入力のうちは判定を出さず、入力を促す',
    result && result.rows.every((row) => row.verdict === null) && result.enterMemory === text('enterMemory') && popup.state.memory === '');

  // メモリ量を入力する
  await typeMemory(popup.session, '0.2');
  let state = await evaluate(popup.session, READ_STATE);
  check('メモリ量を入れると、行ごとに「収まる/収まらない」が出る',
    JSON.stringify(state.result.rows.map((row) => [row.verdict, row.fits])) ===
      JSON.stringify([[`✕ ${text('tooBig')}`, false], [`✕ ${text('tooBig')}`, false], [`✓ ${text('fits')}`, true], [`✓ ${text('fits')}`, true]]) && state.result.enterMemory === null,
    JSON.stringify(state.result.rows));
  check('メモリ量はこの端末の保存領域(storage.local)に保存され、同期用の領域には入らない',
    JSON.stringify(await evaluate(popup.session, 'chrome.storage.local.get(null)')) === '{"memoryGb":0.2}' &&
      JSON.stringify(await evaluate(popup.session, 'chrome.storage.sync.get(null)')) === '{}');
  await typeMemory(popup.session, '');
  state = await evaluate(popup.session, READ_STATE);
  check('入力を消すと、判定も保存した値も消える',
    state.result.rows.every((row) => row.verdict === null) && JSON.stringify(await evaluate(popup.session, 'chrome.storage.local.get(null)')) === '{}');
  await typeMemory(popup.session, '16');

  // 組織名のない古い URL(API が正式な ID へ転送する)
  const legacyTab = await openTab('https://huggingface.co/gpt2/tree/main');
  popup = await clickIcon(legacyTab);
  check('組織名のない古い形式の URL: API の転送に従い、正式な ID で表示される。前回のメモリ量も復元される',
    popup.state.result && popup.state.result.id === 'openai-community/gpt2' && popup.state.memory === '16' && popup.state.result.rows.every((row) => row.fits === true),
    JSON.stringify(popup.state));

  // 代役ではない、本物の Hugging Face のページ(古い URL は、サイト側が正式な URL へ転送する)
  const realTab = await openTab('https://huggingface.co/gpt2', false);
  popup = await clickIcon(realTab);
  check(`本物のモデルページ(${realTab.url.replace('https://', '')})の上でも、同じように表示される`,
    realTab.url === 'https://huggingface.co/openai-community/gpt2' && popup.state.result && popup.state.result.id === 'openai-community/gpt2' && popup.state.result.rows.length === 4 && popup.state.apiCalls === 1,
    JSON.stringify({ url: realTab.url, state: popup.state }));
  await cdp.send('Target.closeTarget', { targetId: realTab.targetId });

  // 利用申請が必要なモデル
  const gatedTab = await openTab('https://huggingface.co/meta-llama/Llama-3.1-8B-Instruct');
  popup = await clickIcon(gatedTab);
  result = popup.state.result;
  check('利用申請が必要(gated)なモデル: その旨を表示しつつ、見積もりも出る',
    result && result.gated === text('gated') && result.gatedNote === text('gatedNote') && result.parameters === '8.03B (BF16)' &&
      JSON.stringify(result.rows.map((row) => [row.name, row.size, row.fits])) === JSON.stringify([['fp32', '38.5 GB', false], ['fp16', '19.3 GB', false], ['8-bit', '9.64 GB', true], ['4-bit', '4.82 GB', true]]) &&
      result.rows[1].detail === `${text('precFp16')} · ${text('asPublished')}`,
    JSON.stringify(popup.state));
  check('ポップアップは横にはみ出さず、Chrome の上限(幅 800 / 高さ 600)に収まる', popup.state.width === 368 && popup.state.height <= 600 && !popup.state.overflowsSideways, `${popup.state.width}x${popup.state.height}`);

  // GGUF だけのリポジトリ
  const ggufTab = await openTab('https://huggingface.co/bartowski/Meta-Llama-3.1-8B-Instruct-GGUF');
  popup = await clickIcon(ggufTab);
  await typeMemory(popup.session, '6');
  state = await evaluate(popup.session, READ_STATE);
  result = state.result;
  const q4 = result && result.rows.find((row) => row.name === 'Q4_K_M');
  const q8 = result && result.rows.find((row) => row.name === 'Q8_0');
  check('GGUF だけのリポジトリ: パラメータ数が出て、ファイルごとに短い名前で見積もりと判定が並ぶ',
    result && result.parameters === '8.03B' && result.rows.length >= 10 && result.basis === text('basisGguf') && result.gated === null && result.gatedNote === null &&
      q4 && q4.size === '5.90 GB' && q4.detail === text('fileSize', '4.92 GB') && q4.fits === true && q8 && q8.size === '10.2 GB' && q8.fits === false,
    JSON.stringify(result));
  check('行数が多くても、ポップアップは Chrome の上限(高さ 600)に収まる', state.width === 368 && state.height <= 600 && !state.overflowsSideways, `${state.width}x${state.height}`);
  await typeMemory(popup.session, '16');

  // 量子化済みのリポジトリ
  const quantizedTab = await openTab('https://huggingface.co/unsloth/llama-3-8b-bnb-4bit');
  popup = await clickIcon(quantizedTab);
  result = popup.state.result;
  check('量子化済みのリポジトリ: パラメータ数を使わず、ファイルサイズから見積もる',
    result && result.parameters === text('parametersUnknown') && result.basis === text('basisQuantized') && result.rows.length === 1 && result.rows[0].size === '6.84 GB' && result.rows[0].detail === text('fileSize', '5.70 GB') && result.hubTotal === text('hubOneFile', '5.70 GB'),
    JSON.stringify(result));

  // safetensors の情報がないモデル
  const noInfoTab = await openTab('https://huggingface.co/facebook/fasttext-language-identification');
  popup = await clickIcon(noInfoTab);
  result = popup.state.result;
  check('safetensors の情報がないモデル: ファイルサイズに切り替え、その理由を表示する',
    result && result.parameters === text('parametersUnknown') && result.basis === text('basisNoParameters') && result.rows.length === 1 && result.rows[0].size === '1.41 GB',
    JSON.stringify(result));

  // 存在しないモデル
  const missingTab = await openTab('https://huggingface.co/no-such-org/no-such-model-xyz');
  popup = await clickIcon(missingTab);
  check('存在しないモデル: 落ちずに理由を表示する', popup.state.status === text('errorNotFound') && popup.state.statusIsError && !popup.state.result, JSON.stringify(popup.state));

  // 4. API の応答を偽物に差し替えて、失敗時の表示を確かめる ------------------------
  popup = await clickIcon(gpt2Tab);
  state = await reloadWithFakeApi(popup, fakeJson(429, { error: 'Too Many Requests' }));
  check('アクセス制限(429)のとき: 待つように案内する', state.status === text('errorRateLimited') && !state.result, JSON.stringify(state.status));
  state = await reloadWithFakeApi(popup, fakeJson(503, { error: 'Service Unavailable' }));
  check('サーバーのエラー(503)のとき: 状態コードつきで案内する', state.status === text('errorServer', '503') && !state.result, JSON.stringify(state.status));
  state = await reloadWithFakeApi(popup, (params, sessionId) => fulfill(sessionId, params.requestId, 200, { ...CORS, 'Content-Type': 'text/html' }, '<html>maintenance</html>'));
  check('JSON ではない応答のとき: 読み取れない旨を表示する', state.status === text('errorBadResponse') && !state.result, JSON.stringify(state.status));
  state = await reloadWithFakeApi(popup, (params, sessionId) => cdp.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'InternetDisconnected' }, sessionId));
  check('通信できないとき: 接続の確認を促す', state.status === text('errorNetwork') && !state.result, JSON.stringify(state.status));
  state = await reloadWithFakeApi(popup, fakeJson(200, { id: 'some-org/empty', siblings: [{ rfilename: 'README.md', size: 10 }] }));
  check('重みファイルのないリポジトリ: その旨を表示する', state.result && state.result.basis === text('noWeights') && state.result.rows.length === 0 && state.result.enterMemory === null, JSON.stringify(state.result));

  // 5. 悪意のある文字列が入った応答 ----------------------------------------------
  const XSS = '<img src=x onerror="document.body.dataset.pwned=1"><b>bold</b>';
  state = await reloadWithFakeApi(popup, fakeJson(200, {
    id: XSS,
    gated: 'manual',
    siblings: [
      { rfilename: `${XSS}-Q4.gguf`, size: 2e9 },
      { rfilename: `${XSS}-Q8.gguf`, size: 4e9 },
    ],
  }));
  await sleep(300);
  state = await evaluate(popup.session, READ_STATE);
  check('応答に仕込まれた HTML は実行されず、文字として表示される',
    state.pwned === null && state.injected === 0 && state.result && state.result.id === XSS && state.result.rows.length === 2 && state.result.rows[0].name === 'Q4',
    JSON.stringify(state));

  // 6. 画像の保存(--screenshots を付けたときだけ)----------------------------------
  if (screenshotDir) {
    // 見本なので、収まる行と収まらない行の両方が見えるメモリ量にしている
    if (locale === 'en') await saveScreenshot('https://huggingface.co/meta-llama/Llama-3.1-8B-Instruct', '16', 'light', locale);
    else await saveScreenshot('https://huggingface.co/bartowski/Meta-Llama-3.1-8B-Instruct-GGUF', '4', 'dark', locale);
  }

  // 7. スクリプトのエラーが出ていないこと ------------------------------------------
  check('どの画面でもスクリプトのエラーが起きていない', pageErrors.length === 0, pageErrors.join('\n    '));

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length} 項目中 ${results.length - failed.length} 項目が合格`);
  exitCode = failed.length ? 1 : 0;
} catch (error) {
  console.error('\n途中で止まりました:', error.message);
} finally {
  finished = true;
  chrome.kill();
  await sleep(300);
  fs.rmSync(workDir, { recursive: true, force: true });
}
process.exit(exitCode);
