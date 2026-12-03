import { readFile } from "node:fs/promises";
import path from "node:path";
import { cacheLife } from "next/cache";
import { parseNetwork } from "./parse";
import type { NetworkResult } from "./schema";

// Se lee y compila LogicaMetros.md una sola vez; el resultado queda cacheado.
export async function loadNetwork(): Promise<NetworkResult> {
  "use cache";
  cacheLife("max");
  const markdown = await readFile(path.join(process.cwd(), "LogicaMetros.md"), "utf8");
  return parseNetwork(markdown);
}
