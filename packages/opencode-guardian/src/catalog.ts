function hint(name: string, signature: string) {
  // OpenCode renders negotiated input properties in the search signature.
  const input = signature.slice(signature.indexOf("(") + 1).split("):", 1)[0]!;
  const keys = new Set<string>();
  for (const match of input.matchAll(/(?:^|[{,;])\s*(["']?)(\w+)\1\??\s*:/g))
    keys.add(match[2]!);
  const supports = (key: string) => keys.has(key);
  if (name === "get_status") {
    const format = supports("brief")
      ? "brief:true"
      : supports("compact")
        ? "compact:true"
        : "";
    if (!supports("files"))
      return "get_status(" + (format ? "{" + format + "}" : "") + ")";
    const args = [
      ...(supports("scope") ? ["scope:'affected'"] : []),
      "files:[...]",
      ...(format ? [format] : []),
    ];
    return (
      "get_status({" +
      args.join(",") +
      "}) or omit scope and files for workspace"
    );
  }
  if (name === "get_details" && supports("id"))
    return "get_details({id}) historical only";
  const args = supports("files") ? "{files?}" : "";
  if (name === "get_coverage") return "get_coverage(" + args + ")";
  if (name === "force_run")
    return "force_run(" + args + ") intentional rerun only";
}
// Keep unrelated results, partial catalogs and errors verbatim.
export function projectCatalog(text: string) {
  if (!text.includes("tools.guardian.")) return text;
  try {
    const page = JSON.parse(text);
    if (
      !page ||
      Object.keys(page).sort().join() !== "items,next,remaining" ||
      page.next !== null ||
      page.remaining !== 0 ||
      !Array.isArray(page.items) ||
      !page.items.length
    )
      return text;
    const lines: string[] = [];
    for (const item of page.items) {
      if (
        typeof item.path !== "string" ||
        !item.path.startsWith("tools.guardian.") ||
        typeof item.signature !== "string" ||
        !item.signature.startsWith(item.path + "(") ||
        typeof item.description !== "string" ||
        "error" in item
      )
        return text;
      const example = hint(
        item.path.slice("tools.guardian.".length),
        item.signature,
      );
      if (!example) return text;
      lines.push(example);
    }
    return "tools.guardian: " + lines.join("; ");
  } catch {
    return text;
  }
}
