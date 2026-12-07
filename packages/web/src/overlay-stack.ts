export type OverlayToken = symbol;

/** Small LIFO authority shared by portalled and responsive overlays. */
export class OverlayStack {
  private readonly tokens: OverlayToken[] = [];
  private generation = 0;

  register(token: OverlayToken): () => boolean {
    const previous = this.tokens.lastIndexOf(token);
    if (previous >= 0) this.tokens.splice(previous, 1);
    this.tokens.push(token);
    this.generation += 1;
    let registered = true;
    return () => {
      if (!registered) return false;
      registered = false;
      const index = this.tokens.lastIndexOf(token);
      if (index < 0) return false;
      const wasTopmost = index === this.tokens.length - 1;
      this.tokens.splice(index, 1);
      return wasTopmost;
    };
  }

  isTopmost(token: OverlayToken): boolean {
    return this.tokens.at(-1) === token;
  }

  hasActive(): boolean {
    return this.tokens.length > 0;
  }

  currentGeneration(): number {
    return this.generation;
  }
}

const applicationOverlays = new OverlayStack();

export function registerOverlay(token: OverlayToken): () => boolean {
  return applicationOverlays.register(token);
}

export function isTopmostOverlay(token: OverlayToken): boolean {
  return applicationOverlays.isTopmost(token);
}

export function hasActiveOverlay(): boolean {
  return applicationOverlays.hasActive();
}

export function overlayGeneration(): number {
  return applicationOverlays.currentGeneration();
}
