// Formats the site used to offer and what replaced them. Teams, ladder records and saved battles made
// for an old Pokémon Champions regulation carry on in the current one.
const REPLACED_BY: Record<string, string> = {
  gen9championsbssregmc: "gen9championsbssregmd",
  gen9championsvgc2026regmc: "gen9championsvgc2026regmd",
};

/** The format to use now for a format id that may have been retired. */
export const currentFormat = (id: unknown): string => REPLACED_BY[String(id)] ?? String(id);

/** The retired formats that `id` replaced. */
export const formatsReplacedBy = (id: string): string[] => Object.keys(REPLACED_BY).filter((old) => REPLACED_BY[old] === id);
