# 模型權重（不進 git）

此目錄放 **jevlike PII 脫敏微調頭**（約 3.06 MB）。凍結的 Hugging Face 編碼器（`hfl/chinese-roberta-wwm-ext`，約 400 MB）**不會**放進 git，執行時由 Hub 下載。

This folder holds the **PII mask checkpoint** only (~3.06 MB). The frozen encoder is **not** in git; `jevlike_serve.py` downloads it from Hugging Face Hub on first run.

## 已發布的 PII mask Release

| | |
|--|--|
| Tag | `jevlike-pii-mask-v5-conv-crf` |
| 頁面 | https://github.com/KLHA829/scam-detection-jev/releases/tag/jevlike-pii-mask-v5-conv-crf |
| 資產 | `jevlike_hf_pii_mask_v5_conv_crf.pt`（3208452 bytes，約 3.06 MB） |
| SHA-256 | `82a2f4154ee9576d846914358cb9e380c256e65ab3254dea7369bc5ace735fba` |

### 配套 V12.2 中英文語境姓名保護 ONNX 頭（自動下載）

| | |
|--|--|
| Tag | `jevlike-pii-name-guard-v122-onnx` |
| 頁面 | https://github.com/KLHA829/scam-detection-jev/releases/tag/jevlike-pii-name-guard-v122-onnx |
| 資產 | `jevlike_pii_name_guard_v122.onnx`（912333 bytes，約 0.87 MB） |
| SHA-256 | `063865f3a4dc01ff8d4778f08e167da0dab3f98e9958ee93bc1fc01aa84c801d` |

`scripts/download_pii_mask_ckpt.sh` 會一併下載並核對 `models/jevlike_pii_name_guard_v122.onnx`（除非設 `JEVLIKE_NAME_GUARD_ENABLED=false`）。它沿用已載入嘅凍結 `hfl/chinese-roberta-wwm-ext` 最後 4 層 `[MASK]` slot 平均向量，FP32 ONNX 推論 p95 延遲 0.044 ms，預設門檻 `0.98`。

上一個 fallback Release 仍然可用：`jevlike-pii-mask-v4-bio`（`jevlike_hf_pii_mask_v4_concat_perclass.pt`）。舊 pre-BIO attention head 已唔再支援。

```bash
scripts/download_pii_mask_ckpt.sh
```

預設寫入 `models/jevlike_hf_pii_mask.pt`；設咗 `JEVLIKE_MASK_CKPT` 就寫去嗰個路徑（相對路徑由 repo root 計）。腳本會核對 SHA-256。`JEVLIKE_CKPT_FORCE=1` 可以強制重下載。

`v5-conv-crf` 係 23-class Conv-MLP + Linear-Chain BioCRF（`head_type="bio_lora_crf"`，last-4-layer LN concat 3072-d -> 256-d residual Conv1d k=3 加 learned BioCRF transitions、`nfkc_zw_ws_emoji`、`window_fusion="center_logit"`、`context_tokens=128`、`temperature=3.9319`、`mask_threshold=0.35`），沿用凍結嘅 `hfl/chinese-roberta-wwm-ext`，需要 PR #376–#378 嘅 runtime 支援。公開 Release 嘅評估結果（synthetic evals only，唔係真實香港對話）：zero-exposure `blind_hk_v3_audit.jsonl`（120 rows，164 secrets）F1 0.9810、全遮 164/164（100%）、hard-neg clean 29/30（96.7%）；`blind_hk_holdout_v2` F1 0.9862；`ood_test` F1 0.9827、NLL 0.0366、ECE 0.0046、neg clean 193/193（100%）、cf_neg 45/45（100%）；`independent_hk_stress` F1 0.9888；grouped 5-fold CV（unseen families）0.9739 ± 0.0077（worst fold 0.9648）；metamorphic robustness：`emoji_noise` 0.9755、`whitespace_noise` 0.9351、`chunk_shift_48` 0.9659、`chunk_shift_95` 0.9391、`zero_width` 0.9940；`legit-messages.json`（322 rows）masked 119/322、ordinary non-name overmask 17/322（5.3%）。已知限制：訓練只係 synthetic 香港數據，真實廣東話 WhatsApp domain gap 仍然存在；公開場所街道地址、含姓氏嘅機構名、非出生日期嘅歷史日期仍可能被保守過度遮蓋；`jevlike-pii-mask-v4-bio` 保留作之前嘅 fallback Release；舊 pre-BIO attention head 已唔再支援。

