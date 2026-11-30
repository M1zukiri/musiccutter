/**
 * trackPanel.js — 音轨面板：主轨与分轨的增益 / 静音 / 独听 / 移除。
 *
 * 只渲染 DOM 与派发事件；音频数据、校验与混音都在 main.js / tracks.js。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./i18n.js').T);
  } else {
    global.MC = global.MC || {};
    global.MC.trackPanel = factory(global.MC.i18n.T);
  }
})(typeof self !== 'undefined' ? self : this, function (T) {
  'use strict';

  const GAIN_MIN = -60;
  const GAIN_MAX = 24;

  function fmtDb(v) {
    const n = Math.round(Number(v) * 10) / 10;
    return n.toFixed(1);
  }

  /** 解析用户键入的增益：接受前导 +、空串与非法值返回 fallback，超界夹到 ±范围。 */
  function parseGainInput(raw, fallback) {
    const text = String(raw == null ? '' : raw).trim().replace(/^\+/, '');
    if (text === '') return fallback == null ? null : fallback;
    const n = Number(text);
    if (!Number.isFinite(n)) return fallback == null ? null : fallback;
    return Math.min(GAIN_MAX, Math.max(GAIN_MIN, n));
  }

  function create(mount, opts) {
    const o = opts || {};
    const list = document.createElement('div');
    list.className = 'track-list';
    const errorLine = document.createElement('div');
    errorLine.className = 'track-error';
    errorLine.hidden = true;
    const noticeLine = document.createElement('div');
    noticeLine.className = 'track-notice';
    noticeLine.hidden = true;
    const count = document.createElement('span');
    count.className = 'track-count';

    const header = document.createElement('div');
    header.className = 'track-header';
    const title = document.createElement('h2');
    title.dataset.i18n = 'tracks.title';
    title.textContent = T('tracks.title');
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'btn';
    add.dataset.i18n = 'tracks.add';
    add.textContent = T('tracks.add');
    add.addEventListener('click', function () {
      if (o.onAdd) o.onAdd();
    });
    header.appendChild(title);
    header.appendChild(count);
    header.appendChild(spacer);
    header.appendChild(add);

    const body = document.createElement('div');
    body.className = 'track-body';
    mount.textContent = '';
    mount.appendChild(header);
    mount.appendChild(body);
    body.appendChild(list);
    body.appendChild(noticeLine);
    body.appendChild(errorLine);

    function rowFor(track) {
      const row = document.createElement('div');
      row.className = 'track-row' + (track.kind === 'primary' ? ' is-primary' : '');
      row.dataset.id = track.id;

      const name = document.createElement('span');
      name.className = 'track-name';
      name.textContent = track.name;
      name.title = track.name;

      const meta = document.createElement('span');
      meta.className = 'track-meta';
      const ch = track.channels.length === 2 ? T('tracks.channels', { n: 2 }) : T('tracks.channels', { n: 1 });
      meta.textContent = ch + ' · ' + T('tracks.sampleRate', { rate: Math.round(track.sampleRate) });

      const gainWrap = document.createElement('label');
      gainWrap.className = 'track-gain';
      const gainLabel = document.createElement('span');
      gainLabel.textContent = T('tracks.gain');
      const gain = document.createElement('input');
      gain.type = 'text';
      gain.inputMode = 'decimal';
      gain.min = '-60';
      gain.max = '24';
      gain.step = '0.1';
      gain.value = fmtDb(track.gainDb);
      gain.title = T('tracks.gain') + ' dB';
      gain.addEventListener('change', function () {
        const n = parseGainInput(gain.value, NaN);
        if (!Number.isFinite(n)) {
          gain.value = fmtDb(track.gainDb);
          return;
        }
        if (o.onChange) o.onChange(track.id, { gainDb: n });
      });
      gainWrap.appendChild(gainLabel);
      gainWrap.appendChild(gain);

      const mute = document.createElement('button');
      mute.type = 'button';
      mute.className = 'btn btn-mini track-toggle' + (track.muted ? ' on' : '');
      mute.dataset.action = 'mute';
      mute.textContent = 'M';
      mute.title = T('tracks.mute');
      mute.setAttribute('aria-pressed', track.muted ? 'true' : 'false');
      mute.addEventListener('click', function () {
        if (o.onChange) o.onChange(track.id, { muted: !track.muted });
      });

      const solo = document.createElement('button');
      solo.type = 'button';
      solo.className = 'btn btn-mini track-toggle' + (track.solo ? ' on' : '');
      solo.dataset.action = 'solo';
      solo.textContent = 'S';
      solo.title = T('tracks.solo');
      solo.setAttribute('aria-pressed', track.solo ? 'true' : 'false');
      solo.addEventListener('click', function () {
        if (o.onChange) o.onChange(track.id, { solo: !track.solo });
      });

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn btn-mini track-remove';
      remove.dataset.action = 'remove';
      remove.textContent = '×';
      remove.title = T('tracks.remove');
      remove.disabled = track.kind === 'primary';
      remove.addEventListener('click', function () {
        if (o.onRemove) o.onRemove(track.id);
      });

      row.appendChild(name);
      row.appendChild(meta);
      row.appendChild(gainWrap);
      row.appendChild(mute);
      row.appendChild(solo);
      row.appendChild(remove);
      return row;
    }

    function setTracks(tracks, channelCount) {
      list.textContent = '';
      for (const track of tracks || []) list.appendChild(rowFor(track));
      count.textContent = T('tracks.count', { n: (tracks || []).length, ch: channelCount || 1 });
    }

    function setError(msg) {
      errorLine.textContent = msg || '';
      errorLine.hidden = !msg;
    }

    function setNotice(msg) {
      noticeLine.textContent = msg || '';
      noticeLine.hidden = !msg;
    }

    return {
      root: mount,
      setTracks: setTracks,
      setError: setError,
      setNotice: setNotice,
      destroy: function () {
        mount.textContent = '';
      },
    };
  }

  return { create: create, fmtDb: fmtDb, parseGainInput: parseGainInput, GAIN_MIN: GAIN_MIN, GAIN_MAX: GAIN_MAX };
});
