/** 有幾個字：空白、標點、看不見的字元都不算。 */
export const count = (s: string) => [...s.replace(/[\s\p{P}\p{Z}\p{C}\p{M}\p{Sm}\p{Sk}]/gu, "")].length;
export const STATUS = { draft: "準備中", open: "面試中", closed: "已結案" } as const;
