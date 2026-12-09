// GPU upscaler (WebGL2): Lanczos-3 resize in two passes, then contrast-adaptive sharpening.
// Works on images, canvases and live <video> frames, so video can be upscaled frame by frame.
(function (root) {
	"use strict";
	const VS = `#version 300 es
in vec2 p; out vec2 uv;
void main(){ uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;

	// one Lanczos-3 pass along dir (1,0) or (0,1). srcSize = input texture size, dstSize = output size
	const LANCZOS = `#version 300 es
precision highp float;
uniform sampler2D tex; uniform vec2 srcSize; uniform vec2 dstSize; uniform vec2 dir; uniform bool flipY;
in vec2 uv; out vec4 o;
float L(float x){ x = abs(x); if (x < 1e-5) return 1.0; if (x >= 3.0) return 0.0;
  float px = 3.14159265 * x; return 3.0 * sin(px) * sin(px / 3.0) / (px * px); }
void main(){
  vec2 pix = floor(uv * dstSize);
  vec2 srcPos = (pix + 0.5) * srcSize / dstSize - 0.5;   // only the dir axis is resampled
  float s = dot(srcPos, dir);
  float base = floor(s);
  vec2 other = pix * (vec2(1.0) - dir);
  vec4 acc = vec4(0.0); float wsum = 0.0;
  vec4 lo = vec4(1.0), hi = vec4(0.0);
  for (int i = -2; i <= 3; i++) {
    float c = base + float(i);
    float w = L(s - c);
    vec2 tc = other + dir * c;
    tc = clamp(tc, vec2(0.0), srcSize - 1.0);
    if (flipY) tc.y = srcSize.y - 1.0 - tc.y;
    vec4 t = texelFetch(tex, ivec2(tc), 0);
    if (i == 0 || i == 1) { lo = min(lo, t); hi = max(hi, t); }
    acc += t * w; wsum += w;
  }
  vec4 r = acc / wsum;
  // anti-ringing: keep the result close to the two nearest source pixels
  r = mix(r, clamp(r, lo, hi), 0.6);
  o = vec4(r.rgb, 1.0);
}`;

	// AMD FidelityFX CAS-style sharpening (simplified)
	const CAS = `#version 300 es
precision highp float;
uniform sampler2D tex; uniform vec2 size; uniform float sharp;
in vec2 uv; out vec4 o;
vec3 at(ivec2 p){ return texelFetch(tex, clamp(p, ivec2(0), ivec2(size) - 1), 0).rgb; }
void main(){
  ivec2 p = ivec2(floor(uv * size));
  vec3 b = at(p + ivec2(0, 1)), d = at(p + ivec2(-1, 0)), e = at(p), f = at(p + ivec2(1, 0)), h = at(p + ivec2(0, -1));
  vec3 mn = min(min(min(d, e), min(f, b)), h);
  vec3 mx = max(max(max(d, e), max(f, b)), h);
  vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
  vec3 w = amp * (-1.0 / mix(8.0, 4.0, sharp));
  vec3 c = (e + (b + d + f + h) * w) / (1.0 + 4.0 * w);
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

	function compile(gl, vs, fs) {
		const prog = gl.createProgram();
		for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
			const s = gl.createShader(type);
			gl.shaderSource(s, src); gl.compileShader(s);
			if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
			gl.attachShader(prog, s);
		}
		gl.bindAttribLocation(prog, 0, "p");
		gl.linkProgram(prog);
		if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
		return prog;
	}

	class Upscaler {
		constructor(canvas) {
			this.canvas = canvas || document.createElement("canvas");
			const gl = this.canvas.getContext("webgl2", { preserveDrawingBuffer: true, antialias: false, premultipliedAlpha: false });
			if (!gl) throw new Error("This browser cannot use the graphics card (WebGL2). Please use the latest Chrome.");
			this.gl = gl;
			this.maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
			this.lanczos = compile(gl, VS, LANCZOS);
			this.cas = compile(gl, VS, CAS);
			const buf = gl.createBuffer();
			gl.bindBuffer(gl.ARRAY_BUFFER, buf);
			gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
			gl.enableVertexAttribArray(0);
			gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
			this.srcTex = this._tex();
			this.t1 = this._tex(); this.t2 = this._tex();
			this.f1 = gl.createFramebuffer(); this.f2 = gl.createFramebuffer();
			this.size = null;
		}
		_tex() {
			const gl = this.gl, t = gl.createTexture();
			gl.bindTexture(gl.TEXTURE_2D, t);
			for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
			return t;
		}
		_alloc(t, f, w, h) {
			const gl = this.gl;
			gl.bindTexture(gl.TEXTURE_2D, t);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
			gl.bindFramebuffer(gl.FRAMEBUFFER, f);
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
		}
		setSize(sw, sh, dw, dh) {
			const key = [sw, sh, dw, dh].join("x");
			if (this.size === key) return;
			if (dw > this.maxSize || dh > this.maxSize) throw new Error("This size is too big for your graphics card.");
			this.size = key; this.sw = sw; this.sh = sh; this.dw = dw; this.dh = dh;
			this.canvas.width = dw; this.canvas.height = dh;
			this._alloc(this.t1, this.f1, dw, sh);
			this._alloc(this.t2, this.f2, dw, dh);
		}
		render(source, sharp) {
			const gl = this.gl;
			gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
			gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
			const pass = (prog, tex, fb, w, h, uni) => {
				gl.useProgram(prog);
				gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
				gl.viewport(0, 0, w, h);
				gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex);
				gl.uniform1i(gl.getUniformLocation(prog, "tex"), 0);
				for (const [name, v] of Object.entries(uni)) {
					const loc = gl.getUniformLocation(prog, name);
					if (typeof v === "boolean") gl.uniform1i(loc, v ? 1 : 0);
					else if (typeof v === "number") gl.uniform1f(loc, v);
					else gl.uniform2fv(loc, v);
				}
				gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
			};
			const { sw, sh, dw, dh } = this;
			// source texture rows are top-first; framebuffers are bottom-first, so flip once in pass 1
			pass(this.lanczos, this.srcTex, this.f1, dw, sh, { srcSize: [sw, sh], dstSize: [dw, sh], dir: [1, 0], flipY: true });
			pass(this.lanczos, this.t1, this.f2, dw, dh, { srcSize: [dw, sh], dstSize: [dw, dh], dir: [0, 1], flipY: false });
			pass(this.cas, this.t2, null, dw, dh, { size: [dw, dh], sharp: sharp == null ? 0.6 : sharp });
		}
	}

	// 4K target keeping the shape: long edge 3840, short edge scaled, both even
	function target4k(w, h, longEdge) {
		longEdge = longEdge || 3840;
		const s = longEdge / Math.max(w, h);
		const even = (v) => Math.max(2, Math.round(v / 2) * 2);
		return { w: even(w * s), h: even(h * s), scale: s };
	}

	root.GpuUpscaler = Upscaler;
	root.target4k = target4k;
})(window);
