# 创建时间：2026-12-05 13:46:30
import json
import sys
import wave
from pathlib import Path

import av
import numpy as np

FPS, SR = 24, 48000


def make(path):
    with av.open(path, 'w') as out:
        video = out.add_stream('libx264', rate=FPS)
        video.width, video.height, video.pix_fmt = 160, 96, 'yuv420p'
        video.options = {'qp': '10', 'preset': 'ultrafast', 'profile': 'baseline', 'g': '48'}
        audio = out.add_stream('aac', rate=SR)
        audio.layout = 'mono'
        for n in range(8 * FPS):
            # 亮度编码源帧序号，避免依赖容器时长推断导出画面是否正确。
            pixels = np.full((144, 160), 128, dtype=np.uint8)
            pixels[:96] = n + 24
            pixels[10:22, 16:144] = 224 if n in range(48, 54) or n in range(144, 150) else 32
            frame = av.VideoFrame.from_ndarray(pixels, format='yuv420p')
            frame.pts = n
            out.mux(video.encode(frame))
            t = (np.arange(SR // FPS) + n * (SR // FPS)) / SR
            level = 0.5 if n in range(48, 54) or n in range(144, 150) else 0.12
            pcm = (level * np.sin(2 * np.pi * (440 if n < 96 else 660) * t)).astype(np.float32)
            frame = av.AudioFrame.from_ndarray(pcm[None, :], format='fltp', layout='mono')
            frame.sample_rate, frame.pts = SR, n * (SR // FPS)
            out.mux(audio.encode(frame))
        out.mux(video.encode())
        out.mux(audio.encode())


def analyze_audio(x, sr):
    def freq(start, end):
        a = x[round(start * sr):round(end * sr)]
        if len(a) < 2:
            return None
        size = 1 << (len(a) * 16 - 1).bit_length()
        sp = abs(np.fft.rfft(a * np.hanning(len(a)), n=size))
        return round(float(sp.argmax() * sr / size), 3)

    def marker(start, end):
        # 10 ms RMS 窗定位音轨标记中心，淡变和编码延迟计入容差。
        times = np.arange(start, end, 0.005)
        rms = np.array([np.linalg.norm(x[round(t * sr):round((t + 0.01) * sr)]) for t in times])
        if not len(rms) or rms.max() < 0.16 * np.sqrt(0.01 * sr):
            return None
        return round(float(np.median(times[rms >= rms.max() * 0.72])) + 0.005, 4)

    return {'duration': len(x) / sr, 'hz': [freq(0.25, 0.85), freq(2.4, 3.15)],
            'audioMarkers': [marker(0.8, 1.35), marker(3.0, 3.7)]}


def measure(path):
    if Path(path).suffix == '.wav':
        with wave.open(path) as f:
            x = np.frombuffer(f.readframes(f.getnframes()), '<i2').reshape(-1, f.getnchannels())[:, 0] / 32768
            return analyze_audio(x, f.getframerate())
    with av.open(path) as src:
        track_secs = {s.type: float(s.duration * s.time_base) for s in src.streams if s.duration is not None}
        frames = []
        for f in src.decode(video=0):
            y = f.to_ndarray(format='yuv420p')
            frames.append((float(f.time), (int(np.median(y[25:70])) - 24) / FPS,
                           np.median(y[11:20, 20:140]) > 160))
    time_probes = [0.4, 1.45, 2.3, 3.3, 4.2]
    video_samples = [[round(t, 5), round(source, 5)] for t, source, _ in
                     [min(frames, key=lambda f: abs(f[0] - target)) for target in time_probes]]
    video_markers = [round(float(np.median([f[0] for f in frames if f[2] and a <= f[0] <= b])), 4)
                     if any(f[2] and a <= f[0] <= b for f in frames) else None
                     for a, b in [(0.8, 1.35), (3.0, 3.7)]]
    result = {'trackSecs': track_secs, 'frames': len(frames), 'videoSamples': video_samples,
              'videoMarkers': video_markers}
    if 'audio' in track_secs:
        with av.open(path) as src:
            audio = list(src.decode(audio=0))
            x = np.concatenate([f.to_ndarray()[0] for f in audio])
            result.update(analyze_audio(x, audio[0].sample_rate))
    return result


if sys.argv[1] == 'make':
    make(sys.argv[2])
else:
    print(json.dumps(measure(sys.argv[2])))
