// Lumivox DSP engine. Runs fully on the user's device (browser worker or Node for tests).
// Chain: mono downmix -> high-pass -> spectral denoise (decision-directed Wiener) -> voice EQ
//        -> de-ess -> compressor -> loudness normalise (BS.1770) -> peak limiter.
(function (root) {
	"use strict";

	// ---------- FFT (in-place radix-2) ----------
	function makeFFT(n) {
		const levels = Math.log2(n) | 0;
		const rev = new Uint32Array(n);
		for (let i = 0; i < n; i++) {
			let r = 0;
			for (let b = 0; b < levels; b++) r |= ((i >>> b) & 1) << (levels - 1 - b);
			rev[i] = r;
		}
		const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
		for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
		function transform(re, im, inverse) {
			for (let i = 0; i < n; i++) {
				const j = rev[i];
				if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
			}
			const s = inverse ? 1 : -1;
			for (let size = 2; size <= n; size <<= 1) {
				const half = size >> 1, step = n / size;
				for (let i = 0; i < n; i += size) {
					for (let j = 0, k = 0; j < half; j++, k += step) {
						const a = i + j, b = a + half;
						const wr = cos[k], wi = s * sin[k];
						const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
						re[b] = re[a] - tr; im[b] = im[a] - ti;
						re[a] += tr; im[a] += ti;
					}
				}
			}
			if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
		}
		return transform;
	}

	// ---------- biquads (RBJ cookbook) ----------
	function biquad(type, f0, sr, q, gainDb) {
		const A = Math.pow(10, (gainDb || 0) / 40), w = 2 * Math.PI * f0 / sr;
		const cw = Math.cos(w), sw = Math.sin(w), alpha = sw / (2 * q);
		let b0, b1, b2, a0, a1, a2;
		if (type === "highpass") { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; }
		else if (type === "peak") { b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A; }
		else if (type === "lowshelf" || type === "highshelf") {
			const sq = 2 * Math.sqrt(A) * alpha, sg = type === "lowshelf" ? 1 : -1;
			b0 = A * ((A + 1) - sg * (A - 1) * cw + sq);
			b1 = sg * 2 * A * ((A - 1) - sg * (A + 1) * cw);
			b2 = A * ((A + 1) - sg * (A - 1) * cw - sq);
			a0 = (A + 1) + sg * (A - 1) * cw + sq;
			a1 = -sg * 2 * ((A - 1) + sg * (A + 1) * cw);
			a2 = (A + 1) + sg * (A - 1) * cw - sq;
		}
		return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
	}
	function runBiquad(x, c, out) {
		out = out || x;
		let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
		const [b0, b1, b2, a1, a2] = c;
		for (let i = 0; i < x.length; i++) {
			const xi = x[i], y = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
			x2 = x1; x1 = xi; y2 = y1; y1 = y; out[i] = y;
		}
		return out;
	}

	// ---------- stages ----------
	function downmix(channels) {
		if (channels.length === 1) return Float32Array.from(channels[0]);
		const n = channels[0].length, out = new Float32Array(n);
		for (const ch of channels) for (let i = 0; i < n; i++) out[i] += ch[i] / channels.length;
		return out;
	}

	function denoise(x, sr, opts, progress) {
		const N = sr >= 32000 ? 2048 : 1024, hop = N / 4, bins = N / 2 + 1;
		const fft = makeFFT(N);
		const win = new Float64Array(N);
		for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
		const pad = N;
		const len = x.length, total = len + 2 * pad;
		const frames = Math.ceil((total - N) / hop) + 1;
		const src = new Float32Array(frames * hop + N);
		src.set(x, pad);

		// 1) noise profile: average spectrum of the quietest 12% of frames (that are not digital silence)
		const energy = new Float64Array(frames);
		for (let f = 0; f < frames; f++) {
			let e = 0; const o = f * hop;
			for (let i = 0; i < N; i++) { const v = src[o + i]; e += v * v; }
			energy[f] = e;
		}
		const idx = Array.from(energy.keys()).filter((f) => energy[f] > 1e-10 && f * hop >= pad - N / 2 && f * hop + N <= pad + len + N / 2);
		idx.sort((a, b) => energy[a] - energy[b]);
		const take = idx.slice(0, Math.max(8, Math.min(600, Math.floor(idx.length * 0.12))));
		const noise = new Float64Array(bins);
		const re = new Float64Array(N), im = new Float64Array(N);
		if (take.length === 0) return Float32Array.from(x);
		for (const f of take) {
			const o = f * hop;
			for (let i = 0; i < N; i++) { re[i] = src[o + i] * win[i]; im[i] = 0; }
			fft(re, im, false);
			for (let k = 0; k < bins; k++) noise[k] += re[k] * re[k] + im[k] * im[k];
		}
		for (let k = 0; k < bins; k++) noise[k] = noise[k] / take.length * opts.over + 1e-12;

		// 2) decision-directed Wiener filter with gain smoothing
		const floor = Math.pow(10, -opts.reductionDb / 20);
		const alpha = 0.98;
		const gPrev = new Float64Array(bins).fill(1), pPrev = new Float64Array(bins);
		const g = new Float64Array(bins), gs = new Float64Array(bins);
		const out = new Float64Array(src.length);
		for (let f = 0; f < frames; f++) {
			const o = f * hop;
			for (let i = 0; i < N; i++) { re[i] = src[o + i] * win[i]; im[i] = 0; }
			fft(re, im, false);
			for (let k = 0; k < bins; k++) {
				const p = re[k] * re[k] + im[k] * im[k];
				const post = p / noise[k];
				const prio = alpha * (gPrev[k] * gPrev[k] * pPrev[k] / noise[k]) + (1 - alpha) * Math.max(post - 1, 0);
				g[k] = prio / (1 + prio);
				pPrev[k] = p;
			}
			for (let k = 0; k < bins; k++) {
				const a = g[Math.max(0, k - 1)], b = g[k], c = g[Math.min(bins - 1, k + 1)];
				let v = 0.25 * a + 0.5 * b + 0.25 * c;
				v = Math.max(floor, Math.min(1, v));
				gs[k] = v; gPrev[k] = g[k];
			}
			for (let k = 0; k < bins; k++) {
				re[k] *= gs[k]; im[k] *= gs[k];
				if (k > 0 && k < N / 2) { re[N - k] = re[k]; im[N - k] = -im[k]; }
			}
			fft(re, im, true);
			for (let i = 0; i < N; i++) out[o + i] += re[i] * win[i];
			if (progress && f % 400 === 0) progress(f / frames);
		}
		const y = new Float32Array(len);
		for (let i = 0; i < len; i++) y[i] = out[pad + i] / 2; // hann (sqrt-hann x sqrt-hann) at 75% overlap sums to 2
		return y;
	}

	function deEss(x, sr, amountDb) {
		if (amountDb <= 0 || sr < 16000) return x;
		const band = runBiquad(x, biquad("highpass", 5500, sr, 0.7), new Float32Array(x.length));
		const att = Math.exp(-1 / (0.002 * sr)), rel = Math.exp(-1 / (0.06 * sr));
		let envB = 0, envF = 0;
		const maxCut = Math.pow(10, -amountDb / 20);
		for (let i = 0; i < x.length; i++) {
			const b = Math.abs(band[i]), a = Math.abs(x[i]);
			envB = b > envB ? att * envB + (1 - att) * b : rel * envB + (1 - rel) * b;
			envF = a > envF ? att * envF + (1 - att) * a : rel * envF + (1 - rel) * a;
			const ratio = envB / (envF + 1e-9);
			if (ratio > 0.45) {
				const cut = Math.max(maxCut, 0.45 / ratio);
				x[i] = x[i] - band[i] * (1 - cut);
			}
		}
		return x;
	}

	function compress(x, sr, thresholdDb, ratio) {
		const att = Math.exp(-1 / (0.006 * sr)), rel = Math.exp(-1 / (0.15 * sr));
		let env = 0;
		const knee = 6;
		for (let i = 0; i < x.length; i++) {
			const a = x[i] * x[i];
			env = a > env ? att * env + (1 - att) * a : rel * env + (1 - rel) * a;
			const lvl = 10 * Math.log10(env + 1e-12);
			const over = lvl - thresholdDb;
			let red = 0;
			if (over > knee / 2) red = over * (1 - 1 / ratio);
			else if (over > -knee / 2) red = (1 - 1 / ratio) * Math.pow(over + knee / 2, 2) / (2 * knee);
			x[i] *= Math.pow(10, -red / 20);
		}
		return x;
	}

	function loudness(x, sr) {
		const k1 = biquad("highshelf", 1681.97, sr, 0.7072, 4.0), k2 = biquad("highpass", 38.13, sr, 0.5003);
		const y = runBiquad(runBiquad(x, k1, new Float32Array(x.length)), k2);
		const blk = Math.round(0.4 * sr), step = Math.round(0.1 * sr), ms = [];
		for (let s = 0; s + blk <= y.length; s += step) {
			let e = 0;
			for (let i = s; i < s + blk; i++) e += y[i] * y[i];
			ms.push(e / blk);
		}
		if (!ms.length) return -70;
		const L = (m) => -0.691 + 10 * Math.log10(m + 1e-15);
		const abs = ms.filter((m) => L(m) > -70);
		if (!abs.length) return -70;
		const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
		const relGate = L(mean(abs)) - 10;
		const gated = abs.filter((m) => L(m) > relGate);
		return L(mean(gated.length ? gated : abs));
	}

	function limit(x, sr, ceilingDb) {
		const ceil = Math.pow(10, ceilingDb / 20), look = Math.max(1, Math.round(0.005 * sr));
		const n = x.length, need = new Float32Array(n);
		for (let i = 0; i < n; i++) { const a = Math.abs(x[i]); need[i] = a > ceil ? ceil / a : 1; }
		// running minimum over the lookahead window (monotonic deque)
		const minG = new Float32Array(n), dq = new Int32Array(n + look + 1);
		let h = 0, t = 0;
		for (let i = 0; i < n + look; i++) {
			if (i < n) { while (t > h && need[dq[t - 1]] >= need[i]) t--; dq[t++] = i; }
			const j = i - look;
			if (j >= 0) { while (dq[h] < j - look) h++; minG[j] = need[dq[h]]; }
		}
		const rel = Math.exp(-1 / (0.08 * sr));
		let g = 1;
		const out = new Float32Array(n);
		for (let i = 0; i < n; i++) {
			const target = minG[i];
			g = target < g ? target : rel * g + (1 - rel) * target;
			const di = i - look >= 0 ? i - look : 0;
			out[i] = Math.max(-ceil, Math.min(ceil, x[i] * Math.min(g, 1)));
		}
		return out;
	}

	const PRESETS = {
		light: { over: 1.2, reductionDb: 10, eq: 1, deEssDb: 3, comp: [-24, 2] },
		balanced: { over: 1.6, reductionDb: 18, eq: 1, deEssDb: 5, comp: [-26, 3] },
		strong: { over: 2.4, reductionDb: 28, eq: 1, deEssDb: 6, comp: [-28, 3.5] },
	};

	// main entry: channels = [Float32Array,...]
	function clean(channels, sr, options, progress) {
		const o = Object.assign({}, PRESETS[options.preset || "balanced"], options);
		const p = progress || (() => {});
		let x = downmix(channels);
		p(0.02, "Removing rumble");
		const hp = biquad("highpass", o.highpassHz || 80, sr, 0.707);
		runBiquad(x, hp); runBiquad(x, hp);
		p(0.05, "Removing background noise");
		x = denoise(x, sr, o, (f) => p(0.05 + 0.75 * f, "Removing background noise"));
		if (o.eq) {
			p(0.82, "Shaping the voice");
			runBiquad(x, biquad("peak", 300, sr, 1.0, -2.5));      // less boxy / muddy
			runBiquad(x, biquad("peak", 3200, sr, 0.9, 2.5 * o.eq)); // clarity
			if (sr >= 32000) runBiquad(x, biquad("highshelf", 10000, sr, 0.7, 2 * o.eq)); // air
		}
		x = deEss(x, sr, o.deEssDb);
		p(0.88, "Evening out the level");
		compress(x, sr, o.comp[0], o.comp[1]);
		const target = o.targetLufs == null ? -16 : o.targetLufs;
		const L = loudness(x, sr);
		const gain = Math.pow(10, Math.max(-20, Math.min(30, target - L)) / 20);
		for (let i = 0; i < x.length; i++) x[i] *= gain;
		p(0.95, "Making it loud and safe");
		x = limit(x, sr, -1.0);
		p(1, "Done");
		return { samples: x, loudnessIn: loudness(downmix(channels), sr), loudnessOut: loudness(x, sr) };
	}

	function encodeWav(samples, sr) {
		const n = samples.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
		const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
		w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt ");
		v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
		v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
		w(36, "data"); v.setUint32(40, n * 2, true);
		for (let i = 0; i < n; i++) {
			const d = (Math.random() - Math.random()) / 32768; // TPDF dither
			const s = Math.max(-1, Math.min(1, samples[i] + d));
			v.setInt16(44 + i * 2, s < 0 ? s * 32768 : s * 32767, true);
		}
		return buf;
	}

	// small spectrogram for the before/after view: cols x rows, values in dB
	function spectrogram(x, sr, cols, rows) {
		const N = 1024, fft = makeFFT(N), re = new Float64Array(N), im = new Float64Array(N);
		const img = new Float32Array(cols * rows);
		const fMin = 60, fMax = Math.min(12000, sr / 2);
		for (let c = 0; c < cols; c++) {
			const o = Math.floor((x.length - N) * c / Math.max(1, cols - 1));
			for (let i = 0; i < N; i++) { const v = o + i >= 0 && o + i < x.length ? x[o + i] : 0; re[i] = v * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)); im[i] = 0; }
			fft(re, im, false);
			for (let r = 0; r < rows; r++) {
				const f = fMin * Math.pow(fMax / fMin, 1 - r / (rows - 1));
				const k = Math.min(N / 2, Math.round(f / sr * N));
				const db = 10 * Math.log10(re[k] * re[k] + im[k] * im[k] + 1e-12);
				img[r * cols + c] = db;
			}
		}
		return img;
	}

	const API = { clean, encodeWav, loudness, spectrogram, downmix, PRESETS };
	if (typeof module !== "undefined" && module.exports) module.exports = API;
	else root.VoiceDSP = API;
})(typeof self !== "undefined" ? self : this);
