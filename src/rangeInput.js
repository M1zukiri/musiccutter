// created 2026-12-01 16:41:03 +08:00
/** 原曲区间：编辑单位只控制视图，两个端点分别记录其定位依据。 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./sequence.js'), require('./cellStep.js'), require('./i18n.js').T);
  else global.MC.rangeInput = factory(global.MC, global.MC.cellStep, global.MC.i18n.T);
})(typeof self !== 'undefined' ? self : this, function (seq, cells, T) {
  'use strict';
  let uid = 0;
  const edges = ['start', 'end'];
  const FLASH_MS = 460;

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
    function flash(input) {
      if (!input) return;
      input.classList.remove('ri-invalid');
      void input.offsetWidth;
      input.classList.add('ri-invalid');
      setTimeout(() => input.classList.remove('ri-invalid'), FLASH_MS);
    }
    function bounds(g) {
      if (!g || !g.bars || !g.bars.length) return null;
      return { min: g.bars[0].barNumber || 1, max: g.bars[g.bars.length - 1].barNumber || 1 };
    }
    function context(g) {
      const b = bounds(g) || { min: 1, max: 1 };
      return cells.ctxOf(bar => seq.barResolution(g, bar), b.min, b.max);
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
        for (const key of ['Bar','Cell','Time']) fields[edge + key].value = item[edge + key] ?? '';
        const b = item[edge + 'Bar'], c = item[edge + 'Cell'], t = item[edge + 'Time'];
        const cellBounds = g && b && c && seq.barCellToTime(g, b, c);
        const native = item[edge + 'Mode'] === 'bars';
        labels[edge].textContent = (edge === 'start' ? T('seq.edgeStart') : T('seq.edgeEnd')) + ' · ' + (native ? T('musicTime.nativeGrid') : T('musicTime.fromSeconds'));
        if (!native && cellBounds && Number.isFinite(t)) {
          const ms = +(Math.max(0,t - cellBounds[0]) * 1000).toFixed(3);
          labels[edge].textContent += ' · ' + T('musicTime.cellOffset', { ms });
        } else if (!cellBounds) labels[edge].textContent += ' · ' + T('musicTime.outsideGrid');
        fixes[edge].disabled = native || !cellBounds;
        fixes[edge].title = cellBounds ? String(cellBounds[edge === 'start' ? 0 : 1]) + ' s' : '';
      }
      blocks.bars.ref.textContent = edges.map(location).join(' – ');
      blocks.time.ref.textContent = edges.map(e => Number.isFinite(item[e+'Time']) ? +(item[e+'Time']).toFixed(6) + ' s' : '—').join(' – ');
    }
    function commitBars(edge, bar, cell) {
      const next = { ...item, [edge + 'Mode']: 'bars', [edge + 'Bar']: bar, [edge + 'Cell']: cell, [edge + 'Time']: null };
      next.mode = next.startMode === next.endMode ? next.startMode : 'mixed';
      seq.syncItemTimes(next, grid());
      if (opts.onChange && Number.isFinite(next.startTime) && Number.isFinite(next.endTime) && next.endTime <= next.startTime) {
        flash(fields[edge + 'Cell']);
        if (opts.onReject) opts.onReject(); return refresh();
      }
      item = next;
      refresh();
      if (opts.onChange) opts.onChange(spec());
    }
    function commit(edge, mode) {
      if (mode === 'time') {
        const next = { ...item, [edge + 'Mode']: 'time' };
        const t = fields[edge + 'Time'].valueAsNumber;
        if (!Number.isFinite(t)) { flash(fields[edge + 'Time']); if (opts.onReject) opts.onReject(); return refresh(); }
        next[edge + 'Time'] = t;
        next.mode = next.startMode === next.endMode ? next.startMode : 'mixed';
        seq.syncItemTimes(next, grid());
        if (opts.onChange && Number.isFinite(next.startTime) && Number.isFinite(next.endTime) && next.endTime <= next.startTime) {
          flash(fields[edge + 'Time']);
          if (opts.onReject) opts.onReject(); return refresh();
        }
        item = next;
        refresh();
        if (opts.onChange) opts.onChange(spec());
        return;
      }
      const bar = fields[edge + 'Bar'].valueAsNumber;
      const cell = fields[edge + 'Cell'].value === '' ? 1 : fields[edge + 'Cell'].valueAsNumber;
      const g = grid();
      if (!g) {
        if (!Number.isInteger(bar) || bar < 1 || !Number.isInteger(cell) || cell < 1) {
          flash(fields[edge + (Number.isInteger(bar) && bar >= 1 ? 'Cell' : 'Bar')]);
          if (opts.onReject) opts.onReject(); return refresh();
        }
        return commitBars(edge, bar, cell);
      }
      const fixed = cells.clampBarCell(bar, cell, context(g));
      if (fixed.clamped) flash(fields[edge + (fixed.which === 'bar' ? 'Bar' : 'Cell')]);
      commitBars(edge, fixed.bar, fixed.cell);
    }
    function nudgeCell(edge, delta) {
      const g = grid();
      if (!g) { flash(fields[edge + 'Cell']); return; }
      const next = cells.stepBarCell(item[edge + 'Bar'], item[edge + 'Cell'], delta, context(g));
      if (next.clamped) { flash(fields[edge + 'Bar']); if (opts.onReject) opts.onReject(); refresh(); return; }
      fields[edge + 'Bar'].value = next.bar;
      fields[edge + 'Cell'].value = next.cell;
      commitBars(edge, next.bar, next.cell);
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
          if (key === 'Cell') {
            const box = element(label,'span','ri-step');
            for (const dir of [1, -1]) {
              const btn = element(box,'button','ri-step-btn ri-step-' + (dir > 0 ? 'up' : 'down'), dir > 0 ? '▲' : '▼');
              btn.type = 'button'; btn.tabIndex = -1;
              btn.setAttribute('aria-label', side + ' ' + unit + (dir > 0 ? ' 进位' : ' 借位'));
              btn.addEventListener('click', e => { e.preventDefault(); nudgeCell(edge, dir); });
            }
          }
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
