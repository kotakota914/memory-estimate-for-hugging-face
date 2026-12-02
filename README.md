# Memory Estimate for Hugging Face

**English** | [日本語](README.ja.md)

A small Chrome extension that answers one question on a Hugging Face model page: **will this model fit in my memory?**
Click the icon and the popup shows the parameter count, a rough estimate of the memory needed to load the model at four precisions, and whether each one fits in the memory you have.

<p>
  <img src="docs/popup-light-en.png" alt="Popup in light theme (English)" width="340">
  <img src="docs/popup-dark-ja.png" alt="Popup in dark theme (Japanese)" width="340">
</p>

<sub>Screenshots show real data from the public API, taken in December 2026.</sub>

> **Unofficial.** This project is not affiliated with, endorsed by, or sponsored by Hugging Face. "Hugging Face" is a trademark of its owner.

**Status:** v0.1.0, an early version. Not yet published on the Chrome Web Store. Install it from source (see below).

## Why

A model page tells you the parameter count and the file sizes, but not the thing you actually want to know before a multi-gigabyte download: whether the model will load on your machine.
Working it out by hand means remembering how many bytes a parameter takes at each precision, and repeating the arithmetic for every model you look at.

This extension does that arithmetic for you and compares the result with the memory you have.

## Features

- **Estimate at four precisions.** fp32, fp16, 8-bit, and 4-bit, calculated from the parameter count. The precision the repository is published in is marked.
- **Fits or too big.** Enter your memory once (in GB). Every row then shows "Fits" or "Too big".
- **GGUF repositories.** Each GGUF file is listed with its own estimate, so you can see which quantization fits.
- **Falls back to file size.** When the Hub has no usable parameter count (no safetensors metadata, or an already quantized repository), the estimate comes from the size of the weight files, and the popup says so.
- **Weight files on the Hub.** Total size and number of weight files, with a breakdown by format.
- **Clear reasons when it cannot help.** Not a model page, model not found or private, rate limited, or offline: each has its own message.
- **English and Japanese UI.** The language follows your browser setting.
- **Light and dark themes.** The popup follows your system theme.
- **No account, no API key, no tracking.** It only calls the public Hugging Face API, and only when you click the icon.

## Install from source

1. Download this repository: click **Code → Download ZIP** and unzip it, or run `git clone https://github.com/kotakota914/memory-estimate-for-hugging-face.git`.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the repository folder (the one that contains `manifest.json`).

Requires Chrome 110 or later.

## Usage

1. Open a model page, for example `https://huggingface.co/<org>/<model>`. Any tab of the model works (Files, Community, and so on).
2. Click the extension icon.
3. Enter your memory in GB: the VRAM of your GPU if you run on a GPU, otherwise your RAM. It is saved on this device.
4. Read the rows. Each one shows the estimated memory and whether it fits.

On other pages (datasets, Spaces, docs, settings, and other sites) the popup only shows a short hint and makes no request.

## How the estimate is calculated

```
estimated memory = parameters × bytes per parameter × 1.2
```

| Row | Bytes per parameter | Meaning |
|---|---|---|
| fp32 | 4 | 32-bit floating point, full precision |
| fp16 | 2 | 16-bit floating point (also bf16) |
| 8-bit | 1 | Weights quantized to 8 bits |
| 4-bit | 0.5 | Weights quantized to 4 bits |

Example: Llama 3.1 8B Instruct has 8,030,261,248 parameters. At fp16 that is 8,030,261,248 × 2 × 1.2 ≈ 19.3 GB.

When the estimate comes from files instead, it is `file size × 1.2`. That happens in three cases:

- **GGUF repositories.** One row per GGUF file. Split files (`-00001-of-00003`) are added together.
- **Already quantized repositories.** Quantized weights are stored packed into integers, so the Hub's count of stored values is no longer the number of parameters. The extension detects this (less than 90% of the stored values are floating point) and uses the file size.
- **No safetensors metadata.** For example, repositories that only ship `.bin` files.

