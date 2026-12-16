const hints = {
  get_status:
    "get_status({scope:'affected',files:[...],brief:true}) or omit scope and files for workspace",
  get_details: "get_details({id}) historical only",
  get_coverage: "get_coverage({files?})",
  force_run: "force_run({files?}) intentional rerun only",
};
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
      const key = String(item.path).slice(
        "tools.guardian.".length,
      ) as keyof typeof hints;
      if (
        !Object.hasOwn(hints, key) ||
        item.path !== "tools.guardian." + key ||
        typeof item.signature !== "string" ||
        !item.signature.startsWith(item.path + "(") ||
        typeof item.description !== "string" ||
        "error" in item
      )
        return text;
      lines.push(hints[key]);
    }
    return "tools.guardian: " + lines.join("; ");
  } catch {
    return text;
  }
}
