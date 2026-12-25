import React, { useRef, useState } from 'react';

const SWIPE_DISMISS_THRESHOLD = 96;

export function useSwipeToDismiss(enabled: boolean, onDismiss: () => void) {
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const gestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    horizontal: boolean | null;
  } | null>(null);
  const suppressClickRef = useRef(false);

  const finish = (commit: boolean, deltaX = 0) => {
    const wasHorizontal = gestureRef.current?.horizontal === true;
    gestureRef.current = null;
    setDragging(false);
    if (wasHorizontal) {
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 250);
    }
    if (commit) {
      setOffset(Math.sign(deltaX) * Math.max(window.innerWidth, 480));
      onDismiss();
    } else {
      setOffset(0);
    }
  };

  const handlers = {
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (!enabled || (event.pointerType !== 'touch' && event.pointerType !== 'pen')) return;
      gestureRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        horizontal: null,
      };
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      const deltaX = event.clientX - gesture.startX;
      const deltaY = event.clientY - gesture.startY;
      if (gesture.horizontal === null && Math.max(Math.abs(deltaX), Math.abs(deltaY)) >= 8) {
        gesture.horizontal = Math.abs(deltaX) > Math.abs(deltaY) * 1.15;
        if (!gesture.horizontal) {
          finish(false);
          return;
        }
        // Capture only once the gesture is a swipe so taps still reach links and buttons.
        event.currentTarget.setPointerCapture?.(event.pointerId);
        setDragging(true);
      }
      if (gesture.horizontal) {
        event.preventDefault();
        setOffset(deltaX);
      }
    },
    onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current;
      if (gesture?.pointerId !== event.pointerId) return;
      const deltaX = event.clientX - gesture.startX;
      finish(gesture.horizontal === true && Math.abs(deltaX) >= SWIPE_DISMISS_THRESHOLD, deltaX);
    },
    onPointerCancel: () => finish(false),
    onClickCapture: (event: React.MouseEvent<HTMLDivElement>) => {
      if (!suppressClickRef.current) return;
      suppressClickRef.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };

  return { offset, dragging, handlers };
}
