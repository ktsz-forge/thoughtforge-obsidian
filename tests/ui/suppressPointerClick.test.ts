import { describe, expect, it, vi } from 'vitest';
import { suppressPointerClick } from '../../src/ui/suppressPointerClick';

function pointerEvent(type: string, pointerId: number, detail = 1): Event {
  return Object.assign(new Event(type, { cancelable: true }), { pointerId, detail, button: 0 });
}

function doubleClick(): Event {
  return Object.assign(new Event('dblclick', { cancelable: true }), { detail: 2, button: 0 });
}

describe('drag click suppression', () => {
  it('consumes the click after release once, before a newly mounted node handles it', () => {
    const doc = new EventTarget() as Document;
    const onNodeClick = vi.fn();
    suppressPointerClick(doc, 7);
    suppressPointerClick(doc, 7);
    doc.addEventListener('click', onNodeClick);

    doc.dispatchEvent(pointerEvent('pointerup', 7));
    expect(doc.dispatchEvent(pointerEvent('click', 2))).toBe(true);
    expect(doc.dispatchEvent(pointerEvent('click', 7, 0))).toBe(true);
    expect(doc.dispatchEvent(pointerEvent('click', 7))).toBe(false);
    expect(onNodeClick).toHaveBeenCalledTimes(2);
    expect(doc.dispatchEvent(pointerEvent('click', 7))).toBe(true);
  });

  it('clears only the matching press on a fresh pointerdown or pointercancel', () => {
    const doc = new EventTarget() as Document;
    suppressPointerClick(doc, 1);
    suppressPointerClick(doc, 3);
    suppressPointerClick(doc, 5);

    doc.dispatchEvent(pointerEvent('pointerdown', 1));
    doc.dispatchEvent(pointerEvent('pointercancel', 3));
    expect(doc.dispatchEvent(pointerEvent('click', 1))).toBe(true);
    expect(doc.dispatchEvent(pointerEvent('click', 3))).toBe(true);
    expect(doc.dispatchEvent(pointerEvent('click', 5))).toBe(false);
  });

  it('consumes the native dblclick for the canceled second click before the node can edit', () => {
    const doc = new EventTarget() as Document;
    expect(doc.dispatchEvent(pointerEvent('click', 1))).toBe(true);
    suppressPointerClick(doc, 1);
    expect(doc.dispatchEvent(pointerEvent('click', 1, 2))).toBe(false);
    const edit = vi.fn();
    doc.addEventListener('dblclick', edit);
    expect(doc.dispatchEvent(pointerEvent('dblclick', 7, 2))).toBe(true);
    const otherTarget = Object.defineProperty(doubleClick(), 'target', { value: new EventTarget() });
    expect(doc.dispatchEvent(otherTarget)).toBe(true);
    expect(doc.dispatchEvent(doubleClick())).toBe(false);
    expect(edit).toHaveBeenCalledTimes(2);
    doc.dispatchEvent(pointerEvent('pointerdown', 1));
    doc.dispatchEvent(pointerEvent('click', 1));
    doc.dispatchEvent(pointerEvent('pointerdown', 1));
    doc.dispatchEvent(pointerEvent('click', 1, 2));
    expect(doc.dispatchEvent(doubleClick())).toBe(true);
  });

  it('drops an unused dblclick suppression on the next press or end of the event turn', () => {
    vi.useFakeTimers();
    try {
      const doc = new EventTarget() as Document;
      suppressPointerClick(doc, 1);
      doc.dispatchEvent(pointerEvent('click', 1, 2));
      doc.dispatchEvent(pointerEvent('pointerdown', 5));
      expect(doc.dispatchEvent(doubleClick())).toBe(true);

      suppressPointerClick(doc, 1);
      doc.dispatchEvent(pointerEvent('click', 1, 2));
      vi.runAllTimers();
      expect(doc.dispatchEvent(doubleClick())).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows selection on the valid second click but suppresses editing if the first was canceled', () => {
    const doc = new EventTarget() as Document;
    suppressPointerClick(doc, 1);
    expect(doc.dispatchEvent(pointerEvent('click', 1))).toBe(false);
    doc.dispatchEvent(pointerEvent('pointerdown', 7));
    expect(doc.dispatchEvent(pointerEvent('click', 7, 2))).toBe(true);
    expect(doc.dispatchEvent(doubleClick())).toBe(true);
    doc.dispatchEvent(pointerEvent('pointerdown', 1));
    expect(doc.dispatchEvent(pointerEvent('click', 1, 2))).toBe(true);
    expect(doc.dispatchEvent(doubleClick())).toBe(false);
    doc.dispatchEvent(pointerEvent('pointerdown', 1));
    expect(doc.dispatchEvent(pointerEvent('click', 1))).toBe(true);
    doc.dispatchEvent(pointerEvent('pointerdown', 1));
    expect(doc.dispatchEvent(pointerEvent('click', 1, 2))).toBe(true);
    expect(doc.dispatchEvent(doubleClick())).toBe(true);
  });

  it('does not pair the canceled first click with another node or another button', () => {
    const doc = new EventTarget() as Document;
    for (const second of [
      Object.defineProperty(pointerEvent('click', 1, 2), 'target', { value: new EventTarget() }),
      Object.assign(pointerEvent('click', 1, 2), { button: 1 }),
    ]) {
      suppressPointerClick(doc, 1);
      expect(doc.dispatchEvent(pointerEvent('click', 1))).toBe(false);
      expect(doc.dispatchEvent(second)).toBe(true);
      expect(doc.dispatchEvent(doubleClick())).toBe(true);
    }
  });
});
