#!/usr/bin/env python3
import os
import sys
from pathlib import Path
from dotenv import dotenv_values
from huggingface_hub import HfApi

def main():
    env_path = Path(__file__).resolve().parent.parent.parent / '.env.local'
    env = dotenv_values(str(env_path))
    token = env.get('HF_TOKEN')
    if not token:
        print("[!] HF_TOKEN not found in .env.local", file=sys.stderr)
        sys.exit(1)

    api = HfApi(token=token)
    user = api.whoami()
    username = user.get('name')
    print(f"[*] Authenticated as: {username}")

    repo_id = f"{username}/voxcpm-voice-clone"
    print(f"[*] Creating ZeroGPU Space: {repo_id}...")
    try:
        url = api.create_repo(
            repo_id=repo_id,
            repo_type='space',
            space_sdk='gradio',
            space_hardware='zero-a10g',
            private=False,
            exist_ok=True
        )
        print(f"[✓] Space repo ready: {url}")
    except Exception as e:
        print(f"[!] Warning on create_repo: {e}")

    space_dir = Path(__file__).resolve().parent.parent.parent / 'spaces' / 'voxcpm-voice-clone'
    print(f"[*] Uploading files from {space_dir} to {repo_id}...")
    api.upload_folder(
        folder_path=str(space_dir),
        repo_id=repo_id,
        repo_type='space',
        ignore_patterns=['__pycache__/*', '*.pyc', '*.tmp*']
    )
    print(f"[✓] Successfully deployed files to {repo_id}!")

    runtime = api.get_space_runtime(repo_id)
    print(f"[*] Space runtime stage: {runtime.stage}")
    print(f"[*] Space hardware: {runtime.hardware}")

if __name__ == '__main__':
    main()
