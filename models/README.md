# 模型權重（不進 git）

此目錄放 **jevlike PII 脫敏微調頭**（約 280 KB）。凍結的 Hugging Face 編碼器（`hfl/chinese-roberta-wwm-ext`，約 400 MB）**不會**放進 git，執行時由 Hub 下載。

This folder holds the **PII mask checkpoint** only (~280 KB). The frozen encoder is **not** in git; `jevlike_serve.py` downloads it from Hugging Face Hub on first run.

## 已發布的 PII mask Release

| | |
|--|--|
| Tag | `jevlike-pii-mask-v4-bio` |
| 頁面 | https://github.com/KLHA829/scam-detection-jev/releases/tag/jevlike-pii-mask-v4-bio |
| 資產 | `jevlike_hf_pii_mask_v4_concat_perclass.pt`（285925 bytes，約 280 KB） |
| SHA-256 | `0b4a63642b81ee3421d9d67f029c84554c43fb8467c31fbc80612e85041efb38` |

上一個 `AttentionHead` fallback Release 仍然可用：`jevlike-pii-mask-hn2`（`jevlike_hf_pii_mask_hn2.pt`）。

```bash
scripts/download_pii_mask_ckpt.sh
```

預設寫入 `models/jevlike_hf_pii_mask.pt`；設咗 `JEVLIKE_MASK_CKPT` 就寫去嗰個路徑（相對路徑由 repo root 計）。腳本會核對 SHA-256。`JEVLIKE_CKPT_FORCE=1` 可以強制重下載。

`v4-bio` 係 typed 23-class BIO linear tagger（last-4-layer LN concat 3072-d、per-class temperature scaling、`nfkc_zw_ws` normalization、zero-width gap bridging、per-window BIO-constrained Viterbi、`force_o_below` threshold 0.05），需要 PR #366 嘅 typed BIO runtime 支援。公開 Release 嘅評估結果（synthetic evals only，唔係真實香港對話）：isolated `blind_hk_holdout_v2`（112 rows）F1 0.9169、P 0.9782、R 0.8628（secrets 291/95/23）；`ood_test`（520 rows）F1 0.9362、NLL 0.0940、ECE 0.0117、cf_neg 38/45、neg_clean 180/193；`independent_hk_stress`（107 rows）F1 0.8932、cf_neg 19/21（secrets 49/7/4）；`legit-messages.json`（322 rows）clear non-name overmask 27/322（8.4%）、masked 135/322。已知限制：`whitespace_noise` 同 `emoji_noise` metamorphic drops 仍然大過 0.03；所有評估只係 synthetic。

**不要** 把 `hfl/chinese-roberta-wwm-ext` 編碼器（約 400 MB）commit 進 repo。第一次跑 `python jevlike_serve.py` 會寫入 Hugging Face cache（通常 `~/.cache/huggingface/`），Raspberry Pi 上可能要數分鐘。

## 編碼器 / Encoder

| 變數 | 預設 | 說明 |
|------|------|------|
| `JEVLIKE_ENCODER` | `hfl/chinese-roberta-wwm-ext` | 凍結 HF encoder id；須與訓練時一致 |
| `JEVLIKE_DEVICE` | `cpu` | Pi / 沒有 CUDA 的機器用 CPU |

檢查點只含 attention head（`state_dict` + `config`），不含 encoder 權重。

## 脫敏頭 / PII mask head

`POST /v1/mask` 只用 `models/jevlike_hf_pii_mask.pt`（或 `JEVLIKE_MASK_CKPT`）呢個 `AttentionHead`。頭未載入或缺失時 worker 會拒絕啟動，bot 亦不會把原文送出去。識別字規則只係訓練標註同離線 stub，不會喺線上同頭的結果合併。`jevlike-pii-mask-v4-bio` 係 typed BIO checkpoint；舊 `hn2` 係 previous `AttentionHead` fallback release。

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
   - Windows (Git Bash): `bash scripts/download_pii_mask_ckpt.sh`（若失敗，手動下載 `jevlike_hf_pii_mask_v4_concat_perclass.pt` 到 `models/jevlike_hf_pii_mask.pt` 並核對上方 SHA-256）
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
     - Windows (PowerShell): `$env:JEVLIKE_CKPT_FORCE="1"; bash scripts/download_pii_mask_ckpt.sh`（若無 Git Bash，手動重新下載 `jevlike_hf_pii_mask_v4_concat_perclass.pt` 覆蓋並核對上方 SHA-256）
     - 若仍然報錯，重建 `.venv` 並安裝 `requirements-onnx.txt`（或兼容嘅 CPU torch）。