Please read the numbers with these points in mind:

- **This is a rough guide, not a measurement.** The factor 1.2 is a rule-of-thumb margin on top of the size of the weights. It was not derived from measurements in this project.
- **Working memory during inference is not included.** Context length, batch size, and image resolution all add memory on top of the weights. A model that "fits" by a small margin may still run out of memory in use.
- **1 GB means 1,000,000,000 bytes**, the same unit the Hugging Face site uses for file sizes. A machine sold as "16 GB" actually holds about 17.2 billion bytes, so the verdict errs slightly on the safe side.
- **The 8-bit and 4-bit rows are theoretical.** Real quantization libraries keep some layers at higher precision, so actual use is somewhat higher.

## How it works

```mermaid
flowchart LR
  T["Current tab<br/>(URL only)"]
  P["Popup<br/>popup.js"]
  E["estimate.js"]
  A["Hugging Face<br/>public API"]
  S[("chrome.storage.local")]

  T -- "1. URL, on icon click" --> P
  P -- "2. request model info" --> A
  A -- "3. parameter count and file sizes" --> P
  P -- "4. calculate" --> E
  S -- "your memory size" --> P
```

| File | Role |
|---|---|
| `manifest.json` | Declares the extension: name, permissions, and which file does what. |
| `estimate.js` | Pure functions: URL parsing, the API call, the estimate, and number formatting. No access to the page or to storage, so it can be tested as is. |
| `popup.html` / `popup.js` / `popup.css` | The popup: the memory input and the result. |
| `_locales/` | UI text in English and Japanese. |
| `tests/` | Automated tests, with shortened copies of real API responses in `tests/fixtures/`. |
| `tools/check_in_chrome.mjs` | Loads the extension into a real Chrome and checks it end to end. |
| `tools/make_icons.py` | Regenerates the icons. Pure Python, no dependencies. |

The data comes from one request to `https://huggingface.co/api/models/<id>?blobs=true`. The response includes the parameter count per data type (`safetensors`), the parameter count of GGUF files (`gguf.total`), and the size of every file (`siblings[].size`).

## Design decisions

- **Public API instead of reading the page.** The page layout changes without notice; the API is the same data in a documented shape. It also means the extension never touches page content.
- **No host permissions.** The API allows cross-origin requests from extensions (it answers with an `Access-Control-Allow-Origin` header for a `chrome-extension://` origin), so the popup can call it with no site access at all. This was checked with `curl` and in a real Chrome.
- **`activeTab` instead of a content script.** The extension needs the URL of the current tab only at the moment you click the icon. `activeTab` gives exactly that, with no standing access to any site.
- **No cookies.** The request is sent with `credentials: 'omit'`, so it is not tied to your Hugging Face account. The price is that private models are not supported.
- **File size when the parameter count cannot be trusted.** For a 4-bit quantized repository the Hub reports more than 8 billion stored values where the file is 5.7 GB. Multiplying that count by bytes per parameter would be wrong, so the extension switches to file size and says so.
- **Memory size in `storage.local`, not `storage.sync`.** The amount of memory belongs to a device. Syncing it to your other computers would give wrong verdicts there.
- **`textContent`, never `innerHTML`.** Model and file names come from the web, so they are inserted as plain text and cannot be interpreted as HTML.
- **No build step, no dependencies.** Plain JavaScript, HTML, and CSS. What is in the repository is exactly what runs.

## Permissions

| Permission | Why it is needed |
|---|---|
| `activeTab` | Read the URL of the current tab, only when you click the extension icon, to find out which model you are looking at. |
| `storage` | Save the memory size you entered. |

The extension requests no host permissions and has no content script, so it has no standing access to any website and never reads page content.

## Privacy

- The extension collects no personal data and has no analytics.
- It makes one kind of network request: when you click the icon on a model page, it asks `huggingface.co` for the public information about that model. The request contains the model ID and nothing else from you. No cookies are sent.
- Like any request, it reaches Hugging Face from your IP address, the same as when you view the page.
- The memory size you enter is stored in `chrome.storage.local` on your device. It is not synced and not sent anywhere.
- On pages that are not model pages, the extension makes no request.

