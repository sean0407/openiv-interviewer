"use client";
import { Fragment, useState, type ReactNode } from "react";

/** 把現在要做的那一塊放到最前面。只在打開頁面時排一次：存檔、定案之後不搬動，才不會手上的東西忽然不見；下次打開才照新的狀況排。 */
export function Blocks<K extends string>({ first, parts }: { first: K; parts: Record<K, ReactNode> }) {
  const [order] = useState(() => [first, ...(Object.keys(parts) as K[]).filter((k) => k !== first)]);
  return order.map((k) => <Fragment key={k}>{parts[k]}</Fragment>);
}
