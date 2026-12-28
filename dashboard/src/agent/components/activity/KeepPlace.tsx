"use client";

import { Component, type ReactNode } from "react";

type Place = { element: Element; top: number };

/**
 * Around something that changes by itself: whatever the person is reading stays
 * where it is on the screen. Everything that can be read is marked with
 * `data-place`. Safari has no scroll anchoring of its own.
 */
export class KeepPlace extends Component<{ children: ReactNode }> {
  getSnapshotBeforeUpdate(): Place[] {
    const places: Place[] = [];
    for (const element of document.querySelectorAll("[data-place]")) {
      const { top, bottom } = element.getBoundingClientRect();
      if (top > window.innerHeight) break;
      if (bottom > 0) places.push({ element, top });
    }
    return places;
  }

  componentDidUpdate(_: unknown, __: unknown, places: Place[]) {
    // The first one in sight that is still there. At the top of the page that is its title, which never moves.
    const place = places.find(({ element }) => element.isConnected);
    const moved = place ? place.element.getBoundingClientRect().top - place.top : 0;
    if (moved) window.scrollBy({ top: moved, behavior: "instant" });
  }

  render() {
    return this.props.children;
  }
}

/** For the keyboard: a button that goes away when it is pressed would leave it at the top of the page. */
export const goOnFrom = (place: React.RefObject<HTMLElement | null>): void => place.current?.focus({ preventScroll: true });
