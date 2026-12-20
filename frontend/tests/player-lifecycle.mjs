// Inspect Edge's actual registrations without retaining callbacks or changing the page.
export async function fullscreenListeners(page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { result } = await cdp.send("Runtime.evaluate", { expression: "document" });
    const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId });
    return listeners.map(({ type }) => type).filter(type => /^fullscreen(change|error)$/.test(type)).sort();
  } finally {
    await cdp.detach();
  }
}
