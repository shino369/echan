"""Run with python -I -B test/voice/kitten_test.py. Only the opt-in GPU test needs weights."""
import contextlib
import os
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import Mock, call, patch


worker = runpy.run_path(str(Path(__file__).resolve().parents[2] / "src/voice/kitten.py"))


@contextlib.contextmanager
def cuda_test_budget(cuda):
    """Keep the optional offline check bounded even on a shared GPU."""
    if not cuda.is_available():
        raise unittest.SkipTest("CUDA unavailable")
    cap, margin = 6 * 1024**3, 2 * 1024**3

    def check():
        free, total = cuda.mem_get_info()
        if free < margin + max(0, cap - cuda.memory_reserved()):
            raise unittest.SkipTest("insufficient free VRAM for Kitten regression")
        return total

    total = check()
    previous = cuda.get_per_process_memory_fraction()
    if previous * total < cap:
        raise unittest.SkipTest("existing allocator limit below the Kitten test budget")
    cuda.set_per_process_memory_fraction(cap / total)
    try:
        yield check
    finally:
        cuda.set_per_process_memory_fraction(previous)


class KittenTest(unittest.TestCase):
    def test_temp_fallback_only_when_system_paths_are_unwritable(self):
        with tempfile.TemporaryDirectory() as cache:
            normal = tempfile.gettempdir()
            worker["ensure_temp"](cache)
            self.assertEqual(tempfile.gettempdir(), normal)
            self.assertFalse((Path(cache) / "tmp").exists())
            with patch.object(tempfile, "tempdir", None), patch.object(
                tempfile, "_get_default_tempdir", side_effect=FileNotFoundError
            ):
                worker["ensure_temp"](cache)
                self.assertEqual(Path(tempfile.gettempdir()), Path(cache) / "tmp")
                self.assertTrue(Path(tempfile.gettempdir()).is_dir())

    def test_manual_retry_and_disabled_use_default_decoder(self):
        model = Mock(generate=Mock(return_value=[0.5]))
        synth = worker["synthesizer"](model, None)
        synth({"text": "Hello", "seed": 13, "fast": True})
        model.generate.assert_called_once()
        self.assertEqual(model.generate.call_args.kwargs["preset"], "stable")
        self.assertEqual(model.generate.call_args.kwargs["advanced"], {"seed": 13})

    def test_graph_failure_restores_original_and_retries_once(self):
        model = Mock()
        model.generate.side_effect = [RuntimeError("unsupported capture"), [0.5], [0.25]]
        accelerated = Mock(return_value=contextlib.nullcontext())
        synth = worker["synthesizer"](model, accelerated)
        request = {"text": "[joyful] Good news!", "seed": 13, "expressive": True, "fast": True}
        self.assertEqual(list(synth(request)), [0.5])
        self.assertEqual(list(synth(request)), [0.25])
        self.assertEqual(model.generate.call_count, 3)
        self.assertEqual(model.generate.call_args_list[0], model.generate.call_args_list[1])
        self.assertEqual(model.generate.call_args.kwargs["preset"], "expressive")
        accelerated.assert_called_once()

    def test_no_graph_for_an_explicit_line(self):
        model = Mock(generate=Mock(return_value=[0.5]))
        accelerated = Mock(return_value=contextlib.nullcontext())
        synth = worker["synthesizer"](model, accelerated)
        synth({"text": "Manual", "seed": 13})
        accelerated.assert_not_called()
        synth({"text": "Progress", "seed": 13, "fast": True})
        accelerated.assert_called_once()

    def test_invalid_samples_also_restore_the_ordinary_decoder(self):
        for invalid in ([], [float("nan")], [float("inf")]):
            with self.subTest(samples=invalid):
                model = Mock()
                model.generate.side_effect = [invalid, [0.5]]
                accelerated = Mock(return_value=contextlib.nullcontext())
                synth = worker["synthesizer"](model, accelerated)
                samples = synth({"text": "Hello", "seed": 13, "fast": True})
                self.assertEqual(list(samples), [0.5])
                self.assertEqual(model.generate.call_count, 2)

    def test_ordinary_decoder_still_rejects_invalid_audio(self):
        synth = worker["synthesizer"](Mock(generate=Mock(return_value=[])), None)
        with self.assertRaises(ValueError):
            synth({"text": "Hello", "seed": 13})

    def test_repeated_jobs_share_one_stream_and_pool_but_capture_fresh_graphs(self):
        class Decoder:
            def forward(self, **kw):
                return kw["cache"]

        model, torch = Mock(device="cuda"), Mock()
        lm = model.model
        lm.model = Decoder()
        lm.config.model_type = "qwen3"
        torch.__version__ = "2.11.0+cu130"
        torch.cuda.stream.side_effect = lambda _: contextlib.nullcontext()
        graphs = [Mock() for _ in range(3)]
        torch.cuda.CUDAGraph.side_effect = graphs
        with (patch.dict(os.environ, ECHAN_KITTEN_CUDA_GRAPH="1"),
              patch.dict("sys.modules", transformers=Mock(__version__="5.27.1")),
              patch("importlib.metadata.version", return_value="0.9.9")):
            accelerate = worker["accelerator"](model, torch)
        self.assertIsNotNone(accelerate)
        torch.cuda.Stream.assert_not_called()
        for graph in graphs:
            cache = object()
            with accelerate():
                for _ in range(5):
                    result = lm.model.forward(inputs_embeds=Mock(shape=(1, 1, 2048)),
                                              position_ids=Mock(), cache=cache,
                                              attention_mask={"full_attention": Mock()})
                    self.assertIs(result, cache)
            self.assertNotIn("forward", vars(lm.model))
            self.assertEqual(graph.replay.call_count, 2)
        torch.cuda.Stream.assert_called_once()
        self.assertEqual(torch.cuda.CUDAGraph.call_count, len(graphs))
        stream = torch.cuda.Stream.return_value
        self.assertEqual(torch.cuda.stream.call_args_list, [call(stream)] * len(graphs))
        self.assertEqual(stream.wait_stream.call_count, len(graphs))
        self.assertEqual(torch.cuda.current_stream.return_value.wait_stream.call_count, len(graphs))
        for previous, current in zip(graphs, graphs[1:]):
            current.capture_begin.assert_called_once_with(pool=previous.pool.return_value)

    def test_worker_trims_after_sending_only_the_oversized_take(self):
        torch = Mock()
        torch.inference_mode.return_value = contextlib.nullcontext()
        torch.cuda.memory_allocated.return_value = 5 * 1024**3
        torch.cuda.memory_reserved.side_effect = [5 * 1024**3, 6 * 1024**3 + 1]
        model = Mock(device="cuda", sample_rate=24000)
        model.generate.side_effect = [[0.5], [0.5] * 100]
        kitten = Mock(KittenTTS=Mock(return_value=model))
        stdin = Mock(buffer=[b'{"id":1,"text":"Short","seed":13}',
                             b'{"id":2,"text":"Longer utterance","seed":13}'])
        events = []
        torch.cuda.empty_cache.side_effect = lambda: events.append("trim")

        def send(kind, **payload):
            if kind == "end":
                events.append(payload["id"])

        main = worker["main"]
        with (patch.dict(os.environ, ECHAN_KITTEN_CUDA_GRAPH="0"),
              patch.dict("sys.modules", torch=torch, kittenml=kitten),
              patch("sys.argv", ["kitten.py", "unused-cache"]),
              patch("sys.stdin", stdin),
              patch.dict(main.__globals__, send=send)):
            main()
        self.assertEqual(events, [1, 2, "trim"])

    def test_trim_only_excess_cuda_scratch_memory(self):
        torch = Mock()
        gib = 1024**3
        trim = worker["trim_cuda_cache"]
        trim(torch, "cpu")
        torch.cuda.memory_reserved.assert_not_called()
        torch.cuda.memory_allocated.return_value = 5 * gib
        torch.cuda.memory_reserved.return_value = 6 * gib
        trim(torch, "cuda")
        torch.cuda.empty_cache.assert_not_called()
        torch.cuda.memory_reserved.return_value += 1
        trim(torch, "cuda:0")
        torch.cuda.empty_cache.assert_called_once_with()

    def test_cuda_budget_skips_busy_gpu_and_restores_original_limit(self):
        cuda = Mock()
        gib = 1024**3
        cuda.get_per_process_memory_fraction.return_value = 0.75
        cuda.mem_get_info.return_value = (7 * gib, 16 * gib)
        cuda.memory_reserved.return_value = 0
        with self.assertRaises(unittest.SkipTest), cuda_test_budget(cuda):
            self.fail("started with insufficient headroom")
        cuda.set_per_process_memory_fraction.assert_not_called()
        cuda.mem_get_info.return_value = (10 * gib, 16 * gib)
        with self.assertRaises(unittest.SkipTest), cuda_test_budget(cuda) as check:
            cuda.set_per_process_memory_fraction.assert_called_once_with(6 / 16)
            cuda.memory_reserved.return_value = 5 * gib
            cuda.mem_get_info.return_value = (4 * gib, 16 * gib)
            check()
            cuda.mem_get_info.return_value = (2 * gib, 16 * gib)
            check()
            self.fail("continued after another process used the available VRAM")
        cuda.set_per_process_memory_fraction.assert_called_with(0.75)

    @unittest.skipIf(os.getenv("ECHAN_KITTEN_CUDA_GRAPH") == "0", "CUDA graphs disabled")
    @unittest.skipUnless(os.getenv("ECHAN_KITTEN_TEST_CACHE"), "optional offline CUDA test")
    def test_repeated_cuda_audio_has_bounded_reservations(self):
        # Fail on the first oversized step instead of trying to exhaust VRAM.
        import torch
        with patch.dict(os.environ, HF_HUB_OFFLINE="1"), cuda_test_budget(torch.cuda) as check:
            from kittenml import KittenTTS

            model = KittenTTS(worker["MODEL"], weights="packed",
                              cache_dir=os.environ["ECHAN_KITTEN_TEST_CACHE"])
            with torch.inference_mode():
                accelerate = worker["accelerator"](model, torch)
                self.assertIsNotNone(accelerate, "use the CUDA versions in docs/voice.md")
                # Enter directly so a fallback cannot mask a failed capture.
                synth = worker["synthesizer"](model, None)
                for i in range(20):
                    check()
                    with accelerate():
                        audio = synth({"text": "I found the problem.", "seed": 13})
                    self.assertGreater(audio.size, 0)
                    torch.cuda.synchronize()
                    if i == 0:
                        warm = torch.cuda.memory_reserved()
                    self.assertLessEqual(torch.cuda.memory_reserved(), warm + 16 * 1024**2)

    def test_sync_failure_still_restores_original_decoder(self):
        class Decoder:
            def forward(self):
                return "original"

        torch = Mock()
        torch.cuda.stream.return_value = contextlib.nullcontext()
        torch.cuda.current_stream.return_value.wait_stream.side_effect = RuntimeError("sync")
        lm = Mock()
        lm.model = Decoder()
        config = lm.generation_config
        config.cache_implementation, config.disable_compile = None, False
        with self.assertRaisesRegex(RuntimeError, "sync"):
            with worker["fast_decode"](torch, lm, worker["DecodeWorkspace"]()):
                self.assertEqual(config.cache_implementation, "static")
                self.assertTrue(config.disable_compile)
        self.assertNotIn("forward", vars(lm.model))
        self.assertIsNone(config.cache_implementation)
        self.assertFalse(config.disable_compile)

    def test_decode_reuses_only_the_current_cache_and_updates_each_input(self):
        torch = Mock()
        forward = Mock()
        decode = worker["graph_decoder"](torch, forward, worker["DecodeWorkspace"]())
        cache = object()

        def step(active_cache):
            x, position, mask = Mock(), Mock(), Mock()
            x.shape = (1, 1, 2048)
            decode(inputs_embeds=x, position_ids=position, attention_mask={"full_attention": mask},
                   cache=active_cache)
            return x, position, mask

        for _ in range(3):
            step(cache)
        torch.cuda.CUDAGraph.assert_not_called()
        captured = step(cache)
        following = step(cache)
        for initial, update in zip(captured, following):
            initial.clone.return_value.copy_.assert_called_once_with(update)
        self.assertEqual(forward.call_count, 4)
        self.assertEqual(torch.cuda.CUDAGraph.return_value.replay.call_count, 2)
        step(object())
        self.assertEqual(forward.call_count, 5)
        self.assertEqual(torch.cuda.CUDAGraph.return_value.replay.call_count, 2)


if __name__ == "__main__":
    unittest.main()
