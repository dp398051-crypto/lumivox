# Lumivox

Free, in-browser tools for creators:

- **Clean voice**: removes background noise from voice-overs and camera audio, then evens out the loudness.
- **Video to 4K**: GPU upscale and sharpening, with the cleaned audio put back in.
- **Photo to 4K**: AI upscaling (ESRGAN) that redraws detail.

Everything runs on your own computer in Chrome. Nothing is uploaded.

Live site: https://lumivox-studio.netlify.app

## Credits

- [TensorFlow.js](https://github.com/tensorflow/tfjs) (Apache-2.0)
- [UpscalerJS](https://github.com/thekevinscott/UpscalerJS) and the ESRGAN-medium model (MIT)
- [lamejs](https://github.com/zhuker/lamejs) MP3 encoder (LGPL), loaded from cdnjs

License texts are in `vendor/licenses/`.
