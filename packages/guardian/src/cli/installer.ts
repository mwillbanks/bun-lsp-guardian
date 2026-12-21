import { readSync } from "node:fs";
import { listClients } from "./catalog";
import { configure, type Context } from "./config";
import { dockerProfile, dockerProfiles } from "./docker";

export function conflictPrompt(
  ask: typeof prompt = prompt,
): NonNullable<Context["decide"]> {
  return (client, path, options) => {
    console.error(client + ": different Guardian settings in " + path);
    console.error(
      "Replace resets the Guardian entry." +
        (options.includes("migrate") ? " Migrate keeps extra settings." : ""),
    );
    const answer = ask(options.join(" / "), "skip")?.trim().toLowerCase();
    return options.find((x) => x === answer) ?? "skip";
  };
}
type Item = { label: string; selected: boolean };
function select(
  items: Item[],
  key: () => string,
  print: (text: string) => void,
) {
  let cursor = 0;
  for (;;) {
    print(
      items
        .map(
          (x, i) =>
            (cursor === i ? "❯ " : "  ") + (x.selected ? "◉ " : "○ ") + x.label,
        )
        .join("\n") +
        "\n↑↓ Navigate   Space Toggle   A All   Enter Continue   Q Cancel\n",
    );
    const k = key();
    if (k === "\r" || k === "\n") return items.filter((x) => x.selected);
    if (k === "q" || k === "\x03") return;
    if (k === " ") items[cursor].selected = !items[cursor].selected;
    if (k.toLowerCase() === "a") {
      const all = items.every((x) => x.selected);
      for (const item of items) item.selected = !all;
    }
    if (k === "\x1b[A" || k === "k")
      cursor = (cursor + items.length - 1) % items.length;
    if (k === "\x1b[B" || k === "j") cursor = (cursor + 1) % items.length;
    print("\x1b[" + (items.length + 1) + "A\x1b[J");
  }
}
export function menu(
  items: Item[],
  terminal = {
    raw: process.stdin.setRawMode.bind(process.stdin),
    read: (buf: Buffer) => readSync(0, buf, 0, 1, null),
    print: process.stdout.write.bind(process.stdout),
  },
) {
  const buffer = Buffer.alloc(1);
  function read() {
    if (!terminal.read(buffer)) return "\x03";
    return buffer.toString();
  }
  terminal.raw(true);
  try {
    return select(
      items,
      () => {
        const first = read();
        return first === "\x1b" ? first + read() + read() : first;
      },
      terminal.print,
    );
  } finally {
    terminal.raw(false);
  }
}
function describe(
  name: string,
  row: { status: string; stage?: string; reason?: string },
) {
  const stage = row.stage ? " at " + row.stage : "";
  const reason = row.reason ? ": " + row.reason : "";
  return name + " · " + row.status + stage + reason;
}

export function installer(
  c: Context,
  args: string[],
  choose: (items: Item[]) => Item[] | undefined = menu,
  profiles = dockerProfiles,
  setup = dockerProfile,
  catalog = listClients(c),
) {
  const dry = args.includes("--dry-run"),
    project = args.includes("--project");
  const detected = catalog.filter((x) => x.detected && (!project || x.project));
  const lines = [
    "GUARDIAN   MCP Setup" + (dry ? "   DRY RUN" : ""),
    "Detected " + detected.length + " clients",
    ...catalog.flatMap((x) =>
      "stage" in x ? [x.name + " · " + x.stage + ": " + x.reason] : [],
    ),
  ];
  const items: (Item & { client?: string; profile?: string })[] = [];
  let matched = 0,
    manual = 0,
    skipped = 0;
  for (const x of detected) {
    const name = x.id === "opencode" ? "OpenCode" : x.name;
    if (x.mode === "profile") {
      try {
        const available = profiles();
        if (!available.length) lines.push("Docker MCP: no profiles");
        else lines.push("Docker mounts " + c.root + " read-only at /workspace");
        for (const profile of available)
          items.push({
            label: "Docker MCP Toolkit · " + profile,
            profile,
            selected: false,
          });
      } catch {
        lines.push("Docker MCP profiles unavailable. Check Docker Desktop.");
      }
    } else if (project ? x.project : x.global) {
      const result = configure(
        c,
        ["--client", x.id, "--dry-run", ...(project ? ["--project"] : [])],
        false,
      ).clients[0];
      if (result.status === "matched") {
        matched++;
        lines.push("✓ " + name + " · Up to date");
      } else if (result.status === "install" || result.status === "conflict") {
        items.push({
          label:
            name + (result.status === "conflict" ? " · Review existing" : ""),
          client: x.id,
          selected: true,
        });
      } else {
        skipped++;
        lines.push(describe(name, result));
      }
    } else {
      manual++;
      lines.push(name + " · " + (x.reason ?? x.mode) + " " + (x.docs ?? ""));
    }
  }
  const header = lines.join("\n");
  if (!items.length) return header + "\nNo selectable clients.";
  console.log(header + "\n\nSelect clients to install or review");
  const selection = choose(items);
  if (!selection) return "Cancelled. No changes.";
  const selected = items.filter((x) => selection.includes(x));
  const ids = selected.flatMap((x) => (x.client ? [x.client] : []));
  const targets = selected.flatMap((x) => (x.profile ? [x.profile] : []));
  const results = ids.length
    ? configure(c, [...args, "--client", ids.join(",")], false).clients
    : [];
  const output = results.map((x) => describe(x.client, x));
  const installed = results.filter((x) => x.status === "install").length;
  skipped +=
    items.length - selected.length + results.filter((x) => !x.changed).length;
  let added = 0;
  for (const profile of targets) {
    try {
      const plan = setup(c, [
        "setup",
        "--profile",
        profile,
        ...(dry ? ["--dry-run"] : []),
      ]);
      output.push(
        "Docker " +
          profile +
          " · " +
          (plan.changed ? "install" : "matched") +
          " · " +
          plan.image +
          " · " +
          plan.volume,
      );
      if (plan.changed) added++;
      else matched++;
    } catch (error) {
      skipped++;
      output.push("Docker " + profile + " · skipped: " + String(error));
    }
  }
  output.push(
    dry ? "Dry run · No changes" : "Setup complete",
    (dry ? "Would install " : "Installed ") +
      installed +
      "   Already current " +
      matched +
      "   Migrated " +
      results.filter((x) => x.status === "migrate").length +
      "   Replaced " +
      results.filter((x) => x.status === "replace").length,
    "Skipped " +
      skipped +
      "   Manual " +
      manual +
      "   Docker profiles " +
      added,
  );
  if (!dry && (added || results.some((x) => x.changed)))
    output.push("Restart affected clients to activate Guardian.");
  return output.join("\n");
}
