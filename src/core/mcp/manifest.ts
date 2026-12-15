// 仅支持 frontmatter 顶层 catman.requires 的受限列表语法。
// undefined 表示未声明（不能默认免审），null 表示有错（不可委派）。
export function dependencies(fm: string): string[] | null | undefined {
  const lines = fm.split(/\r?\n/).map(line => line.replace(/(?:^|\s+)#.*$/, "").trimEnd()).filter(Boolean);
  const keys = lines.filter(line => /^["']?catman["']?\s*:/.test(line));
  if (!keys.length) return;
  if (keys.length !== 1 || keys[0] !== "catman:") return null;
  const block: string[] = [];
  for (const line of lines.slice(lines.indexOf("catman:") + 1)) {
    if (!/^\s/.test(line)) break;
    block.push(line);
  }
  const key = block.shift();
  if (!key || !/^  requires:/.test(key)) return null;
  const inline = key.slice("  requires:".length).trim();
  let values: string[];
  if (inline) {
    if (block.length || !/^\[.*\]$/.test(inline)) return null;
    const raw = inline.slice(1, -1).trim();
    values = raw ? raw.split(",").map(v => v.trim()) : [];
  } else {
    if (!block.length || !block.every(line => /^    - \S/.test(line))) return null;
    values = block.map(line => line.slice(6));
  }
  if (values.length > 32) return null;
  return [...new Set(values.map(v => v.replace(/^(["'])([^"']+)\1$/, "$2")))].sort();
}
