import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent,
} from 'react';
import {
  cullLayoutToViewport,
  type ViewportRect,
} from '../core/layout/treeLayout';
import type { MapThemePalette } from '../core/layout/theme';
import type {
  CameraState,
  CanvasPattern,
  ColorStyleMode,
  LayoutResult,
  MindMapDocument,
  TopicLink,
} from '../core/model';
import { DomNodeLayer, type NodeThumbnailInfo } from './DomNodeLayer';
import { isDragOriginCurrent, resolveDropTarget, type DragOrigin, type DropTarget } from './dragDrop';
import { buildPatchGuard, type EditingSession } from './editSession';
import type { GuardableKeyEvent } from './imeGuard';
import { suppressPointerClick } from './suppressPointerClick';
import { SvgEdgeLayer } from './SvgEdgeLayer';

export interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

export interface ViewportCanvasProps {
  readonly document: MindMapDocument;
  readonly filePath: string;
  readonly rawText: string | null;
  readonly layout: LayoutResult;
  readonly camera: CameraState;
  readonly selectedId: string | null;
  readonly editingSession: EditingSession | null;
  readonly imeGuardWindowMs: number;
  readonly inlineEditorLabel: string;
  readonly toggleTaskAriaLabel: string;
  readonly tagFilterTooltip: string;
  readonly activeTagFilter?: string;
  readonly canEdit: boolean;
  readonly dimmedNodeIds: ReadonlySet<string>;
  readonly matchedNodeIds: ReadonlySet<string>;
  readonly effectiveCollapsedIds: ReadonlySet<string>;
  readonly numberingLabels: ReadonlyMap<string, string>;
  readonly nodeThumbnails?: ReadonlyMap<string, NodeThumbnailInfo>;
  readonly palette: MapThemePalette;
  readonly rainbowBranches: boolean;
  readonly colorStyle: ColorStyleMode;
  readonly canvasPattern: CanvasPattern;
  readonly onCameraChange: (next: CameraState) => void;
  readonly onViewportResize: (size: ViewportSize) => void;
  readonly onSelectNode: (nodeId: string | null) => void;
  readonly onToggleCollapse: (nodeId: string) => void;
  readonly onOpenPopover: (nodeId: string) => void;
  readonly onOpenLink: (link: TopicLink, newTab: boolean, sourceNodeId?: string) => void;
  readonly onStartEdit: (nodeId: string) => void;
  readonly onCommitEdit: (session: EditingSession, nextTitle: string) => void;
  readonly onSplitEdit: (
    session: EditingSession,
    leftTitle: string,
    rightTitle: string,
    fullValue: string,
  ) => void;
  readonly inlineSplitTriggerRef?: MutableRefObject<((event: GuardableKeyEvent) => boolean) | null>;
  readonly onCancelEdit: () => void;
  readonly onDiscardEdit: (unsavedValue: string) => void;
  readonly onToggleTask: (nodeId: string) => void;
  readonly onToggleTagFilter?: (tag: string) => void;
  readonly onReparentNode?: (origin: DragOrigin, targetParentId: string, index: number) => void;
}

interface DragPreview {
  readonly nodeId: string;
  readonly label: string;
  readonly viewportX: number;
  readonly viewportY: number;
  readonly dropTarget: DropTarget | null;
}

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 2.5;

export function clampZoom(zoom: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
}

