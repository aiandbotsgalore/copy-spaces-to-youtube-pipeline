---
title: Logan Black VoxCPM-2 Voice Cloner
emoji: 🎙️
colorFrom: indigo
colorTo: purple
sdk: gradio
sdk_version: 6.31.0
python_version: "3.10"
app_file: app.py
pinned: false
license: apache-2.0
short_description: Free ZeroGPU Cloud Voice Cloning with VoxCPM2
---
# Logan Black VoxCPM-2 Studio

Standalone, 100% cloud-hosted neural voice cloner powered by `openbmb/VoxCPM2` running on Hugging Face ZeroGPU.
Supports instant zero-shot voice cloning with prompt continuation and timbre anchoring.

Narration requests are intentionally Logan-only. The Space always uses the deployed
Logan master reference and ignores caller-supplied speaker audio, so Angela, Sav,
generic, and randomly selected references cannot be used for narration.
