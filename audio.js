/*
 * DON'T RING! Web版 効果音合成
 * Unity版 AudioSynth の移植。素材ファイルなしで全てコード合成する。
 * iOS Safari では AudioContext の解放（resume）がユーザー操作内で必要なため、最初のジェスチャで初期化する。
 */
(function (global) {
    'use strict';

    function mulberry32(seed) {
        let a = seed >>> 0;
        return function () {
            a |= 0; a = (a + 0x6D2B79F5) | 0;
            let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function DontRingAudio() {
        this._ctx = null;
        this._master = null;
        this._buffers = null;
        this._volume = 0.9;
        this._unlocked = false;
    }

    DontRingAudio.prototype.setVolume = function (v) {
        this._volume = Math.max(0, Math.min(1, v));
        if (this._master && this._ctx) this._master.gain.value = this._volume;
    };

    /** ユーザー操作の中で呼ぶこと（iOSの自動再生ポリシー対策）。 */
    DontRingAudio.prototype.unlock = function () {
        const AC = global.AudioContext || global.webkitAudioContext;
        if (!AC) return;
        if (!this._ctx) {
            this._ctx = new AC();
            this._master = this._ctx.createGain();
            this._master.gain.value = this._volume;
            this._master.connect(this._ctx.destination);
            this._buffers = this._buildBuffers();
        }
        if (this._ctx.state === 'suspended') {
            const p = this._ctx.resume();
            if (p && p.catch) p.catch(function () { /* 音が出なくても続行 */ });
        }
        this._unlocked = true;
    };

    /** 停止中（suspended/interrupted）なら再開を試みる。iOSでは中断後にinterrupted状態になることがある。 */
    DontRingAudio.prototype.resumeIfNeeded = function () {
        if (this._ctx && this._ctx.state !== 'running') {
            try {
                const p = this._ctx.resume();
                if (p && p.catch) p.catch(function () { /* 音が出なくても続行 */ });
            } catch (e) { /* 無視 */ }
        }
    };

    DontRingAudio.prototype.play = function (name, scale) {
        if (!this._ctx || !this._buffers || this._volume <= 0.001) return;
        this.resumeIfNeeded();
        const buf = this._buffers[name];
        if (!buf) return;
        try {
            const src = this._ctx.createBufferSource();
            src.buffer = buf;
            const g = this._ctx.createGain();
            g.gain.value = Math.max(0, Math.min(1, scale == null ? 1 : scale));
            src.connect(g);
            g.connect(this._master);
            src.start();
        } catch (e) { /* 音声が使えない環境でもゲームは続行する */ }
    };

    DontRingAudio.prototype._makeBuffer = function (durationSec, fill) {
        const sr = this._ctx.sampleRate;
        const n = Math.max(1, Math.round(sr * durationSec));
        const buf = this._ctx.createBuffer(1, n, sr);
        const data = buf.getChannelData(0);
        fill(data, sr);
        return buf;
    };

    DontRingAudio.prototype._buildBuffers = function () {
        const self = this;
        const clamp = (v) => Math.max(-1, Math.min(1, v));
        return {
            bell: this._makeBuffer(0.75, function (d, sr) {
                const partials = [[1.00, 0.55, 9], [2.74, 0.38, 22], [5.43, 0.26, 38], [8.21, 0.14, 60], [3.76, 0.20, 30]];
                const base = 1318;
                const rng = mulberry32(12345);
                let prevNoise = 0;
                for (let i = 0; i < d.length; i++) {
                    const t = i / sr;
                    const attack = 1 - Math.exp(-t * 900);
                    let v = 0;
                    for (const p of partials) v += p[1] * Math.sin(2 * Math.PI * base * p[0] * t) * Math.exp(-p[2] * t);
                    const noise = rng() * 2 - 1;
                    const hp = noise - prevNoise; prevNoise = noise;
                    v += hp * 0.35 * Math.exp(-t * 260);
                    d[i] = Math.tanh(v * attack * 1.1) * 0.85;
                }
            }),
            dull: this._makeBuffer(0.18, function (d, sr) {
                const rng = mulberry32(777);
                let lp = 0;
                for (let i = 0; i < d.length; i++) {
                    const t = i / sr;
                    const freq = 185 + (72 - 185) * (1 - Math.exp(-t * 34));
                    const tone = Math.sin(2 * Math.PI * freq * t) * Math.exp(-t * 26) * 0.75;
                    const noise = rng() * 2 - 1;
                    lp += (noise - lp) * 0.18;
                    d[i] = clamp(tone + lp * 0.55 * Math.exp(-t * 42));
                }
            }),
            click: self._toneBuffer(1250, 0.055, 140, 0.5, 0.25),
            beepLow: self._toneBuffer(740, 0.14, 14, 0.55, 0),
            beepHigh: self._toneBuffer(1180, 0.22, 10, 0.6, 0),
            cue: self._toneBuffer(620, 0.08, 40, 0.30, 0),
            win: self._melodyBuffer([880, 1174, 1568], 0.11, 0.5),
            lose: self._melodyBuffer([392, 330], 0.16, 0.5)
        };
    };

    DontRingAudio.prototype._toneBuffer = function (freq, duration, decay, gain, noiseAmt) {
        const clamp = (v) => Math.max(-1, Math.min(1, v));
        return this._makeBuffer(duration, function (d, sr) {
            const rng = mulberry32(Math.round(freq));
            for (let i = 0; i < d.length; i++) {
                const t = i / sr;
                const attack = 1 - Math.exp(-t * 300);
                let v = Math.sin(2 * Math.PI * freq * t) * gain * Math.exp(-decay * t) * attack;
                if (noiseAmt > 0) v += (rng() * 2 - 1) * noiseAmt * Math.exp(-t * 160);
                d[i] = clamp(v);
            }
        });
    };

    DontRingAudio.prototype._melodyBuffer = function (freqs, noteDuration, gain) {
        const total = noteDuration * freqs.length + 0.12;
        const clamp = (v) => Math.max(-1, Math.min(1, v));
        return this._makeBuffer(total, function (d, sr) {
            for (let i = 0; i < d.length; i++) {
                const t = i / sr;
                const idx = Math.min(Math.floor(t / noteDuration), freqs.length - 1);
                const local = t - idx * noteDuration;
                let v = Math.sin(2 * Math.PI * freqs[idx] * t) * gain * Math.exp(-local * 7);
                v += Math.sin(2 * Math.PI * freqs[idx] * 2 * t) * gain * 0.22 * Math.exp(-local * 12);
                d[i] = clamp(v);
            }
        });
    };

    /** 振動。iOS Safariは navigator.vibrate 非対応のため、その場合は何もしない（音と表示で代替）。 */
    function vibrate(ms) {
        try { if (navigator && typeof navigator.vibrate === 'function') navigator.vibrate(ms); } catch (e) { /* 無視 */ }
    }

    global.DontRingAudio = DontRingAudio;
    global.DontRingVibrate = vibrate;
})(typeof window !== 'undefined' ? window : globalThis);
