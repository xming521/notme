/* notme — optional changes to page rendering and layout readbacks. */
(() => {
  'use strict';

  function mix(value) {
    value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
    value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
    return (value ^ (value >>> 16)) >>> 0;
  }

  function rank(seed, text) {
    let value = seed;
    for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 0x01000193);
    return mix(value);
  }

  function installOfflineAudio(seed, wrap, wrapGetter) {
    const contextSeeds = new WeakMap();
    const adjusted = new WeakSet();
    function adjust(buffer, audioSeed) {
      if (adjusted.has(buffer)) return buffer;
      adjusted.add(buffer);
      for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const samples = buffer.getChannelData(channel);
        const channelSeed = audioSeed ^ Math.imul(channel, 0x9e3779b1);
        for (let i = 0; i < samples.length; i++) {
          samples[i] *= 1 + ((mix(channelSeed ^ i) % 201) - 100) * 1e-8;
        }
      }
      return buffer;
    }
    wrap(globalThis.OfflineAudioContext?.prototype, 'startRendering', (context, native, args) => {
      const rendering = native.apply(context, args);
      const audioSeed = seed('audioNoise');
      if (audioSeed === null) return rendering;
      contextSeeds.set(context, audioSeed);
      return rendering.then(buffer => adjust(buffer, audioSeed));
    });
    wrapGetter(globalThis.OfflineAudioCompletionEvent?.prototype, 'renderedBuffer', (event, buffer) => {
      // The completion event may be read before the rendering promise settles.
      const audioSeed = event.isTrusted ? contextSeeds.get(event.target) : undefined;
      return buffer && audioSeed !== undefined ? adjust(buffer, audioSeed) : buffer;
    });
  }

  function installMediaDevices(seed, wrap, wrapGetter) {
    const devices = globalThis.navigator?.mediaDevices;
    const enumerate = devices?.enumerateDevices;
    if (!enumerate) return;
    const idFields = ['deviceId', 'groupId'];
    const forward = new Map(), reverse = new Map();
    const keyOf = (field, id) => field + ':' + id;
    function expose(field, id) {
      const mediaSeed = seed('mediaDeviceIds');
      // Keep the browser's empty and built-in default device selectors.
      if (mediaSeed === null || typeof id !== 'string' || !id || id === 'default' || id === 'communications') return id;
      const key = keyOf(field, id);
      if (reverse.has(key)) return id;
      if (forward.has(key)) return forward.get(key);
      let alias = '';
      for (let i = 0; i < 8; i++) {
        alias += rank(mediaSeed ^ mix(1 + i), key).toString(16).padStart(8, '0');
      }
      forward.set(key, alias);
      reverse.set(keyOf(field, alias), id);
      return alias;
    }

    function mapFields(source, fields, map) {
      if (!source || typeof source !== 'object') return source;
      const mapped = {};
      for (const field of fields) {
        const value = source[field];
        const replacement = map(field, value);
        if (replacement !== value) mapped[field] = { value: replacement, enumerable: true, writable: true, configurable: true };
      }
      if (!Object.keys(mapped).length) return source;
      return Object.create(Object.getPrototypeOf(source), { ...Object.getOwnPropertyDescriptors(source), ...mapped });
    }
    function mapSelector(field, value, map) {
      function mapIds(ids) {
        if (typeof ids === 'string') return map(field, ids);
        return Array.isArray(ids) ? ids.map(id => typeof id === 'string' ? map(field, id) : id) : ids;
      }
      if (Array.isArray(value) || typeof value === 'string') return mapIds(value);
      return mapFields(value, ['exact', 'ideal'], (_, ids) => mapIds(ids));
    }
    function mapConstraints(source, map) {
      const selected = mapFields(source, idFields, (field, value) => mapSelector(field, value, map));
      return mapFields(selected, ['advanced'], (_, items) => Array.isArray(items)
        ? items.map(item => mapFields(item, idFields, (field, value) => mapSelector(field, value, map))) : items);
    }

    const deviceInfo = globalThis.MediaDeviceInfo?.prototype;
    for (const field of idFields) wrapGetter(deviceInfo, field, (_, id) => expose(field, id));
    function exposeInfo(info) {
      for (const field of idFields) {
        if (field in info) info[field] = expose(field, info[field]);
      }
      return info;
    }
    wrap(deviceInfo, 'toJSON', (info, native, args) => exposeInfo(native.apply(info, args)));
    wrap(globalThis.InputDeviceInfo?.prototype, 'getCapabilities', (info, native, args) => exposeInfo(native.apply(info, args)));
    const track = globalThis.MediaStreamTrack?.prototype;
    for (const method of ['getSettings', 'getCapabilities']) {
      wrap(track, method, (receiver, native, args) => exposeInfo(native.apply(receiver, args)));
    }
    wrap(track, 'getConstraints', (receiver, native, args) => mapConstraints(native.apply(receiver, args), expose));

    function callWithNativeIds(receiver, native, args, mapArgument) {
      if (!args.length || seed('mediaDeviceIds') === null) return native.apply(receiver, args);
      let unknown = false;
      function resolve(field, id) {
        const raw = reverse.get(keyOf(field, id));
        if (raw !== undefined) return raw;
        if (typeof id === 'string' && /^[0-9a-f]{64}$/.test(id) && !forward.has(keyOf(field, id))) unknown = true;
        return id;
      }
      const value = mapArgument(args[0], resolve);
      if (!unknown) return native.call(receiver, value, ...args.slice(1));
      // An ID may have been saved by the site on an earlier visit.
      return enumerate.call(devices).then(list => {
        for (const info of list) { void info.deviceId; void info.groupId; }
        return mapArgument(args[0], resolve);
      }, () => value).then(resolved => native.call(receiver, resolved, ...args.slice(1)));
    }
    const mapCapture = (options, map) => mapFields(options, ['audio', 'video'], (_, value) => mapConstraints(value, map));
    const media = globalThis.MediaDevices?.prototype;
    wrap(media, 'getUserMedia', (receiver, native, args) => callWithNativeIds(receiver, native, args, mapCapture));
    wrap(track, 'applyConstraints', (receiver, native, args) => callWithNativeIds(receiver, native, args, mapConstraints));
    const mapOutput = (id, map) => typeof id === 'string' ? map('deviceId', id) : id;
    for (const proto of [globalThis.HTMLMediaElement?.prototype, globalThis.AudioContext?.prototype]) {
      wrapGetter(proto, 'sinkId', (_, id) => expose('deviceId', id));
      wrap(proto, 'setSinkId', (receiver, native, args) => callWithNativeIds(receiver, native, args, mapOutput));
    }
    wrap(media, 'selectAudioOutput', (receiver, native, args) => callWithNativeIds(receiver, native, args,
      (options, map) => mapFields(options, ['deviceId'], (_, id) => mapOutput(id, map))));
  }

  function installSpeechVoices(seed, wrap) {
    wrap(globalThis.SpeechSynthesis?.prototype, 'getVoices', (speech, native, args) => {
      const voices = native.apply(speech, args);
      const speechSeed = seed('speechVoices');
      if (speechSeed === null) return voices;
      const byLanguage = new Map();
      for (const voice of voices) {
        const language = voice.lang.toLowerCase();
        const priority = rank(speechSeed, [voice.voiceURI, voice.name, language].join('\n'));
        const current = byLanguage.get(language);
        if (!current || (voice.default && !current.voice.default)
          || (voice.default === current.voice.default && priority < current.priority)) {
          byLanguage.set(language, { voice, priority });
        }
      }
      const selected = new Set([...byLanguage.values()].map(entry => entry.voice));
      return voices.filter(voice => voice.default || selected.has(voice));
    });
  }

  function perturbPixels(bytes, seed, { x, y, width, height, start = 0, stride = width * 4, flipY = false }) {
    if (!Number.isInteger(seed) || width <= 0 || height <= 0 || start < 0
      || start + (height - 1) * stride + width * 4 > bytes.length) return;

    for (let row = 0; row < height; row++) {
      const pixelY = y + (flipY ? -row : row);
      const rowSeed = seed ^ Math.imul(pixelY, 0x9e3779b1);
      const offset = start + row * stride;
      for (let col = 0; col < width; col++) {
        const pixel = offset + col * 4;
        if (bytes[pixel + 3] === 0) continue;
        const channel = mix(rowSeed ^ Math.imul(x + col, 0x85ebca77)) % 3;
        bytes[pixel + channel] ^= 1;
      }
    }
  }

  function install(readProfile, makeMethod) {
    function wrap(proto, name, apply) {
      const native = proto?.[name];
      if (typeof native !== 'function') return;
      proto[name] = makeMethod(name, native.length, function (...args) {
        return apply(this, native, args);
      });
    }
    function wrapGetter(proto, name, apply) {
      const descriptor = proto && Object.getOwnPropertyDescriptor(proto, name);
      if (!descriptor?.configurable || !descriptor.get) return;
      Object.defineProperty(proto, name, { ...descriptor,
        get: makeMethod('get ' + name, 0, function () { return apply(this, descriptor.get.call(this)); }),
      });
    }
    function seed(key) {
      const profile = readProfile();
      return profile?.[key] && Number.isInteger(profile.fingerprintSeed) ? profile.fingerprintSeed : null;
    }
    const profile = readProfile();
    if (profile.audioNoise) installOfflineAudio(seed, wrap, wrapGetter);
    if (profile.mediaDeviceIds) installMediaDevices(seed, wrap, wrapGetter);
    if (profile.speechVoices) installSpeechVoices(seed, wrap);

    const canvasContexts = new WeakMap();
    const getPixelSeed = (profile, webgl) => profile?.[webgl ? 'webglNoise' : 'canvasNoise']
      && Number.isInteger(profile.fingerprintSeed)
      ? profile.fingerprintSeed ^ (webgl ? 0x51a67f3b : 0x3d3fe31d) : null;

    function installCanvas(Canvas, Context2D, exportMethods) {
      if (!Canvas || !Context2D) return;
      const proto = Canvas.prototype;
      const getContext = proto.getContext;
      const readImage = Context2D.prototype.getImageData;
      const offscreen = Canvas === globalThis.OffscreenCanvas;

      wrap(Context2D.prototype, 'getImageData', (context, native, args) => {
        const image = native.apply(context, args);
        const seed = getPixelSeed(readProfile(), false);
        if (seed !== null && image.data instanceof Uint8ClampedArray && args.slice(0, 4).every(value => typeof value === 'number')) {
          const [x, y, width, height] = args;
          perturbPixels(image.data, seed, {
            x: (x | 0) - (width < 0 ? image.width : 0),
            y: (y | 0) - (height < 0 ? image.height : 0),
            width: image.width, height: image.height,
          });
        }
        return image;
      });

      wrap(proto, 'getContext', (canvas, native, args) => {
        const context = native.apply(canvas, args);
        if (context) canvasContexts.set(canvas, context);
        return context;
      });

      for (const method of exportMethods) {
        wrap(proto, method, (canvas, native, args) => {
          const context = canvasContexts.get(canvas);
          if (!context || !canvas.width || !canvas.height) return native.apply(canvas, args);
          const webgl = !(context instanceof Context2D) && typeof context.readPixels === 'function';
          const seed = getPixelSeed(readProfile(), webgl);
          if (seed === null || (!webgl && !(context instanceof Context2D))) return native.apply(canvas, args);
          let copy;
          try {
            const { width, height } = canvas;
            copy = offscreen ? new Canvas(width, height) : document.createElement('canvas');
            if (!offscreen) { copy.width = width; copy.height = height; }
            const colorSpace = webgl ? context.drawingBufferColorSpace : context.getContextAttributes?.()?.colorSpace;
            const copyContext = getContext.call(copy, '2d', { colorSpace, willReadFrequently: true });
            copyContext.drawImage(canvas, 0, 0);
            const image = readImage.call(copyContext, 0, 0, width, height);
            perturbPixels(image.data, seed, { x: 0, y: 0, width, height });
            copyContext.putImageData(image, 0, 0);
          } catch (_) {
            return native.apply(canvas, args);
          }
          return native.apply(copy, args);
        });
      }
    }

    installCanvas(globalThis.HTMLCanvasElement, globalThis.CanvasRenderingContext2D, ['toDataURL', 'toBlob']);
    installCanvas(globalThis.OffscreenCanvas, globalThis.OffscreenCanvasRenderingContext2D, ['convertToBlob']);

    function installWebGL(Context, webgl2) {
      if (!Context) return;
      const proto = Context.prototype;
      const getParameter = proto.getParameter;
      wrap(proto, 'getParameter', (gl, native, args) => {
        const result = native.apply(gl, args);
        const profile = readProfile();
        if (!profile?.webglMetadata || typeof result !== 'string') return result;
        if (args[0] === 0x9245) return profile.webglVendor;
        if (args[0] === 0x9246) return profile.webglRenderer;
        return result;
      });

      wrap(proto, 'readPixels', (gl, native, args) => {
        native.apply(gl, args);
        const seed = getPixelSeed(readProfile(), true);
        const [rawX, rawY, rawWidth, rawHeight, format, type, bytes, rawOffset = 0] = args;
        if (seed === null || format !== gl.RGBA || type !== gl.UNSIGNED_BYTE
          || !(bytes instanceof Uint8Array || bytes instanceof Uint8ClampedArray)
          || ![rawX, rawY, rawWidth, rawHeight, rawOffset].every(Number.isInteger) || gl.isContextLost()) return;

        const x = rawX | 0, y = rawY | 0, width = rawWidth | 0, height = rawHeight | 0;
        const offset = rawOffset | 0;
        if (width <= 0 || height <= 0 || offset < 0) return;
        const target = webgl2 ? gl.READ_FRAMEBUFFER : gl.FRAMEBUFFER;
        const framebuffer = getParameter.call(gl, webgl2 ? gl.READ_FRAMEBUFFER_BINDING : gl.FRAMEBUFFER_BINDING);
        if (framebuffer && gl.checkFramebufferStatus(target) !== gl.FRAMEBUFFER_COMPLETE) return;
        if (webgl2 && (getParameter.call(gl, gl.PIXEL_PACK_BUFFER_BINDING)
          || getParameter.call(gl, gl.READ_BUFFER) === gl.NONE)) return;

        const rowLength = webgl2 ? getParameter.call(gl, gl.PACK_ROW_LENGTH) || width : width;
        const skipRows = webgl2 ? getParameter.call(gl, gl.PACK_SKIP_ROWS) : 0;
        const skipPixels = webgl2 ? getParameter.call(gl, gl.PACK_SKIP_PIXELS) : 0;
        if (skipPixels + width > rowLength) return;
        const alignment = getParameter.call(gl, gl.PACK_ALIGNMENT);
        const stride = Math.ceil(rowLength * 4 / alignment) * alignment;
        const start = offset + skipRows * stride + skipPixels * 4;
        const top = framebuffer ? y : gl.drawingBufferHeight - y - 1;
        perturbPixels(bytes, seed, { x, y: top, width, height, start, stride, flipY: !framebuffer });
      });
    }
    installWebGL(globalThis.WebGLRenderingContext, false);
    installWebGL(globalThis.WebGL2RenderingContext, true);

    function perturbRect(rect, seed) {
      if (!(rect.x || rect.y || rect.width || rect.height)) return;
      const scale = value => 1 + (value % 2 ? 1 : -1) * (1 + (value % 1000)) / 1e7;
      const xScale = scale(mix(seed));
      const yScale = scale(mix(seed ^ 0x6bd2625b));
      rect.x *= xScale;
      rect.width *= xScale;
      rect.y *= yScale;
      rect.height *= yScale;
    }

    for (const proto of [globalThis.Element?.prototype, globalThis.Range?.prototype]) {
      wrap(proto, 'getBoundingClientRect', (receiver, native, args) => {
        const rect = native.apply(receiver, args);
        const profile = readProfile();
        if (profile?.rectNoise && Number.isInteger(profile.fingerprintSeed)) perturbRect(rect, profile.fingerprintSeed);
        return rect;
      });
      wrap(proto, 'getClientRects', (receiver, native, args) => {
        const rects = native.apply(receiver, args);
        const profile = readProfile();
        if (profile?.rectNoise && Number.isInteger(profile.fingerprintSeed)) {
          for (let i = 0; i < rects.length; i++) perturbRect(rects[i], profile.fingerprintSeed);
        }
        return rects;
      });
    }
  }

  const options = ['canvasNoise', 'webglNoise', 'rectNoise', 'webglMetadata', 'audioNoise', 'mediaDeviceIds', 'speechVoices'];
  globalThis.NotmeFingerprint = { install, isActive: profile => options.some(key => profile?.[key]) };
})();
