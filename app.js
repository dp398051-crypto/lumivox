(() => {
	"use strict";
	const $ = (id) => document.getElementById(id);
	const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
	const state = { voiceFile: null, original: null, clean: null, cleanUrl: null, videoUrl: null, outUrl: null, photoUrl: null };
	let actx = null;
	const audioCtx = () => (actx = actx || new AudioContext());

	// Downloads: inside a Claude-hosted page files are saved through the platform; elsewhere a normal link works.
	let saver = null;
	(async () => { try { if (window.claude && typeof claude.use === "function") saver = await claude.use("downloads"); } catch (e) {} })();
	function setDownload(a, blob, filename, label) {
		if (a._url) URL.revokeObjectURL(a._url);
		a._url = URL.createObjectURL(blob); a._blob = blob;
		a.href = a._url; a.download = filename;
		if (label) a.textContent = label;
	}
	document.querySelectorAll("a[download]").forEach((a) => a.addEventListener("click", async (e) => {
		track("download-" + a.id.replace("Download", ""));
		if (!saver || !a._blob) return;
		e.preventDefault();
		try { await saver.save({ filename: a.download, data: a._blob }); }
		catch (err) { if (err && err.code !== "declined") showError("The download did not start (" + (err.code || err.message) + "). Try again."); }
	}));
	// MP3 encoder (lamejs from cdnjs), with WAV as the fallback
	let lameReady = null;
	function loadLame() {
		if (!lameReady) lameReady = new Promise((res, rej) => { const s = document.createElement("script"); s.src = "https://cdnjs.cloudflare.com/ajax/libs/lamejs/1.2.1/lame.min.js"; s.onload = () => res(window.lamejs); s.onerror = () => { lameReady = null; rej(new Error("mp3 encoder unavailable")); }; document.head.appendChild(s); });
		return lameReady;
	}
	async function encodeMp3(samples, sr, onProgress) {
		const lame = await loadLame();
		const enc = new lame.Mp3Encoder(1, sr, 192), block = 1152 * 40, parts = [];
		const pcm = new Int16Array(samples.length);
		for (let i = 0; i < samples.length; i++) { const v = Math.max(-1, Math.min(1, samples[i])); pcm[i] = v < 0 ? v * 32768 : v * 32767; }
		for (let i = 0; i < pcm.length; i += block) {
			const out = enc.encodeBuffer(pcm.subarray(i, i + block));
			if (out.length) parts.push(new Uint8Array(out));
			if ((i / block) % 20 === 0) { onProgress && onProgress(i / pcm.length); await new Promise((r) => setTimeout(r, 0)); }
		}
		const end = enc.flush(); if (end.length) parts.push(new Uint8Array(end));
		return new Blob(parts, { type: "audio/mpeg" });
	}

	// Visitor stats (GoatCounter, no cookies, no personal data). Events only name the tool used.
	function track(name) { try { if (window.goatcounter && window.goatcounter.count) window.goatcounter.count({ path: name, event: true }); } catch (e) {} }
	function showError(msg) { const e = $("err"); e.textContent = msg; e.hidden = !msg; if (msg) track("error-" + (document.querySelector('.tab[aria-selected="true"]') || {}).id); }
	const fmtTime = (s) => { s = Math.round(s); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
	const baseName = (f) => f.name.replace(/\.[^.]+$/, "");

	// ---------- hero waveform: noisy to clean, one wipe on load ----------
	function heroWave() {
		const c = $("heroWave"), ctx = c.getContext("2d");
		const rnd = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
		const words = [[0.06, 0.05], [0.15, 0.06], [0.27, 0.04], [0.36, 0.07], [0.5, 0.05], [0.6, 0.06], [0.73, 0.05], [0.83, 0.07], [0.93, 0.04]];
		const env = (t) => words.reduce((m, [c0, w], k) => Math.max(m, Math.exp(-Math.pow((t - c0) / w, 2)) * (0.55 + 0.45 * rnd(k + 9))), 0);
		let start = null;
		function draw(now) {
			const dpr = devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight;
			if (c.width !== W * dpr) { c.width = W * dpr; c.height = H * dpr; }
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			ctx.clearRect(0, 0, W, H);
			if (start === null) start = now;
			const wipe = reduceMotion ? 1.1 : Math.min(1.1, Math.max(0, (now - start - 350) / 1900));
			const step = 7, bars = Math.floor(W / step), mid = H / 2;
			const grad = ctx.createLinearGradient(0, 0, W, 0);
			grad.addColorStop(0, "#3D7BFF"); grad.addColorStop(0.6, "#CFE0FF"); grad.addColorStop(1, "#FFFFFF");
			for (let i = 0; i < bars; i++) {
				const t = i / bars, x = i * step + 2;
				const speech = env(t);
				const cleanA = speech * (0.75 + 0.25 * Math.sin(i * 0.9) * Math.sin(i * 0.37));
				const noisyA = 0.22 + 0.25 * rnd(i) + speech * 0.6;
				const isClean = t < wipe;
				const a = isClean ? cleanA : noisyA;
				const h = Math.max(3, a * (H - 8));
				ctx.fillStyle = isClean ? grad : "rgba(143,163,204,0.35)";
				ctx.beginPath(); ctx.roundRect(x, mid - h / 2, 4, h, 2); ctx.fill();
			}
			if (wipe < 1.1) {
				const wx = wipe * W;
				ctx.shadowColor = "#3D7BFF"; ctx.shadowBlur = 18; ctx.fillStyle = "#FFFFFF"; ctx.fillRect(wx, 0, 2, H); ctx.shadowBlur = 0;
				requestAnimationFrame(draw);
			}
		}
		requestAnimationFrame(draw);
		addEventListener("resize", () => requestAnimationFrame(draw));
	}

	// ---------- tabs ----------
	const tabs = [...document.querySelectorAll(".tab")];
	const ink = document.querySelector(".tab-ink");
	function moveInk(tab) {
		if (!ink) return;
		ink.style.width = tab.offsetWidth + "px";
		ink.style.transform = `translateX(${tab.offsetLeft}px)`;
	}
	function selectTab(tab) {
		tabs.forEach((t) => { const on = t === tab; t.setAttribute("aria-selected", on); $(t.getAttribute("aria-controls")).hidden = !on; t.tabIndex = on ? 0 : -1; });
		moveInk(tab);
		showError("");
		track("open-" + tab.id.replace("t-", ""));
	}
	document.querySelectorAll("[data-tab]").forEach((a) => a.addEventListener("click", () => selectTab($(a.dataset.tab))));
	addEventListener("resize", () => moveInk(tabs.find((t) => t.getAttribute("aria-selected") === "true")));
	document.fonts && document.fonts.ready.then(() => moveInk(tabs[0]));
	moveInk(tabs[0]);
	tabs.forEach((t, i) => {
		t.addEventListener("click", () => selectTab(t));
		t.addEventListener("keydown", (e) => {
			if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
			const n = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
			n.focus(); selectTab(n);
		});
	});

	// ---------- drop zones ----------
	function dropZone(kind, onFile) {
		const zone = document.querySelector(`.drop[data-for="${kind}"]`), input = zone.querySelector("input");
		input.addEventListener("change", () => input.files[0] && onFile(input.files[0]));
		["dragenter", "dragover"].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add("over"); }));
		["dragleave", "drop"].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove("over"); }));
		zone.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f) onFile(f); });
	}

	// ---------- before/after slider ----------
	function compareSlider(el) {
		const handle = el.querySelector(".handle");
		const set = (pct) => { pct = Math.max(0, Math.min(100, pct)); el.style.setProperty("--cut", pct + "%"); handle.setAttribute("aria-valuenow", Math.round(pct)); };
		const fromEvent = (e) => { const r = el.getBoundingClientRect(); set((e.clientX - r.left) / r.width * 100); };
		let drag = false;
		el.addEventListener("pointerdown", (e) => { drag = true; el.setPointerCapture(e.pointerId); fromEvent(e); });
		el.addEventListener("pointermove", (e) => drag && fromEvent(e));
		el.addEventListener("pointerup", () => (drag = false));
		handle.addEventListener("keydown", (e) => {
			const now = +handle.getAttribute("aria-valuenow");
			if (e.key === "ArrowLeft") { set(now - 5); e.preventDefault(); }
			if (e.key === "ArrowRight") { set(now + 5); e.preventDefault(); }
		});
		set(50);
	}
	document.querySelectorAll(".compare").forEach(compareSlider);

	function setProgress(box, p, label) {
		box.hidden = false;
		box.querySelector(".bar i").style.width = Math.round(p * 100) + "%";
		box.querySelector(".stage").textContent = label;
	}

	// ---------- audio cleaning (worker) ----------
	function runClean(buffer, preset, onProgress) {
		return new Promise((resolve, reject) => {
			const w = new Worker("worker.js");
			const channels = [];
			for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c).slice());
			w.onmessage = (e) => {
				const m = e.data;
				if (m.type === "progress") onProgress(m.p, m.label);
				else if (m.type === "done") { w.terminate(); resolve(m); }
				else { w.terminate(); reject(new Error(m.message)); }
			};
			w.onerror = (e) => { w.terminate(); reject(new Error(e.message || "The cleaner stopped unexpectedly.")); };
			w.postMessage({ channels, sr: buffer.sampleRate, preset }, channels.map((c) => c.buffer));
		});
	}
	async function decodeAudio(file) {
		try { return await audioCtx().decodeAudioData(await file.arrayBuffer()); }
		catch (e) { return null; }
	}

	function paintSpectrogram(canvas, img, cols, rows) {
		canvas.width = cols; canvas.height = rows;
		const ctx = canvas.getContext("2d"), out = ctx.createImageData(cols, rows);
		const stops = [[0, [2, 3, 10]], [0.35, [7, 18, 51]], [0.6, [13, 42, 122]], [0.8, [61, 123, 255]], [0.92, [207, 224, 255]], [1, [255, 255, 255]]];
		const lut = [];
		for (let v = 0; v < 256; v++) {
			const t = v / 255; let k = 0;
			while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
			const [t0, c0] = stops[k], [t1, c1] = stops[k + 1], f = (t - t0) / (t1 - t0);
			lut.push(c0.map((x, j) => x + (c1[j] - x) * f));
		}
		for (let i = 0; i < img.length; i++) { const c = lut[img[i]]; out.data.set([c[0], c[1], c[2], 255], i * 4); }
		ctx.putImageData(out, 0, 0);
	}

	// A/B player that switches at the same moment
	const player = { src: null, which: null, startAt: 0, offset: 0 };
	function stopPlayer() {
		if (player.src) { try { player.src.onended = null; player.src.stop(); } catch (e) {} }
		player.src = null;
		$("playBefore").classList.remove("playing"); $("playAfter").classList.remove("playing");
	}
	function play(which) {
		const ctx = audioCtx();
		const buf = which === "before" ? state.original : state.clean;
		if (!buf) return;
		let offset = 0;
		if (player.src) {
			offset = player.offset + (ctx.currentTime - player.startAt);
			const same = player.which === which;
			stopPlayer();
			if (same) { player.offset = offset; return; }
		} else offset = player.offset;
		if (offset >= buf.duration - 0.05) offset = 0;
		const src = ctx.createBufferSource(); src.buffer = buf; src.connect(ctx.destination);
		src.onended = () => { stopPlayer(); player.offset = 0; };
		ctx.resume(); src.start(0, offset);
		Object.assign(player, { src, which, startAt: ctx.currentTime, offset });
		$(which === "before" ? "playBefore" : "playAfter").classList.add("playing");
		$("playBefore").classList.toggle("on", which === "before");
		$("playAfter").classList.toggle("on", which === "after");
	}
	$("playBefore").onclick = () => play("before");
	$("playAfter").onclick = () => play("after");

	dropZone("voice", (file) => {
		showError(""); stopPlayer(); player.offset = 0;
		state.voiceFile = file; state.clean = null;
		$("voiceName").textContent = file.name;
		$("voiceWork").hidden = false; $("voiceResult").hidden = true; $("voiceProg").hidden = true;
		$("voiceToVideo").hidden = true;
		$("voiceGo").disabled = false;
	});

	$("voiceGo").onclick = async () => {
		const file = state.voiceFile; if (!file) return;
		showError(""); stopPlayer(); player.offset = 0;
		const btn = $("voiceGo"), prog = $("voiceProg");
		btn.disabled = true;
		setProgress(prog, 0.01, "Reading your file");
		const buf = await decodeAudio(file);
		if (!buf) { btn.disabled = false; prog.hidden = true; return showError("This file has no sound Lumivox can read. Try an MP3, WAV, M4A, MP4 or MOV file."); }
		state.original = buf;
		const preset = document.querySelector('input[name="preset"]:checked').value;
		try {
			const r = await runClean(buf, preset, (p, label) => setProgress(prog, p, label));
			const cb = audioCtx().createBuffer(1, r.samples.length, buf.sampleRate);
			cb.copyToChannel(r.samples, 0);
			state.clean = cb;
			paintSpectrogram($("specBefore"), r.specBefore, 720, 180);
			paintSpectrogram($("specAfter"), r.specAfter, 720, 180);
			let outBlob, ext = "mp3";
			try { setProgress(prog, 0.99, "Saving as MP3"); outBlob = await encodeMp3(r.samples, buf.sampleRate); }
			catch (e) { outBlob = new Blob([r.wav], { type: "audio/wav" }); ext = "wav"; }
			track("done-voice"); setDownload($("voiceDownload"), outBlob, baseName(file) + "-lumivox." + ext, `Download clean audio (${ext.toUpperCase()}, ${(outBlob.size / 1048576).toFixed(1)} MB)`);
			$("voiceStats").textContent = `${fmtTime(buf.duration)} long. Loudness ${r.loudnessIn.toFixed(0)} to ${r.loudnessOut.toFixed(0)} LUFS.`;
			$("voiceToVideo").hidden = !file.type.startsWith("video/");
			setProgress(prog, 1, "Done. Drag the line to compare, or press play.");
			$("voiceResult").hidden = false;
		} catch (e) {
			showError("Cleaning stopped: " + e.message);
			prog.hidden = true;
		}
		btn.disabled = false;
	};

	$("voiceToVideo").onclick = () => {
		selectTab($("t-video"));
		loadVideo(state.voiceFile, true);
	};

	// ---------- GPU upscaler shared by video and photo ----------
	let up = null;
	function upscaler() {
		if (!up) up = new GpuUpscaler();
		return up;
	}
	// zoomed crop from the middle so the difference is visible
	function paintCompare(beforeCanvas, afterCanvas, source, sw, sh, dw, dh) {
		const cw = Math.min(dw, dw >= dh ? 1280 : 720), ch = Math.round(cw * dh / dw);
		const cropW = Math.round(dw * 0.33), cropH = Math.round(dh * 0.33);
		const x = Math.round((dw - cropW) / 2), y = Math.round((dh - cropH) / 2);
		for (const c of [beforeCanvas, afterCanvas]) { c.width = cw; c.height = ch; }
		// copy the frame at its own size first (video frames do not crop reliably in one step)
		const tmp = paintCompare.tmp || (paintCompare.tmp = document.createElement("canvas"));
		tmp.width = sw; tmp.height = sh;
		tmp.getContext("2d").drawImage(source, 0, 0, sw, sh);
		const b = beforeCanvas.getContext("2d");
		b.imageSmoothingEnabled = true; b.imageSmoothingQuality = "low";
		b.drawImage(tmp, x * sw / dw, y * sh / dh, cropW * sw / dw, cropH * sh / dh, 0, 0, cw, ch);
		const a = afterCanvas.getContext("2d");
		a.drawImage(upscaler().canvas, x, y, cropW, cropH, 0, 0, cw, ch);
	}

	// ---------- video ----------
	const vid = $("vidEl");
	vid.removeAttribute("hidden");
	Object.assign(vid.style, { position: "fixed", left: "-10px", top: "0", width: "2px", height: "2px", opacity: "0", pointerEvents: "none" });
	let videoFile = null, cleanForVideo = null, exporting = false;

	function videoTarget() {
		const sw = vid.videoWidth, sh = vid.videoHeight;
		if (!$("vidUpscale").checked || Math.max(sw, sh) >= 3840) return { w: sw - (sw % 2), h: sh - (sh % 2) };
		return target4k(sw, sh);
	}
	function refreshVideoPreview() {
		if (!vid.videoWidth || exporting) return;
		const { w, h } = videoTarget();
		try {
			const u = upscaler();
			u.setSize(vid.videoWidth, vid.videoHeight, w, h);
			u.render(vid, +$("vidSharp").value);
			paintCompare($("vidBefore"), $("vidAfter"), vid, vid.videoWidth, vid.videoHeight, w, h);
		} catch (e) { showError(e.message); }
		const already = Math.max(vid.videoWidth, vid.videoHeight) >= 3840;
		$("vidInfo").textContent = `${vid.videoWidth}×${vid.videoHeight} to ${w}×${h}${already ? " (already 4K, so Lumivox only sharpens it)" : ""}. Making it takes about as long as the video plays (${fmtTime(vid.duration)}). Keep this tab open and on screen while it runs. The preview is zoomed in so you can see the detail.`;
	}

	function loadVideo(file, keepClean) {
		showError("");
		videoFile = file;
		if (!keepClean) cleanForVideo = null; else cleanForVideo = state.clean;
		if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
		state.videoUrl = URL.createObjectURL(file);
		vid.src = state.videoUrl;
		$("videoName").textContent = file.name;
		$("videoWork").hidden = false; $("videoDone").hidden = true; $("videoProg").hidden = true;
		document.querySelector('.drop[data-for="video"]').hidden = false;
		vid.onloadedmetadata = () => { vid.currentTime = Math.min(vid.duration * 0.3, 3); };
		vid.onseeked = () => refreshVideoPreview();
		vid.onerror = () => showError("Chrome cannot open this video. MP4 (H.264) and MOV files work best.");
	}
	dropZone("video", (f) => loadVideo(f, false));
	["vidUpscale", "vidSharp"].forEach((id) => $(id).addEventListener("input", () => requestAnimationFrame(refreshVideoPreview)));

	function pickMime() {
		const list = ["video/mp4;codecs=avc1.640033,mp4a.40.2", "video/mp4;codecs=avc1,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
		return list.find((m) => MediaRecorder.isTypeSupported(m)) || "";
	}
	let mediaNode = null;

	$("videoGo").onclick = async () => {
		if (!videoFile || exporting) return;
		showError("");
		const btn = $("videoGo"), prog = $("videoProg");
		btn.disabled = true; exporting = true; $("videoDone").hidden = true;
		try {
			const ctx = audioCtx(); await ctx.resume();
			let cleanBuf = null;
			if ($("vidClean").checked) {
				if (cleanForVideo) cleanBuf = cleanForVideo;
				else {
					setProgress(prog, 0, "Reading the sound");
					const buf = await decodeAudio(videoFile);
					if (buf) {
						const r = await runClean(buf, "balanced", (p, label) => setProgress(prog, p * 0.25, label));
						cleanBuf = ctx.createBuffer(1, r.samples.length, buf.sampleRate);
						cleanBuf.copyToChannel(r.samples, 0);
						cleanForVideo = cleanBuf;
					}
				}
			}
			const { w, h } = videoTarget();
			const u = upscaler();
			u.setSize(vid.videoWidth, vid.videoHeight, w, h);
			const sharp = +$("vidSharp").value;
			const stream = u.canvas.captureStream(30);
			const dest = ctx.createMediaStreamDestination();
			let bufSrc = null;
			if (cleanBuf) {
				bufSrc = ctx.createBufferSource(); bufSrc.buffer = cleanBuf; bufSrc.connect(dest);
				vid.muted = true;
			} else {
				if (!mediaNode) mediaNode = ctx.createMediaElementSource(vid);
				mediaNode.disconnect(); mediaNode.connect(dest);
				vid.muted = false; vid.volume = 1;
			}
			const tracks = [...stream.getVideoTracks(), ...dest.stream.getAudioTracks()];
			const mime = pickMime();
			const pixels = w * h;
			const rec = new MediaRecorder(new MediaStream(tracks), { mimeType: mime || undefined, videoBitsPerSecond: Math.round(Math.min(60e6, Math.max(8e6, pixels * 30 * 0.16))), audioBitsPerSecond: 192000 });
			const chunks = [];
			rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);

			vid.pause();
			await new Promise((r) => { vid.onseeked = r; vid.currentTime = 0; });
			vid.onseeked = null;
			u.render(vid, sharp);

			let done = false;
			const onFrame = () => {
				if (done) return;
				u.render(vid, sharp);
				setProgress(prog, (cleanBuf && !cleanForVideo ? 0.25 : 0) + (vid.currentTime / vid.duration) * 0.95, `Making your video: ${fmtTime(vid.currentTime)} of ${fmtTime(vid.duration)}`);
				vid.requestVideoFrameCallback(onFrame);
			};
			vid.requestVideoFrameCallback(onFrame);
			const finished = new Promise((resolve) => { rec.onstop = resolve; });
			rec.start(1000);
			vid.onplaying = () => { if (bufSrc && !bufSrc.started) { bufSrc.started = true; bufSrc.start(); } vid.onplaying = null; };
			vid.onended = () => { done = true; setTimeout(() => rec.state !== "inactive" && rec.stop(), 300); };
			await vid.play();
			await finished;
			if (bufSrc) try { bufSrc.stop(); } catch (e) {}
			vid.muted = true;
			const type = (mime || "video/webm").split(";")[0];
			const blob = new Blob(chunks, { type });
			track("done-video"); setDownload($("videoDownload"), blob, baseName(videoFile) + (w >= 3840 || h >= 3840 ? "-lumivox-4k" : "-lumivox") + (type === "video/mp4" ? ".mp4" : ".webm"), `Download video (${(blob.size / 1048576).toFixed(0)} MB)`);
			setProgress(prog, 1, `Done: ${w}×${h}${cleanBuf ? " with clean voice" : ""}.`);
			$("videoDone").hidden = false;
		} catch (e) {
			showError("The video stopped: " + e.message);
			prog.hidden = true;
		}
		exporting = false; btn.disabled = false;
		vid.onended = null;
		refreshVideoPreview();
	};

	document.addEventListener("visibilitychange", () => {
		if (exporting && document.hidden) showError("Keep the Lumivox tab open and on screen while the video is being made, or it slows down.");
	});

	// ---------- photo: AI super-resolution (ESRGAN, runs on the graphics card in this tab) ----------
	let photo = null, photoFile = null, aiCanvas = null, photoBusy = false, aiReady = null;
	function loadScript(src) {
		return new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = () => rej(new Error("Could not load " + src)); document.head.appendChild(s); });
	}
	function loadAI() {
		if (!aiReady) aiReady = (async () => {
			await loadScript("vendor/tf.min.js");
			await loadScript("vendor/upscaler.min.js");
			await loadScript("vendor/esrgan-medium-x4.min.js");
			await loadScript("vendor/esrgan-medium-x2.min.js");
			try { await tf.setBackend("webgl"); } catch (e) {}
			await tf.ready();
			// each model ships as one JSON file (layout + weights), loaded from memory
			const cache = {};
			const get = async (scale) => {
				if (!cache[scale]) cache[scale] = (async () => {
					const def0 = scale === 4 ? ESRGANMedium4x : ESRGANMedium2x;
					// normal hosting: load model.json + weights directly
					const direct = `vendor/models/x${scale}/model.json`;
					try { const r = await fetch(direct, { method: "HEAD" }); if (r.ok) return new Upscaler({ model: Object.assign({}, def0, { path: direct }) }); } catch (e) {}
					// hosts that cannot serve .bin files: one packed JSON file
					const m = await (await fetch(`vendor/models/esrgan-medium-x${scale}.json`)).json();
					const bin = atob(m.weightData), bytes = new Uint8Array(bin.length);
					for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
					const handler = tf.io.fromMemory({ modelTopology: m.modelTopology, weightSpecs: m.weightSpecs, weightData: bytes.buffer, format: m.format });
					const def = scale === 4 ? ESRGANMedium4x : ESRGANMedium2x;
					return new Upscaler({ model: Object.assign({}, def, { path: handler }) });
				})();
				cache[scale].catch(() => delete cache[scale]);
				return cache[scale];
			};
			return { get };
		})();
		aiReady.catch(() => (aiReady = null));
		return aiReady;
	}

	// final 4K size and the AI pass that gets closest to it without wasting work
	function photoPlan(sw, sh) {
		const long = Math.max(sw, sh);
		const t = long >= 3840 ? { w: sw, h: sh } : target4k(sw, sh);
		// keep the AI input modest so it finishes in reasonable time
		let scale = long * 4 <= 4600 ? 4 : 2;
		const maxIn = scale === 4 ? 1150 : 1920;
		const k = Math.min(1, maxIn / long);
		return { t, scale, inW: Math.round(sw * k), inH: Math.round(sh * k), skipAI: long >= 3840 };
	}

	function finishPhoto() {
		if (!photo || !aiCanvas) return;
		const { t } = photoPlan(photo.width, photo.height);
		try {
			const u = upscaler();
			u.setSize(aiCanvas.width, aiCanvas.height, t.w, t.h);
			u.render(aiCanvas, +$("imgSharp").value);
			paintCompare($("imgBefore"), $("imgAfter"), photo, photo.width, photo.height, t.w, t.h);
		} catch (e) { return showError(e.message); }
		const png = photoFile.type === "image/png";
		upscaler().canvas.toBlob((blob) => {
			track("done-photo"); setDownload($("photoDownload"), blob, baseName(photoFile) + "-lumivox-4k." + (png ? "png" : "jpg"), `Download 4K photo (${(blob.size / 1048576).toFixed(1)} MB)`);
			$("photoDone").hidden = false;
		}, png ? "image/png" : "image/jpeg", 0.96);
	}

	async function enhancePhoto() {
		if (photoBusy || !photo) return;
		photoBusy = true;
		const prog = $("photoProg");
		$("photoDone").hidden = true; $("photoOpts").hidden = true;
		const plan = photoPlan(photo.width, photo.height);
		$("imgInfo").textContent = `${photo.width}×${photo.height} to ${plan.t.w}×${plan.t.h}.`;
		try {
			// AI input canvas
			const input = document.createElement("canvas");
			input.width = plan.inW; input.height = plan.inH;
			const ic = input.getContext("2d"); ic.imageSmoothingQuality = "high";
			ic.drawImage(photo, 0, 0, plan.inW, plan.inH);
			if (plan.skipAI) {
				aiCanvas = input;
			} else {
				setProgress(prog, 0.02, "Loading the AI model (first time only)");
				const ai = await loadAI();
				const up = await ai.get(plan.scale);
				setProgress(prog, 0.06, "AI is redrawing the detail");
				const started = performance.now();
				const tensor = await up.upscale(input, {
					output: "tensor", patchSize: 96, padding: 8, awaitNextFrame: true,
					progress: (p) => {
						const el = (performance.now() - started) / 1000, left = p > 0.03 ? el / p - el : 0;
						setProgress(prog, 0.06 + p * 0.9, `AI is redrawing the detail: ${Math.round(p * 100)}%` + (left > 2 ? `, about ${Math.ceil(left)} s left` : ""));
					},
				});
				const out = document.createElement("canvas");
				out.width = tensor.shape[1]; out.height = tensor.shape[0];
				const px = tf.tidy(() => tf.clipByValue(tensor, 0, 255).toInt());
				await tf.browser.toPixels(px, out);
				px.dispose(); tensor.dispose();
				aiCanvas = out;
			}
			setProgress(prog, 1, plan.skipAI ? "Already 4K, so it was only sharpened." : "Done. Drag the line to compare.");
			$("photoOpts").hidden = false;
			finishPhoto();
		} catch (e) {
			showError("The AI could not finish: " + e.message + ". Try a smaller photo, or close other heavy tabs.");
			prog.hidden = true;
		}
		photoBusy = false;
	}

	dropZone("photo", async (file) => {
		showError("");
		if (photoBusy) return showError("Wait for the current photo to finish first.");
		try { photo = await createImageBitmap(file); }
		catch (e) { return showError("Chrome cannot open this image. JPG, PNG and WEBP work best."); }
		photoFile = file; aiCanvas = null;
		$("photoName").textContent = file.name;
		$("photoWork").hidden = false;
		for (const c of [$("imgBefore"), $("imgAfter")]) { c.width = 1; c.height = 1; }
		enhancePhoto();
	});
	let photoPending = false;
	$("imgSharp").addEventListener("input", () => {
		if (photoPending || !aiCanvas) return; photoPending = true;
		requestAnimationFrame(() => { photoPending = false; finishPhoto(); });
	});
	// start fetching the model as soon as someone opens the Photo tab
	$("t-photo").addEventListener("click", () => { loadAI().catch(() => {}); });

	// ---------- interaction effects ----------
	if (!reduceMotion) {
		// cursor spotlight
		let raf = 0, mx = 0, my = 0;
		addEventListener("pointermove", (e) => {
			mx = e.clientX; my = e.clientY;
			if (!raf) raf = requestAnimationFrame(() => { raf = 0; document.body.style.setProperty("--mx", mx + "px"); document.body.style.setProperty("--my", my + "px"); });
		}, { passive: true });
		// magnetic buttons
		document.querySelectorAll(".btn-glow, .nav-cta").forEach((b) => {
			b.addEventListener("pointermove", (e) => {
				const r = b.getBoundingClientRect();
				b.style.transform = `translate(${(e.clientX - r.left - r.width / 2) * 0.18}px, ${(e.clientY - r.top - r.height / 2) * 0.3}px)`;
			});
			b.addEventListener("pointerleave", () => (b.style.transform = ""));
		});
		// 3D tilt + glow on feature cards
		document.querySelectorAll(".feat").forEach((c) => {
			c.addEventListener("pointermove", (e) => {
				const r = c.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
				c.style.transform = `rotateX(${(0.5 - y) * 10}deg) rotateY(${(x - 0.5) * 12}deg) translateZ(0)`;
				c.style.setProperty("--fx", x * 100 + "%"); c.style.setProperty("--fy", y * 100 + "%");
			});
			c.addEventListener("pointerleave", () => (c.style.transform = ""));
		});
		aurora();
	}

	// ---------- aurora background (WebGL, half resolution, pauses when hidden) ----------
	function aurora() {
		const c = $("aurora"), gl = c.getContext("webgl", { antialias: false, alpha: true, premultipliedAlpha: false });
		if (!gl) return;
		const vs = "attribute vec2 p; void main(){ gl_Position = vec4(p,0.,1.); }";
		const fs = `precision mediump float; uniform vec2 r; uniform float t; uniform vec2 m;
		float n(vec2 p){ return sin(p.x)*sin(p.y); }
		float fbm(vec2 p){ float v=0., a=.5; for(int i=0;i<5;i++){ v+=a*n(p); p=p*2.03+vec2(1.7,9.2); a*=.5; } return v; }
		void main(){
			vec2 uv = gl_FragCoord.xy / r; vec2 p = uv * vec2(r.x/r.y, 1.) * 2.2;
			float tt = t * .06;
			float f = fbm(p + vec2(tt, -tt*.7) + fbm(p*1.3 - tt) );
			float band = smoothstep(.0, .9, f + .35 - abs(uv.y - .78 + .12*sin(uv.x*3. + t*.2)) * 1.6);
			float glow = .35 / (1. + 6.*distance(uv, m));
			vec3 deep = vec3(.05,.16,.48), blue = vec3(.24,.48,1.), ice = vec3(.81,.88,1.);
			vec3 col = mix(vec3(0.), deep, band) + blue * band * band * .7 + ice * pow(band, 6.) * .5 + blue * glow * .25;
			gl_FragColor = vec4(col, band * .9 + glow * .2);
		}`;
		const prog = gl.createProgram();
		[[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]].forEach(([ty, src]) => { const sh = gl.createShader(ty); gl.shaderSource(sh, src); gl.compileShader(sh); gl.attachShader(prog, sh); });
		gl.linkProgram(prog); gl.useProgram(prog);
		const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
		const loc = gl.getAttribLocation(prog, "p"); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
		const ur = gl.getUniformLocation(prog, "r"), ut = gl.getUniformLocation(prog, "t"), um = gl.getUniformLocation(prog, "m");
		let mouse = [0.7, 0.8];
		addEventListener("pointermove", (e) => { mouse = [e.clientX / innerWidth, 1 - e.clientY / innerHeight]; }, { passive: true });
		const t0 = performance.now();
		function frame(now) {
			if (!document.hidden && !exporting) {
				const scale = 0.5, w = Math.round(innerWidth * scale), h = Math.round(innerHeight * scale);
				if (c.width !== w || c.height !== h) { c.width = w; c.height = h; gl.viewport(0, 0, w, h); }
				gl.uniform2f(ur, w, h); gl.uniform1f(ut, (now - t0) / 1000); gl.uniform2f(um, mouse[0], mouse[1]);
				gl.drawArrays(gl.TRIANGLES, 0, 3);
			}
			requestAnimationFrame(frame);
		}
		requestAnimationFrame(frame);
	}

	heroWave();
})();
