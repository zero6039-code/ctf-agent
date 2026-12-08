export function parseAction(text: string): any | null {
  const t0 = (text || "").trim(); if (!t0) return null;
  const strip = (x: string) => x.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const t = strip(t0);
  const tryParse = (x: string) => { try { const v = JSON.parse(x); return v && typeof v === "object" ? v : null; } catch { return null; } };
  let v = tryParse(t); if (v) return v;
  const i = t.indexOf("{");
  if (i >= 0) {
    for (let j = t.lastIndexOf("}"); j > i; j = t.lastIndexOf("}", j - 1)) {
      v = tryParse(t.slice(i, j + 1));
      if (v) return v;
    }
  }
  const lines = t.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (let k = lines.length - 1; k >= 0; k--) {
    v = tryParse(lines[k]);
    if (v) return v;
    const li = lines[k].indexOf("{");
    if (li >= 0) {
      for (let j = lines[k].lastIndexOf("}"); j > li; j = lines[k].lastIndexOf("}", j - 1)) {
        v = tryParse(lines[k].slice(li, j + 1));
        if (v) return v;
      }
    }
  }
  return null;
}
