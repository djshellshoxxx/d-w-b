#!/usr/bin/env python3
"""Offline, dependency-free PCM16 fixture and inspection tool for DAW Web.
Only synthetic audio is generated; no microphone, network or hardware access.
"""
import argparse
import array
from contextlib import contextmanager
import hashlib
import json
import math
import random
from pathlib import Path
import sys
import tempfile
import wave

RATE = 48000
DURATION = 4

def pcm_bytes(values):
    out = array.array('h', values)
    if sys.byteorder != 'little':
        out.byteswap()
    return out.tobytes()

def fixture(path, channels):
    # Distinct channel tones separated by quiet intervals; conservative peak -12 dBFS.
    def samples():
        for i in range(RATE * DURATION):
            t = i / RATE
            for c in range(channels):
                start = 0.5 + c * 1.5
                local = t - start
                if 0 <= local < 1:
                    envelope = min(1, local / .01, (1-local) / .01)
                    yield round(8192 * envelope * math.sin(2 * math.pi * (440 if c == 0 else 880) * local))
                else:
                    yield 0
    with Path(path).open('xb') as stream:
        with wave.open(stream, 'wb') as w:
            w.setparams((channels, 2, RATE, 0, 'NONE', 'not compressed'))
            w.writeframes(pcm_bytes(samples()))