**不要** 把 `hfl/chinese-roberta-wwm-ext` 編碼器（約 400 MB）commit 進 repo。第一次跑 `python jevlike_serve.py` 會寫入 Hugging Face cache（通常 `~/.cache/huggingface/`），Raspberry Pi 上可能要數分鐘。

## 編碼器 / Encoder

| 變數 | 預設 | 說明 |
|------|------|------|
| `JEVLIKE_ENCODER` | `hfl/chinese-roberta-wwm-ext` | 凍結 HF encoder id；須與訓練時一致 |
| `JEVLIKE_DEVICE` | `cpu` | Pi / 沒有 CUDA 的機器用 CPU |

檢查點只含 PII mask head（`state_dict` + `config`），不含 encoder 權重。

## Python 依賴檔案角色 / Requirements file roles

| 檔案 | 用途 |
|------|------|
| `requirements.txt` | PyTorch 路徑（macOS 13 / 開發 / 訓練）：`transformers`、`huggingface_hub`。CPU `torch` **唔喺呢個檔入面**，係前置條件：要先用 `pip install torch --index-url https://download.pytorch.org/whl/cpu` 另外安裝。 |
| `requirements-onnx.txt` | 匯出/開發路徑：`-r requirements.txt` 加 `onnxruntime`、`onnx`（同樣要先另外安裝 CPU `torch`，因為兩個檔都唔包含 `torch`）；第一次用嚟執行 `scripts/export_pii_mask_onnx.py` 產生 ONNX cache。 |
| `requirements-onnx-runtime.txt` | PyTorch-free 執行路徑：只裝 `onnxruntime`、`tokenizers`、`numpy`，用嚟 serve 已預先匯出嘅 ONNX cache（例如 `Dockerfile.mask` / Raspberry Pi runtime）；**唔會裝 `torch`**。 |

預先匯出 ONNX cache（開發機，需要 `requirements-onnx.txt`）：

```bash
python scripts/export_pii_mask_onnx.py \
  --checkpoint models/jevlike_hf_pii_mask.pt \
  --cache-dir ./onnx-cache
```

之後 runtime 只需設定 `JEVLIKE_ONNX_CACHE_DIR` 指向該 cache，並用 `requirements-onnx-runtime.txt`（或 `Dockerfile.mask`）即可啟動，唔需要安裝 PyTorch。Cache 未齊而環境又冇裝 `torch` 時，worker 會拒絕啟動並提示先掛載/匯出 cache，唔會靜默 fallback。

## 脫敏頭 / PII mask head

`POST /v1/mask` 只用 `models/jevlike_hf_pii_mask.pt`（或 `JEVLIKE_MASK_CKPT`）呢個 PII mask head。頭未載入或缺失時 worker 會拒絕啟動，bot 亦不會把原文送出去。識別字規則只係訓練標註同離線 stub，不會喺線上同頭的結果合併。`jevlike-pii-mask-v5-conv-crf` 係 Conv-MLP + BioCRF checkpoint；舊 `v4-bio` 係之前嘅 fallback Release；舊 pre-BIO attention head 已唔再支援。

下載已發佈 checkpoint（建議）：

```bash
scripts/download_pii_mask_ckpt.sh
```

或者自行訓練（CPU 得，會下載編碼器一次）：

```bash
# 喺 https://github.com/KLHA829/scam-detection-jev-lab checkout 入面跑
python scripts/train_pii_mask.py --output ../scam-detection-jev/models/jevlike_hf_pii_mask.pt
```

可用 `--init /path/to/existing_mask.pt` 從既有 `pii_mask` checkpoint 熱啟動微調。標註係合成句子：規則已識嘅電話／戶口，加上規則漏咗嘅「我叫」、中文數字電話、地址、出生日期、護照、到期日/CVV 同社交帳號。負例包括機構名、職銜、年份、淨係講「驗證碼」嘅句子、日常廣東話用字（例如屋企人、政府）、訂單/參考編號、日期、金額、禮貌句同英文 privacy warning。fixture 亦覆蓋 emoji、繁簡/中英混寫、line breaks、全半形、zero-width/Unicode digit 電話、長訊息 chunk boundary，以及地址大廈名同信用卡 CVV 邊界。

