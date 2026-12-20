# 模型權重（不進 git）

此目錄放 **jevlike PII 脫敏微調頭**（約 2.3 MB）。凍結的 Hugging Face 編碼器（`hfl/chinese-roberta-wwm-ext`，約 400 MB）**不會**放進 git，執行時由 Hub 下載。

This folder holds the **PII mask AttentionHead** checkpoint only (~2.3 MB). The frozen encoder is **not** in git; `jevlike_serve.py` downloads it from Hugging Face Hub on first run.

## 已發布的 PII mask Release

| | |
|--|--|
| Tag | `jevlike-pii-mask-hn2` |
| 頁面 | https://github.com/KLHA829/scam-detection-jev/releases/tag/jevlike-pii-mask-hn2 |
| 資產 | `jevlike_hf_pii_mask_hn2.pt`（約 2.3 MB） |
| SHA-256 | `55a52625d328f58e5aa227039b31f83308f8a5e2b233ca61ad7de614a8a9a5fa` |

```bash
scripts/download_pii_mask_ckpt.sh
```

預設寫入 `models/jevlike_hf_pii_mask.pt`。下載腳本會核對 SHA-256，`JEVLIKE_CKPT_FORCE=1` 可以強制重下載。自訂路徑時，請在執行下載腳本的終端機匯出 `JEVLIKE_MASK_CKPT`，並在專案根目錄的 `.env` 設定同一路徑供 worker 使用。兩者的相對路徑均由專案根目錄計。

`hn2` 喺 scam-detection-jev-lab `fixtures/pii-mask-eval.json`（85 案）嘅固定評估：precision 0.9805、recall 1.0000、F1 0.9901；67/67 個 secret 全遮，36/36 條 hard-negative 冇誤遮。

**不要** 把 `hfl/chinese-roberta-wwm-ext` 編碼器（約 400 MB）commit 進 repo。第一次跑 `python jevlike_serve.py` 會寫入 Hugging Face cache（通常 `~/.cache/huggingface/`），Raspberry Pi 上可能要數分鐘。

## 編碼器 / Encoder

Torch 和首次 ONNX 匯出共用同一個 [hfl/chinese-roberta-wwm-ext 版本](https://huggingface.co/hfl/chinese-roberta-wwm-ext/tree/5c58d0b8ec1d9014354d691c538661bf00bfdb44)。`pytorch_model.bin` 的 SHA-256 為 `1ded5a5a1c7841dee6e47942f7b5bf2bcf6f73ff19197580f852f7f638f86b35`。請按 [CPU 安裝步驟](../README.md#run-the-worker-and-the-bot) 安裝相容版本。離線啟動前先備妥完整快取，或把 `JEVLIKE_ENCODER` 設為含編碼器及 tokenizer 的本機目錄。

| 變數 | 預設 | 說明 |
|------|------|------|
| `JEVLIKE_ENCODER` | `hfl/chinese-roberta-wwm-ext` | 凍結 HF encoder id；須與訓練時一致 |
| `JEVLIKE_DEVICE` | `cpu` | Pi / 沒有 CUDA 的機器用 CPU |

檢查點只含 attention head（`state_dict` + `config`），不含 encoder 權重。

## 脫敏頭 / PII mask head

`POST /v1/mask` 只用 `models/jevlike_hf_pii_mask.pt`（或 `JEVLIKE_MASK_CKPT`）呢個 `AttentionHead`。頭未載入或缺失時 worker 會拒絕啟動，bot 亦不會把原文送出去。識別字規則只係訓練標註同離線 stub，不會喺線上同頭的結果合併。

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
