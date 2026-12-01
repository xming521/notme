/* notme — choices and validation for one navigation. */
(function () {
  'use strict';
  const root = typeof self !== 'undefined' ? self : globalThis;
  const SURFACES = [
    { key: 'enabled', label: '地理位置' },
    { key: 'tzEnabled', label: '时区' },
    { key: 'langEnabled', label: '语言与请求头' },
    { key: 'identityEnabled', label: '浏览器与设备标识' },
    { key: 'fontEnabled', label: '字体' },
    { key: 'workerEnabled', label: '后台脚本（Web Worker）', note: '实验功能，默认关闭；开启后使用所选时区与语言' },
    { key: 'webrtcProtect', label: 'IP 防泄漏（WebRTC）', note: '仅本站；禁用 WebRTC 连接，会影响依赖它的音视频功能' },
    { key: 'dntMode', label: 'Do Not Track', defaultValue: 'off',
      choices: [['on', '开启'], ['off', '关闭'], ['native', '系统默认']] },
    { key: 'canvasNoise', label: 'Canvas', onLabel: '随机', seeded: true },
    { key: 'webglNoise', label: 'WebGL 图像', onLabel: '随机', seeded: true },
    { key: 'rectNoise', label: 'ClientRects', onLabel: '随机', seeded: true },
    { key: 'webglMetadata', label: 'WebGL 元数据', onLabel: '自定义' },
    { key: 'audioNoise', label: 'AudioContext', onLabel: '随机', seeded: true },
    { key: 'mediaDeviceIds', label: '媒体设备', onLabel: '随机', seeded: true },
    { key: 'speechVoices', label: 'Speech Voices', onLabel: '随机', seeded: true },
  ];
  const WEBGL_FIELDS = [
    { key: 'webglVendor', label: 'WebGL 厂商', maxLength: 160 },
    { key: 'webglRenderer', label: 'WebGL 渲染器', maxLength: 512 },
  ];

  function webglFields(source, defaults = {}) {
    return Object.fromEntries(WEBGL_FIELDS.map(({ key, maxLength }) => [key,
      typeof source?.[key] === 'string' ? source[key].trim().slice(0, maxLength) : defaults[key] || '']));
  }

  function surfaceValue(choices, value, fallback) {
    if (choices) return choices.some(([mode]) => mode === value) ? value : fallback;
    return typeof value === 'boolean' ? value : fallback;
  }

  function customUserAgent(selection, fallback = '') {
    return typeof selection?.customUserAgent === 'string' ? selection.customUserAgent.trim() : fallback;
  }

  function defaultSelection(settings) {
    const defaults = { enabled: settings.enabled !== false, tzEnabled: true, langEnabled: true,
      identityEnabled: true, fontEnabled: true, workerEnabled: settings.workerEnabled === true,
      webrtcProtect: settings.webrtcProtect !== false };
    const selection = Object.fromEntries(SURFACES.map(({ key, choices, defaultValue }) => [key,
      surfaceValue(choices, settings.guardDefaults?.[key], defaultValue ?? (defaults[key] === true))]));
    selection.geoMode = ['blocked', 'spoof', 'native'].includes(settings.guardDefaults?.geoMode)
      ? settings.guardDefaults.geoMode : 'blocked';
    selection.enabled = selection.geoMode === 'spoof';
    return { ...selection, ...webglFields(settings.guardDefaults), customUserAgent: customUserAgent(settings.guardDefaults) };
  }

  function normalizeSelection(selection, settings) {
    const defaults = defaultSelection(settings);
    const result = Object.fromEntries(SURFACES.map(({ key, choices }) => [key,
      surfaceValue(choices, selection?.[key], defaults[key])]));
    result.geoMode = ['blocked', 'spoof', 'native'].includes(selection?.geoMode) ? selection.geoMode
      : typeof selection?.enabled === 'boolean' ? selection.enabled ? 'spoof' : 'native' : defaults.geoMode;
    result.enabled = result.geoMode === 'spoof';
    return { ...result, ...webglFields(selection, defaults), customUserAgent: customUserAgent(selection, defaults.customUserAgent) };
  }

  function sameSelection(left, right) {
    return Boolean(left && right) && [...SURFACES.map(({ key }) => key), 'geoMode']
      .every(key => left[key] === right[key])
      && (!left.identityEnabled || left.customUserAgent === right.customUserAgent)
      && (!left.webglMetadata || WEBGL_FIELDS.every(({ key }) => left[key] === right[key]));
  }

  function webglMetadataReady(selection) {
    return !selection.webglMetadata || WEBGL_FIELDS.every(({ key }) => Boolean(selection[key]));
  }

  function usesFingerprintSeed(selection) {
    return SURFACES.some(({ key, seeded }) => seeded && selection[key]);
  }

  function needsLocation(selection) {
    return selection.enabled || selection.tzEnabled || selection.langEnabled;
  }

  function checks(report, location, settings, selection) {
    if (!needsLocation(selection)) return [];
    if (settings.manualTz) {
      let valid = false;
      try { new Intl.DateTimeFormat('en', { timeZone: settings.manualTz }); valid = true; } catch (_) {}
      return [{ name: 'notme 手动环境', status: valid ? 'ok' : 'fail',
        detail: valid ? `沿用 ${settings.manualTz} 的时区、语言和代表位置` : '手动时区无效，请调整 notme 设置' }];
    }
    const normalize = root.NotmeNetwork?.normalizeIP || (value => value);
    const matchingExit = Boolean(report.trace && location && normalize(location.ip) === normalize(report.trace.ip)
      && /^[a-z]{2}$/i.test(location.countryCode || ''));
    const result = [{ name: '出口位置（第三方地理参考）', status: matchingExit ? 'ok' : 'fail',
      detail: matchingExit ? `${location.city || ''} · ${location.countryCode}；来源为目标 IP 的第三方地理查询`
        : '无法取得目标出口 IP 的可用地理信息' }];
    if (selection.tzEnabled) {
      let valid = false;
      try { if (location?.timezone) { new Intl.DateTimeFormat('en', { timeZone: location.timezone }); valid = true; } } catch (_) {}
      result.push({ name: '伪装时区', status: valid ? 'ok' : 'fail', detail: valid ? location.timezone : '未取得有效的出口时区' });
    }
    return result;
  }

  function ready(report, environmentChecks) {
    return report.status === 'ok' && environmentChecks.every(check => check.status === 'ok');
  }

  function settingsFingerprint(settings) {
    return JSON.stringify(['accuracyM', 'networkWarnMs', 'manualTz'].map(key => settings[key]));
  }

  const api = { SURFACES, WEBGL_FIELDS, defaultSelection, normalizeSelection, sameSelection, webglMetadataReady,
    usesFingerprintSeed, needsLocation, checks, ready, settingsFingerprint };
  root.NotmeEnvironment = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