固定評估（需要已下載 encoder 同 mask checkpoint）：

```bash
# 喺 scam-detection-jev-lab checkout 入面跑
.venv/bin/python scripts/eval_pii_mask.py \
  --checkpoint ../scam-detection-jev/models/jevlike_hf_pii_mask.pt \
  --output /tmp/pii-mask-eval.json
```

訓練、評估工具同評估 fixture（`fixtures/pii-mask-eval.json`）都喺 scam-detection-jev-lab，覆蓋電話、姓名、OTP、證件、戶口、URL secret、地址、生日、護照、CVV、社交帳號、長訊息，同埋唔應該遮嘅日常句子。呢個唔係 366 則真實香港對話嘅數字。運行時唔再用規則補遮。模型標中「驗證碼」「小心」、FPS/PayMe/WhatsApp 呢類證據詞會被抹走，避免大模型睇唔到騙案字眼。權重檔已 gitignore，唔會進 repo。

## 原生平台手動啟動核對（Windows / macOS / Raspberry Pi）

> **注意 / Status:** 以下原生平台嘅首次啟動**未經自動 CI 實測**（CI 只覆蓋 Linux container 同離線 stub）。幫長者安裝之前，請由熟悉電腦嘅協助者親自跑一次。
> Native Windows, macOS, and Raspberry Pi startup is **unverified in CI**. Have an installer run these checks before handing the device to an older adult.

1. 下載模型 / Download checkpoint:
   - macOS / Raspberry Pi: `scripts/download_pii_mask_ckpt.sh`
   - Windows (Git Bash): `bash scripts/download_pii_mask_ckpt.sh`（若失敗，手動下載 `jevlike_hf_pii_mask_v5_conv_crf.pt` 到 `models/jevlike_hf_pii_mask.pt` 並核對上方 SHA-256）
2. 啟動 worker / Start worker（記得先 `export` / 設定 `JEVLIKE_MASK_CKPT`，因為 worker 唔會自動讀 `.env`）：
   - macOS / Raspberry Pi: `JEVLIKE_MASK_CKPT=models/jevlike_hf_pii_mask.pt .venv/bin/python jevlike_serve.py`
   - Windows (PowerShell): `$env:JEVLIKE_MASK_CKPT="models/jevlike_hf_pii_mask.pt"; .\.venv\Scripts\python.exe jevlike_serve.py`
   - 注意：`torch==2.12.1` CPU 喺 Linux 實測可載入 `hfl/chinese-roberta-wwm-ext`；較新嘅 torch 版本（例如 2.16）曾出現載入失敗。若環境唔相容，請改用 `requirements-onnx.txt` 或固定兼容嘅 CPU torch 版本。
3. 核對健康檢查 / Verify health:
   - 瀏覽器或 curl 打開 `http://127.0.0.1:8766/health`，應見到 `"ok": true` 同 `"pii_mask": true`。
4. 常見錯誤恢復 / Recovery:
   - **搵唔到模型 / Missing model**: 重新執行 `scripts/download_pii_mask_ckpt.sh` 或檢查 `JEVLIKE_MASK_CKPT` 路徑。
   - **模型或環境唔相容（或模型檔損壞） / Incompatible or corrupt model or runtime**:
     - macOS / Raspberry Pi / Windows (Git Bash): `JEVLIKE_CKPT_FORCE=1 scripts/download_pii_mask_ckpt.sh`
     - Windows (PowerShell): `$env:JEVLIKE_CKPT_FORCE="1"; bash scripts/download_pii_mask_ckpt.sh`（若無 Git Bash，手動重新下載 `jevlike_hf_pii_mask_v5_conv_crf.pt` 覆蓋並核對上方 SHA-256）
     - 若仍然報錯，重建 `.venv` 並安裝 `requirements-onnx.txt`（或兼容嘅 CPU torch）。

