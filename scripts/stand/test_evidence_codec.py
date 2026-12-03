import gzip
import hashlib
import io
import json
from pathlib import Path
import random
import struct
import subprocess
import sys
import tempfile
import tracemalloc
import unittest
import zlib

import evidence_codec as codec


def pack(original, frame_bytes=256):
    target = io.BytesIO()
    codec.encode(io.BytesIO(original), target, max_original_bytes=len(original),
                 frame_bytes=frame_bytes)
    return target.getvalue()


def extract(encoded, budget, compare=None):
    target = io.BytesIO()
    info = codec.decode(io.BytesIO(encoded), target, max_original_bytes=budget, compare_with=compare)
    return info, target.getvalue()


class CodecTests(unittest.TestCase):
    def test_exact_streams_across_frame_boundaries(self):
        entropy = random.Random(801).randbytes(100_000)
        legacy = gzip.compress(b'{"id":"abc"}\r\n', mtime=123) + gzip.compress(b'partial')
        for original in (b'', bytes(range(256)), entropy, b'\x00' * 40_000, legacy, b'\xf1incomplete\x00'):
            with self.subTest(length=len(original)):
                info, decoded = extract(pack(original), len(original), io.BytesIO(original))
                self.assertEqual(decoded, original)
                self.assertEqual(info.original_length, len(original))
                self.assertEqual(info.original_sha256, hashlib.sha256(original).hexdigest())
                self.assertEqual(info.frame_count, (len(original) + 255) // 256)

    def test_fixed_raw_wire_vector(self):
        sha_abc = bytes.fromhex("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        vector = (b"BB1OPAQUE\x00\x01" + bytes.fromhex("00000100 01 00000003 00000003")
                  + sha_abc * 2 + b"abc" + bytes.fromhex("00 0000000000000003") + sha_abc)
        self.assertEqual(pack(b"abc"), vector)
        self.assertEqual(extract(vector, 3)[1], b"abc")

    def test_truncation_mutation_trailing_bytes_and_reordering(self):
        wire = pack(b'abcdefghijklmno', 5)
        for size in range(len(wire)):
            with self.assertRaises(codec.CodecError):
                extract(wire[:size], 15)
        for index in range(len(wire)):
            if len(codec.MAGIC) <= index < len(codec.MAGIC) + 4:
                continue  # Another valid maximum can describe the same frames.
            with self.subTest(index=index), self.assertRaises(codec.CodecError):
                extract(wire[:index] + bytes([wire[index] ^ 16]) + wire[index + 1:], 15)
        with self.assertRaises(codec.CodecError):
            extract(wire + b'x', 15)
        start = len(codec.MAGIC) + 4
        n = 1 + codec.FRAME.size + 5
        with self.assertRaises(codec.CodecError):
            extract(wire[:start] + wire[start+n:start+2*n] + wire[start:start+n] + wire[start+2*n:], 15)

    def test_limits_and_incomplete_deflate_frames(self):
        for size in (0, codec.MAX_FRAME_BYTES + 1):
            with self.assertRaises(codec.CodecError):
                extract(codec.MAGIC + struct.pack(">I", size), 100)
            with self.assertRaises(codec.CodecError):
                pack(b'x', size)
        with self.assertRaisesRegex(codec.CodecError, 'byte limit'):
            extract(pack(b'x' * 257), 256)
        with self.assertRaisesRegex(codec.CodecError, 'budget'):
            codec.encode(io.BytesIO(b'1234'), io.BytesIO(), max_original_bytes=3)
        legitimate = zlib.compress(b'A' * 100)
        bomb = zlib.compress(b'A' * (2 * 1024 * 1024))
        for payload, size in [(legitimate[:-1], 100), (legitimate + b'x', 100),
                              (legitimate + legitimate, 100), (bomb, len(bomb) + 1)]:
            header = codec.FRAME.pack(size, len(payload), bytes(32), hashlib.sha256(payload).digest())
            wire = codec.MAGIC + struct.pack(">I", 65536) + bytes([codec.ZLIB]) + header + payload
            with self.assertRaisesRegex(codec.CodecError, 'zlib frame'):
                extract(wire, 65536)

    def test_exact_source_comparison(self):
        wire = pack(b'original')
        for other in (b'origina', b'Original', b'original\x00'):
            with self.assertRaises(codec.CodecError):
                extract(wire, 8, io.BytesIO(other))

    def test_streaming_short_reads_and_short_writes(self):
        class Pipe(io.BytesIO):
            def read(self, n=-1):
                if not 0 <= n <= 256:
                    raise AssertionError(f'Unbounded read: {n}')
                return super().read(min(n, 3))

            def write(self, data):
                return super().write(data[:7])
        original = random.Random(42).randbytes(4993)
        packed = Pipe()
        codec.encode(Pipe(original), packed, max_original_bytes=5000, frame_bytes=256)
        packed.seek(0)
        decoded = Pipe()
        codec.decode(packed, decoded, max_original_bytes=5000, compare_with=Pipe(original))
        self.assertEqual(decoded.getvalue(), original)

    def test_peak_memory_is_bounded_for_long_stream(self):
        frame = 4096
        class Generator:
            def __init__(self, total):
                self.remaining = total

            def read(self, n):
                assert n <= frame
                size = min(n, self.remaining)
                self.remaining -= size
                return b'Z' * size

        total = 16 * 1024 * 1024
        with tempfile.TemporaryFile() as output:
            tracemalloc.start()
            try:
                codec.encode(Generator(total), output, max_original_bytes=total, frame_bytes=frame)
                output.seek(0)
                codec.decode(output, None, max_original_bytes=total, compare_with=Generator(total))
                _, peak = tracemalloc.get_traced_memory()
            finally:
                tracemalloc.stop()
        self.assertLess(peak, 2 * 1024 * 1024)

    def test_cli_no_clobber_corruption_and_private_output(self):
        script = Path(codec.__file__)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src, packed, dest = (root/name for name in ('original', 'packed', 'decoded'))
            original = b'known data' * 100
            src.write_bytes(original)

            def run(*args):
                return subprocess.run([sys.executable, '-B', script, *args, '--max-original-bytes',
                                       str(len(original))], capture_output=True, text=True)
            result = run('encode', src, packed)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(json.loads(result.stdout)['compared_with_source'])
            self.assertEqual(packed.stat().st_mode & 0o777, 0o600)
            self.assertFalse(json.loads(run('verify', packed).stdout)['compared_with_source'])
            self.assertTrue(json.loads(run('verify', packed, '--compare-with', src).stdout)['compared_with_source'])
            self.assertEqual(run('decode', packed, dest).returncode, 0)
            self.assertEqual(dest.read_bytes(), original)
            self.assertNotEqual(run('decode', packed, dest).returncode, 0)
            packed.write_bytes(packed.read_bytes()[:-1])
            self.assertNotEqual(run('decode', packed, root/'partial').returncode, 0)
            self.assertFalse((root/'partial').exists())
            self.assertEqual(src.read_bytes(), original)


if __name__ == '__main__':
    unittest.main()
