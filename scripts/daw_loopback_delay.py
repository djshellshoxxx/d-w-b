#!/usr/bin/env python3
"""Measure relative delay between two simultaneously recorded PCM16 channels.
Requires NumPy. Offline analysis only; does not open audio devices.
Use a split reference and a loopback return in one stereo capture. The result
is differential path delay, not absolute DAW latency unless the reference
and test paths are independently calibrated.
"""
import argparse
import json
import math
from pathlib import Path
import sys
import tempfile
import wave
import numpy as np


def read_pcm(path):
    with wave.open(str(path), 'rb') as w:
        rate, frames = w.getframerate(), w.getnframes()
        if (w.getnchannels(), w.getsampwidth(), w.getcomptype()) != (2, 2, 'NONE'):
            raise ValueError('Expected stereo uncompressed PCM16 capture')
        if not 8000 <= rate <= 48000 or not 0 < frames <= 60 * rate:
            raise ValueError('Capture must be 8–48 kHz and at most 60 seconds')
        data = w.readframes(frames)
    if len(data) != 4 * frames:
        raise ValueError('Truncated PCM16 capture')
    return rate, np.frombuffer(data, dtype='<i2').reshape(-1, 2)


def measure(samples, rate, start, duration, max_delay, min_corr=.8, min_gap=.08):
    """Normalized, zero-mean cross-correlation over all signed integer lags.
    start/duration/max_delay are seconds. Channel 1 is reference; positive
    lag means channel 2 arrives later. All windows have identical lengths.
    """
    if not all(math.isfinite(v) for v in (start, duration, max_delay, min_corr, min_gap)):
        raise ValueError('Non-finite measurement parameter')
    if not .02 <= duration <= 2 or not 0 < max_delay <= .5 or not .5 <= min_corr <= 1 or not 0 < min_gap <= .5:
        raise ValueError('Invalid measurement bounds')
    begin, n, lag = round(start*rate), round(duration*rate), round(max_delay*rate)
    if lag < 1 or begin-lag < 0 or begin+n+lag > len(samples):
        raise ValueError('Reference and complete signed search window must fit capture')
    raw_ref = samples[begin:begin+n, 0]
    raw_search = samples[begin-lag:begin+n+lag, 1]
    ref = raw_ref.astype(np.float64)
    ref -= ref.mean()
    ref_energy = np.dot(ref, ref)
    if ref_energy < n*32**2:
        raise ValueError('Reference signal absent or below 32 PCM RMS codes')
    y = raw_search.astype(np.float64)
    # Convolution with reversed reference yields dot products of equal-length windows.
    fft_size = 1 << (len(y)+n-2).bit_length()
    dots = np.fft.irfft(np.fft.rfft(y, fft_size)*np.fft.rfft(ref[::-1], fft_size), fft_size)[n-1:n+2*lag]
    sums = np.r_[0., np.cumsum(y)]
    sq = np.r_[0., np.cumsum(y*y)]
    window_sums = sums[n:]-sums[:-n]
    energy = np.maximum(0., sq[n:]-sq[:-n]-window_sums**2/n)
    valid = energy >= n*32**2
    corr = np.zeros_like(dots)
    corr[valid] = np.clip(dots[valid]/np.sqrt(energy[valid]*ref_energy), -1., 1.)
    absolute = np.abs(corr)
    best = int(np.argmax(absolute))
    peak = float(absolute[best])
    # Compare distinct local maxima, including search endpoints. A fixed exclusion
    # radius can hide periodic aliases when the search is shorter than that radius.
    # Equal-height plateaus are ambiguous rather than evidence of sample accuracy.
    peaks = (absolute >= np.r_[-np.inf, absolute[:-1]]) & (absolute >= np.r_[absolute[1:], -np.inf])
    peaks[best] = False
    rival = float(np.max(absolute[peaks])) if np.any(peaks) else 0.0
    selected = raw_search[best:best+n]
    clipped = bool(np.any((raw_ref == -32768)|(raw_ref == 32767)) or np.any((selected == -32768)|(selected == 32767)))
    checks = {'correlation': peak >= min_corr,
              'unique_match': peak-rival >= min_gap,
              'inside_search_bounds': 0 < best < 2*lag,
              'unclipped': not clipped}
    passed = all(checks.values())
    signed_lag = best-lag
    return {'pass': passed, 'delay_frames': signed_lag if passed else None,
            'delay_ms': 1000*signed_lag/rate if passed else None,
            'candidate_frames': signed_lag, 'correlation': float(corr[best]),
            'competing_absolute_correlation': rival, 'checks': checks,
            'reference_start_frames': begin, 'reference_duration_frames': n,
            'search_radius_frames': lag, 'sample_rate_hz': rate}


