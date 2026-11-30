const useColor: boolean = process.stdout.isTTY === true && !process.env.NO_COLOR;

const paint =
  (code: number) =>
  (text: string): string =>
    useColor ? `\x1b[${code}m${text}\x1b[0m` : text;

export const bold = paint(1);
export const dim = paint(2);
export const red = paint(31);
export const green = paint(32);
export const yellow = paint(33);
export const cyan = paint(36);

/** Distinct colours for service prefixes, cycled in start order. */
export const SERVICE_COLORS: Array<(text: string) => string> = [
  paint(36),
  paint(35),
  paint(33),
  paint(32),
  paint(34),
  paint(96),
  paint(95),
  paint(93),
];

const ANSI_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/** Thrown for problems the user can fix; printed without a stack trace. */
export class UserError extends Error {}

/** Typos within this many edits still get a suggestion. */
const MAX_TYPO_DISTANCE = 2;

function editDistance(a: string, b: string): number {
  let previous: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const current: number[] = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current.push(Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost));
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

/** Suggests the closest known names for a mistyped one. */
export function suggest(input: string, known: string[]): string {
  const needle = input.toLowerCase();
  const close = known.filter(
    (name) => name.includes(needle) || needle.includes(name) || editDistance(needle, name) <= MAX_TYPO_DISTANCE,
  );
  return close.length > 0 ? ` Did you mean: ${close.join(", ")}?` : "";
}
