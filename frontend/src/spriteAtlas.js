import { getBadgeCanvas, getPillCanvas } from './busIcons.js';

/**
 * Synchronous 2048x2048 Canvas Sprite Atlas for deck.gl IconLayer.
 * Avoids async data-URL Image loading and per-frame auto-packing stalls.
 */
export class SpriteAtlas {
  constructor(size = 2048) {
    this.size = size;
    this.canvas = document.createElement('canvas');
    this.canvas.width = size;
    this.canvas.height = size;
    this.ctx = this.canvas.getContext('2d');
    this.mapping = {};
    this.version = 1;
    this.cursorX = 2;
    this.cursorY = 2;
    this.rowHeight = 0;
    this.count = 0;
  }

  clear() {
    this.ctx.clearRect(0, 0, this.size, this.size);
    this.mapping = {};
    this.cursorX = 2;
    this.cursorY = 2;
    this.rowHeight = 0;
    this.count = 0;
    this.version++;
  }

  privateAdd(key, srcCanvas, anchorX, anchorY) {
    const w = srcCanvas.width;
    const h = srcCanvas.height;
    if (this.count >= 2000 || this.cursorY + h + 2 > this.size) {
      this.clear();
    }
    if (this.cursorX + w + 2 > this.size) {
      this.cursorX = 2;
      this.cursorY += this.rowHeight + 2;
      this.rowHeight = 0;
    }
    if (this.cursorY + h + 2 > this.size) {
      this.clear();
    }
    this.ctx.drawImage(srcCanvas, this.cursorX, this.cursorY);
    this.mapping[key] = {
      x: this.cursorX,
      y: this.cursorY,
      width: w,
      height: h,
      anchorX: anchorX ?? w / 2,
      anchorY: anchorY ?? h / 2,
      mask: false
    };
    this.cursorX += w + 2;
    if (h > this.rowHeight) this.rowHeight = h;
    this.count++;
    this.version++;
  }

  ensureBadge(serviceClass = 'standard', theme = 'light', suffix = '') {
    const entry = getBadgeCanvas(serviceClass, theme, suffix);
    if (!this.mapping[entry.key]) {
      this.privateAdd(entry.key, entry.canvas, entry.size / 2, entry.size / 2);
    }
    return entry.key;
  }

  ensurePill(label, serviceClass = 'standard', theme = 'light', suffix = '') {
    const entry = getPillCanvas(label, serviceClass, theme, suffix);
    if (!this.mapping[entry.key]) {
      this.privateAdd(entry.key, entry.canvas, 0, entry.h2x / 2);
    }
    return entry.key;
  }
}