def write_pcm(path, samples, rate):
    with Path(path).open('xb') as f:
        with wave.open(f, 'wb') as w:
            w.setparams((samples.shape[1], 2, rate, 0, 'NONE', 'not compressed'))
            w.writeframes(samples.astype('<i2').tobytes())


def marker(rate, n, seed):
    rng = np.random.default_rng(seed)
    # Windowed, smoothed broadband stimulus at conservative peak level.
    smooth = np.convolve(rng.standard_normal(n), np.ones(5)/5, mode='same')
    smooth *= np.hanning(n)
    return np.rint(8192*smooth/np.max(np.abs(smooth))).astype(np.int16)


def generate(path):
    rate = 48000
    x = np.zeros((3*rate, 1), dtype=np.int16)
    for i, start in enumerate((.5,1.3,2.1)):
        j = round(start*rate)
        x[j:j+rate//5,0] = marker(rate, rate//5, i+910)
    write_pcm(path, x, rate)
    return {'file': str(path), 'sample_rate_hz': rate, 'marker_starts_seconds': [.5,1.3,2.1], 'marker_duration_seconds': .2, 'note': 'Mono stimulus; split into a reference path and test path, then capture both in the same stereo recording.'}


def self_test():
    rate = 48000
    start, duration, radius = .5, .2, .1
    n, j = round(rate*duration), round(rate*start)
    x = marker(rate,n,9)
    results=[]
    def case(name, offset=0, scale=1., noise=0., mode='normal', expected=True):
        y = np.zeros((rate*2,2),dtype=np.int16)
        y[j:j+n,0]=x
        z = x.astype(float)*scale
        if noise: z += np.random.default_rng(17).normal(0,noise,n)
        if mode=='unrelated': z=marker(rate,n,200).astype(float)
        if mode=='silent': z=np.zeros(n)
        if mode=='periodic':
            z=3000*np.sin(2*np.pi*400*np.arange(n)/rate)
            y[j:j+n,0]=np.rint(z).astype(np.int16)
            # Continuous periodic alternative matches across entire search.
            t=np.arange(n+2*round(radius*rate)); y[j-round(radius*rate):j+n+round(radius*rate),1]=np.rint(3000*np.sin(2*np.pi*400*t/rate)).astype(np.int16)
        else: y[j+offset:j+offset+n,1]=np.clip(np.rint(z),-32768,32767).astype(np.int16)
        result=measure(y,rate,start,duration,radius)
        assert result['pass']==expected, (name,result)
        if expected: assert result['delay_frames']==offset,(name,result)
        results.append(name)
        return y
    original=case('zero lag')
    case('positive non-block-aligned lag',731)
    case('negative lag',-1399)
    case('attenuated polarity-inverted response',1123,-.42)
    case('additive noise',1801,.8,150)
    case('silent return',mode='silent',expected=False)
    case('unrelated return',mode='unrelated',expected=False)
    case('ambiguous periodic signal',mode='periodic',expected=False)
    # A 2 kHz periodic capture has multiple equally valid signed lags within 1 ms.
    # Shift by one sample so the first maximum is not a search endpoint.
    narrow = np.zeros((rate*2, 2), dtype=np.int16)
    radius_frames = rate//1000
    t = np.arange(n+2*radius_frames)
    periodic = np.rint(3000*np.sin(2*np.pi*2000*t/rate)).astype(np.int16)
    narrow[j-radius_frames:j+n+radius_frames,1] = periodic
    narrow[j:j+n,0] = periodic[radius_frames+1:radius_frames+1+n]
    result = measure(narrow,rate,start,duration,.001)
    assert not result['pass'] and not result['checks']['unique_match'], result
    results.append('narrow-radius periodic aliases rejected')
    # A genuine broadband delay in the same narrow window remains measurable.
    narrow[:] = 0
    narrow[j:j+n,0] = x
    narrow[j+17:j+17+n,1] = x
    result = measure(narrow,rate,start,duration,.001)
    assert result['pass'] and result['delay_frames']==17, result
    results.append('narrow-radius broadband delay accepted')
    case('clipped return',offset=120,scale=6,expected=False)
    case('search boundary',offset=4800,expected=False)
    for name,args in [('incomplete search window',(.01,.2,.1)),('nonfinite parameter',(.5,float('nan'),.1)),('zero search radius',(.5,.2,0))]:
        try: measure(original,rate,*args)
        except ValueError: results.append(name)
        else: raise AssertionError(name)
    try: measure(np.zeros_like(original),rate,start,duration,radius)
    except ValueError: results.append('silent reference')
    else: raise AssertionError('silent reference')
    with tempfile.TemporaryDirectory() as d:
        p=Path(d)/'capture.wav';write_pcm(p,original,rate)
        r,s=read_pcm(p);assert r==rate and np.array_equal(s,original);results.append('PCM roundtrip')
        p.write_bytes(p.read_bytes()[:-4])
        try: read_pcm(p)
        except ValueError: results.append('truncated capture')
        else: raise AssertionError('truncated capture')
        p=Path(d)/'stimulus.wav';generate(p)
        try: generate(p)
        except FileExistsError: results.append('stimulus overwrite protection')
        else: raise AssertionError('overwrite')
    return {'pass':True,'cases':results,'count':len(results),'note':'Synthetic checks only; no hardware measured.'}


def main():
    p=argparse.ArgumentParser(description=__doc__);sub=p.add_subparsers(dest='action',required=True)
    g=sub.add_parser('generate');g.add_argument('wav')
    m=sub.add_parser('measure');m.add_argument('wav');m.add_argument('--start',type=float,action='append',required=True,help='Reference window start in seconds; repeat for multiple markers');m.add_argument('--duration',type=float,default=.2);m.add_argument('--max-delay',type=float,default=.1);m.add_argument('--min-correlation',type=float,default=.8);m.add_argument('--min-gap',type=float,default=.08)
    sub.add_parser('self-test');a=p.parse_args()
    try:
        if a.action=='generate': result=generate(a.wav)
        elif a.action=='self-test': result=self_test()
        else:
            rate,samples=read_pcm(a.wav)
            rows=[measure(samples,rate,start,a.duration,a.max_delay,a.min_correlation,a.min_gap) for start in a.start]
            delays=[r['delay_ms'] for r in rows if r['pass']]
            passed=all(r['pass'] for r in rows)
            result={'file':a.wav,'pass':passed,'measurements':rows,'median_delay_ms':float(np.median(delays)) if passed else None,'peak_to_peak_delay_ms':max(delays)-min(delays) if passed and len(delays)>1 else None,'note':'Differential delay in one simultaneous capture. Not absolute device or end-to-end DAW latency without calibration. Repeat markers measure observed variation, not sustained scheduling jitter.'}
        print(json.dumps(result,indent=2,allow_nan=False))
        return 2 if result.get('pass') is False else 0
    except (ValueError,OSError,wave.Error) as e:
        p.exit(1,f'Error: {e}\n')

if __name__=='__main__': sys.exit(main())