def hash_file(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


@contextmanager
def open_capture(path):
    """Check declared RIFF/data extents and whole PCM frames before decoding."""
    with Path(path).open('rb') as stream:
        size = stream.seek(0, 2)
        stream.seek(0)
        header = stream.read(12)
        if len(header) != 12 or header[:4] != b'RIFF' or header[8:] != b'WAVE':
            raise ValueError('Expected RIFF/WAVE capture')
        end = 8 + int.from_bytes(header[4:8], 'little')
        if end > size:
            raise ValueError('Truncated WAV payload')
        fmt = None
        while stream.tell() + 8 <= end:
            chunk = stream.read(8)
            count = int.from_bytes(chunk[4:], 'little')
            next_chunk = stream.tell() + count + (count & 1)
            if next_chunk > end:
                raise ValueError('Truncated WAV payload')
            if chunk[:4] == b'fmt ':
                if count < 16:
                    raise ValueError('Incomplete WAV format chunk')
                fmt = stream.read(16)
            if chunk[:4] == b'data':
                break
            stream.seek(next_chunk)
        else:
            raise ValueError('Missing WAV data chunk')
        if fmt is None or len(fmt) != 16:
            raise ValueError('Missing or incomplete WAV format chunk')
        channels = int.from_bytes(fmt[2:4], 'little')
        rate = int.from_bytes(fmt[4:8], 'little')
        byte_rate = int.from_bytes(fmt[8:12], 'little')
        alignment = int.from_bytes(fmt[12:14], 'little')
        bits = int.from_bytes(fmt[14:16], 'little')
        # wave rounds bit depth up to bytes and ignores byte rate/block alignment.
        if bits != 16 or not channels or not rate or alignment != channels * 2 or byte_rate != rate * alignment:
            raise ValueError('Inconsistent PCM16 WAV format')
        stream.seek(0)
        with wave.open(stream, 'rb') as w:
            # wave.getnframes() rounds down partial frames. Validate the
            # declared byte count, not just the last complete decoded frame.
            if count % (w.getnchannels() * w.getsampwidth()):
                raise ValueError('Incomplete WAV PCM frame')
            yield w


def inspect(path):
    p = Path(path)
    with open_capture(p) as w:
        n, rate, frames, width = w.getnchannels(), w.getframerate(), w.getnframes(), w.getsampwidth()
        if width != 2 or n not in (1, 2) or w.getcomptype() != 'NONE':
            raise ValueError('Expected mono/stereo uncompressed PCM16 WAV')
        if not 8000 <= rate <= 48000 or not 0 < frames <= rate * 60:
            raise ValueError('Outside DAW Web supported recording bounds (8–48 kHz, 60 s)')
        values = array.array('h'); values.frombytes(w.readframes(frames))
        if sys.byteorder != 'little': values.byteswap()
        if len(values) != n * frames:
            raise ValueError('Truncated WAV payload')
    metrics = []
    for c in range(n):
        x = values[c::n]
        peak = max(abs(v) for v in x)
        rms = math.sqrt(sum(v*v for v in x) / frames)
        metrics.append({'channel': c+1, 'peak_dbfs': round(20*math.log10(peak/32768), 3) if peak else None,
                        'rms_dbfs': round(20*math.log10(rms/32768), 3) if rms else None,
                        'dc_normalized': round(sum(x)/(frames*32768), 8),
                        'full_scale_samples': sum(v in (-32768,32767) for v in x),
                        'nonzero_samples': sum(v != 0 for v in x)})
    return {'file': str(p), 'sha256': hash_file(p), 'channels': n,
            'sample_rate_hz': rate, 'frames': frames, 'seconds': frames/rate, 'channel_metrics': metrics}

def generate(directory):
    root = Path(directory); root.mkdir(parents=True, exist_ok=True)
    paths = [root/'daw-mono-48k.wav', root/'daw-stereo-48k.wav']
    # Refuse to overwrite user files.
    if any(p.exists() or p.is_symlink() for p in paths): raise FileExistsError('Fixture output already exists; choose a new directory')
    for p, n in zip(paths, (1,2)): fixture(p,n)
    return [inspect(p) for p in paths]

def verify_fixture(path, offset_frames=0, min_isolation_db=20.0):
    """Measure known stereo fixture windows, not a physical device latency test."""
    if not isinstance(offset_frames, int) or offset_frames < 0:
        raise ValueError('Offset must be a nonnegative integer frame count')
    if not math.isfinite(min_isolation_db) or not 0 <= min_isolation_db <= 100:
        raise ValueError('Isolation threshold must be within 0–100 dB')
    with open_capture(path) as w:
        if (w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getcomptype()) != (2, 2, RATE, 'NONE'):
            raise ValueError('Expected stereo PCM16 at 48 kHz; resampling is not supported by this check')
        if not offset_frames + RATE*DURATION <= w.getnframes() <= RATE*60:
            raise ValueError('Recording does not contain the complete four-second fixture at this offset')
        # Reject a truncated declared payload even when the selected fixture
        # precedes the missing tail. The last complete stereo PCM16 frame
        # must exist; this does not broaden the audio checks beyond the window.
        w.setpos(w.getnframes() - 1)
        if len(w.readframes(1)) != 4: raise ValueError('Truncated WAV payload')
        w.setpos(offset_frames)
        values = array.array('h'); values.frombytes(w.readframes(RATE*DURATION))
        if sys.byteorder != 'little': values.byteswap()
        if len(values) != 2*RATE*DURATION: raise ValueError('Truncated WAV payload')
    def rms(channel, start, end):
        x = values[2*start+channel:2*end+channel:2]
        return math.sqrt(sum(v*v for v in x)/len(x))
    def tone(channel, start, end, hz):
        x = values[2*start+channel:2*end+channel:2]
        # Direct quadrature projection at the expected exact frequency; phase-independent.
        theta = 2*math.pi*hz/RATE
        re = sum(v*math.cos(theta*i) for i,v in enumerate(x))
        im = sum(v*math.sin(theta*i) for i,v in enumerate(x))
        return 2*math.hypot(re,im)/len(x)
    def ratio(a,b):
        return round(20*math.log10(a/b),3) if a > 0 and b > 0 else None
    results = []
    for c, hz in enumerate((440,880)):
        # Interior 0.8 s, away from the fixture's fades; matched silence window.
        start = RATE*(6+15*c)//10; end = start+RATE*8//10
        signal = rms(c,start,end); leakage = rms(1-c,start,end)
        # Check all expected quiet regions, including the gap between tones.
        # Leave 100 ms around each tone for fades and small alignment errors;
        # short windows avoid diluting a transient across seconds of silence.
        quiet_ranges = ((0, RATE*(4+15*c)//10),
                        (RATE*(16+15*c)//10, RATE*DURATION))
        window = RATE//10
        silence = max(rms(c, a, min(a+window, end))
                      for start, end in quiet_ranges
                      for a in range(start, end, window))
        # Short overlapping windows detect dropouts hidden by whole-tone RMS.
        active_window = RATE//20
        active_min = min(rms(c, a, a+active_window)
                         for a in range(start, end-active_window+1, active_window//2))
        fundamental = tone(c,start,end,hz)
        # RMS alone cannot distinguish the expected tone from replacement noise.
        active_tone_min = min(tone(c, a, a+active_window, hz)
                              for a in range(start, end-active_window+1, active_window//2))
        other = tone(c,start,end,880 if c==0 else 440)
        required = 10**(min_isolation_db/20)
        full_scale = sum(v in (-32768, 32767) for v in values[c::2])
        checks = {'signal_present':signal >= 32,
                  'active_continuity':active_min >= max(32, signal/2),
                  'active_tone_continuity':active_tone_min >= max(32, fundamental/2),
                  'no_full_scale_samples':full_scale == 0,
                  'channel_isolation':signal >= 32 and signal >= required*leakage,
                  'quiet_intervals':signal >= 32 and signal >= required*silence,
                  'expected_tone':fundamental >= 32 and fundamental >= required*other and fundamental >= signal}
        results.append({'channel':c+1,'expected_hz':hz,'signal_rms_pcm':round(signal,3),
                        'other_channel_rms_pcm':round(leakage,3),'quiet_rms_pcm':round(silence,3),
                        'minimum_active_50ms_rms_pcm':round(active_min,3),
                        'minimum_active_50ms_tone_pcm':round(active_tone_min,3),
                        'isolation_db':ratio(signal,leakage),'quiet_ratio_db':ratio(signal,silence),
                        'full_scale_samples':full_scale,
                        'expected_tone_pcm':round(fundamental,3),'other_tone_pcm':round(other,3),
                        'checks':checks})
    return {'file':str(path),'offset_frames':offset_frames,'minimum_isolation_db':min_isolation_db,
            'pass':all(all(x['checks'].values()) for x in results),'channels':results,
            'note':'Null ratio means zero signal or zero denominator; see raw RMS. This is a fixture comparison, not a measured device latency.'}


def capture_structure_test(root, original):
    base = original.read_bytes()
    def u32(data, offset, value):
        data = bytearray(data)
        data[offset:offset+4] = value.to_bytes(4, 'little')
        return bytes(data)
    def riff(data):
        return u32(data, 4, len(data)-8)
    data_size = len(base)-44  # fixture() writes a canonical PCM16 header.
    metadata = b'JUNK\x03\x00\x00\x00abc\x00'
    cases = {
        'odd-data-truncated': (u32(u32(base,40,data_size+1),4,len(base)-6), False),
        'odd-data-padded': (riff(u32(base+b'\0\0',40,data_size+1)), False),
        'partial-stereo-frame': (riff(u32(base+b'\0\0',40,data_size+2)), False),
        'riff-extent-truncated': (u32(base,4,len(base)), False),
        'data-outside-riff': (u32(base,4,len(base)-12), False),
        'valid-odd-metadata': (riff(base[:36]+metadata+base[36:]), True),
        'valid-trailing-metadata': (riff(base+metadata), True),
        'valid-extra-frame': (riff(u32(base+b'\0'*4,40,data_size+4)), True),
        'wrong-block-alignment': (u32(base,32,(16<<16)|2), False),
        'zero-block-alignment': (u32(base,32,16<<16), False),
        'wrong-byte-rate': (u32(base,28,1), False),
        'zero-byte-rate': (u32(base,28,0), False),
        'short-format': (riff(u32(base[:34]+base[36:],16,14)), False),
        **{f'non-pcm16-depth-{bits}': (u32(base,32,(bits<<16)|4), False)
           for bits in range(9,16)},
    }
    for name, (data, expected) in cases.items():
        path = root/f'{name}.wav'; path.write_bytes(data)
        for action in (inspect, verify_fixture):
            try:
                result = action(path)
            except ValueError:
                assert not expected, f'{action.__name__} rejected {name}'
            else:
                assert expected, f'{action.__name__} accepted {name}'
                if action is verify_fixture:
                    assert result['pass'], f'Fixture failed: {name}'
    return list(cases)


def fixture_test():
    with tempfile.TemporaryDirectory() as d:
        root=Path(d); original=root/'original.wav'; fixture(original,2)
        with wave.open(str(original),'rb') as w:
            raw=array.array('h'); raw.frombytes(w.readframes(w.getnframes()))
        if sys.byteorder != 'little': raw.byteswap()
        left,right=raw[::2],raw[1::2]
        def write(name,a,b,delay=0):
            out=root/name
            with wave.open(str(out),'wb') as w:
                w.setparams((2,2,RATE,0,'NONE','not compressed'))
                w.writeframes(pcm_bytes([0]*(delay*2)))
                w.writeframes(pcm_bytes(v for pair in zip(a,b) for v in pair))
            return out
        assert verify_fixture(original)['pass']
        assert not verify_fixture(write('swap.wav',right,left))['pass']
        assert not verify_fixture(write('leak.wav',left,[r+round(l*.25) for l,r in zip(left,right)]))['pass']
        assert not verify_fixture(write('silent.wav',[0]*len(left),[0]*len(right)))['pass']
        clipped = write('clipped.wav', [max(-32768,min(32767,v*5)) for v in left],
                        [max(-32768,min(32767,v*5)) for v in right])
        clipped_result = verify_fixture(clipped)
        assert not clipped_result['pass']
        assert all(not row['checks']['no_full_scale_samples'] for row in clipped_result['channels'])
        # Noise between the two tone windows previously escaped the silence check.
        noisy = left[:]
        for i in range(165*RATE//100, 185*RATE//100):
            noisy[i] = 6000 if i % 2 else -6000
        noise_result = verify_fixture(write('inter-tone-noise.wav', noisy, right))
        assert not noise_result['pass']
        assert not noise_result['channels'][0]['checks']['quiet_intervals']
        assert noise_result['channels'][0]['checks']['expected_tone']
        # A substantial dropout used to pass aggregate tone and RMS checks.
        for channel, start in ((0, 85*RATE//100), (1, 2375*RATE//1000)):
            a,b = left[:],right[:]
            target = (a,b)[channel]
            target[start:start+RATE//5] = array.array('h', [0])*(RATE//5)
            dropout = verify_fixture(write(f'dropout-{channel}.wav',a,b))
            assert not dropout['pass']
            assert not dropout['channels'][channel]['checks']['active_continuity']
            assert dropout['channels'][channel]['checks']['expected_tone']
        # Noise can mask a dropout in RMS while the expected tone is absent.
        for channel, start in ((0, 85*RATE//100), (1, 2375*RATE//1000)):
            a,b = left[:],right[:]
            target = (a,b)[channel]
            rng = random.Random(136+channel)
            target[start:start+RATE//5] = array.array('h', (rng.randint(-10000,10000) for _ in range(RATE//5)))
            masked = verify_fixture(write(f'masked-dropout-{channel}.wav',a,b))
            checks = masked['channels'][channel]['checks']
            assert checks['active_continuity'] and checks['expected_tone']
            assert not masked['pass'], f'Noise-masked dropout accepted on channel {channel+1}'
            assert not checks['active_tone_continuity']
        # Small amounts of noise must not cause a false failure.
        rng = random.Random(137)
        a,b = left[:],right[:]
        for channel, target in enumerate((a,b)):
            start = RATE*(6+15*channel)//10
            for i in range(start,start+RATE*8//10):
                target[i] += rng.randint(-300,300)
        assert verify_fixture(write('continuous-with-noise.wav',a,b))['pass']
        # A uniformly attenuated but continuous signal must still qualify.
        assert verify_fixture(write('attenuated.wav',[round(v/8) for v in left],[round(v/8) for v in right]))['pass']
        assert verify_fixture(write('polarity.wav',[-v for v in left],[-v for v in right]))['pass']
        delayed=write('delay.wav',left,right,24000)
        assert verify_fixture(delayed,24000)['pass']
        assert not verify_fixture(delayed)['pass']
        # A valid fixture followed by missing declared capture frames must
        # not produce a passing diagnostic receipt. A complete tail is valid.
        complete = write('complete-tail.wav', left + array.array('h', [0])*RATE,
                         right + array.array('h', [0])*RATE, 24000)
        assert verify_fixture(complete, 24000)['pass']
        for name, missing in (('missing-tail.wav', RATE*4), ('partial-last-frame.wav', 1)):
            broken = root/name; broken.write_bytes(complete.read_bytes()[:-missing])
            try: verify_fixture(broken, 24000)
            except ValueError as error: assert str(error) == 'Truncated WAV payload'
            else: raise AssertionError('Truncated declared capture accepted: ' + name)
        for bad in (-1, RATE*60):
            try: verify_fixture(original,bad)
            except ValueError: pass
            else: raise AssertionError('Invalid offset accepted')
        return {'fixture_tests':'passed','cases':['correct mapping','swapped channels rejected','25% leakage rejected','silence rejected','full-scale clipping rejected','inter-tone noise rejected','left dropout rejected','right dropout rejected','left noise-masked dropout rejected','right noise-masked dropout rejected','continuous tone with small noise accepted','uniform attenuation accepted','polarity inversion accepted','known delay with explicit offset accepted','wrong offset rejected','complete trailing capture accepted','missing declared tail rejected','partial last frame rejected','negative offset rejected','out-of-range offset rejected'] + capture_structure_test(root, original)}

def self_test():
    with tempfile.TemporaryDirectory() as d:
        a = generate(Path(d)/'a'); b = generate(Path(d)/'b')
        assert [x['sha256'] for x in a] == [x['sha256'] for x in b]
        for n, x in enumerate(a, 1):
            assert x['frames'] == RATE*DURATION and x['channels'] == n
            assert all(m['full_scale_samples']==0 and m['nonzero_samples']>0 for m in x['channel_metrics'])
        p = Path(a[1]['file']); broken = Path(d)/'truncated.wav'; broken.write_bytes(p.read_bytes()[:-4])
        try: inspect(broken)
        except ValueError: pass
        else: raise AssertionError('Truncated WAV accepted')
        try: generate(Path(d)/'a')
        except FileExistsError: pass
        else: raise AssertionError('Existing fixture overwritten')
        existing = Path(a[0]['file']); prior = hash_file(existing)
        try: fixture(existing, 1)
        except FileExistsError: pass
        else: raise AssertionError('Exclusive fixture creation failed')
        assert hash_file(existing) == prior
        return {'self_test': 'passed', 'cases': ['deterministic SHA-256', 'mono/stereo format and frames', 'non-silent unclipped channels', 'truncation rejection', 'overwrite protection', 'exclusive fixture creation'], 'fixture_sha256': [x['sha256'] for x in a]}

def main():
    p=argparse.ArgumentParser(description=__doc__); sub=p.add_subparsers(dest='action',required=True)
    g=sub.add_parser('generate'); g.add_argument('directory')
    i=sub.add_parser('inspect'); i.add_argument('wav',nargs='+')
    sub.add_parser('self-test')
    v=sub.add_parser('verify-fixture'); v.add_argument('wav'); v.add_argument('--offset-frames',type=int,default=0); v.add_argument('--min-isolation-db',type=float,default=20.0)
    sub.add_parser('fixture-test')
    args=p.parse_args()
    try:
        if args.action=='verify-fixture': result=verify_fixture(args.wav,args.offset_frames,args.min_isolation_db)
        elif args.action=='fixture-test': result=fixture_test()
        else: result=generate(args.directory) if args.action=='generate' else ([inspect(x) for x in args.wav] if args.action=='inspect' else self_test())
        print(json.dumps(result,indent=2))
        if args.action=='verify-fixture' and not result['pass']: return 2
    except (OSError,ValueError,wave.Error) as e:
        p.exit(1,f'Error: {e}\n')
if __name__=='__main__': sys.exit(main())
