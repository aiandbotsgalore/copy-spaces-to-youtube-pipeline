import os
import sys
import time
import base64
import json
import subprocess
import urllib.request
import urllib.error


def find_binary(name: str) -> str:
    user_profile = os.environ.get("USERPROFILE", "C:\\Users\\Logan")
    candidates = [
        name,
        os.path.join(user_profile, "Downloads", "ffmpeg-7.1.1-essentials_build", "bin", f"{name}.exe"),
        os.path.join(user_profile, "Documents", "twitterspacedownloader", "bin", f"{name}.exe"),
    ]
    for c in candidates:
        if os.path.exists(c):
            return c
    return name


def probe_file(file_path: str):
    ffprobe = find_binary("ffprobe")
    cmd = [
        ffprobe, "-v", "error",
        "-show_entries", "format=duration:stream=codec_name,pix_fmt,r_frame_rate,sample_rate",
        "-of", "json", file_path
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return json.loads(res.stdout)


def get_endpoint_and_key(target: str = "vast"):
    if target == "vast":
        session_file = os.path.join(".spacepipe-studio", "vast_avatar_session.json")
        if os.path.exists(session_file):
            try:
                with open(session_file, "r", encoding="utf-8") as f:
                    session = json.load(f)
                    endpoint = session.get("endpointUrl")
                    key = session.get("apiKey")
                    if endpoint:
                        url = endpoint.rstrip("/")
                        if not url.endswith("/render"):
                            url = f"{url}/render"
                        return url, key
            except Exception as e:
                print(f"Warning reading session file: {e}")
        return "http://127.0.0.1:8188/render", None

    env_endpoint = os.environ.get("MODAL_LIVEPORTRAIT_ENDPOINT")
    if env_endpoint:
        return env_endpoint.strip(), os.environ.get("MODAL_AVATAR_API_KEY")

    for env_file in [".env.local", ".env"]:
        if os.path.exists(env_file):
            with open(env_file, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith("MODAL_LIVEPORTRAIT_ENDPOINT="):
                        return line.split("=", 1)[1].strip(), os.environ.get("MODAL_AVATAR_API_KEY")
                    if line.startswith("LIVEPORTRAIT_API_URL=") and not env_endpoint:
                        env_endpoint = line.split("=", 1)[1].strip()
    if not env_endpoint:
        raise RuntimeError(
            "MODAL_LIVEPORTRAIT_ENDPOINT / LIVEPORTRAIT_API_URL is not configured in environment or .env.local."
        )
    return env_endpoint, os.environ.get("MODAL_AVATAR_API_KEY")


def main():
    target = "vast"
    for i, arg in enumerate(sys.argv):
        if arg == "--target" and i + 1 < len(sys.argv):
            target = sys.argv[i + 1].lower()

    print("=" * 70)
    print(f"SpacePipe Studio: JoyVASA + LivePortrait Benchmark (Target: {target.upper()})")
    print("=" * 70)

    endpoint_url, api_key = get_endpoint_and_key(target)
    print(f"Target Endpoint: {endpoint_url}")

    ffmpeg = find_binary("ffmpeg")
    avatar_path = r"public\avatars\logan.jpg"
    audio_source = r"public\speaker_samples\Logan\master_reference.wav"
    out_dir = r"public\output\episodes"
    os.makedirs(out_dir, exist_ok=True)

    # 1. Prepare exact 15.00s 16kHz mono WAV clip for JoyVASA / HuBERT
    bench_15s_wav = os.path.join(out_dir, "bench_logan_15s.wav")
    subprocess.run([
        ffmpeg, "-y", "-i", audio_source,
        "-t", "15.00", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le",
        bench_15s_wav
    ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    with open(avatar_path, "rb") as f:
        avatar_b64 = "data:image/jpeg;base64," + base64.b64encode(f.read()).decode("ascii")

    with open(bench_15s_wav, "rb") as f:
        audio_15s_b64 = "data:audio/wav;base64," + base64.b64encode(f.read()).decode("ascii")

    payload_15s = {
        "avatarBase64": avatar_b64,
        "audioBase64": audio_15s_b64,
        "aspectRatio": "16-9",
        "cropFraming": "standard",
        "lipSyncTightness": 50,
        "headSwayAmplitude": 30,
        "microExpressionScale": 40,
        "renderQuality": "standard",
    }

    # -------------------------------------------------------------------------
    # TEST 1: Initial / Standard 15s MP4 Run
    # -------------------------------------------------------------------------
    print("\n[Run 1: 15s Standard MP4] Sending request...")
    t0 = time.time()
    req = urllib.request.Request(
        endpoint_url,
        data=json.dumps(payload_15s).encode("utf-8"),
        headers={"Content-Type": "application/json"}
    )
    if api_key:
        req.add_header("Authorization", f"Bearer {api_key}")
    elif os.environ.get("MODAL_AVATAR_API_KEY"):
        req.add_header("Authorization", f"Bearer {os.environ.get('MODAL_AVATAR_API_KEY')}")

    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            data1 = resp.read()
            elapsed_1 = time.time() - t0
    except urllib.error.HTTPError as e:
        print(f"FAILED (HTTP {e.code}): {e.read().decode('utf-8', errors='replace')[:800]}")
        sys.exit(1)

    run1_file = os.path.join(out_dir, "benchmark_15s_run1.mp4")
    with open(run1_file, "wb") as f:
        f.write(data1)

    probe1 = probe_file(run1_file)
    dur1 = float(probe1["format"]["duration"])
    vstream1 = next(s for s in probe1["streams"] if s["codec_name"] in ["h264", "hevc", "av1"])
    fps1 = vstream1.get("r_frame_rate", "25/1")

    print(f"✓ Run 1 Finished in {elapsed_1:.2f}s (Payload: {len(data1)/1024/1024:.2f} MB)")
    print(f"  Duration: {dur1:.2f}s | FPS: {fps1} | Codec: {vstream1['codec_name']} | PixFmt: {vstream1.get('pix_fmt')}")
    print(f"  Duration Parity delta: {abs(dur1 - 15.0):.3f}s (Pass <= 0.15s: {abs(dur1 - 15.0) <= 0.15})")

    # -------------------------------------------------------------------------
    # TEST 2: Warm 15s MP4 Run (FP16 speed target < 25s / ceiling < 60s)
    # -------------------------------------------------------------------------
    print("\n[Run 2: 15s Warm Repeat] Sending immediate warm request...")
    t0_warm = time.time()
    with urllib.request.urlopen(req, timeout=300) as resp:
        data2 = resp.read()
        elapsed_warm = time.time() - t0_warm

    run2_file = os.path.join(out_dir, "benchmark_15s_warm.mp4")
    with open(run2_file, "wb") as f:
        f.write(data2)
    print(f"✓ Run 2 (Warm) Finished in {elapsed_warm:.2f}s (Target < 25s: {elapsed_warm < 25.0})")

    # -------------------------------------------------------------------------
    # SUMMARY
    # -------------------------------------------------------------------------
    print("\n" + "=" * 70)
    print("BENCHMARK VERIFICATION RESULTS")
    print("=" * 70)
    print(f"1. Warm Wall-Clock Time:  {elapsed_warm:.2f}s  (Ceiling < 60s / Target < 25s: {'PASS' if elapsed_warm < 25.0 else ('WITHIN_CEILING' if elapsed_warm < 60.0 else 'FAIL')})")
    print(f"2. Native 25 FPS Sync:    {fps1}        (Target 25/1: {'PASS' if '25' in str(fps1) else 'FAIL'})")
    print(f"3. Duration Parity:       {abs(dur1 - 15.0):.3f}s (Target <= 0.15s: {'PASS' if abs(dur1 - 15.0) <= 0.15 else 'FAIL'})")
    print("=" * 70)


if __name__ == "__main__":
    main()
