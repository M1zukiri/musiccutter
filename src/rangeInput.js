/** 原曲区间：编辑单位只控制视图，两个端点分别记录其定位依据。 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./sequence.js'), require('./i18n.js').T);
  else global.MC.rangeInput = factory(global.MC, global.MC.i18n.T);
})(typeof self !== 'undefined' ? self : this, function (seq, T) {
  'use strict';
  let uid = 0;
  const edges = ['start', 'end'];

  function create(container, opts) {
    const name = 'ri' + (++uid);
    const root = document.createElement('span');
    root.className = 'range-input';
    const blocks = {}, fields = {}, labels = {}, fixes = {};
    let item, view;
    const grid = () => opts.getGrid ? opts.getGrid() : null;
    const spec = () => ({ ...item });
    function element(parent, tag, cls, text) {
      const el = document.createElement(tag);
      el.className = cls;
      if (text != null) el.textContent = text;
      parent.appendChild(el);
      return el;
    }
    function location(edge) {
      const b = item[edge + 'Bar'], c = item[edge + 'Cell'];
      return b && c ? b + T('seq.unitBar') + c + T('seq.unitCell') : '—';
    }
    function refresh() {
      const g = grid();
      seq.syncItemTimes(item, g);
      for (const mode of ['bars', 'time']) {
        blocks[mode].block.classList.toggle('ri-active', view === mode);
        blocks[mode].radio.checked = view === mode;
      }
      for (const edge of edges) {
        const b = item[edge + 'Bar'], c = item[edge + 'Cell'], t = item[edge + 'Time'];
        for (const key of ['Bar','Cell','Time']) fields[edge + key].value = item[edge + key] ?? '';
        const bounds = g && b && c && seq.barCellToTime(g, b, c);
        const native = item[edge + 'Mode'] === 'bars';
        labels[edge].textContent = (edge === 'start' ? T('seq.edgeStart') : T('seq.edgeEnd')) + ' · ' + (native ? T('musicTime.nativeGrid') : T('musicTime.fromSeconds'));
        if (!native && bounds && Number.isFinite(t)) {
          const ms = +(Math.max(0,t - bounds[0]) * 1000).toFixed(3);
          labels[edge].textContent += ' · ' + T('musicTime.cellOffset', { ms });
        } else if (!bounds) labels[edge].textContent += ' · ' + T('musicTime.outsideGrid');
        fixes[edge].disabled = native || !bounds;
        fixes[edge].title = bounds ? String(bounds[edge === 'start' ? 0 : 1]) + ' s' : '';
      }
      blocks.bars.ref.textContent = edges.map(location).join(' – ');
      blocks.time.ref.textContent = edges.map(e => Number.isFinite(item[e+'Time']) ? +(item[e+'Time']).toFixed(6) + ' s' : '—').join(' – ');
    }
    function commit(edge, mode) {
      const next = { ...item, [edge + 'Mode']: mode };
      if (mode === 'time') {
        const t = fields[edge + 'Time'].valueAsNumber;
        if (!Number.isFinite(t)) return refresh();
        next[edge + 'Time'] = t;
      } else {
        const b = fields[edge + 'Bar'].valueAsNumber;
        const c = fields[edge + 'Cell'].value === '' ? 1 : fields[edge + 'Cell'].valueAsNumber;
        if (!Number.isInteger(b) || b < 1 || !Number.isInteger(c) || c < 1 || (grid() && c > (seq.barResolution(grid(), b) || 0))) return refresh();
        next[edge + 'Bar'] = b;
        next[edge + 'Cell'] = c;
        next[edge + 'Time'] = null;
      }
      next.mode = next.startMode === next.endMode ? next.startMode : 'mixed';
      seq.syncItemTimes(next, grid());
      if (opts.onChange && Number.isFinite(next.startTime) && Number.isFinite(next.endTime) && next.endTime <= next.startTime) return refresh();
      item = next;
      refresh();
      if (opts.onChange) opts.onChange(spec());
    }
    for (const mode of ['bars', 'time']) {
      const block = element(root,'span','ri-block ri-block-' + mode);
      const row = element(block,'label','ri-row');
      const radio = element(row,'input','');
      radio.type = 'radio'; radio.name = name; radio.value = mode;
      radio.addEventListener('change', () => { view = mode; refresh(); });
      element(row,'span','',mode === 'bars' ? T('seq.unitBarsPair') : T('seq.unitTimePair'));
      const group = element(block,'span','ri-fields');
      blocks[mode] = { block, radio, ref: element(block,'span','ri-ref ri-ref-' + mode) };
      for (const edge of edges) {
        const part = element(group,'span','ri-fgroup');
        const side = edge === 'start' ? T('seq.edgeStart') : T('seq.edgeEnd');
        element(part,'span','ri-fld',side);
        for (const key of mode === 'bars' ? ['Bar','Cell'] : ['Time']) {
          const unit = key === 'Bar' ? T('seq.unitBar') : key === 'Cell' ? T('seq.unitCell') : 's';
          const cls = key === 'Time' ? 't'+edge[0] : edge[0]+key[0].toLowerCase();
          const label = element(part,'label','ri-fld',unit);
          const input = element(label,'input','ri-'+cls);
          input.type = 'number'; input.step = key === 'Time' ? 'any' : '1';
          if (key !== 'Time') input.min = '1';
          input.setAttribute('aria-label', side + ' ' + unit);
          input.addEventListener('change', () => commit(edge, mode));
          fields[edge+key] = input;
        }
      }
    }
    for (const edge of edges) {
      const box = element(root,'span','ri-fgroup');
      labels[edge] = element(box,'small','ri-origin-' + edge);
      const btn = element(box,'button','btn-mini ri-fix-' + edge,T('musicTime.fixGrid'));
      btn.type = 'button'; btn.setAttribute('aria-label', (edge === 'start' ? T('seq.edgeStart') : T('seq.edgeEnd')) + ' · ' + T('musicTime.fixGrid'));
      btn.addEventListener('click', () => commit(edge,'bars'));
      fixes[edge] = btn;
    }
    function setValue(value) {
      item = {};
      for (const edge of edges) {
        item[edge+'Mode'] = value[edge+'Mode'] || (value.mode === 'time' ? 'time' : 'bars');
        for (const k of ['Bar','Cell','Time']) item[edge+k] = value[edge+k] ?? null;
      }
      item.mode = item.startMode === item.endMode ? item.startMode : 'mixed';
      view = item.startMode;
      refresh();
    }
    container.replaceChildren(root);
    setValue(opts.value || {});
    return { el: root, getSpec: spec, setValue, refresh };
  }
  return { create };
});
