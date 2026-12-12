import { useLayoutEffect, type RefObject } from "react";

/** Quantized grid rows preserve DOM order, keyboard order and existing card nodes. */
export function useMasonry(
  ref: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  identity: string,
  cardSelector = ".tweet-card",
) {
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !enabled) return;
    root.classList.add("masonry-ready");
    return () => {
      root.classList.remove("masonry-ready");
      root.querySelectorAll<HTMLElement>(`:scope > ${cardSelector}`).forEach((card) =>
        card.style.removeProperty("grid-row-end"),
      );
    };
  }, [ref, enabled, cardSelector]);

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !enabled) return;
    const cards = [
      ...root.querySelectorAll<HTMLElement>(`:scope > ${cardSelector}`),
    ];
    if (!cards.length) return;
    root.classList.add("masonry-ready");
    let frame = 0,
      disposed = false;
    const rowPx = parseFloat(getComputedStyle(root).gridAutoRows);
    const gapPx = parseFloat(getComputedStyle(root).columnGap);
    const dirty = new Set<HTMLElement>();
    const layout = (targets: HTMLElement[]) => {
      if (disposed) return;
      const anchor =
        window.scrollY > 0
          ? cards.find((c) => {
              const r = c.getBoundingClientRect();
              return r.bottom > 80 && r.top < window.innerHeight;
            })
          : null;
      const before = anchor?.getBoundingClientRect().top;
      const spans = targets.map((c) =>
        Math.ceil((c.getBoundingClientRect().height + gapPx) / rowPx),
      );
      targets.forEach((c, i) => {
        const value = `span ${spans[i]}`;
        if (c.style.gridRowEnd !== value) c.style.gridRowEnd = value;
      });
      if (anchor && before !== undefined) {
        const delta = anchor.getBoundingClientRect().top - before;
        if (Math.abs(delta) > 1) window.scrollBy(0, delta);
      }
    };
    // Existing spans survive appends. Observe card dimensions only, never the
    // grid height which is itself changed by writing spans.
    layout(cards.filter(card => !card.style.gridRowEnd));
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const height = entry.borderBoxSize?.[0]?.blockSize;
        const card = entry.target as HTMLElement;
        if (!height || card.style.gridRowEnd !== `span ${Math.ceil((height + gapPx) / rowPx)}`) dirty.add(card);
      }
      if (!dirty.size || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        layout([...dirty]);
        dirty.clear();
      });
    });
    cards.forEach((card) => observer.observe(card, {box: "border-box"}));
    return () => {
      disposed = true;
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [ref, enabled, identity, cardSelector]);
}
