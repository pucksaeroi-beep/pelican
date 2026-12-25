// A long list where only the rows on screen exist. Rows can have different heights, known in advance.
export class VList {
  /** render(i) → element; height: a number, or (i) → number. The scroller must be positioned and have a fixed size. */
  constructor({ scroller, render, height = 24, overscan = 8 }) {
    Object.assign(this, { scroller, renderRow: render, height, overscan, count: 0, tops: null, a: 0, b: 0 });
    this.body = document.createElement('div');
    this.body.className = 'vl-body';
    scroller.append(this.body);
    scroller.addEventListener('scroll', () => this.schedule(), { passive: true });
    new ResizeObserver(() => this.schedule()).observe(scroller);
  }
  top(i) { return this.tops ? this.tops[i] : i * this.height; }
  at(y) { // the row at a vertical position
    if (!this.tops) return Math.floor(y / this.height);
    let lo = 0; let hi = this.count;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.tops[m + 1] > y) hi = m; else lo = m + 1; }
    return lo;
  }
  /** The data changed: `count` rows now. Keeps the scroll position. */
  set(count) {
    this.count = count;
    if (typeof this.height === 'function') { this.tops = new Float64Array(count + 1); for (let i = 0; i < count; i++) this.tops[i + 1] = this.tops[i] + this.height(i); }
    this.body.style.height = this.top(count) + 'px';
    this.draw(true);
  }
  schedule() { this.raf ||= requestAnimationFrame(() => { this.raf = 0; this.draw(false); }); }
  draw(force) {
    const y = this.scroller.scrollTop;
    const a = Math.max(0, this.at(y) - this.overscan);
    const b = Math.min(this.count, this.at(y + (this.scroller.clientHeight || 600)) + 1 + this.overscan);
    if (!force && a === this.a && b === this.b) return;
    const make = (i) => { const el = this.renderRow(i); el.vi = i; const st = el.style; st.position = 'absolute'; st.left = st.right = '0'; st.top = this.top(i) + 'px'; return el; };
    if (force) { const rows = []; for (let i = a; i < b; i++) rows.push(make(i)); this.body.replaceChildren(...rows); }
    else { // scrolling: only the rows that come in or go out are touched
      for (const el of [...this.body.children]) if (el.vi < a || el.vi >= b) el.remove();
      const add = [];
      for (let i = a; i < b; i++) if (i < this.a || i >= this.b) add.push(make(i));
      this.body.append(...add);
    }
    this.a = a; this.b = b;
  }
  reveal(i) {
    const y = this.top(i); const h = this.top(i + 1) - y; const s = this.scroller;
    if (y < s.scrollTop) s.scrollTop = y; else if (y + h > s.scrollTop + s.clientHeight) s.scrollTop = y + h - s.clientHeight;
  }
  /** The row index of an event inside the list, or -1. */
  indexOf(e) { const el = e.target.closest?.('.vl-body > *'); return el && this.body.contains(el) ? el.vi : -1; }
}