export function ViewportCanvas({
  document,
  filePath,
  rawText,
  layout,
  camera,
  selectedId,
  editingSession,
  imeGuardWindowMs,
  inlineEditorLabel,
  toggleTaskAriaLabel,
  tagFilterTooltip,
  activeTagFilter,
  canEdit,
  dimmedNodeIds,
  matchedNodeIds,
  effectiveCollapsedIds,
  numberingLabels,
  nodeThumbnails,
  palette,
  rainbowBranches,
  colorStyle,
  canvasPattern,
  onCameraChange,
  onViewportResize,
  onSelectNode,
  onToggleCollapse,
  onOpenPopover,
  onOpenLink,
  onStartEdit,
  onCommitEdit,
  onSplitEdit,
  inlineSplitTriggerRef,
  onCancelEdit,
  onDiscardEdit,
  onToggleTask,
  onToggleTagFilter,
  onReparentNode,
}: ViewportCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [viewportSize, setViewportSize] = useState<ViewportSize>({ width: 960, height: 640 });
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const onCameraChangeRef = useRef(onCameraChange);
  onCameraChangeRef.current = onCameraChange;
  const dragStateRef = useRef<{
    readonly pointerId: number;
    readonly startClientX: number;
    readonly startClientY: number;
    readonly originCameraX: number;
    readonly originCameraY: number;
  } | null>(null);
  const nodeDragRef = useRef<{
    readonly pointerId: number;
    readonly origin: DragOrigin;
    readonly label: string;
    readonly startClientX: number;
    readonly startClientY: number;
    preview: DragPreview | null;
  } | null>(null);
  const [activeNodeDrag, setActiveNodeDrag] = useState<DragPreview | null>(null);
  const isCurrent = useCallback(
    (origin: DragOrigin) => isDragOriginCurrent(origin, filePath, document, rawText, canEdit),
    [filePath, document, rawText, canEdit],
  );

  const finishNodeDrag = useCallback((el: HTMLDivElement, suppressClick: boolean) => {
    const drag = nodeDragRef.current;
    if (!drag) return;
    nodeDragRef.current = null;
    if (suppressClick) suppressPointerClick(el.ownerDocument, drag.pointerId);
    if (el.hasPointerCapture(drag.pointerId)) el.releasePointerCapture(drag.pointerId);
    if (drag.preview) setActiveNodeDrag(null);
  }, []);

  useLayoutEffect(() => {
    const el = containerRef.current;
    const drag = nodeDragRef.current;
    if (el && drag && !isCurrent(drag.origin)) finishNodeDrag(el, true);
  }, [isCurrent, finishNodeDrag]);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ownerDoc = el.ownerDocument;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && nodeDragRef.current) {
        event.preventDefault();
        event.stopPropagation();
        finishNodeDrag(el, true);
      }
    };
    const handleOutsideRelease = (event: globalThis.PointerEvent): void => {
      if (nodeDragRef.current?.pointerId !== event.pointerId) return;
      if (!event.composedPath().includes(el)) finishNodeDrag(el, event.type === 'pointerup');
    };
    const handleNewPress = (event: globalThis.PointerEvent): void => {
      // A release outside this window may never reach its document.
      if (nodeDragRef.current?.pointerId === event.pointerId) finishNodeDrag(el, false);
    };
    ownerDoc.addEventListener('keydown', handleKeyDown, true);
    ownerDoc.addEventListener('pointerdown', handleNewPress, true);
    ownerDoc.addEventListener('pointerup', handleOutsideRelease, true);
    ownerDoc.addEventListener('pointercancel', handleOutsideRelease, true);
    return () => {
      ownerDoc.removeEventListener('keydown', handleKeyDown, true);
      ownerDoc.removeEventListener('pointerdown', handleNewPress, true);
      ownerDoc.removeEventListener('pointerup', handleOutsideRelease, true);
      ownerDoc.removeEventListener('pointercancel', handleOutsideRelease, true);
      finishNodeDrag(el, true);
    };
  }, [finishNodeDrag]);

  useLayoutEffect(() => {
    const el = containerRef.current;
    return () => {
      const pan = dragStateRef.current;
      if (pan && el?.hasPointerCapture(pan.pointerId)) el.releasePointerCapture(pan.pointerId);
      dragStateRef.current = null;
    };
  }, [filePath]);

  const handleStartNodeDrag = useCallback(
    (nodeId: string, label: string, pointerId: number, clientX: number, clientY: number) => {
      if (!canEdit || document.readOnlyReasons.length > 0 || !onReparentNode) return;
      if (rawText === null || nodeDragRef.current) return;
      const node = document.nodes.get(nodeId);
      if (!node) return;
      nodeDragRef.current = {
        pointerId,
        origin: { filePath, document, rawText, guard: buildPatchGuard(document, node) },
        label,
        startClientX: clientX,
        startClientY: clientY,
        preview: null,
      };
    },
    [filePath, document, rawText, canEdit, onReparentNode],
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const handleNativeWheel = (event: globalThis.WheelEvent): void => {
      event.preventDefault();
      const current = cameraRef.current;
      if (event.ctrlKey || event.metaKey) {
        const rect = el.getBoundingClientRect();
        const pointerX = event.clientX - rect.left;
        const pointerY = event.clientY - rect.top;
        const factor = event.deltaY < 0 ? 1.1 : 0.9;
        const nextZoom = clampZoom(current.zoom * factor);
        const scaleRatio = nextZoom / current.zoom;
        onCameraChangeRef.current({
          x: pointerX - (pointerX - current.x) * scaleRatio,
          y: pointerY - (pointerY - current.y) * scaleRatio,
          zoom: nextZoom,
        });
      } else {
        onCameraChangeRef.current({
          x: current.x - event.deltaX,
          y: current.y - event.deltaY,
          zoom: current.zoom,
        });
      }
    };

    el.addEventListener('wheel', handleNativeWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleNativeWheel);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateSize = (): void => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const nextSize: ViewportSize = { width: rect.width, height: rect.height };
        setViewportSize(nextSize);
        onViewportResize(nextSize);
      }
    };

    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [onViewportResize]);

  const culled = useMemo(() => {
    const worldRect: ViewportRect = {
      minX: -camera.x / camera.zoom,
      minY: -camera.y / camera.zoom,
      maxX: (viewportSize.width - camera.x) / camera.zoom,
      maxY: (viewportSize.height - camera.y) / camera.zoom,
    };
    return cullLayoutToViewport(layout, worldRect, 300);
  }, [layout, camera, viewportSize]);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    if (event.target !== event.currentTarget) return;
    onSelectNode(null);
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStateRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originCameraX: camera.x,
      originCameraY: camera.y,
    };
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const nodeDrag = nodeDragRef.current;
    if (nodeDrag && nodeDrag.pointerId === event.pointerId) {
      const mouseReleased = event.pointerType === 'mouse' && (event.buttons & 1) === 0;
      if (!isCurrent(nodeDrag.origin) || mouseReleased) {
        finishNodeDrag(event.currentTarget, true);
        return;
      }
      if (!nodeDrag.preview) {
        const distance = Math.hypot(
          event.clientX - nodeDrag.startClientX,
          event.clientY - nodeDrag.startClientY,
        );
        if (distance < 6) return;
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // The pointer may already have left this window.
        }
      }

      const rect = event.currentTarget.getBoundingClientRect();
      const viewportX = event.clientX - rect.left;
      const viewportY = event.clientY - rect.top;
      const worldX = (viewportX - cameraRef.current.x) / cameraRef.current.zoom;
      const worldY = (viewportY - cameraRef.current.y) / cameraRef.current.zoom;
      const nodeId = nodeDrag.origin.guard.targetNodeId;
      nodeDrag.preview = {
        nodeId,
        label: nodeDrag.label,
        viewportX,
        viewportY,
        dropTarget: resolveDropTarget(document, layout, nodeId, worldX, worldY),
      };
      setActiveNodeDrag(nodeDrag.preview);
      return;
    }

    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    onCameraChange({
      x: drag.originCameraX + (event.clientX - drag.startClientX),
      y: drag.originCameraY + (event.clientY - drag.startClientY),
      zoom: camera.zoom,
    });
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    const nodeDrag = nodeDragRef.current;
    if (nodeDrag && nodeDrag.pointerId === event.pointerId) {
      const current = isCurrent(nodeDrag.origin);
      const target = nodeDrag.preview?.dropTarget;
      const released = event.type === 'pointerup';
      finishNodeDrag(event.currentTarget, released && (!current || nodeDrag.preview !== null));
      if (released && current && target) {
        onReparentNode?.(nodeDrag.origin, target.targetParentId, target.index);
      }
      return;
    }

    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragStateRef.current = null;
  };

  const canvasClassName = [
    'ito-canvas-viewport',
    `ito-canvas-pattern-${canvasPattern}`,
  ].join(' ');

  return (
    <div
      ref={containerRef}
      className={canvasClassName}
      style={{ backgroundColor: palette.canvasBg }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    >
      <div
        className="ito-world"
        style={{
          transform: `translate3d(${camera.x}px, ${camera.y}px, 0) scale(${camera.zoom})`,
        }}
      >
        <SvgEdgeLayer
          edges={culled.edges}
          allLayoutNodes={layout.nodes}
          dimmedNodeIds={dimmedNodeIds}
          palette={palette}
          rainbowBranches={rainbowBranches}
          colorStyle={colorStyle}
        />
        <DomNodeLayer
          document={document}
          visibleLayoutNodes={culled.nodes}
          selectedId={selectedId}
          editingSession={editingSession}
          imeGuardWindowMs={imeGuardWindowMs}
          inlineEditorLabel={inlineEditorLabel}
          toggleTaskAriaLabel={toggleTaskAriaLabel}
          tagFilterTooltip={tagFilterTooltip}
          activeTagFilter={activeTagFilter}
          canEdit={canEdit}
          dimmedNodeIds={dimmedNodeIds}
          matchedNodeIds={matchedNodeIds}
          effectiveCollapsedIds={effectiveCollapsedIds}
          numberingLabels={numberingLabels}
          nodeThumbnails={nodeThumbnails}
          palette={palette}
          rainbowBranches={rainbowBranches}
          colorStyle={colorStyle}
          draggedNodeId={activeNodeDrag?.nodeId ?? null}
          dropTarget={activeNodeDrag?.dropTarget ?? null}
          onSelectNode={onSelectNode}
          onToggleCollapse={onToggleCollapse}
          onOpenPopover={onOpenPopover}
          onOpenLink={onOpenLink}
          onStartEdit={onStartEdit}
          onCommitEdit={onCommitEdit}
          onSplitEdit={onSplitEdit}
          inlineSplitTriggerRef={inlineSplitTriggerRef}
          onCancelEdit={onCancelEdit}
          onDiscardEdit={onDiscardEdit}
          onToggleTask={onToggleTask}
          onToggleTagFilter={onToggleTagFilter}
          onStartNodeDrag={handleStartNodeDrag}
        />
      </div>

      {activeNodeDrag !== null && (
        <div
          className="ito-drag-ghost"
          style={{
            left: `${activeNodeDrag.viewportX + 14}px`,
            top: `${activeNodeDrag.viewportY + 12}px`,
          }}
        >
          {activeNodeDrag.label}
        </div>
      )}
    </div>
  );
}
