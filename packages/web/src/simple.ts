/** The pages of this person's short menu, for the menu and the rows of tabs; null: show everything. */
let pages: Set<string> | null = null;
export function setSimplePages(list: string[] | null): void {
  pages = list === null ? null : new Set(list);
}
export const simplePages = () => pages;
