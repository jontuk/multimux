export const SVG_MAX_SIDE = 4096;

// Scales down only, preserving aspect. An SVG with no intrinsic size reports 0
// and gets a 1024px square, clipped by max.
export function fitWithin(width: number, height: number, max: number): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) {
    const side = Math.min(1024, max);
    return { width: side, height: side };
  }
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// Turns an SVG into a PNG without ever showing the SVG itself: an SVG-typed
// blob URL put in the DOM could be opened as a document on the daemon origin
// and run its scripts. Loaded into an off-DOM Image, scripts never run.
export async function rasterizeSvg(svg: Blob, max = SVG_MAX_SIDE): Promise<Blob> {
  const url = URL.createObjectURL(svg);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("Can't render this SVG."));
      img.src = url;
    });
    const { width, height } = fitWithin(img.naturalWidth, img.naturalHeight, max);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Can't render this SVG.");
    ctx.drawImage(img, 0, 0, width, height);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((png) => (png ? resolve(png) : reject(new Error("Can't render this SVG."))), "image/png"),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}
