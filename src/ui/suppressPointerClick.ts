const suppressedPointers = new WeakMap<Document, Set<number>>();

function suppressFollowingDoubleClick(ownerDocument: Document, click: PointerEvent): void {
  const target = click.target;
  const listeners = new AbortController();
  const timer = setTimeout(clear, 0);

  function clear(): void {
    clearTimeout(timer);
    listeners.abort();
  }

  function consume(event: MouseEvent): void {
    if (event.target !== target || event.button !== click.button || event.detail !== 2) return;
    if ('pointerId' in event && event.pointerId !== click.pointerId) return;
    clear();
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  // Chromium emits dblclick separately, immediately after the second click.
  // A subsequent click or press starts another gesture, even on the same node.
  const capture = { capture: true, signal: listeners.signal };
  ownerDocument.addEventListener('dblclick', consume, capture);
  ownerDocument.addEventListener('click', clear, capture);
  ownerDocument.addEventListener('pointerdown', clear, capture);
}

/** The click can arrive after pointerup has unmounted the originating canvas. */
export function suppressPointerClick(ownerDocument: Document, pointerId: number): void {
  const existing = suppressedPointers.get(ownerDocument);
  if (existing) {
    existing.add(pointerId);
    return;
  }

  const pointerIds = new Set([pointerId]);
  suppressedPointers.set(ownerDocument, pointerIds);
  // Let Chromium decide if the next click is part of a double-click (including
  // the user's configured interval), without retaining nodes from an old view.
  const canceledFirstClicks = new Map<number, { target: WeakRef<EventTarget>; button: number }>();

  function removeUnusedListeners(): void {
    if (pointerIds.size > 0 || canceledFirstClicks.size > 0) return;
    ownerDocument.removeEventListener('pointerdown', forgetPointer, true);
    ownerDocument.removeEventListener('pointercancel', forgetPointer, true);
    ownerDocument.removeEventListener('click', consumeClick, true);
    suppressedPointers.delete(ownerDocument);
  }

  function forgetPointer(event: PointerEvent): void {
    pointerIds.delete(event.pointerId);
    if (event.type === 'pointercancel') canceledFirstClicks.delete(event.pointerId);
    removeUnusedListeners();
  }

  function consumeClick(event: PointerEvent): void {
    if (event.detail === 0) return;
    const previous = canceledFirstClicks.get(event.pointerId);
    canceledFirstClicks.delete(event.pointerId);
    const canceled = pointerIds.delete(event.pointerId);
    if (canceled) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.detail === 1 && event.target) {
        canceledFirstClicks.set(event.pointerId, {
          target: new WeakRef(event.target),
          button: event.button,
        });
      }
    }
    if (
      event.detail === 2 &&
      (canceled || (previous?.button === event.button && previous.target.deref() === event.target))
    ) {
      suppressFollowingDoubleClick(ownerDocument, event);
    }
    removeUnusedListeners();
  }

  ownerDocument.addEventListener('pointerdown', forgetPointer, true);
  ownerDocument.addEventListener('pointercancel', forgetPointer, true);
  ownerDocument.addEventListener('click', consumeClick, true);
}
