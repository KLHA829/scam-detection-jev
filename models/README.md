# 模型權重（不進 git）/ Model weights (not in git)

This folder holds only the PII mask AttentionHead checkpoint (~2.3 MB). The frozen encoder `hfl/chinese-roberta-wwm-ext` (~400 MB) is downloaded from Hugging Face on the worker's first run. Never commit either.

```bash
scripts/download_pii_mask_ckpt.sh   # writes models/jevlike_hf_pii_mask.pt and checks its SHA-256
```

Release: [jevlike-pii-mask-hn2](https://github.com/KLHA829/scam-detection-jev/releases/tag/jevlike-pii-mask-hn2). Training, evaluation and the evaluation fixture live in [scam-detection-jev-lab](https://github.com/KLHA829/scam-detection-jev-lab).

切勿把 `.pt` 或編碼器 commit 入 repo。