## Development

No install step is needed. The tests use only what ships with Node.js (version 18 or later).

```bash
node --test
```

The tests cover URL parsing, the estimate, number formatting, the handling of API responses (success, not found, rate limit, server error, broken response, network failure), consistency between the two locale files, and the files and permissions declared in the manifest. The fixtures are real API responses from December 2026, shortened to the fields the extension uses.

To check the extension in a real Chrome (needs Google Chrome and an internet connection):

```bash
node tools/check_in_chrome.mjs
```

What has been checked so far:

| Check | How |
|---|---|
| Logic and configuration | 24 automated tests |
| Shape of the API response | `curl` against the live API in December 2026: models with safetensors metadata, without it, GGUF-only, already quantized, gated, and a nonexistent ID |
| Cross-origin access | `curl` with a `chrome-extension://` origin, and the real extension calling the live API with no host permissions |
| Real extension in Chrome | `tools/check_in_chrome.mjs`, 33 checks in Chrome 158: loaded as an unpacked extension into a headless Chrome with a temporary profile, toolbar icon clicked through the DevTools protocol, live API. Run with the Japanese UI and with the English UI |
| Error and hostile responses | Same script, with the API response replaced: 429, 503, non-JSON, offline, no weight files, and HTML inside model and file names |
| Manifest | Accepted by Chrome 158 when packing the extension |

What has **not** been checked:

- **Everyday use in a normal Chrome window.** All checks ran in headless Chrome driven by a script. Nobody has yet clicked through it by hand in a regular window.
- **Accuracy against measured memory use.** The estimates were not compared with the memory real models take when loaded.
- **English UI on an English system.** The English run used a copy of the extension with the Japanese locale removed, on a Japanese system.
- **Chrome versions other than 158.** The manifest declares Chrome 110 as the minimum, but older versions were not tried.

To build a ZIP for the Chrome Web Store (only the files the extension needs at run time):

```bash
mkdir -p dist && zip -r dist/memory-estimate-for-hugging-face-0.1.0.zip manifest.json estimate.js popup.html popup.js popup.css _locales icons
```

To regenerate the icons:

```bash
python3 tools/make_icons.py
```

## Known limitations

- **Estimates only.** See [How the estimate is calculated](#how-the-estimate-is-calculated).
- **Private models are not supported.** The extension sends no credentials. The API also answers a missing model and a private one the same way, so the popup cannot tell you which it is.
- **The parameter count is used as the Hub reports it.** For pipelines made of several models (image generation, for example), the Hub's count may cover only part of the pipeline.
- **Adapters show only themselves.** For a LoRA adapter the popup shows the adapter's size, not the base model it needs.
- **The Hub total counts every weight file.** Many repositories store the same weights in several formats, so the total is larger than what you would download. The breakdown by format is there to help.
- **In GGUF repositories, every GGUF file gets a row**, including auxiliary files such as vision projectors.
- **One request per click.** Hugging Face limits anonymous API calls (500 per 5 minutes when checked in December 2026). Normal use stays far below that.
- **Depends on the shape of the API response.** If Hugging Face changes it, the extension will need an update.

## Related tools

This is not the only tool for the job. As of December 2026:

- Hugging Face itself shows a hardware compatibility panel on model pages that offer GGUF or MLX files. It uses hardware you save in your Hugging Face settings.
- Several extensions on the Chrome Web Store estimate VRAM or check GGUF compatibility. Some of them add badges or cards to the page itself.

What this extension does differently: it adds nothing to the page and holds no site permissions, it also covers models published as safetensors (not only GGUF), it needs no account or saved hardware profile, and the formula is written down above. I have not compared the accuracy of the estimates with those tools.

## Roadmap

- Chrome Web Store release
- Context length in the estimate for GGUF models
- Named presets for more than one device (for example, laptop RAM and desktop VRAM)

## License

[MIT](LICENSE)
