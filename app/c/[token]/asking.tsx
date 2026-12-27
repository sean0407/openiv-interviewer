"use client";
import { useRef, type ReactNode } from "react";
import { Form } from "../../../components/form.tsx";
import { request } from "./actions.ts";

/** 提出要求的表單。提出後清空，但等待時又改過的就留著，不丟掉應徵者打的字。 */
export function Asking({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const send = async (f: FormData) => {
    const r = await request(f), form = box.current?.querySelector("form");
    if (r.ok && form) {
      const now = new FormData(form);
      if (["kind", "body"].every((k) => now.get(k) === f.get(k))) form.reset();
    }
    return r;
  };
  return <div ref={box}><Form action={send} className="stack">{children}</Form></div>;
}
