"""stem_probe 评估器的自测。

这些测试用合成信号验证指标实现与反例行为，不评估任何分离模型。
"""

from __future__ import annotations

import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest import mock

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import make_fixture  # noqa: E402
import probe_environment  # noqa: E402
import stem_eval  # noqa: E402


def wav_bytes(samples: np.ndarray, sample_rate: int, fmt: int = 1, bits: int = 16,
              raw_payload: bytes | None = None) -> bytes:
    samples = np.asarray(samples, dtype=np.float64) if samples is not None else None
    if samples is None:
        channels = 1
    else:
        if samples.ndim == 1:
            samples = samples[:, None]
        channels = int(samples.shape[1])
    if raw_payload is None:
        if fmt == 3:
            if bits == 32:
                payload = samples.astype("<f4").tobytes()
            elif bits == 64:
                payload = samples.astype("<f8").tobytes()
            else:
                raise ValueError("unsupported float depth")
        elif bits == 8:
            payload = np.clip(np.round(samples * 127.0 + 128.0), 0, 255).astype(np.uint8).tobytes()
        elif bits == 16:
            payload = np.clip(np.round(samples * 32767.0), -32768, 32767).astype("<i2").tobytes()
        elif bits == 24:
            q = np.clip(np.round(samples * 8388607.0), -8388608, 8388607).astype(np.int32)
            u = (q.ravel() & 0xFFFFFF).astype(np.uint32)
            b = np.empty((u.size, 3), dtype=np.uint8)
            b[:, 0] = u & 0xFF
            b[:, 1] = (u >> 8) & 0xFF
            b[:, 2] = (u >> 16) & 0xFF
            payload = b.tobytes()
        elif bits == 32:
            payload = np.clip(
                np.round(samples * 2147483647.0), -2147483648, 2147483647
            ).astype("<i4").tobytes()
        else:
            raise ValueError("unsupported PCM depth")
    else:
        payload = raw_payload

    block = channels * bits // 8
    fmt_chunk = struct.pack("<HHIIHH", fmt, channels, sample_rate,
                            sample_rate * block, block, bits)
    data_chunk = b"data" + struct.pack("<I", len(payload)) + payload
    if len(payload) & 1:
        data_chunk += b"\x00"
    riff_size = 4 + (8 + len(fmt_chunk)) + len(data_chunk)
    return (b"RIFF" + struct.pack("<I", riff_size) + b"WAVE"
            + b"fmt " + struct.pack("<I", len(fmt_chunk)) + fmt_chunk + data_chunk)


def write_wav(path: Path, samples: np.ndarray, sample_rate: int,
              fmt: int = 1, bits: int = 16) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(wav_bytes(samples, sample_rate, fmt, bits))


def orthogonal_pair(frames: int = 512, channels: int = 2, seed: int = 7):
    rng = np.random.default_rng(seed)
    vocals = rng.standard_normal((frames, channels))
    accompaniment = rng.standard_normal((frames, channels))
    for ch in range(channels):
        vocals[:, ch] /= math.sqrt(float(np.mean(vocals[:, ch] ** 2)))
        accompaniment[:, ch] -= (
            float(np.dot(accompaniment[:, ch], vocals[:, ch]))
            / float(np.dot(vocals[:, ch], vocals[:, ch]))
        ) * vocals[:, ch]
        accompaniment[:, ch] /= math.sqrt(float(np.mean(accompaniment[:, ch] ** 2)))
    # 留足 16-bit 量化余量，避免测试信号被 int16 削波。
    return 0.2 * vocals, 0.2 * accompaniment


