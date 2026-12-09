// Runs the heavy audio work off the main thread so the page never freezes.
importScripts("dsp.js");
self.onmessage = (e) => {
	const { channels, sr, preset } = e.data;
	try {
		const before = VoiceDSP.downmix(channels);
		const specBefore = VoiceDSP.spectrogram(before, sr, 720, 180);
		const r = VoiceDSP.clean(channels, sr, { preset }, (p, label) => self.postMessage({ type: "progress", p, label }));
		const specAfter = VoiceDSP.spectrogram(r.samples, sr, 720, 180);
		// same colour scale for both, taken from the loudest part of the original
		const sorted = Float32Array.from(specBefore).sort();
		const top = sorted[Math.floor(sorted.length * 0.995)], range = 75;
		const toImg = (d) => { const o = new Uint8ClampedArray(d.length); for (let i = 0; i < d.length; i++) o[i] = (d[i] - (top - range)) / range * 255; return o; };
		const imgBefore = toImg(specBefore), imgAfter = toImg(specAfter);
		const wav = VoiceDSP.encodeWav(r.samples, sr);
		self.postMessage({ type: "done", samples: r.samples, wav, specBefore: imgBefore, specAfter: imgAfter, loudnessIn: r.loudnessIn, loudnessOut: r.loudnessOut }, [r.samples.buffer, wav, imgBefore.buffer, imgAfter.buffer]);
	} catch (err) {
		self.postMessage({ type: "error", message: String(err && err.message || err) });
	}
};