class MetricTests(unittest.TestCase):
    def setUp(self):
        self.vocals, self.accompaniment = orthogonal_pair()

    def test_identical_scores_ceiling(self):
        self.assertEqual(stem_eval.si_sdr(self.vocals, self.vocals), stem_eval.CEIL_DB)

    def test_scale_invariance(self):
        self.assertEqual(stem_eval.si_sdr(0.01 * self.vocals, self.vocals),
                         stem_eval.CEIL_DB)
        self.assertEqual(stem_eval.si_sdr(1000.0 * self.vocals, self.vocals),
                         stem_eval.CEIL_DB)

    def test_polarity_invariance_is_known_limit(self):
        # 反例：极性翻转仍得满分，说明 SI-SDR 单独不能验证波形方向。
        self.assertEqual(stem_eval.si_sdr(-self.vocals, self.vocals), stem_eval.CEIL_DB)

    def test_float_overload_keeps_positive_dbfs(self):
        # float WAV 可以超过满刻度；RMS/peak 不应被裁到 0 dBFS。
        x = np.full((128, 1), 2.0)
        self.assertAlmostEqual(stem_eval.rms_dbfs(x), 6.0206, places=3)
        self.assertAlmostEqual(stem_eval.peak_dbfs(x), 6.0206, places=3)

    def test_leakage_exact(self):
        estimate = self.vocals + 0.1 * self.accompaniment
        self.assertAlmostEqual(stem_eval.si_sdr(estimate, self.vocals), 20.0, places=6)
        leak = stem_eval.projection_leakage_db(
            estimate, self.vocals, self.accompaniment
        )
        self.assertAlmostEqual(leak, -20.0, places=6)

    def test_silent_estimate_floor(self):
        zeros = np.zeros_like(self.vocals)
        self.assertEqual(stem_eval.si_sdr(zeros, self.vocals), stem_eval.FLOOR_DB)

    def test_silent_reference_is_undefined(self):
        zeros = np.zeros_like(self.vocals)
        self.assertIsNone(stem_eval.si_sdr(self.vocals, zeros))

    def test_near_silent_reference_is_undefined(self):
        self.assertIsNone(stem_eval.si_sdr(self.vocals, self.vocals * 1e-6))

    def test_correlated_references_make_leakage_undefined(self):
        leak = stem_eval.projection_leakage_db(
            self.vocals, self.vocals, self.vocals.copy()
        )
        self.assertIsNone(leak)

    def test_length_mismatch_raises(self):
        with self.assertRaises(stem_eval.EvaluationError):
            stem_eval.si_sdr(self.vocals[:-1], self.vocals)

    def test_report_matrix_and_diagnostics(self):
        refs = {"vocals": self.vocals, "accompaniment": self.accompaniment}
        ests = {"vocals": self.accompaniment, "accompaniment": self.vocals}
        report = stem_eval.evaluate_stems(refs, ests, 22050, ["vocals", "accompaniment"])
        self.assertTrue(report["valid"])
        self.assertEqual(report["matrix_si_sdr"]["vocals"]["vocals"], stem_eval.FLOOR_DB)
        self.assertEqual(report["matrix_si_sdr"]["vocals"]["accompaniment"], stem_eval.CEIL_DB)
        kinds = [item["kind"] for item in report["diagnostics"]]
        self.assertIn("channel_swap", kinds)

    def test_high_leakage_diagnostic(self):
        refs = {"vocals": self.vocals, "accompaniment": self.accompaniment}
        ests = {
            "vocals": self.vocals + 0.5 * self.accompaniment,
            "accompaniment": self.accompaniment,
        }
        report = stem_eval.evaluate_stems(refs, ests, 22050, ["vocals", "accompaniment"])
        self.assertTrue(any(item["kind"] == "high_leakage" for item in report["diagnostics"]))

    def test_mixture_residual_exact_and_scaled(self):
        refs = {"vocals": self.vocals, "accompaniment": self.accompaniment}
        exact = stem_eval.evaluate_stems(refs, refs, 22050, ["vocals", "accompaniment"])
        self.assertEqual(exact["mixture_residual_db"], stem_eval.FLOOR_DB)
        half = {
            "vocals": 0.5 * self.vocals,
            "accompaniment": 0.5 * self.accompaniment,
        }
        report = stem_eval.evaluate_stems(refs, half, 22050, ["vocals", "accompaniment"])
        self.assertAlmostEqual(report["mixture_residual_db"], -6.0206, places=3)

    def test_silent_estimate_diagnostic(self):
        refs = {"vocals": self.vocals, "accompaniment": self.accompaniment}
        ests = {
            "vocals": np.zeros_like(self.vocals),
            "accompaniment": self.accompaniment,
        }
        report = stem_eval.evaluate_stems(refs, ests, 22050, ["vocals", "accompaniment"])
        self.assertIn("silent_estimate", [item["kind"] for item in report["diagnostics"]])


class WavIoTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="stem_probe_wav_"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def test_pcm16_stereo_roundtrip(self):
        samples = np.array([[0.0, 0.5], [0.25, -0.5], [-0.25, 0.75]])
        path = self.tmp / "x.wav"
        write_wav(path, samples, 22050)
        data = stem_eval.read_wav(path)
        self.assertEqual(data.sample_rate, 22050)
        self.assertEqual(data.samples.shape, (3, 2))
        self.assertTrue(np.allclose(data.samples, samples, atol=1 / 32767))

    def test_pcm24_sign_extension(self):
        raw = b"".join(int(v).to_bytes(3, "little", signed=False)
                       for v in (0x800000, 0xFFFFFF, 0x000000, 0x7FFFFF))
        path = self.tmp / "x24.wav"
        path.write_bytes(wav_bytes(None, 22050, 1, 24, raw_payload=raw))
        data = stem_eval.read_wav(path)
        expected = np.array([-1.0, -1.0 / 8388608.0, 0.0, 8388607.0 / 8388608.0])
        self.assertTrue(np.allclose(data.samples.ravel(), expected, atol=1e-9))

    def test_float32_roundtrip(self):
        samples = np.array([[0.5], [-0.25], [0.125]])
        path = self.tmp / "xf.wav"
        write_wav(path, samples, 48000, fmt=3, bits=32)
        data = stem_eval.read_wav(path)
        self.assertEqual(data.encoding, "float")
        self.assertTrue(np.allclose(data.samples, samples))

    def test_pcm8_roundtrip(self):
        samples = np.array([[-1.0], [0.0], [0.5]])
        path = self.tmp / "x8.wav"
        write_wav(path, samples, 8000, bits=8)
        data = stem_eval.read_wav(path)
        self.assertTrue(np.allclose(data.samples.ravel(), samples.ravel(), atol=1 / 127))

    def test_unsupported_format_raises(self):
        path = self.tmp / "bad.wav"
        path.write_bytes(wav_bytes(np.zeros((4, 1)), 22050, fmt=2, bits=16))
        with self.assertRaises(stem_eval.EvaluationError):
            stem_eval.read_wav(path)

    def test_truncated_chunk_raises(self):
        path = self.tmp / "trunc.wav"
        data = bytearray(wav_bytes(np.zeros((4, 1)), 22050))
        path.write_bytes(bytes(data[:-3]))
        with self.assertRaises(stem_eval.EvaluationError):
            stem_eval.read_wav(path)

    def test_non_riff_raises(self):
        path = self.tmp / "nope.wav"
        path.write_bytes(b"not a wav")
        with self.assertRaises(stem_eval.EvaluationError):
            stem_eval.read_wav(path)


class DirectoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="stem_probe_dirs_"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.sr = 22050
        self.vocals, self.accompaniment = orthogonal_pair()
        self.ref = self.tmp / "ref"
        write_wav(self.ref / "vocals.wav", self.vocals, self.sr)
        write_wav(self.ref / "accompaniment.wav", self.accompaniment, self.sr)

    def estimate_dir(self, name: str, vocals: np.ndarray, accompaniment: np.ndarray) -> Path:
        path = self.tmp / "est" / name
        write_wav(path / "vocals.wav", vocals, self.sr)
        write_wav(path / "accompaniment.wav", accompaniment, self.sr)
        return path

    def test_oracle_valid(self):
        est = self.estimate_dir("oracle", self.vocals, self.accompaniment)
        report = stem_eval.evaluate_dirs(self.ref, est)
        self.assertTrue(report["valid"])
        self.assertEqual(report["matrix_si_sdr"]["vocals"]["vocals"], stem_eval.CEIL_DB)

    def test_leaked_per_stem_and_residual(self):
        est = self.estimate_dir(
            "leaked",
            self.vocals + 0.1 * self.accompaniment,
            self.accompaniment + 0.1 * self.vocals,
        )
        report = stem_eval.evaluate_dirs(self.ref, est)
        self.assertAlmostEqual(report["per_stem"]["vocals"]["si_sdr_db"], 20.0, delta=0.05)
        self.assertAlmostEqual(report["per_stem"]["vocals"]["leakage_db"]["accompaniment"],
                               -20.0, delta=0.05)

    def test_swapped_detected(self):
        est = self.estimate_dir("swapped", self.accompaniment, self.vocals)
        report = stem_eval.evaluate_dirs(self.ref, est)
        self.assertTrue(report["valid"])
        self.assertIn("channel_swap", [item["kind"] for item in report["diagnostics"]])

    def test_gain_invariance_and_level_gap(self):
        est = self.estimate_dir("half", 0.5 * self.vocals, 0.5 * self.accompaniment)
        report = stem_eval.evaluate_dirs(self.ref, est)
        # 文件往返有 16-bit 量化误差，因此不要求精确 100 dB，只要求远高于失败情形。
        self.assertGreater(report["matrix_si_sdr"]["vocals"]["vocals"], 50.0)
        gap = abs(report["per_stem"]["vocals"]["rms_dbfs"] - stem_eval.rms_dbfs(self.vocals))
        self.assertAlmostEqual(gap, 6.0206, places=2)

    def test_missing_estimate_invalid(self):
        est = self.tmp / "est" / "partial"
        write_wav(est / "vocals.wav", self.vocals, self.sr)
        report = stem_eval.evaluate_dirs(
            self.ref, est, stems=["vocals", "accompaniment"]
        )
        self.assertFalse(report["valid"])
        self.assertTrue(any("missing estimate" in item for item in report["errors"]))

    def test_default_missing_estimate_is_invalid_and_cli_exits_3(self):
        est = self.tmp / "est" / "partial_default"
        write_wav(est / "vocals.wav", self.vocals, self.sr)
        report = stem_eval.evaluate_dirs(self.ref, est)
        self.assertFalse(report["valid"])
        self.assertIn("missing estimate: accompaniment", report["errors"])

        proc = subprocess.run(
            [
                sys.executable, str(ROOT / "stem_eval.py"),
                "--reference", str(self.ref),
                "--estimate", str(est),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        )
        self.assertEqual(proc.returncode, 3, proc.stderr)
        self.assertIn("missing estimate: accompaniment", proc.stdout + proc.stderr)

    def test_explicit_partial_stem_is_allowed(self):
        est = self.tmp / "est" / "partial_explicit"
        write_wav(est / "vocals.wav", self.vocals, self.sr)
        report = stem_eval.evaluate_dirs(self.ref, est, stems=["vocals"])
        self.assertTrue(report["valid"])
        self.assertTrue(report["partial"])
        self.assertIsNone(report["mixture_residual_db"])
        self.assertEqual(list(report["matrix_si_sdr"]), ["vocals"])

    def test_empty_estimate_dir_with_trim_is_invalid(self):
        est = self.tmp / "est" / "empty"
        est.mkdir(parents=True)
        report = stem_eval.evaluate_dirs(self.ref, est, trim=True)
        self.assertFalse(report["valid"])
        self.assertTrue(any("missing estimate" in item for item in report["errors"]))

    def test_extra_estimate_reported(self):
        est = self.estimate_dir("extra", self.vocals, self.accompaniment)
        write_wav(est / "other.wav", self.vocals, self.sr)
        report = stem_eval.evaluate_dirs(self.ref, est)
        self.assertTrue(report["valid"])
        self.assertEqual(report["extra_estimates"], ["other"])

    def test_sample_rate_mismatch_invalid(self):
        est = self.estimate_dir("sr", self.vocals, self.accompaniment)
        write_wav(est / "vocals.wav", self.vocals, 16000)
        report = stem_eval.evaluate_dirs(self.ref, est)
        self.assertFalse(report["valid"])
        self.assertTrue(any("sample rate mismatch" in item for item in report["errors"]))

    def test_length_mismatch_and_trim(self):
        est = self.estimate_dir("len", self.vocals[:-1], self.accompaniment[:-1])
        invalid = stem_eval.evaluate_dirs(self.ref, est)
        self.assertFalse(invalid["valid"])
        trimmed = stem_eval.evaluate_dirs(self.ref, est, trim=True)
        self.assertTrue(trimmed["valid"])
        self.assertEqual(trimmed["samples"], self.vocals.shape[0] - 1)

    def test_mono_downmix(self):
        est = self.estimate_dir("mono", self.vocals, self.accompaniment)
        report = stem_eval.evaluate_dirs(self.ref, est, mono=True)
        self.assertTrue(report["valid"])
        self.assertEqual(report["channels"], 1)

    def test_cli_writes_reports(self):
        est = self.estimate_dir("cli", self.vocals, self.accompaniment)
        json_path = self.tmp / "out" / "report.json"
        md_path = self.tmp / "out" / "report.md"
        proc = subprocess.run(
            [
                sys.executable, str(ROOT / "stem_eval.py"),
                "--reference", str(self.ref),
                "--estimate", str(est),
                "--json", str(json_path),
                "--markdown", str(md_path),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        report = json.loads(json_path.read_text(encoding="utf-8"))
        self.assertTrue(report["valid"])
        self.assertIn("SI-SDR", md_path.read_text(encoding="utf-8"))


class EnvironmentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="stem_probe_env_"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def known_stems(self) -> Path:
        data = self.tmp / "data"
        vocals, accompaniment = orthogonal_pair()
        write_wav(data / "vocals.wav", vocals, 22050)
        write_wav(data / "accompaniment.wav", accompaniment, 22050)
        return data

    def build(self) -> dict:
        with mock.patch.object(
            probe_environment, "package_versions", return_value={"demucs": "4.1.0"}
        ), mock.patch.object(
            probe_environment, "_torch_root", return_value=self.tmp / "torch"
        ), mock.patch.object(
            probe_environment, "_hf_root", return_value=self.tmp / "hf"
        ):
            return probe_environment.build_report(self.known_stems())

    def test_unrelated_torch_checkpoint_is_candidate_only(self):
        checkpoint_dir = self.tmp / "torch" / "hub" / "checkpoints"
        checkpoint_dir.mkdir(parents=True)
        (checkpoint_dir / "resnet18.pth").write_bytes(b"not a demucs weight")
        report = self.build()
        self.assertEqual(report["status"], "UNTESTED_UNCONFIRMED_WEIGHTS")
        self.assertEqual(len(report["weights"]["candidates"]), 1)
        self.assertFalse(report["weights"]["candidates"][0]["confirmed"])
        self.assertEqual(report["weights"]["confirmed"], [])

    def test_torch_checkpoint_named_demucs_is_still_candidate(self):
        checkpoint_dir = self.tmp / "torch" / "hub" / "checkpoints"
        checkpoint_dir.mkdir(parents=True)
        (checkpoint_dir / "htdemucs.th").write_bytes(b"unverified weight")
        report = self.build()
        self.assertEqual(report["status"], "UNTESTED_UNCONFIRMED_WEIGHTS")
        self.assertFalse(report["weights"]["candidates"][0]["confirmed"])

    def test_named_demucs_weight_can_be_ready(self):
        model = (
            self.tmp / "hf" / "hub" / "models--facebook--demucs"
            / "snapshots" / "abc"
        )
        model.mkdir(parents=True)
        (model / "htdemucs.th").write_bytes(b"weight")
        report = self.build()
        self.assertEqual(report["status"], "READY")
        self.assertEqual(len(report["weights"]["confirmed"]), 1)


class FixtureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="stem_probe_fixture_"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.manifest = make_fixture.write_fixture(self.tmp)
        self.ref = self.tmp / "references"

    def test_manifest_marks_selftest(self):
        self.assertTrue(self.manifest["not_model_output"])
        self.assertEqual(self.manifest["kind"], "evaluator_selftest_fixture")
        self.assertEqual(len(self.manifest["variants"]), 5)

    def test_reference_roundtrip(self):
        stems, _ = make_fixture.build_references()
        data = stem_eval.read_wav(self.ref / "vocals.wav")
        self.assertEqual(data.sample_rate, 22050)
        self.assertEqual(data.samples.shape, stems["vocals"].shape)
        self.assertTrue(np.allclose(data.samples, stems["vocals"], atol=1 / 32767))

    def test_variant_metric_ordering(self):
        # 夹具自测：只验证评估器能区分这些构造出来的变体，不代表模型质量。
        oracle = stem_eval.evaluate_dirs(
            self.ref, self.tmp / "predictions" / "oracle"
        )
        leaked = stem_eval.evaluate_dirs(
            self.ref, self.tmp / "predictions" / "leaked"
        )
        swapped = stem_eval.evaluate_dirs(
            self.ref, self.tmp / "predictions" / "swapped"
        )
        silent = stem_eval.evaluate_dirs(
            self.ref, self.tmp / "predictions" / "silent_vocals"
        )
        self.assertEqual(oracle["per_stem"]["vocals"]["si_sdr_db"], stem_eval.CEIL_DB)
        self.assertGreater(leaked["per_stem"]["vocals"]["si_sdr_db"], 10.0)
        self.assertLess(leaked["per_stem"]["vocals"]["si_sdr_db"], 30.0)
        self.assertIn("channel_swap", [item["kind"] for item in swapped["diagnostics"]])
        self.assertIn("silent_estimate", [item["kind"] for item in silent["diagnostics"]])


if __name__ == "__main__":
    unittest.main(verbosity=2)
